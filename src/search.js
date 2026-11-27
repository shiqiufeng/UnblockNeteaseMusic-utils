const axios = require('axios');
const logger = require('./logger');
const {
  normalizeLimit,
  normalizeSources,
  parseSearchPayload,
  parseQQSearchPayload,
  rankSongs,
  mergeSongs,
  SEARCH_SOURCES,
} = require('./search-parse');

const SEARCH_TIMEOUT_MS = 6000;

// 网易云的 web 接口不校验登录，但缺 Referer/Cookie 时会返回空 result，必须带上。
const NETEASE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://music.163.com/',
  Cookie: 'appver=2.0.2; os=pc',
};

// QQ 音乐的 client_search_cp 搜索接口不校验登录（实测无 cookie 可返回周杰伦全量），
// 但必须带 referer 到 y.qq.com，否则会被拒。
const QQ_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://y.qq.com/',
  Origin: 'https://y.qq.com',
};

async function requestNeteaseSearch(url) {
  const response = await axios.get(url, { headers: NETEASE_HEADERS, timeout: SEARCH_TIMEOUT_MS });
  return parseSearchPayload(response.data);
}

/**
 * 按歌名/歌手搜索网易云曲库。
 *
 * 优先 cloudsearch（字段全、带专辑封面），失败或为空时降级到
 * search/get/web（老接口，字段少但更宽松）。两条都失败返回空数组。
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
  // 候选池要比 limit 大：单源内先重排一次，再由 searchAllSources 跨源统一
  // 排序截断。这里不做 slice，否则频次判据看不到完整候选。
  const fetchSize = Math.min(Math.max(size * 3, size), 30);
  const query = encodeURIComponent(kw);

  try {
    const songs = await requestNeteaseSearch(
      `https://music.163.com/api/cloudsearch/pc?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    if (songs.length > 0) {
      return rankSongs(songs, kw);
    }
  } catch (error) {
    logger.error(`cloudsearch failed: ${(error && error.message) || error}`);
  }

  try {
    const songs = await requestNeteaseSearch(
      `https://music.163.com/api/search/get/web?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    return rankSongs(songs, kw);
  } catch (error) {
    logger.error(`search/get/web failed: ${(error && error.message) || error}`);
    return [];
  }
}

/**
 * 按歌名/歌手搜索 QQ 音乐曲库。
 *
 * 用途：网易没版权的歌（周杰伦等）在网易库里检索不到，QQ 音乐曲库是全的。
 * 这一路负责把那些歌「搜出来」；播放时由 src/resolve.js 用 songmid 换直链。
 *
 * 用的是 client_search_cp（老搜索接口）：新版 musicu.fcg 的
 * DoSearchForQQMusicDesktop 在无登录态下返回 code 2001 + 空列表，
 * 而老接口不需要 cookie 就能搜到全量。
 *
 * @param {string} keyword
 * @param {unknown} [limit]
 * @param {{diagnostics?: Array<object>}} [options] 传入数组则记录本次尝试的结果
 * @returns {Promise<Array<object>>}
 */
async function searchQQ(keyword, limit, options = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return [];
  }
  const size = normalizeLimit(limit);
  // 候选池要比 limit 大得多：QQ 是按相关度返回的，原版往往混在中间，而且
  // 「晴天」这类歌会挂 7 个 DJ 版，候选太少的话降权后列表里还是全剩衍生版
  // （实测只有 30 条候选时，前 5 条里有 3 条是 DJ/改编）。这里取 60 条。
  const fetchSize = Math.min(Math.max(size * 8, 40), 60);
  const diagnostics = Array.isArray(options.diagnostics) ? options.diagnostics : null;
  const url =
    'https://c.y.qq.com/soso/fcgi-bin/client_search_cp' +
    `?p=1&n=${fetchSize}&w=${encodeURIComponent(kw)}&format=json`;

  const startedAt = Date.now();
  try {
    const response = await axios.get(url, {
      headers: QQ_HEADERS,
      timeout: SEARCH_TIMEOUT_MS,
    });
    const songs = parseQQSearchPayload(response.data);
    if (diagnostics) {
      diagnostics.push({
        source: 'qq',
        host: 'https://c.y.qq.com',
        status: response.status,
        elapsed: Date.now() - startedAt,
        parsed: songs.length,
      });
    }
    // 不在这里截断：交给 searchAllSources 合并所有源之后再统一排序截断，
    // 否则频次判据看不到完整候选。
    return songs;
  } catch (error) {
    const message = (error && error.message) || String(error);
    logger.error(`qq search failed: ${message}`);
    if (diagnostics) {
      diagnostics.push({
        source: 'qq',
        host: 'https://c.y.qq.com',
        status: (error && error.response && error.response.status) || null,
        elapsed: Date.now() - startedAt,
        error: message,
        code: (error && error.code) || null,
      });
    }
    return [];
  }
}

/**
 * 多源搜索：并发请求网易 + QQ，合并去重后统一排序。
 *
 * @param {string} keyword
 * @param {unknown} [limit]
 * @param {{sources?: string|string[]}} [options] 只查指定源，默认全部
 * @returns {Promise<{songs: Array<object>, stats: Record<string, number>, diagnostics: Array<object>}>}
 */
async function searchAllSources(keyword, limit, options = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return { songs: [], stats: {}, diagnostics: [] };
  }
  const size = normalizeLimit(limit);
  const wanted = normalizeSources(options.sources);
  const active = wanted.length > 0 ? wanted : SEARCH_SOURCES;

  const startedAt = Date.now();
  const diagnostics = [];
  const jobs = [];
  if (active.includes('netease')) {
    jobs.push(searchSongs(kw, size).then((songs) => ['netease', songs]));
  }
  if (active.includes('qq')) {
    jobs.push(searchQQ(kw, size, { diagnostics }).then((songs) => ['qq', songs]));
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

  return { songs: ranked.slice(0, size), stats, diagnostics };
}

module.exports = {
  searchSongs,
  searchQQ,
  searchAllSources,
  SEARCH_TIMEOUT_MS,
  SEARCH_SOURCES,
};
