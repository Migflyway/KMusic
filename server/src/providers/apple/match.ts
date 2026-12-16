import * as OpenCC from 'opencc-js'
import type { Track } from '../../types.js'

/**
 * 跨平台回退到 Apple Music 时的严格匹配器。
 *
 * 主平台（QQ/网易云/汽水）的曲目没有 Apple 的 catalog id，也没有 ISRC；
 * 只能按「歌名 + 艺人 + 时长」从 Apple 搜索结果里挑一首，宁可匹配不到也不乱配：
 *   - 歌名做繁简归一、去符号；去掉括号里的附注后必须完全相等
 *   - 明显的版本标记（Live / Remix / 伴奏 / 重录版 …）不一致时直接拒绝
 *   - 艺人名归一再互为子串
 *   - 时长差不超过 10 秒
 */

const toSimplified = OpenCC.Converter({ from: 'tw', to: 'cn' })

const PUNCT = /[\s\-_·・.,，。'’"“”`~!！?？:：;；/\\|+&()[\]{}（）【】<>《》]/g

/** 版本关键词：括号里出现任意一个，就视为「另一个版本」，必须两边一致才允许匹配 */
const VERSION_RE =
  /(live|现场|演唱会|伴奏|消音|纯音乐|instrumental|karaoke|ktv|remix|dj|acoustic|不插电|unplugged|demo|小样|翻唱|cover|version|remaster|重制|修复|钢琴|piano|吉他|guitar|铃声|ringtone|试听|clip|sped\s*up|slowed|加速|降速|nightcore|bass|饭制)/

export function normalizeText(s = ''): string {
  return toSimplified(String(s || ''))
    .normalize('NFKC')
    .toLowerCase()
    .replace(PUNCT, '')
    .trim()
}

export function coreTitle(title = ''): string {
  const stripped = String(title || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return normalizeText(stripped || title)
}

/** 提取版本标记（只保留命中的括号内容，去掉括号后归一化） */
function versionTags(title = ''): string[] {
  const out = new Set<string>()
  const raw = String(title || '')
  const re = /[（(【\[]([^）)】\]]*)[）)】\]]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const inner = toSimplified(m[1] || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(PUNCT, '')
    if (inner && VERSION_RE.test(inner)) {
      // 如果括号里同时写了说明（如 "Live at 台北"），整个内容作为版本指纹
      out.add(inner)
    }
  }
  return [...out].sort()
}

function sameVersions(a: string, b: string): boolean {
  const va = versionTags(a)
  const vb = versionTags(b)
  if (va.length !== vb.length) return false
  return va.every((v, i) => v === vb[i])
}

function artistParts(artists: string[]): string[] {
  const parts = artists
    .flatMap((a) => String(a || '').split(/\s*(?:,|，|、|&|feat\.?|ft\.?|\/)\s*/i))
    .map(normalizeText)
    .filter(Boolean)
  return [...new Set(parts)]
}

/** 艺人互为子串（任一组艺人名对得上即可） */
export function artistMatches(artists: string[], candidateArtist: string): boolean {
  const wanted = artistParts(artists)
  const got = artistParts([candidateArtist])
  if (!wanted.length || !got.length) return false
  return wanted.some((a) => got.some((b) => a.includes(b) || b.includes(a)))
}

export function titleMatches(title: string, candidateTitle: string): boolean {
  const a = coreTitle(title)
  const b = coreTitle(candidateTitle)
  if (!a || a !== b) return false
  return sameVersions(title, candidateTitle)
}

export const MAX_DURATION_DIFF_MS = 10_000

export function durationMatches(taskDurationMs: number, candidateDurationMs: number): boolean {
  if (!(taskDurationMs > 0) || !(candidateDurationMs > 0)) return false
  return Math.abs(taskDurationMs - candidateDurationMs) <= MAX_DURATION_DIFF_MS
}

export interface MatchQuery {
  title: string
  artists: string[]
  durationMs?: number
}

export interface MatchResult {
  track: Track
  titleExact: boolean
  artistExact: boolean
  durationDiffMs: number
}

/** 从 Apple 候选里挑出严格匹配的一首；没有就返回 null。 */
export function matchAppleTrack(query: MatchQuery, candidates: Track[]): MatchResult | null {
  const qTitle = normalizeText(query.title)
  const qArtists = artistParts(query.artists)
  const found: MatchResult[] = []

  for (const c of candidates || []) {
    if (!c?.id) continue
    if (!titleMatches(query.title, c.title)) continue
    if (!artistMatches(query.artists, c.artists?.[0] || '')) continue
    if (!durationMatches(query.durationMs || 0, c.durationMs || 0)) continue

    const cArtist = artistParts([c.artists?.[0] || ''])
    const titleExact = normalizeText(c.title) === qTitle
    const artistExact = qArtists.some((a) => cArtist.includes(a))
    found.push({
      track: c,
      titleExact,
      artistExact,
      durationDiffMs: Math.abs((query.durationMs || 0) - (c.durationMs || 0)),
    })
  }

  if (!found.length) return null
  found.sort((a, b) => {
    if (a.titleExact !== b.titleExact) return a.titleExact ? -1 : 1
    if (a.artistExact !== b.artistExact) return a.artistExact ? -1 : 1
    return a.durationDiffMs - b.durationDiffMs
  })
  return found[0]
}
