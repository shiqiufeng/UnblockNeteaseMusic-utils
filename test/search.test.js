// Hermetic unit tests for src/search-parse.js
//
// Run with: npm run test:unit
//
// Only the pure helpers are covered (payload mapping / ranking / merge / limit
// clamping). They live in a dependency-free module (src/search-parse.js) so the
// suite runs in CI without `npm install`; src/search.js owns the HTTP calls and
// is exercised by hand.

const { test } = require('node:test')
const assert = require('node:assert')

const {
  parseSearchPayload,
  parseQQSearchPayload,
  normalizeSources,
  scoreSong,
  rankSongs,
  mergeSongs,
  dedupeKey,
  normalizeLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SEARCH_SOURCES,
} = require('../src/search-parse')

// A trimmed copy of a real cloudsearch/pc response.
const cloudsearchPayload = {
  result: {
    songs: [
      {
        id: 2668397359,
        name: '晴天 (原唱 周杰伦)',
        ar: [{ name: 'RyaVocal' }],
        al: { name: '晴天', picUrl: 'http://p4.music.126.net/cover-a.jpg' },
        dt: 270738,
        pop: 100,
      },
      {
        id: 186016,
        name: '晴天',
        ar: [{ name: '周杰伦' }],
        al: { name: '叶惠美', picUrl: 'http://p3.music.126.net/cover-b.jpg' },
        dt: 269000,
        pop: 100,
      },
      { name: 'no id, dropped' },
    ],
  },
}

// Old search/get/web shape: artists / album / duration instead of ar / al / dt.
const legacyPayload = {
  result: {
    songs: [
      {
        id: 1901371647,
        name: '孤勇者',
        artists: [{ name: '陈奕迅' }],
        album: { name: '孤勇者' },
        duration: 249000,
        popularity: 100,
      },
    ],
  },
}

// 真实 client_search_cp 响应的裁剪版（晴天 0039MnYb0qxYhV）。
const qqPayload = {
  code: 0,
  data: {
    song: {
      list: [
        {
          songmid: '0039MnYb0qxYhV',
          media_mid: '003Qui1q2u1Zho',
          strMediaMid: '003Qui1q2u1Zho',
          songname: '晴天',
          singer: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }],
          albumname: '叶惠美',
          albummid: '000MkMni19ClKG',
          interval: 269,
          pay: { payplay: 1 },
        },
        {
          songmid: '004Fs2FP1EvZYc',
          songname: '晴天 (Live)',
          singer: [{ name: '周杰伦' }],
          albumname: '周杰伦地表最强世界巡回演唱会',
          albummid: '',
          interval: 249,
          pay: { payplay: 0 },
        },
        { songname: 'no mid, dropped' },
      ],
    },
  },
}

test('parseSearchPayload maps the cloudsearch shape', () => {
  const songs = parseSearchPayload(cloudsearchPayload)

  assert.strictEqual(songs.length, 2, 'the entry without an id is dropped')
  assert.deepStrictEqual(songs[0], {
    id: '2668397359',
    source: 'netease',
    sourceId: '2668397359',
    name: '晴天 (原唱 周杰伦)',
    artists: 'RyaVocal',
    album: '晴天',
    cover: 'http://p4.music.126.net/cover-a.jpg',
    duration: 270738,
    pop: 100,
  })
  assert.strictEqual(typeof songs[0].id, 'string', 'ids are strings for the query string')
})

test('parseSearchPayload maps the legacy search/get/web shape', () => {
  const [song] = parseSearchPayload(legacyPayload)

  assert.strictEqual(song.id, '1901371647')
  assert.strictEqual(song.artists, '陈奕迅')
  assert.strictEqual(song.album, '孤勇者')
  assert.strictEqual(song.cover, '', 'legacy payload has no cover')
  assert.strictEqual(song.duration, 249000)
  assert.strictEqual(song.pop, 100)
})

test('parseSearchPayload tolerates junk input', () => {
  assert.deepStrictEqual(parseSearchPayload(null), [])
  assert.deepStrictEqual(parseSearchPayload({}), [])
  assert.deepStrictEqual(parseSearchPayload({ result: null }), [])
})

// ---------------------------------------------------------------------------
// QQ 音乐（第二个搜索源）：网易没有版权的歌从这里补
// ---------------------------------------------------------------------------

test('parseQQSearchPayload maps a qq row to the shared song shape', () => {
  const songs = parseQQSearchPayload(qqPayload)

  assert.strictEqual(songs.length, 2, 'the entry without a songmid is dropped')
  assert.deepStrictEqual(songs[0], {
    id: '',
    source: 'qq',
    sourceId: '0039MnYb0qxYhV',
    mediaId: '003Qui1q2u1Zho',
    name: '晴天',
    artists: '周杰伦',
    album: '叶惠美',
    cover: 'https://y.gtimg.cn/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg',
    duration: 269000, // 秒 -> 毫秒
    pop: 100, // 搜索位次第 1 条 -> 100 分（QQ 没有 pop 字段）
  })
})

