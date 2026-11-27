// 搜索相关的纯函数：解析、排序、合并、去重。
//
// 单独一个文件是刻意的：本仓库的单元测试在 CI 里跑在「零依赖」环境
// （不执行 npm install），所以被测试的模块不能 require axios 之类的
// 第三方包。src/search.js 负责网络请求，这里只做数据变换。

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

// 搜索源：网易云 + QQ 音乐。
//
// 为什么需要两个源：网易对一部分歌手（周杰伦等）没有版权，这些歌在网易
// 的检索结果里被降权甚至不返回，但 QQ 音乐曲库是全的。搜索只查网易就会出现
// 「音源模块明明能放，但搜不到」。顺序即合并去重时的优先级。
const SEARCH_SOURCES = ['netease', 'qq'];

// 各源给前端看的标签
const SOURCE_LABELS = {
  netease: '网易',
  qq: 'QQ',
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

/**
 * 归一化搜索源列表，过滤掉不认识的名字。
 * @param {unknown} raw 'qq' / 'netease,qq' / ['qq']
 * @returns {string[]} 空数组表示用默认全部
 */
function normalizeSources(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(',');
  return list
    .map((item) => String(item || '').trim().toLowerCase())
    .filter((item) => SEARCH_SOURCES.includes(item));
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

/**
 * 把 QQ 音乐 client_search_cp 的响应转成与网易一致的歌曲结构。
 *
 * QQ 的 id 体系是 songmid（字符串，如 `0039MnYb0qxYhV`），不是数字；
 * 前端据 source 决定走 /resolve（QQ 直链）而不是 /match（网易 ID）。
 *
 * 注意：`songmid` 用来定位歌曲，`strMediaMid`/`media_mid` 用来拼文件名，
 * 两者不一定相同（例如晴天 songmid=0039MnYb0qxYhV，media_mid=003Qui1q2u1Zho），
 * 拼错文件名 vkey 接口会返回空 purl。
 *
 * QQ 没有 pop 字段，用「搜索返回顺序」当热度：QQ 的搜索结果是按相关度
 * 排的，第 1 条最可能是正版。不能拿「是否付费」来打分 —— 正版原曲基本
 * 都是付费曲，那样会把翻唱顶到原版前面。
 *
 * @param {any} payload 接口原始 JSON
 * @returns {Array<object>}
 */
function parseQQSearchPayload(payload) {
  const list =
    (payload && payload.data && payload.data.song && payload.data.song.list) || [];
  return list
    .map((song, index) => {
      const mid = String(song.songmid || song.mid || '');
      const mediaMid = String(song.strMediaMid || song.media_mid || mid);
      const albumMid = String(song.albummid || '');
      const seconds = Number(song.interval || 0);
      return {
        id: '',
        source: 'qq',
        sourceId: mid,
        mediaId: mediaMid,
        name: String(song.songname || song.name || ''),
        artists: (song.singer || [])
          .map((singer) => singer && singer.name)
          .filter(Boolean)
          .join('、'),
        album: String(song.albumname || ''),
        // QQ 的封面按 albummid 拼，取 300x300
        cover: albumMid
          ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`
          : '',
        // QQ interval 是秒，统一成毫秒
        duration: seconds > 0 ? seconds * 1000 : 0,
        // 用搜索位次代替热度：第 1 条 100 分，逐步衰减，最低 40
        pop: Math.max(100 - index * 4, 40),
      };
    })
    .filter((song) => song.sourceId && song.name);
}

/**
 * 单曲相关度打分。网易/QQ 共用同一套排序口径，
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

  // 曲库里同一首歌会挂伴奏 / KTV / 铃声 / DJ 版 / 变速版等衍生条目，
  // 用户要的是原版，除非关键词本身就带了这类词（那就说明用户要的就是它）。
  //
  // QQ 的 DJ 版特别多（晴天一首就有 7 个 DJ 版 + 改编版），且它们在搜索里
  // 位次靠前、pop 分不低，所以这类要压得比伴奏更重。
  const DERIVATIVES = [
    ['铃声', 45],
    ['伴奏', 35],
    ['ktv', 30],
    ['纯音乐', 30],
    ['instrumental', 30],
    ['片段', 25],
    ['dj', 55],
    ['remix', 50],
    ['0.8x', 45],
    ['0.9x', 45],
    ['1.2x', 45],
    ['慢摇', 45],
    ['改编', 40],
    ['翻唱', 25],
    ['cover', 25],
    ['钢琴版', 18],
    ['吉他版', 18],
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
 * 另外加一条「同歌名艺人频次」判据：搜「稻香」时网易第一条是艺名不同的
 * 搬运版（歌名完全匹配、热度满分，纯分数打不过），而 QQ 那边周杰伦占多条
 * —— 同一歌名下反复出现的艺人更可能是正主，给这些人加分就能把原版顶上来。
 * 频次全为 1 时该判据不产生影响，顺序保持原样。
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
  //
  // 归一化必须先剥掉版本后缀：「稻香 (Live)」「稻香 (Demo)」「稻香 (童声版)」
  // 都属于同一首歌，只有归到一组，才看得出哪个艺人在这个歌名下反复出现。
  // 否则每个艺人各占 1 条，频次判据完全失效。
  const nameArtistCount = new Map();
  const titleKey = (name) =>
    String(name || '')
      .toLowerCase()
      // 去掉 (Live) / （伴奏） / [原唱: xxx] 这类括号补充
      .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
      // 去掉 "- xxx版" / "— 高桥优" 这类破折号后缀
      .replace(/\s*[-—–]+\s*[^-—–]*$/, '')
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
 * 同一首歌在网易和 QQ 都出现时只保留一条，优先保留网易（有 ID 就能走
 * unm 的全平台音源），并把另一条挂到 altSources 里。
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
        // 主条目播不了时，把另一源的 id 一并带上，前端可回退
        if (!existing.altId) {
          existing.altId = song.sourceId;
          existing.altMediaId = song.mediaId || null;
        }
      }
    }
  }

  return order.map((key) => map.get(key));
}

module.exports = {
  normalizeLimit,
  normalizeSources,
  parseSearchPayload,
  parseQQSearchPayload,
  scoreSong,
  rankSongs,
  dedupeKey,
  mergeSongs,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SEARCH_SOURCES,
  SOURCE_LABELS,
};
