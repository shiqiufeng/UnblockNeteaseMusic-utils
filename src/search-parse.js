// 纯函数：搜索结果映射 / 排序 / limit 归一化。
//
// **零 require** —— CI 的单元测试跑在没执行 npm install 的环境里，
// 这个文件的任何依赖都会让整组测试挂掉（Cannot find module）。
// HTTP 请求都在 src/search.js，那里才有 axios。

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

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

module.exports = {
  normalizeLimit,
  parseSearchPayload,
  rankSongs,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
