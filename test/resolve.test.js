// Hermetic unit tests for the pure helpers of the resolve pipeline.
//
// Run with: npm run test:unit
//
// 只 require src/resolve-parse.js（零依赖）—— CI 不执行 npm install，
// 引用 src/resolve.js 会因缺 axios 直接 Cannot find module。
// 真正的取链会打外网，由手工/集成验证覆盖，不进 CI。
//
// 这里覆盖的是本模块最关键的一条不变式：
// **搜不到的歌必须返回 null，绝不能随便播一首** ——
// SDK 自带的 select() 在没匹配上时直接 return list[0]，
// 导致搜「zzzz不存在」也会播出一首无关的歌。

const { test } = require('node:test')
const assert = require('node:assert')

const {
  normalizeText,
  normalizeArtist,
  stripVersionSuffix,
  splitArtists,
  scoreCandidate,
  pickBestTrack,
  buildTrackInfo,
  ACCEPT_THRESHOLD,
} = require('../src/resolve-parse')

// 真实酷我搜索结果（周杰伦《晴天》）的裁剪版
const qingtianCandidates = [
  { rid: '228908', name: '晴天', artist: '周杰伦', duration: 269000, album: '叶惠美' },
  { rid: '80456317', name: '晴天 (Live)', artist: '周杰伦', duration: 249000, album: '地表最强' },
  { rid: '324937', name: '晴天 (Live)', artist: '周杰伦', duration: 299000, album: '无与伦比' },
  { rid: '197123020', name: '晴天+告白气球 (Live)', artist: '周杰伦', duration: 506000, album: '' },
]

const wantQingtian = {
  name: '晴天',
  keyword: '周杰伦 晴天',
  artists: [{ name: '周杰伦' }],
  duration: 269000,
}

test('normalizeText drops spaces and CJK punctuation', () => {
  assert.strictEqual(normalizeText('《晴天》'), '晴天')
  assert.strictEqual(normalizeText(' 稻 香 '), '稻香')
  assert.strictEqual(normalizeText('Hello, World!'), 'helloworld')
  assert.strictEqual(normalizeText(null), '')
})

test('stripVersionSuffix removes nested and dash suffixes', () => {
  assert.strictEqual(stripVersionSuffix('晴天 (Live)'), '晴天')
  assert.strictEqual(stripVersionSuffix('晴天（钢琴版）'), '晴天')
  assert.strictEqual(stripVersionSuffix('晴天 - 现场版'), '晴天')
  assert.strictEqual(stripVersionSuffix('晴天 (Live) (Remastered)'), '晴天')
  // 没有后缀就原样返回
  assert.strictEqual(stripVersionSuffix('晴天'), '晴天')
})

test('splitArtists handles every separator the sources use', () => {
  assert.deepStrictEqual(splitArtists('周杰伦、林俊杰'), ['周杰伦', '林俊杰'])
  assert.deepStrictEqual(splitArtists('A & B'), ['A', 'B'])
  assert.deepStrictEqual(splitArtists('A/B'), ['A', 'B'])
  assert.deepStrictEqual(splitArtists(''), [])
})

test('pickBestTrack chooses the studio original over live versions', () => {
  const best = pickBestTrack(qingtianCandidates, wantQingtian)
  assert.ok(best, 'a confident match should exist')
  assert.strictEqual(best.rid, '228908', 'the 269s studio version wins')
  assert.ok(best.score >= ACCEPT_THRESHOLD)
})

test('pickBestTrack returns null when nothing is close enough', () => {
  // 这正是 SDK select() 会出错的地方：它没匹配上就返回第一条
  const best = pickBestTrack(qingtianCandidates, {
    name: 'zzzzqqqqxxxx1234',
    keyword: 'zzzzqqqqxxxx1234 nobodyyy',
    artists: [{ name: 'nobodyyy' }],
    duration: 0,
  })
  assert.strictEqual(best, null, 'an unrelated title must not fall back to the first result')
})

