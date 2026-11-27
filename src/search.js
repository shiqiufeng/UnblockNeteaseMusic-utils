const axios = require('axios');
const logger = require('./logger');

const SEARCH_TIMEOUT_MS = 6000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

// 搜索源：网易云（原创区/有版权）+ 酷我（补网易搜不到的版权歌）。
// 顺序即合并去重时的优先级：同曲优先保留靠前的源。
const SEARCH_SOURCES = ['netease', 'kuwo'];

// 网易云的 web 接口不校验登录，但缺 Referer/Cookie 时会返回空 result，必须带上。
const NETEASE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://music.163.com/',
  Cookie: 'appver=2.0.2; os=pc',
};

// 酷我老接口（search.kuwo.cn/r.s）不校验 cookie/token，但必须带 UA，
// 且必须带 vipver=1&show_copyright_off=1，否则首条会是 KTV 伴奏版。
const KUWO_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'http://www.kuwo.cn/',
};

const KUWO_COVER_BASE = 'https://img2.kuwo.cn/star/albumcover/';

/**
 * 归一化 limit，非法值回落默认，上限 30（再多前端也放不下）。
 * @param {unknown} limit
 * @returns {number}
 */
function normalizeLimit(limit) {
  const value = Number(limit);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.floor(value), MAX_LIMIT);
}

function pickArtists(song) {
  // cloudsearch 用 ar，旧版 search/get 用 artists
  const list = song.ar || song.artists || [];
  return list
    .map((artist) => artist && artist.name)
    .filter(Boolean)
    .join('、');
}

function pickAlbum(song) {
  const album = song.al || song.album || null;
  return album && album.name ? album.name : '';
}

function pickCover(song) {
  const album = song.al || song.album || null;
  return (album && (album.picUrl || album.pic_url)) || '';
}

/**
 * 把 cloudsearch / search/get/web 两种响应结构统一成前端要的形状。
 * 抽成纯函数，便于在不联网的情况下做单元测试。
 * @param {any} payload 接口原始 JSON
 * @returns {Array<{id:string,source:string,sourceId:string,name:string,artists:string,album:string,cover:string,duration:number,pop:number}>}
 */
function parseSearchPayload(payload) {
  const songs = (payload && payload.result && payload.result.songs) || [];
  return songs
    .map((song) => ({
      id: String(song.id || ''),
      source: 'netease',
      sourceId: String(song.id || ''),
      name: song.name || '',
      artists: pickArtists(song),
      album: pickAlbum(song),
      cover: pickCover(song),
      duration: Number(song.dt || song.duration || 0),
      pop: Number(song.pop || song.popularity || 0),
    }))
    .filter((song) => song.id && song.name);
}

/** 反转义酷我返回的 HTML 实体与 JS 字符串转义。 */
function decodeKuwoValue(raw) {
  if (!raw) {
    return '';
  }
  return String(raw)
    // 酷我会把 & 写成 JS 转义 \u0026（艺人合作名单里很常见），
    // 接口在不同编码下会给出单反斜杠或双反斜杠两种形态，都要处理。
    .replace(/\\\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\&/g, '&') // 少数行把 & 写成转义形式 \+&，去掉反斜杠
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s*&\s*/g, '、')
    .trim();
}

/**
 * 从酷我 `abslist:[{...},{...}]` 这段 JS 字面量里切出每个对象的原文。
 *
 * 不能简单用 indexOf(']')：字段值里会出现 `]`（例如 MINFO / N_MINFO），
 * 也不能用 JSON.parse：键是单引号包裹的 JS 对象字面量，不是合法 JSON。
 * 这里按引号状态 + 括号深度自行扫描。
 *
 * @param {string} text 接口原始文本
 * @returns {string[]} 每个 `{...}` 的原文
 */
