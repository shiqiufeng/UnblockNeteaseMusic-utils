const axios = require('axios');
const logger = require('./logger');
const {
  normalizeLimit,
  parseSearchPayload,
  parseKuwoPayload,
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

// 酷我老接口（search.kuwo.cn/r.s）不校验 cookie/token，但必须带 UA，
// 且必须带 vipver=1&show_copyright_off=1，否则首条会是 KTV 伴奏版。
const KUWO_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'http://www.kuwo.cn/',
};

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
  const fetchSize = Math.min(Math.max(size * 3, size), 30);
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
 * 两个 host（http / https）**并发**发起，谁先返回有效结果就用谁：
 * 实测 http 在国内 200ms、但 Vercel 美东节点会直接超时 6s；串行就会
 * 白白等一轮。并发竞速下最坏延迟仍是一个超时预算，好情况取最快那个。
 *
 * @param {string} keyword
 * @param {unknown} [limit]
 * @param {{diagnostics?: Array<object>}} [options] 传入数组则记录每次尝试的结果
 * @returns {Promise<Array<object>>}
 */
async function searchKuwo(keyword, limit, options = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return [];
  }
  const size = normalizeLimit(limit);
  const fetchSize = Math.min(Math.max(size * 2, size), 30);
  const query = encodeURIComponent(kw);
  const path =
    `/r.s?all=${query}&ft=music&itemset=web_2013&client=kt&pn=0&rn=${fetchSize}` +
    '&rformat=json&encoding=utf8&vipver=1&show_copyright_off=1';
  const diagnostics = Array.isArray(options.diagnostics) ? options.diagnostics : null;

  const attempt = async (host) => {
    const startedAt = Date.now();
    try {
      const response = await axios.get(host + path, {
        headers: KUWO_HEADERS,
        timeout: SEARCH_TIMEOUT_MS,
        responseType: 'text',
        transformResponse: [(data) => data],
      });
      const body = String(response.data || '');
      const songs = parseKuwoPayload(body);
      if (diagnostics) {
        diagnostics.push({
          host,
          status: response.status,
          elapsed: Date.now() - startedAt,
          bodyLength: body.length,
          parsed: songs.length,
          bodyHead: body.slice(0, 160),
        });
      }
      return songs;
    } catch (error) {
      const message = (error && error.message) || String(error);
      logger.error(`kuwo search failed (${host}): ${message}`);
      if (diagnostics) {
        diagnostics.push({
          host,
          status: (error && error.response && error.response.status) || null,
          elapsed: Date.now() - startedAt,
          error: message,
          code: (error && error.code) || null,
        });
      }
      return [];
    }
  };

  // 谁先拿到有效结果就用谁；两个都失败/为空则返回空数组。
  const hosts = ['https://search.kuwo.cn', 'http://search.kuwo.cn'];
  const songs = await new Promise((resolve) => {
    let pendingCount = hosts.length;
    let settled = false;
    for (const host of hosts) {
      attempt(host).then((list) => {
        pendingCount -= 1;
        if (settled) {
          return;
        }
        if (list.length > 0) {
          settled = true;
          resolve(list);
        } else if (pendingCount === 0) {
          settled = true;
          resolve([]);
        }
      });
    }
  });

  return songs.length > 0 ? rankSongs(songs, kw).slice(0, size) : [];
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
  const diagnostics = [];
  const jobs = [];
  if (wanted.includes('netease')) {
    jobs.push(searchSongs(kw, size).then((songs) => ['netease', songs]));
  }
  if (wanted.includes('kuwo')) {
    jobs.push(searchKuwo(kw, size, { diagnostics }).then((songs) => ['kuwo', songs]));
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
  searchKuwo,
  searchAllSources,
  SEARCH_TIMEOUT_MS,
  SEARCH_SOURCES,
};