test('scoreCandidate punishes a different artist', () => {
  const want = { name: '晴天', keyword: '晴天', artists: [{ name: '周杰伦' }], duration: 0 }
  const original = { name: '晴天', artist: '周杰伦', duration: 0 }
  const impostor = { name: '晴天', artist: '周杰伦.', duration: 0 }
  const cover = { name: '晴天', artist: '某某翻唱', duration: 0 }

  // 艺人名归一化只去空白、不去标点：否则「周杰伦.」会和本尊撞成同一个字符串
  assert.ok(scoreCandidate(original, want) > scoreCandidate(impostor, want),
    '「周杰伦.」这类搬运号必须低于本尊')
  assert.ok(scoreCandidate(original, want) > scoreCandidate(cover, want))
  assert.strictEqual(normalizeArtist('周杰伦.'), '周杰伦.')
  assert.notStrictEqual(normalizeArtist('周杰伦.'), normalizeArtist('周杰伦'))
})

test('scoreCandidate uses duration to tell the original from a live cut', () => {
  const want = { name: '晴天', keyword: '晴天', artists: [{ name: '周杰伦' }], duration: 269000 }
  const studio = { name: '晴天', artist: '周杰伦', duration: 269000 }
  const live = { name: '晴天', artist: '周杰伦', duration: 249000 }
  const wrongSong = { name: '晴天', artist: '周杰伦', duration: 506000 }

  assert.ok(scoreCandidate(studio, want) > scoreCandidate(live, want))
  assert.ok(scoreCandidate(live, want) > scoreCandidate(wrongSong, want),
    'a 60s+ duration gap must be penalised hard')
})

test('scoreCandidate demotes derivatives unless the keyword asks for them', () => {
  const plainWant = { name: '晴天', keyword: '晴天', artists: [{ name: '周杰伦' }], duration: 269000 }
  const original = { name: '晴天', artist: '周杰伦', duration: 269000 }
  const ktv = { name: '晴天 (KTV伴奏)', artist: '周杰伦', duration: 269000 }
  const dj = { name: '晴天 (DJ版)', artist: '周杰伦', duration: 269000 }

  assert.ok(scoreCandidate(original, plainWant) > scoreCandidate(ktv, plainWant))
  assert.ok(scoreCandidate(original, plainWant) > scoreCandidate(dj, plainWant))
  // DJ 版扣 40 分后仍可能高于阈值（歌名歌手都对），所以这里比对的是
  // 「能不能排到原版后面」，而不是「分数低于阈值」。
  assert.ok(scoreCandidate(dj, plainWant) < scoreCandidate(original, plainWant))

  // 用户自己搜「伴奏」时不该再降权：此时 KTV 版分数应高于同条件原版
  const ktvWant = { name: '晴天 (KTV伴奏)', keyword: '晴天 (KTV伴奏)', artists: [{ name: '周杰伦' }], duration: 269000 }
  assert.ok(scoreCandidate(ktv, ktvWant) > scoreCandidate(original, ktvWant))
})

test('scoreCandidate rejects a completely different title outright', () => {
  const want = { name: '晴天', keyword: '晴天', artists: [{ name: '周杰伦' }], duration: 269000 }
  assert.strictEqual(
    scoreCandidate({ name: '告白气球', artist: '周杰伦', duration: 215000 }, want),
    -1,
  )
})

test('buildTrackInfo builds an "artist title" keyword', () => {
  const info = buildTrackInfo({ name: '晴天', artists: '周杰伦', duration: 269000 })
  assert.strictEqual(info.keyword, '周杰伦 晴天')
  assert.deepStrictEqual(info.artists, [{ id: null, name: '周杰伦' }])
  assert.strictEqual(info.duration, 269000)

  // 已有的 keyword 优先，不被覆盖
  const kept = buildTrackInfo({ keyword: '自定义', name: '晴天', artists: '周杰伦' })
  assert.strictEqual(kept.keyword, '自定义')

  // 数组形式与字符串形式等价
  const fromArray = buildTrackInfo({ name: '晴天', artists: ['周杰伦', '林俊杰'] })
  assert.strictEqual(fromArray.keyword, '周杰伦 晴天')
})
