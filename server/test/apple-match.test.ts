import test from 'node:test'
import assert from 'node:assert/strict'
import { artistMatches, coreTitle, durationMatches, matchAppleTrack, titleMatches } from '../src/providers/apple/match.js'
import type { Track } from '../src/types.js'

function track(patch: Partial<Track> = {}): Track {
  return {
    provider: 'apple',
    id: '1',
    title: '黑夜问白天',
    artists: ['林俊杰'],
    album: '伟大的渺小',
    albumId: '1',
    durationMs: 270_000,
    cover: '',
    qualities: ['flac'],
    sourceUrl: 'https://music.apple.com/cn/song/1',
    ...patch,
  }
}

test('标题归一化：繁简、大小写、全角符号、括号附注', () => {
  assert.equal(coreTitle('黑夜問白天'), coreTitle('黑夜问白天'))
  assert.equal(coreTitle('Hello，World！'), coreTitle('hello world'))
  assert.equal(coreTitle('晴天（电影主题曲）'), coreTitle('晴天'))
  assert.ok(titleMatches('黑夜問白天', '黑夜问白天'))
  assert.ok(titleMatches('晴天（电影主题曲）', '晴天'))
})

test('版本标记不一致时拒绝匹配（Live / 伴奏 / 重录版）', () => {
  assert.equal(titleMatches('晴天', '晴天 (Live)'), false)
  assert.equal(titleMatches('晴天 (现场)', '晴天 (Live)'), false)
  assert.equal(titleMatches('晴天 (Live)', '晴天 (Live)'), true)
  assert.equal(titleMatches('晴天', '晴天 (伴奏)'), false)
  assert.equal(titleMatches('晴天', '晴天 (Taylor\'s Version)'), false)
  assert.equal(titleMatches('晴天 (电影主题曲)', '晴天'), true)
})

test('歌名必须去括号后相等，不做包含匹配', () => {
  assert.equal(titleMatches('晴天', '晴天娃娃'), false)
  assert.equal(titleMatches('黑夜问白天', '黑夜'), false)
})

test('艺人互为子串', () => {
  assert.ok(artistMatches(['林俊杰'], '林俊杰'))
  assert.ok(artistMatches(['林俊杰'], '林俊杰 JJ Lin'))
  assert.ok(artistMatches(['林俊杰 / 蔡卓妍'], '蔡卓妍'))
  assert.equal(artistMatches(['林俊杰'], '周杰伦'), false)
  assert.equal(artistMatches([''], '林俊杰'), false)
})

test('时长差不超过 10 秒，缺失时长拒绝', () => {
  assert.ok(durationMatches(270_000, 270_000))
  assert.ok(durationMatches(270_000, 280_000))
  assert.equal(durationMatches(270_000, 280_001), false)
  assert.equal(durationMatches(0, 270_000), false)
  assert.equal(durationMatches(270_000, 0), false)
})

test('从候选中按严格条件挑最接近的一首', () => {
  const cands = [
    track({ id: 'wrong-artist', title: '黑夜问白天', artists: ['周杰伦'], durationMs: 270_000 }),
    track({ id: 'live', title: '黑夜问白天 (Live)', artists: ['林俊杰'], durationMs: 270_000 }),
    track({ id: 'far', title: '黑夜問白天', artists: ['林俊杰'], durationMs: 295_000 }),
    track({ id: 'near', title: '黑夜問白天', artists: ['林俊杰'], durationMs: 272_000 }),
    track({ id: 'exact', title: '黑夜问白天', artists: ['林俊杰'], durationMs: 271_500 }),
  ]
  const hit = matchAppleTrack({ title: '黑夜问白天', artists: ['林俊杰'], durationMs: 270_000 }, cands)
  assert.equal(hit?.track.id, 'exact')
  assert.equal(matchAppleTrack({ title: '黑夜问白天', artists: ['林俊杰'], durationMs: 270_000 }, [cands[0], cands[1], cands[2]]), null)
})
