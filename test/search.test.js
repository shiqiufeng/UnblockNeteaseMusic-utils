// Hermetic unit tests for the pure helpers in src/search-parse.js
//
// Run with: npm run test:unit
//
// Only the pure helpers are covered (payload mapping / ranking / limit
// clamping). searchSongs() itself hits music.163.com and is exercised by hand.

const { test } = require('node:test')
const assert = require('node:assert')

const {
  parseSearchPayload,
  rankSongs,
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