function splitJsObjects(text) {
  const source = String(text || '');
  const arrayStart = source.indexOf('abslist');
  if (arrayStart < 0) {
    return [];
  }
  const bracket = source.indexOf('[', arrayStart);
  if (bracket < 0) {
    return [];
  }

  const objects = [];
  let depth = 0;
  let objectStart = -1;
  let inString = false;

  for (let i = bracket; i < source.length; i += 1) {
    const char = source[i];

    if (inString) {
      if (char === '\\') {
        i += 1; // 跳过被转义的字符
      } else if (char === "'") {
        inString = false;
      }
      continue;
    }

    if (char === "'") {
      inString = true;
    } else if (char === '{') {
      if (depth === 0) {
        objectStart = i;
      }
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0 && objectStart >= 0) {
        objects.push(source.slice(objectStart, i + 1));
        objectStart = -1;
      }
      if (depth < 0) {
        break;
      }
    } else if (char === ']' && depth === 0) {
      break;
    }
  }

  return objects;
}

/**
 * 解析单个酷我对象字面量，取出字符串/数字键值。
 * @param {string} fragment 形如 `{'NAME':'晴天','DURATION':'269'}`
 * @returns {Record<string,string>}
 */
function parseJsObject(fragment) {
  const result = {};
  const pair = /'([A-Za-z0-9_]+)'\s*:\s*(?:'((?:[^'\\]|\\.)*)'|([^,}]+))/g;
  let match = pair.exec(fragment);
  while (match) {
    const key = match[1];
    const value = match[2] !== undefined ? decodeKuwoValue(match[2]) : String(match[3] || '').trim();
    result[key] = value;
    match = pair.exec(fragment);
  }
  return result;
}

/**
 * 把酷我搜索结果转成与网易一致的歌曲结构。
 *
 * 酷我是「另一条曲库」：周杰伦等网易无版权的歌在这里有完整曲库，
 * 但它给的是酷我 rid，拿不到网易 ID，所以 id 留空、sourceId 填 rid，
 * 前端据 source 决定走 /resolve（酷我直链）而不是 /match（网易 ID）。
 *
 * @param {string} text 接口原始文本
 * @returns {Array<object>}
 */
function parseKuwoPayload(text) {
  return splitJsObjects(text)
    .map(parseJsObject)
    .map((raw) => {
      const rid = String(raw.DC_TARGETID || raw.MUSICRID || '').replace(/^MUSIC_/, '');
      const picPath =
        raw.web_albumpic_short || raw.PICPATH || raw.web_albumpic || raw.MVPIC || '';
      const cover = /^https?:\/\//i.test(picPath)
        ? picPath
        : picPath
          ? KUWO_COVER_BASE + picPath.replace(/^\/+/, '')
          : '';
      const seconds = Number(raw.DURATION || 0);
      return {
        id: '',
        source: 'kuwo',
        sourceId: rid,
        name: decodeKuwoValue(raw.SONGNAME || raw.NAME),
        artists: decodeKuwoValue(raw.ARTIST),
        album: decodeKuwoValue(raw.ALBUM),
        cover,
        // 酷我 DURATION 是秒，统一成毫秒
        duration: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
        pop: Number(raw.SCORE100 || 0) || 0,
      };
    })
    .filter((song) => song.sourceId && song.name);
}

/**
 * 单曲相关度打分。抽成纯函数，网易/酷我共用同一套排序口径，
 * 否则合并后两个源的结果无法比较。
 * @param {object} song
 * @param {string} keyword 已转小写
 * @returns {number}
 */
function scoreSong(song, keyword) {
  const tokens = String(keyword || '')
    .split(/\s+/)
    .filter(Boolean);
  const name = String(song.name || '').toLowerCase();
  const artists = String(song.artists || '').toLowerCase();
  let score = 0;

  if (name === keyword) {
    score += 100;
  } else if (name.startsWith(keyword)) {
    score += 50;
  } else if (name.includes(keyword)) {
    score += 30;
  }

  // 艺人按「、」「,」拆成单独一项再比较：否则「周杰伦.」「周杰伦♚」这类
  // 山寨/搬运号会被当成周杰伦本尊（includes 判据太松）。
  const artistList = artists
    .split(/[、,，&/]/)
    .map((item) => item.trim())
    .filter(Boolean);

  for (const token of tokens) {
    if (artistList.some((artist) => artist === token)) {
      score += 40;
    } else if (artists.includes(token)) {
      score += 15;
    } else if (name.includes(token)) {
      score += 10;
    }
  }

  // 酷我曲库里同一首歌会挂伴奏 / KTV / 铃声 / DJ 版等衍生条目，
  // 用户要的是原版，除非关键词本身就带了这类词（那就说明用户要的就是它）。
  const DERIVATIVES = [
    ['铃声', 40],
    ['伴奏', 30],
    ['ktv', 25],
    ['纯音乐', 25],
    ['instrumental', 25],
    ['片段', 20],
    ['dj版', 10],
  ];
  const wantsDerivative = DERIVATIVES.some(([word]) => keyword.includes(word));
  if (!wantsDerivative) {
    for (const [word, penalty] of DERIVATIVES) {
      if (name.includes(word)) {
        score -= penalty;
      }
    }
  }

  score += Math.min(song.pop || 0, 100) / 20;
  return score;
}