test('parseQQSearchPayload uses search position as popularity', () => {
  const songs = parseQQSearchPayload(qqPayload)

  // QQ 按相关度返回，第 1 条最可能是正版。不能按「是否付费」打分：
  // 正版原曲基本都是付费曲，那样会把翻唱顶到原版前面。
  assert.ok(songs[0].pop > songs[1].pop, 'earlier rows score higher')
  assert.strictEqual(songs[1].pop, 96, 'each position decays by 4, floor 40')
})

test('parseQQSearchPayload keeps mediaId separate from songmid', () => {
  const [song] = parseQQSearchPayload(qqPayload)

  // 拼 vkey 文件名要用 media_mid，和 songmid 不同（拼错会拿到空 purl）
  assert.notStrictEqual(song.mediaId, song.sourceId)
  assert.strictEqual(song.mediaId, '003Qui1q2u1Zho')
})

test('parseQQSearchPayload falls back to songmid when media_mid is missing', () => {
  const songs = parseQQSearchPayload(qqPayload)
  assert.strictEqual(songs[1].mediaId, '004Fs2FP1EvZYc')
  assert.strictEqual(songs[1].cover, '', 'no albummid means no cover')
})

test('parseQQSearchPayload tolerates junk input', () => {
  assert.deepStrictEqual(parseQQSearchPayload(null), [])
  assert.deepStrictEqual(parseQQSearchPayload({}), [])
  assert.deepStrictEqual(parseQQSearchPayload({ data: { song: null } }), [])
})

// ---------------------------------------------------------------------------
// 排序 / 合并 / limit
// ---------------------------------------------------------------------------

test('rankSongs lifts an exact name match above earlier covers', () => {
  const songs = parseSearchPayload(cloudsearchPayload)
  const ranked = rankSongs(songs, '晴天')

  assert.strictEqual(ranked[0].id, '186016', 'the exact "晴天" wins over "晴天 (原唱 周杰伦)"')
})

test('rankSongs rewards an artist token typed by the user', () => {
  const songs = [
    { id: '1', name: '晴天 (女声版)', artists: 'GYBeat', pop: 100 },
    { id: '2', name: '晴天', artists: '周杰伦', pop: 60 },
  ]
  const ranked = rankSongs(songs, '周杰伦 晴天')

  assert.strictEqual(ranked[0].id, '2', 'the artist token decides the order')
})

test('rankSongs keeps the original order when scores tie', () => {
  const songs = [
    { id: 'a', name: '歌名', artists: 'X', pop: 0 },
    { id: 'b', name: '歌名', artists: 'X', pop: 0 },
  ]
  assert.deepStrictEqual(rankSongs(songs, '无关关键词').map((s) => s.id), ['a', 'b'])
})

test('rankSongs returns the input untouched for an empty keyword', () => {
  const songs = [{ id: 'a', name: 'x' }]
  assert.strictEqual(rankSongs(songs, ''), songs)
})

test('rankSongs mixes sources on one scale and honours an artist token', () => {
  const songs = [
    { id: 'n1', source: 'netease', name: '晴天 (女声版)', artists: 'GYBeat', pop: 100 },
    { id: '', source: 'qq', sourceId: 'q1', name: '晴天', artists: '周杰伦', pop: 100 },
  ]

  const ranked = rankSongs(songs, '周杰伦 晴天')
  assert.strictEqual(ranked[0].sourceId, 'q1', 'the qq original outranks the netease cover')
})

test('rankSongs lifts the artist that owns most rows of the same title', () => {
  // 真实案例：搜「稻香」，网易第一条是艺人「Lie」的搬运版（歌名精确匹配 +
  // 热度满分），QQ 那边周杰伦占了好几条。频次判据要把周杰伦顶上来。
  const songs = [
    { id: 'n1', source: 'netease', name: '稻香', artists: 'Lie', pop: 100 },
    { sourceId: 'q1', source: 'qq', name: '稻香', artists: '周杰伦', pop: 100 },
    { sourceId: 'q2', source: 'qq', name: '稻香', artists: '周杰伦、林俊杰', pop: 80 },
    { sourceId: 'q3', source: 'qq', name: '稻香', artists: '周杰伦、派伟俊', pop: 70 },
  ]

  const ranked = rankSongs(songs, '稻香')
  assert.strictEqual(ranked[0].artists, '周杰伦', 'the repeated artist wins')
})

test('rankSongs leaves a single-artist-per-title result alone', () => {
  // 频次全为 1 时不该扰动顺序（「孤勇者」这种各家只有一条的情况）
  const songs = [
    { id: 'a', source: 'netease', name: '孤勇者', artists: '陈奕迅', pop: 100 },
    { id: 'b', source: 'netease', name: '孤勇者', artists: '哦漏', pop: 95 },
  ]
  assert.deepStrictEqual(rankSongs(songs, '孤勇者').map((s) => s.id), ['a', 'b'])
})

