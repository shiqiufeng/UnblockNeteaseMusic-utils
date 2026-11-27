// 纯函数：歌名/歌手归一化、候选打分、最佳匹配挑选。
//
// **零 require** —— CI 的单元测试跑在没执行 npm install 的环境里，
// 这个文件的任何依赖都会让整组测试挂掉（Cannot find module）。
// HTTP 与 provider 调用都在 src/resolve.js，那里才有 axios。

/** 去掉空白与中英文标点，用于宽松比较（「《晴天》」== 「晴天」）。 */
function normalizeText(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(
      /[\s\-_/、,，.。!！?？'"“”‘’()（）[\]【】《》〈〉·:：;；|+&～~@#$%^*=\\]+/g,
      ''
    );
}

/**
 * 艺人名的归一化：只去空白 + 小写，**不去标点**。
 *
 * 不能用 normalizeText：那个会把标点全删掉，于是「周杰伦.」「周杰伦♚」
 * 这类搬运号归一化后与本尊完全相同，冒充判据就失效了。
 * 保留标点后它们是不同的字符串，能正确降权。
 */
function normalizeArtist(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '');
}

/**
 * 剥掉版本后缀，只留下主歌名。
 *
 * 「晴天 (Live)」「晴天（钢琴版）」「晴天 - 现场」都归到「晴天」，
 * 否则同一首歌的不同版本会被当成完全不同的歌，匹配与频次统计都会失准。
 */
function stripVersionSuffix(raw) {
  let name = String(raw || '').trim();
  for (let i = 0; i < 3; i += 1) {
    const before = name;
    name = name
      .replace(/[（(【\[][^）)】\]]*[）)】\]]\s*$/g, '')
      .replace(/\s*[-–—]\s*[^-–—]+$/g, '')
      .trim();
    if (name === before) break;
  }
  return name || String(raw || '').trim();
}

