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
  parseKuwoPayload,
  splitJsObjects,
  scoreSong,
  rankSongs,
  mergeSongs,
  dedupeKey,
  normalizeLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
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

// ---------------------------------------------------------------------------
// 酷我（多源搜索）：网易没有版权的歌从这里补
// ---------------------------------------------------------------------------

// 真实响应的裁剪版。注意：
// - 键是单引号包裹的 JS 对象字面量，不是 JSON
// - MINFO 的值里刻意带了一个 `]`，用来验证不能靠 indexOf(']') 截断
// - ARTIST 里的 \u0026 是酷我自己的转义写法
const kuwoPayloadText =
  "{'HIT':'6642','abslist':[" +
  "{'AARTIST':'Jay&nbsp;Chou','ALBUM':'叶惠美','DC_TARGETID':'228908'," +
  "'DURATION':'269','NAME':'晴天','ARTIST':'周杰伦'," +
  "'MINFO':'level:p,bitrate:128,format:mp3,size:4.12Mb]tail','SCORE100':'100'," +
  "'web_albumpic_short':'120/s3s94/93/211513640.jpg'}," +
  "{'DC_TARGETID':'380649563','NAME':'晴天','ARTIST':'周杰伦\\u0026林俊杰'," +
  "'DURATION':'360','SCORE100':'80'}" +
  "],'SHOW':'2'}"

test('splitJsObjects counts brackets instead of trusting the first "]"', () => {
  const objects = splitJsObjects(kuwoPayloadText)

  assert.strictEqual(objects.length, 2, 'the "]" inside MINFO must not end the array')
  assert.ok(objects[0].includes("'DC_TARGETID':'228908'"))
  assert.ok(objects[1].includes("'DC_TARGETID':'380649563'"))
})

test('parseKuwoPayload maps a kuwo row to the shared song shape', () => {
  const songs = parseKuwoPayload(kuwoPayloadText)

  assert.strictEqual(songs.length, 2)
  assert.deepStrictEqual(songs[0], {
    id: '',
    source: 'kuwo',
    sourceId: '228908',
    name: '晴天',
    artists: '周杰伦',
    album: '叶惠美',
    cover: 'https://img2.kuwo.cn/star/albumcover/120/s3s94/93/211513640.jpg',
    duration: 269000, // 秒 -> 毫秒
    pop: 100,
  })
})

test('parseKuwoPayload decodes \\u0026 and &nbsp; entities', () => {
  const songs = parseKuwoPayload(kuwoPayloadText)

  assert.strictEqual(songs[1].artists, '周杰伦、林俊杰')
  assert.strictEqual(songs[0].artists, '周杰伦')
})

test('parseKuwoPayload drops rows without an id or name', () => {
  const junk = "{'abslist':[{'NAME':'no rid'},{'DC_TARGETID':'1'},{'DC_TARGETID':'2','NAME':'ok'}]}"
  assert.deepStrictEqual(parseKuwoPayload(junk).map((s) => s.sourceId), ['2'])
  assert.deepStrictEqual(parseKuwoPayload('not a payload'), [])
  assert.deepStrictEqual(parseKuwoPayload(null), [])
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
  const kuwo = [{ id: '', source: 'kuwo', sourceId: '228908', name: '晴天', artists: '周杰伦' }]

  const merged = mergeSongs([netease, kuwo])

  assert.strictEqual(merged.length, 1, 'same title + artist collapses into one row')
  assert.strictEqual(merged[0].source, 'netease', 'netease wins because it has an id for /match')
  assert.deepStrictEqual(merged[0].altSources, ['kuwo'])
  assert.strictEqual(merged[0].altId, '228908', 'the kuwo rid is kept as a fallback')
})

test('mergeSongs keeps different artists apart', () => {
  const netease = [{ id: '1', source: 'netease', name: '晴天', artists: 'RyaVocal' }]
  const kuwo = [{ sourceId: '2', source: 'kuwo', name: '晴天', artists: '周杰伦' }]

  assert.strictEqual(mergeSongs([netease, kuwo]).length, 2)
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

test('rankSongs mixes sources on one scale and honours an artist token', () => {
  const songs = [
    { id: 'n1', source: 'netease', name: '晴天 (女声版)', artists: 'GYBeat', pop: 100 },
    { id: '', source: 'kuwo', sourceId: 'k1', name: '晴天', artists: '周杰伦', pop: 100 },
  ]

  const ranked = rankSongs(songs, '周杰伦 晴天')
  assert.strictEqual(ranked[0].sourceId, 'k1', 'the kuwo original outranks the netease cover')
})

test('rankSongs lifts the artist that owns most rows of the same title', () => {
  // 真实案例：搜「稻香」，网易第一条是艺人「Lie」的搬运版（歌名精确匹配 +
  // 热度满分），酷我那边周杰伦占了好几条。频次判据要把周杰伦顶上来。
  const songs = [
    { id: 'n1', source: 'netease', name: '稻香', artists: 'Lie', pop: 100 },
    { sourceId: 'k1', source: 'kuwo', name: '稻香', artists: '周杰伦', pop: 100 },
    { sourceId: 'k2', source: 'kuwo', name: '稻香', artists: '周杰伦、林俊杰', pop: 80 },
    { sourceId: 'k3', source: 'kuwo', name: '稻香', artists: '周杰伦、派伟俊', pop: 70 },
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
