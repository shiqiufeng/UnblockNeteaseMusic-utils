const axios = require('axios');
const logger = require('./logger');

const SEARCH_TIMEOUT_MS = 6000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

// 唯一的搜索源：网易云。
const SEARCH_SOURCES = ['netease'];

// 网易云的 web 接口不校验登录，但缺 Referer/Cookie 时会返回空 result，必须带上。
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'https://music.163.com/',
  Cookie: 'appver=2.0.2; os=pc',
};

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
 * @returns {Array<{id:string,name:string,artists:string,album:string,cover:string,duration:number,pop:number}>}
 */
function parseSearchPayload(payload) {
  const songs = (payload && payload.result && payload.result.songs) || [];
  return songs
    .map((song) => ({
      id: String(song.id || ''),
      name: song.name || '',
      artists: pickArtists(song),
      album: pickAlbum(song),
      cover: pickCover(song),
      duration: Number(song.dt || song.duration || 0),
      pop: Number(song.pop || song.popularity || 0),
    }))
    .filter((song) => song.id && song.name);
}

/**
 * 按「歌名匹配度 + 艺人匹配 + 热度」重排搜索结果。
 *
 * 网易云云搜索把翻唱/搬运的权重拉得很高（搜「晴天」前 30 条没有原版），
 * 纯靠接口顺序时用户很难点到正版。这里做一次轻量重排：
 * 关键词里的每个词若出现在艺人名里，说明用户点名了歌手，优先；
 * 歌名完全相等/前缀匹配的优先；最后用热度兜底。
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
  const tokens = kw.split(/\s+/).filter(Boolean);

  return songs
    .map((song, index) => {
      const name = String(song.name || '').toLowerCase();
      const artists = String(song.artists || '').toLowerCase();
      let score = 0;

      if (name === kw) {
        score += 100;
      } else if (name.startsWith(kw)) {
        score += 50;
      } else if (name.includes(kw)) {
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

      score += Math.min(song.pop || 0, 100) / 20;
      return { song, score, index };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.song);
}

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