/** 把歌手字段拆成数组（「周杰伦、林俊杰」/「A & B」/「A/B」都拆）。 */
function splitArtists(raw) {
  return String(raw || '')
    .split(/[、,，&/]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 低于这个分数就认为「没找到这首歌」，宁可不返回也不能播错歌。 */
const ACCEPT_THRESHOLD = 60;

// 衍生版本：用户自己搜这些词时不降权
const DERIVATIVES = [
  ['铃声', 50],
  ['伴奏', 40],
  ['ktv', 35],
  ['纯音乐', 35],
  ['instrumental', 35],
  ['dj', 40],
  ['remix', 30],
  ['0.8x', 30],
  ['1.2x', 30],
  ['慢摇', 30],
  ['翻唱', 25],
  ['cover', 25],
];

/**
 * 给一条候选打分，用于在搜索结果里挑出「就是这首歌」。
 *
 * 判据全部来自实测踩过的坑：
 * - 歌名精确 > 剥后缀后精确 > 前缀 > 包含，权重依次递减
 * - 歌手按「拆项后精确相等」算，不能用 includes ——
 *   否则「周杰伦.」这类搬运号会被当成周杰伦本尊
 * - 时长差 5s 内加高分：这是区分「原版 / Live / 翻唱」最硬的信号
 * - 衍生版本（伴奏 / 铃声 / DJ / 变速）在用户没主动要时扣分
 *
 * @returns {number} 分数；-1 表示歌名完全不像，直接判死
 */
function scoreCandidate(candidate, wanted) {
  const wantName = normalizeText(wanted.name);
  const wantStripped = normalizeText(stripVersionSuffix(wanted.name));
  const candName = normalizeText(candidate.name);
  const candStripped = normalizeText(stripVersionSuffix(candidate.name));

  let score = 0;

  // 歌名匹配
  if (wantName && candName === wantName) {
    score += 100;
  } else if (wantStripped && candStripped === wantStripped) {
    score += 70;
  } else if (wantName && candName.startsWith(wantName)) {
    score += 45;
  } else if (wantName && candName.includes(wantName)) {
    score += 25;
  } else {
    // 歌名完全不像，直接判死，避免 select 式的「随便给一条」
    return -1;
  }

  // 歌手匹配。
  // wanted.artists 既可能是 ['周杰伦'] 也可能是 [{name:'周杰伦'}]，
  // 统一取 name —— 直接 map(normalizeText) 会把对象变成 "[object Object]"，
  // 歌手判据就完全失效了（这个 bug 真踩过）。
  const wantArtists = (wanted.artists || [])
    .map((item) => normalizeArtist(typeof item === 'string' ? item : item && item.name))
    .filter(Boolean);
  const candArtists = splitArtists(candidate.artist).map(normalizeArtist).filter(Boolean);

  let artistHit = 0;
  for (const artist of wantArtists) {
    if (candArtists.includes(artist)) {
      artistHit += 1;
    } else if (candArtists.some((item) => item.includes(artist))) {
      artistHit += 0.5;
    }
  }
  if (wantArtists.length > 0) {
    if (artistHit >= wantArtists.length) {
      score += 60; // 全部歌手都在
    } else if (artistHit > 0) {
      score += 30 * artistHit;
    } else {
      score -= 20; // 歌手完全不符，多半是他人翻唱
    }
  }

  // 时长匹配：第三方源最可靠的判据
  const wantDuration = Number(wanted.duration || 0);
  const candDuration = Number(candidate.duration || 0);
  if (wantDuration > 0 && candDuration > 0) {
    const diff = Math.abs(wantDuration - candDuration);
    if (diff <= 2000) {
      score += 45;
    } else if (diff <= 5000) {
      score += 25;
    } else if (diff > 60000) {
      score -= 25; // 差一分钟以上，基本不是同一首
    }
  }

  // 衍生版本降权
  const keyword = normalizeText(wanted.keyword || '');
  for (const [word, penalty] of DERIVATIVES) {
    if (candName.includes(word) && !keyword.includes(word)) {
      score -= penalty;
    }
  }

  return score;
}

/**
 * 从候选里挑出最佳匹配。
 *
 * 不能用 SDK 自带的 select()：它在没匹配上时直接 `return list[0]`，
 * 于是搜一个不存在的歌名也会播出一首完全无关的音频。这里改成
 * 自己打分 + 阈值，找不到就返回 null。
 *
 * @returns {{rid: string, name: string, artist: string, duration: number, score: number} | null}
 */
function pickBestTrack(candidates, wanted) {
  let best = null;
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, wanted);
    if (!best || score > best.score) {
      best = { ...candidate, score };
    }
  }
  if (!best || best.score < ACCEPT_THRESHOLD) {
    return null;
  }
  return best;
}

/**
 * 构造匹配用的「目标曲目」描述。
 *
 * keyword 决定搜索词：「歌手 歌名」的命中率明显高于只给歌名
 * （只给歌名时前几条常是翻唱，靠时长兜底也容易挑错）。
 */
function buildTrackInfo(options = {}) {
  const name = String(options.name || '').trim();
  const rawArtists = Array.isArray(options.artists)
    ? options.artists
    : splitArtists(options.artists);
  const artistList = rawArtists
    .map((item) => {
      if (!item) return null;
      if (typeof item === 'string') return { id: null, name: item.trim() };
      return { id: item.id || null, name: String(item.name || '').trim() };
    })
    .filter((item) => item && item.name);

  const firstArtist = artistList[0] ? artistList[0].name : '';
  const duration = Number(options.duration || 0);

  let keyword = String(options.keyword || '').trim();
  if (!keyword) {
    keyword = [firstArtist, name].filter(Boolean).join(' ');
  }

  return { keyword, name, artists: artistList, duration: duration > 0 ? duration : 0 };
}

module.exports = {
  normalizeText,
  normalizeArtist,
  stripVersionSuffix,
  splitArtists,
  scoreCandidate,
  pickBestTrack,
  buildTrackInfo,
  ACCEPT_THRESHOLD,
  DERIVATIVES,
};
