// 搜索相关的纯函数：解析、排序、合并、去重。
//
// 单独一个文件是刻意的：本仓库的单元测试在 CI 里跑在「零依赖」环境
// （不执行 npm install），所以被测试的模块不能 require axios 之类的
// 第三方包。src/search.js 负责网络请求，这里只做数据变换。

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

// 搜索源：网易云（有版权区）+ 酷我（补网易搜不到的版权歌）。
// 顺序即合并去重时的优先级：同曲优先保留靠前的源。
const SEARCH_SOURCES = ['netease', 'kuwo'];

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
 * @param {any} payload 接口原始 JSON
 * @returns {Array<object>}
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
 * 单曲相关度打分。网易/酷我共用同一套排序口径，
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
 * 另外加一条「同歌名艺人频次」判据：搜「稻香」时网易第一条是艺人
 * 「Lie」的搬运版（歌名完全匹配、热度满分，纯分数打不过），而酷我那边
 * 周杰伦占了多条 —— 同一歌名下反复出现的艺人更可能是正主，给这些人
 * 加分就能把原版顶上来。频次全为 1 时（如「孤勇者」各家都只有一条）
 * 该判据不产生影响，顺序保持原样。
 *
 * 跨源排序只比分数、不比来源，来源只用于稳定次序（靠前的源先入列）。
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

  // 统计「归一化歌名 -> 艺人名 -> 出现次数」
  const nameArtistCount = new Map();
  const titleKey = (name) =>
    String(name || '')
      .toLowerCase()
      .replace(/[\s\-_/、,，.。!！?？'"“”‘’()（）[\]【】《》〈〉]/g, '');
  const firstArtist = (artists) =>
    String(artists || '')
      .split(/[、,，&/]/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)[0] || '';

  for (const song of songs) {
    const title = titleKey(song.name);
    const artist = firstArtist(song.artists);
    if (!title || !artist) {
      continue;
    }
    if (!nameArtistCount.has(title)) {
      nameArtistCount.set(title, new Map());
    }
    const bucket = nameArtistCount.get(title);
    bucket.set(artist, (bucket.get(artist) || 0) + 1);
  }

  const popularityBonus = (song) => {
    const title = titleKey(song.name);
    const artist = firstArtist(song.artists);
    const bucket = nameArtistCount.get(title);
    if (!bucket || !artist) {
      return 0;
    }
    const count = bucket.get(artist) || 0;
    // 一条不加分；出现 2 条 +8，3 条 +16，封顶 +24
    return Math.min(Math.max(count - 1, 0), 3) * 8;
  };

  return songs
    .map((song, index) => ({
      song,
      score: scoreSong(song, kw) + popularityBonus(song),
      index,
    }))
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

module.exports = {
  normalizeLimit,
  parseSearchPayload,
  decodeKuwoValue,
  splitJsObjects,
  parseJsObject,
  parseKuwoPayload,
  scoreSong,
  rankSongs,
  dedupeKey,
  mergeSongs,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SEARCH_SOURCES,
  KUWO_COVER_BASE,
};