/**
 * 按「歌名匹配度 + 艺人匹配 + 热度」重排搜索结果。
 *
 * 网易云云搜索把翻唱/搬运的权重拉得很高（搜「晴天」前 30 条没有原版），
 * 纯靠接口顺序时用户很难点到正版。这里做一次轻量重排：
 * 关键词里的每个词若出现在艺人名里，说明用户点名了歌手，优先；
 * 歌名完全相等/前缀匹配的优先；最后用热度兜底。
 *
 * 跨源排序只比分数、不比来源：酷我命中和网易命中在分数上是对等的，
 * 来源只作为同分时的稳定次序（靠前的源先入列）。最终列表会带来源标签，
 * 用户能直接看出哪条来自酷我。
 *
 * @param {Array<object>} songs
 * @param {string} keyword
 * @returns {Array<object>}
 */
function rankSongs(songs, keyword) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) {
    return songs;
  }

  return songs
    .map((song, index) => ({ song, score: scoreSong(song, kw), index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.song);
}

/** 去重用的归一化键：歌名 + 前两位艺人，忽略大小写/空白/标点。 */
function dedupeKey(song) {
  const normalize = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[\s\-_/、,，.。!！?？'"“”‘’()（）[\]【】《》〈〉]/g, '');
  const artists = String(song.artists || '')
    .split(/[、,，&/]/)
    .map((item) => normalize(item))
    .filter(Boolean)
    .slice(0, 2)
    .join(',');
  return normalize(song.name) + '|' + artists;
}

/**
 * 合并多源结果并去重。
 *
 * 同一首歌在网易和酷我都出现时只保留一条，优先保留网易（有 ID 就能走
 * unm 的全平台音源），并把酷我挂到 altSources 里，前端可以提示「酷我也有」。
 *
 * @param {Array<Array<object>>} groups 每个源一组结果，靠前的源优先
 * @returns {Array<object>}
 */
function mergeSongs(groups) {
  const order = [];
  const map = new Map();

  for (const group of groups) {
    for (const song of group || []) {
      const key = dedupeKey(song);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { ...song, altSources: [] });
        order.push(key);
        continue;
      }
      if (existing.source !== song.source && !existing.altSources.includes(song.source)) {
        existing.altSources.push(song.source);
        // 网易那条拿不到直链时，把酷我的 rid 一并带上，前端可回退
        if (existing.source !== 'kuwo' && !existing.altId) {
          existing.altId = song.sourceId;
        }
      }
    }
  }

  return order.map((key) => map.get(key));
}

async function requestNeteaseSearch(url) {
  const response = await axios.get(url, { headers: NETEASE_HEADERS, timeout: SEARCH_TIMEOUT_MS });
  return parseSearchPayload(response.data);
}

/**
 * 按歌名/歌手搜索网易云曲库。
 *
 * 优先 cloudsearch（字段全、带专辑封面），失败或为空时降级到
 * search/get/web（老接口，字段少但更宽松）。两条都失败返回空数组，
 * 由调用方决定 404/200-空。
 *
 * @param {string} keyword 关键词（歌名 / 歌手 / 歌名+歌手）
 * @param {unknown} [limit] 条数，默认 10，最大 30
 * @returns {Promise<Array<object>>}
 */