test('scoreSong pushes karaoke / ringtone edits below the original', () => {
  const original = { name: '晴天', artists: '周杰伦', pop: 100 }
  const ktv = { name: '晴天 (KTV版伴奏)', artists: '周杰伦', pop: 100 }
  const ringtone = { name: '晴天 铃声', artists: '周杰伦', pop: 100 }

  assert.ok(scoreSong(original, '晴天') > scoreSong(ktv, '晴天'))
  assert.ok(scoreSong(original, '晴天') > scoreSong(ringtone, '晴天'))
  // 用户自己搜「伴奏」时不再降权
  assert.ok(scoreSong(ktv, '晴天 伴奏') > scoreSong(original, '晴天 伴奏'))
})

test('mergeSongs keeps one row per song and records the other source', () => {
  const netease = [{ id: '186016', source: 'netease', sourceId: '186016', name: '晴天', artists: '周杰伦' }]
  const qq = [{ id: '', source: 'qq', sourceId: '0039MnYb0qxYhV', name: '晴天', artists: '周杰伦' }]

  const merged = mergeSongs([netease, qq])

  assert.strictEqual(merged.length, 1, 'same title + artist collapses into one row')
  assert.strictEqual(merged[0].source, 'netease', 'netease wins because it has an id for /match')
  assert.deepStrictEqual(merged[0].altSources, ['qq'])
  assert.strictEqual(merged[0].altId, '0039MnYb0qxYhV', 'the qq songmid is kept as a fallback')
})

test('mergeSongs keeps different artists apart', () => {
  const netease = [{ id: '1', source: 'netease', name: '晴天', artists: 'RyaVocal' }]
  const qq = [{ sourceId: '2', source: 'qq', name: '晴天', artists: '周杰伦' }]

  assert.strictEqual(mergeSongs([netease, qq]).length, 2)
})

test('dedupeKey ignores punctuation and case', () => {
  assert.strictEqual(
    dedupeKey({ name: '《晴天》', artists: '周杰伦' }),
    dedupeKey({ name: '晴天', artists: '周杰伦' })
  )
  assert.strictEqual(
    dedupeKey({ name: 'Hello', artists: 'Adele' }),
    dedupeKey({ name: 'hello', artists: 'ADELE' })
  )
})

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

test('SEARCH_SOURCES only contains netease and qq', () => {
  assert.deepStrictEqual(SEARCH_SOURCES, ['netease', 'qq'])
})

test('normalizeSources filters unknown names', () => {
  assert.deepStrictEqual(normalizeSources('qq'), ['qq'])
  assert.deepStrictEqual(normalizeSources('netease,qq'), ['netease', 'qq'])
  assert.deepStrictEqual(normalizeSources(['QQ']), ['qq'], 'case insensitive')
  assert.deepStrictEqual(normalizeSources('kuwo'), [], 'removed sources are rejected')
  assert.deepStrictEqual(normalizeSources(''), [])
  assert.deepStrictEqual(normalizeSources(null), [])
})

test('normalizeLimit clamps to [1, MAX_LIMIT] and falls back to the default', () => {
  assert.strictEqual(normalizeLimit(undefined), DEFAULT_LIMIT)
  assert.strictEqual(normalizeLimit('abc'), DEFAULT_LIMIT)
  assert.strictEqual(normalizeLimit(0), DEFAULT_LIMIT)
  assert.strictEqual(normalizeLimit(-5), DEFAULT_LIMIT)
  assert.strictEqual(normalizeLimit(5), 5)
  assert.strictEqual(normalizeLimit('7'), 7)
  assert.strictEqual(normalizeLimit(999), MAX_LIMIT)
  assert.strictEqual(normalizeLimit(3.9), 3)
})

test('rankSongs groups version suffixes when counting artist frequency', () => {
  // 「稻香 (Live)」「稻香 (Demo)」「稻香 (童声版)」都是同一首歌的不同版本，
  // 只有归到一组，才看得出周杰伦在这个歌名下反复出现。
  const songs = [
    { id: 'n1', source: 'netease', name: '稻香', artists: 'Lie', pop: 100 },
    { sourceId: 'q1', source: 'qq', name: '稻香', artists: '周杰伦', pop: 100 },
    { sourceId: 'q2', source: 'qq', name: '稻香 (Live)', artists: '周杰伦', pop: 96 },
    { sourceId: 'q3', source: 'qq', name: '稻香 (Demo)', artists: '周杰伦', pop: 92 },
    { sourceId: 'q4', source: 'qq', name: '稻香 (童声版)', artists: '贝瓦儿歌', pop: 88 },
  ]

  const ranked = rankSongs(songs, '稻香')
  assert.strictEqual(ranked[0].artists, '周杰伦', 'the version-suffixed rows count towards 周杰伦')
})
