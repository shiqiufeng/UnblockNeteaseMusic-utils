const axios = require('axios');
const logger = require('./logger');

const SEARCH_TIMEOUT_MS = 6000;

// 唯一的搜索源：网易云。
const SEARCH_SOURCES = ['netease'];

// 网易云的 web 接口不校验登录，但缺 Referer/Cookie 时会返回空 result，必须带上。
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://music.163.com/',
  Cookie: 'appver=2.0.2; os=pc',
};

const {
  normalizeLimit,
  parseSearchPayload,
  rankSongs,
  DEFAULT_LIMIT,
  MAX_LIMIT,
} = require('./search-parse');

async function requestSearch(url) {
  const response = await axios.get(url, { headers: HEADERS, timeout: SEARCH_TIMEOUT_MS });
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
    const songs = await requestSearch(
      `https://music.163.com/api/cloudsearch/pc?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    if (songs.length > 0) {
      return rankSongs(songs, kw).slice(0, size);
    }
  } catch (error) {
    logger.error(`cloudsearch failed: ${(error && error.message) || error}`);
  }

  try {
    const songs = await requestSearch(
      `https://music.163.com/api/search/get/web?s=${query}&type=1&limit=${fetchSize}&offset=0`
    );
    return rankSongs(songs, kw).slice(0, size);
  } catch (error) {
    logger.error(`search/get/web failed: ${(error && error.message) || error}`);
    return [];
  }
}

module.exports = {
  searchSongs,
  parseSearchPayload,
  rankSongs,
  normalizeLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SEARCH_TIMEOUT_MS,
  SEARCH_SOURCES,
};