async function searchSongs(keyword, limit) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return [];
  }
  const size = normalizeLimit(limit);
  // 多取一些再本地重排，否则重排没有候选可用（接口最多 30 条）。
  const fetchSize = Math.min(Math.max(size * 3, size), MAX_LIMIT);
  const query = encodeURIComponent(kw);

  try {
    const songs = await requestNeteaseSearch(
      `https://music.163.com/api/cloudsearch/pc?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    if (songs.length > 0) {
      return rankSongs(songs, kw).slice(0, size);
    }
  } catch (error) {
    logger.error(`cloudsearch failed: ${(error && error.message) || error}`);
  }

  try {
    const songs = await requestNeteaseSearch(
      `https://music.163.com/api/search/get/web?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    return rankSongs(songs, kw).slice(0, size);
  } catch (error) {
    logger.error(`search/get/web failed: ${(error && error.message) || error}`);
    return [];
  }
}

/**
 * 按歌名/歌手搜索酷我曲库。
 *
 * 用途：网易没版权的歌（周杰伦、部分欧美/日韩）在网易库里检索不到，
 * 但酷我有完整曲库；这一路负责把那些歌「搜出来」，播放时由
 * src/resolve.js 用 rid 直接换直链，不经过网易 ID。
 *
 * @param {string} keyword
 * @param {unknown} [limit]
 * @returns {Promise<Array<object>>}
 */
async function searchKuwo(keyword, limit) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return [];
  }
  const size = normalizeLimit(limit);
  const fetchSize = Math.min(Math.max(size * 2, size), MAX_LIMIT);
  const query = encodeURIComponent(kw);
  const path =
    `/r.s?all=${query}&ft=music&itemset=web_2013&client=kt&pn=0&rn=${fetchSize}` +
    '&rformat=json&encoding=utf8&vipver=1&show_copyright_off=1';

  for (const host of ['http://search.kuwo.cn', 'https://search.kuwo.cn']) {
    try {
      const response = await axios.get(host + path, {
        headers: KUWO_HEADERS,
        timeout: SEARCH_TIMEOUT_MS,
        responseType: 'text',
        transformResponse: [(data) => data],
      });
      const songs = parseKuwoPayload(response.data);
      if (songs.length > 0) {
        return rankSongs(songs, kw).slice(0, size);
      }
    } catch (error) {
      logger.error(`kuwo search failed (${host}): ${(error && error.message) || error}`);
    }
  }

  return [];
}

/**
 * 多源搜索：并发请求网易 + 酷我，合并去重后统一排序。
 *
 * @param {string} keyword
 * @param {unknown} [limit]
 * @param {{sources?: string[]}} [options] 只查指定源，默认全部
 * @returns {Promise<{songs: Array<object>, stats: Record<string, number>}>}
 */
async function searchAllSources(keyword, limit, options = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return { songs: [], stats: {} };
  }
  const size = normalizeLimit(limit);
  const wanted = Array.isArray(options.sources) && options.sources.length > 0
    ? options.sources
    : SEARCH_SOURCES;

  const startedAt = Date.now();
  const jobs = [];
  if (wanted.includes('netease')) {
    jobs.push(searchSongs(kw, size).then((songs) => ['netease', songs]));
  }
  if (wanted.includes('kuwo')) {
    jobs.push(searchKuwo(kw, size).then((songs) => ['kuwo', songs]));
  }

  const settled = await Promise.all(
    jobs.map((job) => job.catch((error) => {
      logger.error(`search source failed: ${(error && error.message) || error}`);
      return ['unknown', []];
    }))
  );

  const stats = {};
  const groups = [];
  for (const [name, songs] of settled) {
    stats[name] = songs.length;
    groups.push(songs);
  }

  const merged = mergeSongs(groups);
  const ranked = kw ? rankSongs(merged, kw) : merged;
  logger.info(
    `search "${kw}" -> ${ranked.length} songs ` +
      `(${Object.entries(stats).map(([k, v]) => `${k}:${v}`).join(', ')}) ` +
      `in ${Date.now() - startedAt}ms`
  );

  return { songs: ranked.slice(0, size), stats };
}

module.exports = {
  searchSongs,
  searchKuwo,
  searchAllSources,
  parseSearchPayload,
  parseKuwoPayload,
  splitJsObjects,
  parseJsObject,
  scoreSong,
  rankSongs,
  mergeSongs,
  dedupeKey,
  normalizeLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SEARCH_TIMEOUT_MS,
  SEARCH_SOURCES,
};
