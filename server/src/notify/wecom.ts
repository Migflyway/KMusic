import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { logEvent } from '../logger.js'
import { db } from '../db.js'
import { getSettings, getWecomSecret, getRememberedBaseUrl, setRememberedBaseUrl } from '../settings.js'
import { probe, type ProbeResult } from '../download/tagger.js'
import type { TaskRow } from '../types.js'

const DEFAULT_API_BASE = 'https://qyapi.weixin.qq.com'
const REQUEST_TIMEOUT_MS = 10_000
const DEDUPE_TTL_MS = 7 * 24 * 3600_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX = 20
const MAX_TEXT_BYTES = 2048
const MAX_CARD_TITLE_BYTES = 128
const MAX_CARD_DESC_BYTES = 512
const MAX_NEWS_DESC_BYTES = 512
const MAX_CARD_URL_BYTES = 2048
const IMAGE_PROBE_TIMEOUT_MS = 4500
const MAX_SUBSCRIPTION_TRACKS = 10

export type WecomResult =
  | { ok: true; warning?: string; msgtype?: 'news' | 'textcard' | 'text' }
  | { ok: false; error: string; errcode?: number; errmsg?: string }

export type NotifyEvent =
  | {
      type: 'done'
      taskId: number
      title: string
      artists?: string
      albumArtist?: string
      album?: string
      year?: string
      trackNo?: number
      provider?: string
      quality?: string
      ext?: string
      sizeBytes?: number
      /** 任务耗时（毫秒） */
      elapsedMs?: number
      /** 歌曲时长（毫秒） */
      trackDurationMs?: number
      bitRate?: number
      sampleRate?: number
      bitsPerSample?: number
      hasLyric?: boolean
      /** 音频来源：直链 / 曲目替换 / Apple Music 回退 */
      via?: 'direct' | 'repair' | 'apple-fallback'
      filePath?: string
      relPath?: string
      coverSize?: number
      completedAt?: string
      /** 公网可访问的封面图 URL（平台 CDN），用于 news 卡片 */
      cover?: string
    }
  | {
      type: 'failed'
      taskId: number
      title: string
      artists?: string
      album?: string
      year?: string
      provider?: string
      error?: string
      time?: string
      cover?: string
    }
  | {
      type: 'subscription'
      subscriptionId: number
      name: string
      provider?: string
      queued: number
      skipped?: number
      tracks?: string[]
      message?: string
      scanAt: string
      /** 新增曲目之一的封面图 URL（公网 CDN） */
      cover?: string
    }
  | {
      type: 'subscriptionFailed'
      subscriptionId: number
      name: string
      provider?: string
      error: string
      scanAt: string
    }

interface WecomConfig {
  apiBase: string
  corpId: string
  agentId: number
  secret: string
  toUser: string
}

class WecomError extends Error {
  constructor(
    message: string,
    public errcode?: number,
    public errmsg?: string,
    /** 企微接口明确拒绝（有 errcode 或非 2xx HTTP），可回退其它 msgtype；网络/超时不算 */
    public rejected = false,
  ) {
    super(message)
  }
}

const PROVIDER_LABEL: Record<string, string> = {
  qq: 'QQ 音乐',
  netease: '网易云音乐',
  qishui: '汽水音乐',
  ximalaya: '喜马拉雅',
  apple: 'Apple Music',
}

const QUALITY_TEXT: Record<string, string> = {
  hires: 'Hi-Res 24bit',
  flac: '无损 FLAC',
  '320': '320K',
  '128': '128K',
  alac: 'ALAC 无损',
  atmos: 'Dolby Atmos',
  aac: 'AAC',
}

const VIA_LABEL: Record<string, string> = {
  direct: '直链',
  repair: '曲目替换',
  'apple-fallback': 'Apple 回退',
}

// ---------- token 缓存 ----------
let tokenCache: { key: string; token: string; expiresAt: number } | null = null
let tokenInflight: { key: string; promise: Promise<string> } | null = null

function configKey(cfg: WecomConfig): string {
  return crypto
    .createHash('sha256')
    .update(cfg.apiBase)
    .update('\0')
    .update(cfg.corpId)
    .update('\0')
    .update(cfg.secret)
    .digest('hex')
}

function invalidateToken(key: string) {
  if (tokenCache?.key === key) tokenCache = null
}

function sanitizeErrmsg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200) || undefined
}

function toWecomError(err: unknown): WecomError {
  if (err instanceof WecomError) return err
  const name = err instanceof Error ? err.name : 'Error'
  if (name === 'TimeoutError' || name === 'AbortError') return new WecomError('企业微信请求超时')
  return new WecomError(`企业微信请求失败（${name}）`)
}

function parseJsonObject(text: string): Record<string, any> {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>
  } catch {
    /* ignore */
  }
  throw new WecomError('企业微信响应格式异常', undefined, undefined, true)
}

async function getAccessToken(cfg: WecomConfig): Promise<string> {
  const key = configKey(cfg)
  if (tokenCache && tokenCache.key === key && Date.now() < tokenCache.expiresAt) return tokenCache.token
  if (tokenInflight && tokenInflight.key === key) return tokenInflight.promise

  const promise = (async () => {
    let res: Response
    try {
      const url =
        `${cfg.apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}` +
        `&corpsecret=${encodeURIComponent(cfg.secret)}`
      res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (err) {
      throw toWecomError(err)
    }
    if (!res.ok) throw new WecomError(`企业微信 HTTP 状态 ${res.status}`, undefined, undefined, true)
    const value = parseJsonObject(await res.text())
    const code = value.errcode
    if (code !== 0 || typeof value.access_token !== 'string' || !value.access_token) {
      throw new WecomError(
        `获取企业微信令牌失败，错误码 ${code ?? 'unknown'}`,
        code,
        sanitizeErrmsg(value.errmsg),
        true,
      )
    }
    const lifetimeRaw = Number(value.expires_in ?? 7200)
    const lifetime = Number.isFinite(lifetimeRaw) && lifetimeRaw > 0 ? lifetimeRaw : 7200
    const ttl = Math.max(0, lifetime - Math.min(120, Math.floor(lifetime / 10)))
    tokenCache = { key, token: value.access_token, expiresAt: Date.now() + ttl * 1000 }
    return value.access_token as string
  })()

  tokenInflight = { key, promise }
  try {
    return await promise
  } finally {
    if (tokenInflight?.promise === promise) tokenInflight = null
  }
}

// ---------- 配置读取 ----------
function normalizeToUser(value: string): string {
  return value
    .split(/[\s,，;；|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join('|')
}

function readConfig(): { ok: true; cfg: WecomConfig } | { ok: false; error: string } {
  const s = getSettings()
  const corpId = String(s.wecomCorpId || '').trim()
  const agentRaw = String(s.wecomAgentId || '').trim()
  const secret = getWecomSecret().trim()
  const toUser = normalizeToUser(String(s.wecomToUser || ''))
  const rawBase = String(s.wecomApiBase || '').trim() || DEFAULT_API_BASE
  let apiBase: string
  try {
    const u = new URL(rawBase)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) {
      return { ok: false, error: '企业微信 API 地址不合法' }
    }
    apiBase = rawBase.replace(/\/+$/, '')
  } catch {
    return { ok: false, error: '企业微信 API 地址不合法' }
  }

  if (!corpId) return { ok: false, error: '未配置企业微信 CorpID' }
  if (!/^\d+$/.test(agentRaw)) return { ok: false, error: '未配置有效的企业微信 AgentID' }
  if (!secret) return { ok: false, error: '未配置企业微信应用 Secret' }
  if (!toUser) return { ok: false, error: '未配置企业微信接收人' }
  return { ok: true, cfg: { apiBase, corpId, agentId: Number(agentRaw), secret, toUser } }
}

// ---------- 对外地址（网页链接） ----------
function normalizeOrigin(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return ''
    return u.origin
  } catch {
    return ''
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0'
}

/** 从设置项或最近一次浏览器请求头里解析 KMusic 对外地址；拿不到返回空字符串 */
export function resolveSiteUrl(): string {
  const explicit = normalizeOrigin(getSettings().wecomSiteUrl)
  if (explicit) return explicit
  return normalizeOrigin(getRememberedBaseUrl())
}

/** 记录浏览器实际访问 KMusic 的来源（忽略本机回环地址），用于消息里的跳转链接 */
export function capturePublicBaseUrl(headers: Record<string, unknown>): void {
  try {
    const pick = (name: string) => {
      const v = headers[name]
      if (Array.isArray(v)) return String(v[0] || '').trim()
      return v ? String(v).trim() : ''
    }
    const origin = normalizeOrigin(pick('origin'))
    if (origin && !isLoopbackHost(new URL(origin).hostname)) {
      setRememberedBaseUrl(origin)
      return
    }
    const host = (pick('x-forwarded-host').split(',')[0] || pick('host')).trim()
    if (!host) return
    const proto = pick('x-forwarded-proto').split(',')[0].trim() || 'http'
    const base = normalizeOrigin(`${proto}://${host}`)
    if (base && !isLoopbackHost(new URL(base).hostname)) setRememberedBaseUrl(base)
  } catch {
    /* 忽略 */
  }
}

// ---------- 发送 ----------
async function sendPayload(cfg: WecomConfig, payload: Record<string, unknown>): Promise<string | undefined> {
  const key = configKey(cfg)
  const body = {
    touser: cfg.toUser,
    agentid: cfg.agentId,
    ...payload,
    enable_duplicate_check: 1,
    duplicate_check_interval: 60,
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessToken(cfg)
    let res: Response
    try {
      res = await fetch(`${cfg.apiBase}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      throw toWecomError(err)
    }
    if (!res.ok) throw new WecomError(`企业微信 HTTP 状态 ${res.status}`, undefined, undefined, true)
    const value = parseJsonObject(await res.text())
    const code = value.errcode
    if ((code === 40014 || code === 42001) && attempt === 0) {
      // 令牌失效/过期：清缓存后重试一次
      invalidateToken(key)
      continue
    }
    if (code !== 0) {
      throw new WecomError(
        `企业微信发送失败，错误码 ${code ?? 'unknown'}`,
        code,
        sanitizeErrmsg(value.errmsg),
        true,
      )
    }
    if (value.invaliduser || value.invalidparty || value.invalidtag || value.unlicenseduser) {
      return '企业微信已接受消息，但部分接收人无效或无接口许可，请检查应用可见范围'
    }
    return undefined
  }
  throw new WecomError('企业微信令牌刷新后发送仍失败', undefined, undefined, true)
}

// ---------- 限流与去重 ----------
const sendTimes: number[] = []
function rateLimited(): boolean {
  const nowMs = Date.now()
  while (sendTimes.length && nowMs - sendTimes[0] > RATE_WINDOW_MS) sendTimes.shift()
  if (sendTimes.length >= RATE_MAX) return true
  sendTimes.push(nowMs)
  return false
}

const seen = new Map<string, number>()
function claimOnce(id: string): boolean {
  const nowMs = Date.now()
  const expires = seen.get(id)
  if (expires && expires > nowMs) return false
  if (seen.size > 500) {
    for (const [k, v] of seen) if (v <= nowMs) seen.delete(k)
    while (seen.size > 2000) {
      const first = seen.keys().next().value
      if (first === undefined) break
      seen.delete(first)
    }
  }
  seen.set(id, nowMs + DEDUPE_TTL_MS)
  return true
}

// ---------- 文本处理 ----------
function clipBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  const buf = Buffer.from(text, 'utf8').subarray(0, Math.max(0, limit - 3))
  return buf.toString('utf8').replace(/\uFFFD+$/g, '') + '…'
}

/** 动态文本清洗：折叠空白、截断 */
function plainText(value: unknown, limit: number): string {
  const s = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  return s.length > limit ? s.slice(0, limit - 1) + '…' : s
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function formatSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  const total = Math.round(ms / 1000)
  if (total < 60) return `${total} 秒`
  const m = Math.floor(total / 60)
  const sec = total % 60
  if (m < 60) return sec ? `${m} 分 ${sec} 秒` : `${m} 分钟`
  const h = Math.floor(m / 60)
  const mm = m % 60
  return mm ? `${h} 小时 ${mm} 分` : `${h} 小时`
}

/** 歌曲时长：m:ss（超过 1 小时 h:mm:ss） */
function formatClock(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return ''
  const total = Math.round(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

function formatSampleRate(hz?: number): string {
  if (!hz || !Number.isFinite(hz) || hz <= 0) return ''
  const k = hz / 1000
  return `${Number.isInteger(k) ? k : k.toFixed(1)}kHz`
}

function formatBitrate(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return ''
  return `${Math.round(bps / 1000)}kbps`
}

/** 北京时间：YYYY-MM-DD HH:mm */
function formatDateTime(input?: string | number | Date): string {
  if (input === undefined || input === null || input === '') return ''
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d)
    const get = (t: string) => parts.find((p) => p.type === t)?.value || ''
    let hour = get('hour')
    if (hour === '24') hour = '00'
    return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`
  } catch {
    return ''
  }
}

function providerLabel(provider?: string): string {
  if (!provider) return ''
  return PROVIDER_LABEL[provider] || provider
}

function qualityLabel(quality?: string): string {
  if (!quality) return ''
  return quality
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => QUALITY_TEXT[s] || s)
    .join(' + ')
}

function personName(title?: string, artists?: string): string {
  const t = plainText(title, 60)
  const a = plainText(artists, 50)
  return t && a ? `${t} - ${a}` : t || a
}

// ---------- 封面图 URL ----------
/** 公网可访问的封面图地址：仅 http/https，排除本机/局域网地址与带凭据的 URL */
export function normalizePicUrl(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw || raw.length > 1024) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    if (u.username || u.password) return ''
    const h = u.hostname.toLowerCase()
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return ''
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return ''
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return ''
    if (h === '::1' || h === '[::1]' || h === '::' || h === '[::]') return ''
    if (/^(fc|fd|fe80)/i.test(h) || h.startsWith('[fc') || h.startsWith('[fd') || h.startsWith('[fe80')) return ''
    return raw
  } catch {
    return ''
  }
}

/** 轻量探测封面图是否可访问且为图片（不下载完整内容，超时 4.5s） */
async function isImageReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: AbortSignal.timeout(IMAGE_PROBE_TIMEOUT_MS),
    })
    const type = String(res.headers.get('content-type') || '').toLowerCase()
    const ok = res.ok && type.startsWith('image/')
    try {
      await res.body?.cancel()
    } catch {
      /* ignore */
    }
    return ok
  } catch {
    return false
  }
}

// ---------- 消息结构 ----------
/** 一条消息的统一结构：news（有公网封面+链接时）→ textcard → 纯文本回退 */
export interface FormattedMessage {
  /** textcard 标题（≤128 字节） */
  title: string
  /** textcard 描述 HTML 片段（≤512 字节）：<div class="normal"> / <div class="gray"> */
  description: string
  /** news 图文标题（≤128 字节） */
  newsTitle: string
  /** news 图文描述（纯文本多行，≤512 字节） */
  newsDescription: string
  /** news 封面图 URL（公网可访问），空字符串表示不带图 */
  picurl: string
  /** 跳转链接；没有对外地址时为空字符串 */
  url: string
  /** 纯文本回退内容（不用 markdown 符号） */
  text: string
}

interface CardLine {
  text: string
  gray?: boolean
}

interface RichLine {
  text: string
  /** 超出字节预算时先丢优先级低的（数字越小越先丢） */
  priority: number
}

/** 按字节预算保留最重要的行（保持原有显示顺序）；仍超长时末尾截断 */
function fitLines(lines: RichLine[], maxBytes: number): string {
  let kept = lines.filter((l) => l.text.trim())
  const total = () => Buffer.byteLength(kept.map((l) => l.text).join('\n'), 'utf8')
  if (total() > maxBytes) {
    const dropOrder = [...kept].sort((a, b) => a.priority - b.priority)
    while (dropOrder.length && total() > maxBytes) {
      const drop = dropOrder.shift()!
      kept = kept.filter((l) => l !== drop)
    }
  }
  const out = kept.map((l) => l.text).join('\n')
  return Buffer.byteLength(out, 'utf8') > maxBytes ? clipBytes(out, maxBytes) : out
}

/** 按企业微信 textcard 限制拼 HTML 描述（仅 normal / gray 两种受支持样式），超长按字节截断 */
export function buildCardDescription(lines: CardLine[], maxBytes = MAX_CARD_DESC_BYTES): string {
  const parts: string[] = []
  let used = 0
  for (const line of lines) {
    const clean = plainText(line.text, 200)
    if (!clean) continue
    const open = `<div class="${line.gray ? 'gray' : 'normal'}">`
    const close = '</div>'
    const remaining = maxBytes - used - Buffer.byteLength(open + close)
    if (remaining < 4) break
    const escaped = escapeHtml(clean)
    if (Buffer.byteLength(escaped) <= remaining) {
      parts.push(open + escaped + close)
      used += Buffer.byteLength(open + escaped + close)
      continue
    }
    // 截断纯文本后再转义，确保不切坏标签/实体
    let cut = clean
    while (cut.length > 0 && Buffer.byteLength(escapeHtml(cut + '…')) > remaining) cut = cut.slice(0, -1)
    parts.push(open + escapeHtml(cut) + '…' + close)
    break
  }
  return parts.length ? parts.join('') : '<div class="normal">KMusic 通知</div>'
}

function cardTitle(text: string): string {
  return clipBytes(plainText(text, 200), MAX_CARD_TITLE_BYTES)
}

function finalize(msg: {
  title: string
  newsTitle?: string
  rich: RichLine[]
  card?: CardLine[]
  url: string
  picurl?: string
  heading?: string
}): FormattedMessage {
  const cleanUrl = msg.url && Buffer.byteLength(msg.url, 'utf8') <= MAX_CARD_URL_BYTES ? msg.url : ''
  const newsDescription = fitLines(msg.rich, MAX_NEWS_DESC_BYTES)
  const textLines = msg.rich.map((l) => l.text)
  if (msg.heading) textLines.unshift(msg.heading)
  if (cleanUrl) textLines.push(`在 KMusic 中查看：${cleanUrl}`)
  const card = msg.card && msg.card.length ? msg.card : msg.rich.map((l) => ({ text: l.text, gray: true }))
  return {
    title: cardTitle(msg.title),
    description: buildCardDescription(card),
    newsTitle: cardTitle(msg.newsTitle || msg.title),
    newsDescription,
    picurl: cleanUrl ? normalizePicUrl(msg.picurl) : '',
    url: cleanUrl,
    text: clipBytes(textLines.join('\n'), MAX_TEXT_BYTES),
  }
}

/** 生成事件消息（news + textcard 字段 + 纯文本回退） */
export function formatEvent(ev: NotifyEvent, site = ''): FormattedMessage {
  const base = normalizeOrigin(site)
  switch (ev.type) {
    case 'done': {
      const name = personName(ev.title, ev.artists)
      const artists = plainText(ev.artists, 50)
      const albumArtist = plainText(ev.albumArtist, 30)
      const album = plainText(ev.album, 40)
      const year = plainText(ev.year, 10)
      const trackNo = ev.trackNo && ev.trackNo > 0 ? ev.trackNo : 0
      const quality = qualityLabel(ev.quality)
      const depth = [ev.bitsPerSample ? `${ev.bitsPerSample}bit` : '', formatSampleRate(ev.sampleRate)].filter(Boolean).join(' / ')
      const bitrate = formatBitrate(ev.bitRate)
      const clock = formatClock(ev.trackDurationMs)
      const specParts = [quality, depth, bitrate, clock].filter(Boolean)
      const ext = plainText(ev.ext, 8).toUpperCase()
      const size = formatSize(ev.sizeBytes)
      const lyric = ev.hasLyric === true ? '含歌词' : ev.hasLyric === false ? '无歌词' : ''
      const coverPx = ev.cover && ev.coverSize ? `封面 ${ev.coverSize}px` : ''
      const fileParts = [ext, size, lyric, coverPx].filter(Boolean)
      const provider = providerLabel(ev.provider)
      const via = ev.via ? VIA_LABEL[ev.via] || '' : ''
      const elapsed = formatDuration(ev.elapsedMs)
      const sourceParts = [
        provider,
        via,
        elapsed ? `耗时 ${elapsed}` : '',
      ].filter(Boolean)
      const pathText = plainText(ev.relPath || ev.filePath || '', 80)
      const completed = formatDateTime(ev.completedAt)
      const finish = [completed ? `完成：${completed}` : '', `任务 #${ev.taskId}`].filter(Boolean).join(' · ')

      const artistLine = `🎤 歌手：${artists}${albumArtist && albumArtist !== artists ? `（专辑艺人：${albumArtist}）` : ''}`
      const albumBits = [album, year ? `（${year}）` : '', trackNo ? ` · 曲目 ${trackNo}` : ''].join('')
      const albumLine = album ? `💿 专辑：${album}${year ? `（${year}）` : ''}${trackNo ? ` · 曲目 ${trackNo}` : ''}` : ''
      const specLine = specParts.length ? `📀 规格：${specParts.join(' · ')}` : ''
      const fileLine = fileParts.length ? `💾 文件：${fileParts.join(' · ')}` : ''
      const sourceLine = sourceParts.length ? `🎧 来源：${sourceParts.join(' · ')}` : ''
      const pathLine = pathText ? `📁 路径：${pathText}` : ''
      const finishLine = `🕒 ${finish}`

      const rich: RichLine[] = [
        { text: artists ? artistLine : '', priority: 10 },
        { text: albumLine, priority: 9 },
        { text: specLine, priority: 9 },
        { text: fileLine, priority: 8 },
        { text: sourceLine, priority: 7 },
        { text: pathLine, priority: 3 },
        { text: finishLine, priority: 6 },
      ]
      const card: CardLine[] = [
        artists ? { text: `歌手：${artists}${albumArtist && albumArtist !== artists ? `（专辑艺人：${albumArtist}）` : ''}` } : { text: '' },
        album ? { text: `专辑：${albumBits}`, gray: true } : { text: '' },
        specLine ? { text: `规格：${specParts.join(' · ')}`, gray: true } : { text: '' },
        fileLine ? { text: `文件：${fileParts.join(' · ')}`, gray: true } : { text: '' },
        sourceLine ? { text: `来源：${sourceParts.join(' · ')}`, gray: true } : { text: '' },
      ]
      return finalize({
        title: `🎵 下载完成｜${name}`,
        newsTitle: `🎵 下载完成｜${name}`,
        rich,
        card,
        url: base ? `${base}/tasks?task=${ev.taskId}` : '',
        picurl: ev.cover,
        heading: '🎵 KMusic 下载完成',
      })
    }
    case 'failed': {
      const name = personName(ev.title, ev.artists)
      const album = plainText(ev.album, 40)
      const year = plainText(ev.year, 10)
      const provider = providerLabel(ev.provider)
      const reason = plainText(ev.error || '未知错误', 150)
      const time = formatDateTime(ev.time)
      const albumText = album ? `专辑：${album}${year ? `（${year}）` : ''}` : ''
      const sourceText = provider ? `来源：${provider}` : ''
      const timeText = [time ? `时间：${time}` : '', `任务 #${ev.taskId}`].filter(Boolean).join(' · ')
      const rich: RichLine[] = [
        { text: `🎵 歌曲：${name}`, priority: 10 },
        { text: album ? `💿 ${albumText}` : '', priority: 7 },
        { text: sourceText ? `🎧 ${sourceText}` : '', priority: 8 },
        { text: `⚠️ 原因：${reason}`, priority: 10 },
        { text: `🕒 ${timeText}`, priority: 6 },
      ]
      const card: CardLine[] = [
        { text: `歌曲：${name}` },
        album ? { text: albumText, gray: true } : { text: '' },
        sourceText ? { text: sourceText, gray: true } : { text: '' },
        { text: `原因：${reason}`, gray: true },
      ]
      return finalize({
        title: `⚠️ 下载失败｜${name}`,
        newsTitle: `⚠️ 下载失败｜${name}`,
        rich,
        card,
        url: base ? `${base}/tasks?task=${ev.taskId}` : '',
        picurl: ev.cover,
        heading: '⚠️ KMusic 下载失败',
      })
    }
    case 'subscription': {
      const name = plainText(ev.name, 60) || '订阅'
      const provider = providerLabel(ev.provider)
      const summary = `新增 ${ev.queued} 首${ev.skipped && ev.skipped > 0 ? ` · 跳过 ${ev.skipped} 首` : ''}`
      const tracks = (ev.tracks || []).map((t) => plainText(t, 46)).filter(Boolean)
      const time = formatDateTime(ev.scanAt)

      const baseLines: RichLine[] = [
        { text: `🎧 来源：${provider || '订阅'} · 订阅 #${ev.subscriptionId}`, priority: 10 },
        { text: `📥 ${summary}`, priority: 10 },
      ]
      if (time) baseLines.push({ text: `🕒 ${time}`, priority: 6 })
      // 先算基础行占用，再按剩余预算逐条加入新歌（最多 10 首）
      const baseText = baseLines.map((l) => l.text).join('\n')
      let used = Buffer.byteLength(baseText, 'utf8')
      const trackLines: string[] = []
      for (let i = 0; i < tracks.length && trackLines.length < MAX_SUBSCRIPTION_TRACKS; i++) {
        const line = `${trackLines.length + 1}. ${tracks[i]}`
        const add = 1 + Buffer.byteLength(line, 'utf8')
        // 预留末尾「还有 N 首」提示的空间
        const reserve = 48
        if (used + add + reserve > MAX_NEWS_DESC_BYTES) break
        trackLines.push(line)
        used += add
      }
      const moreTracks = Math.max(0, ev.queued - trackLines.length)
      const rich: RichLine[] = [
        ...baseLines.slice(0, 2),
        ...trackLines.map((text) => ({ text, priority: 9 })),
        ...(moreTracks > 0 ? [{ text: `… 还有 ${moreTracks} 首未列出`, priority: 8 }] : []),
        ...baseLines.slice(2),
      ]
      if (!tracks.length && ev.message) rich.splice(2, 0, { text: `📝 ${plainText(ev.message, 80)}`, priority: 8 })

      const card: CardLine[] = [
        { text: `来源：${provider || '订阅'} · 订阅 #${ev.subscriptionId}` },
        { text: summary, gray: true },
        ...tracks.slice(0, 4).map((t) => ({ text: `· ${t}`, gray: true })),
      ]
      return finalize({
        title: `🔔 订阅更新｜${name}`,
        newsTitle: `🔔 订阅更新｜${name}`,
        rich,
        card,
        url: base ? `${base}/playlists` : '',
        picurl: ev.cover,
        heading: '🔔 KMusic 订阅更新',
      })
    }
    case 'subscriptionFailed': {
      const name = plainText(ev.name, 60) || '订阅'
      const provider = providerLabel(ev.provider)
      const reason = plainText(ev.error || '未知错误', 160)
      const time = formatDateTime(ev.scanAt)
      const sourceText = provider ? `来源：${provider}` : ''
      const rich: RichLine[] = [
        { text: `🔔 订阅：${name}`, priority: 9 },
        { text: sourceText ? `🎧 ${sourceText}` : '', priority: 7 },
        { text: `⚠️ 原因：${reason}`, priority: 10 },
        { text: `🕒 ${[time ? `时间：${time}` : '', `订阅 #${ev.subscriptionId}`].filter(Boolean).join(' · ')}`, priority: 6 },
      ]
      const card: CardLine[] = [
        { text: `订阅：${name}` },
        sourceText ? { text: sourceText, gray: true } : { text: '' },
        { text: `原因：${reason}`, gray: true },
      ]
      return finalize({
        title: `⚠️ 订阅扫描失败｜${name}`,
        newsTitle: `⚠️ 订阅扫描失败｜${name}`,
        rich,
        card,
        url: base ? `${base}/playlists` : '',
        heading: '⚠️ KMusic 订阅扫描失败',
      })
    }
  }
}

export function formatTestMessage(site = '', now = new Date()): FormattedMessage {
  const base = normalizeOrigin(site)
  const time = formatDateTime(now)
  const rich: RichLine[] = [
    { text: '✅ 推送配置已生效', priority: 10 },
    { text: '🎵 可接收：下载完成（含封面海报）· 下载失败 · 订阅更新', priority: 9 },
    ...(time ? [{ text: `🕒 发送时间：${time}`, priority: 8 }] : []),
  ]
  return finalize({
    title: '✅ KMusic 企业微信推送测试',
    newsTitle: '✅ KMusic 企业微信推送测试',
    rich,
    card: rich.map((l, i) => ({ text: l.text, gray: i > 0 })),
    url: base,
    heading: '✅ KMusic 企业微信推送测试',
  })
}

function eventKey(ev: NotifyEvent): string {
  if (ev.type === 'done' || ev.type === 'failed') return `task:${ev.taskId}`
  return `sub:${ev.subscriptionId}:${ev.scanAt}`
}

// ---------- 对外接口 ----------
async function sendMessage(cfg: WecomConfig, msg: FormattedMessage): Promise<WecomResult> {
  let warning: string | undefined

  // 1) 有链接 + 公网封面图：优先 news 图文卡片
  if (msg.url && msg.picurl) {
    if (await isImageReachable(msg.picurl)) {
      try {
        warning = await sendPayload(cfg, {
          msgtype: 'news',
          news: {
            articles: [
              {
                title: msg.newsTitle,
                description: msg.newsDescription,
                url: msg.url,
                picurl: msg.picurl,
              },
            ],
          },
        })
        return warning ? { ok: true, warning, msgtype: 'news' } : { ok: true, msgtype: 'news' }
      } catch (err) {
        const we = toWecomError(err)
        // 网络/超时直接失败；企微明确拒绝 news 时继续回退 textcard
        if (!we.rejected) return { ok: false, error: we.message, errcode: we.errcode, errmsg: we.errmsg }
        logEvent('warn', '推送', '企业微信 news 未被接受，回退 textcard', `错误码 ${we.errcode ?? 'unknown'}`)
      }
    } else {
      logEvent('info', '推送', '封面图不可达，改用 textcard')
    }
  }

  // 2) textcard 图文卡片
  if (msg.url) {
    try {
      warning = await sendPayload(cfg, {
        msgtype: 'textcard',
        textcard: {
          title: msg.title,
          description: msg.description,
          url: msg.url,
          btntxt: '查看详情',
        },
      })
      return warning ? { ok: true, warning, msgtype: 'textcard' } : { ok: true, msgtype: 'textcard' }
    } catch (err) {
      const we = toWecomError(err)
      // 企微明确拒绝 textcard（不支持/参数被拒）时回退纯文本；网络/超时直接失败
      if (!we.rejected) return { ok: false, error: we.message, errcode: we.errcode, errmsg: we.errmsg }
      logEvent('warn', '推送', '企业微信 textcard 未被接受，回退纯文本', `错误码 ${we.errcode ?? 'unknown'}`)
    }
  }

  // 3) 纯文本兜底
  try {
    warning = await sendPayload(cfg, {
      msgtype: 'text',
      text: { content: msg.text },
    })
    return warning ? { ok: true, warning, msgtype: 'text' } : { ok: true, msgtype: 'text' }
  } catch (err) {
    const we = toWecomError(err)
    return { ok: false, error: we.message, errcode: we.errcode, errmsg: we.errmsg }
  }
}

/** 发送一条结构化通知（news → textcard → 纯文本）；任何失败只返回脱敏结果，不抛异常 */
export async function sendWecomMessage(msg: FormattedMessage): Promise<WecomResult> {
  try {
    const cfgResult = readConfig()
    if (!cfgResult.ok) return { ok: false, error: cfgResult.error }
    if (rateLimited()) {
      logEvent('warn', '推送', '企业微信发送过于频繁，已跳过')
      return { ok: false, error: '推送过于频繁，请稍后再试' }
    }
    const result = await sendMessage(cfgResult.cfg, msg)
    if (result.ok) {
      if (result.warning) logEvent('warn', '推送', '企业微信发送提示', result.warning)
    } else {
      logEvent('warn', '推送', '企业微信发送失败', result.error)
    }
    return result
  } catch (err) {
    const we = toWecomError(err)
    logEvent('warn', '推送', '企业微信发送失败', we.message)
    return { ok: false, error: we.message, errcode: we.errcode, errmsg: we.errmsg }
  }
}

const AUDIO_EXT = /\.(flac|m4a|mp3|wav|ape|ogg|aac|alac)$/i

/** 用最近一条已完成、带公网封面的任务生成「下载完成」样张（验证 news 封面卡片） */
export async function sendWecomSampleDone(): Promise<WecomResult> {
  let row: TaskRow | undefined
  try {
    row = db
      .prepare("SELECT * FROM tasks WHERE status = 'done' AND cover LIKE 'http%' ORDER BY id DESC LIMIT 1")
      .get() as TaskRow | undefined
  } catch {
    row = undefined
  }
  if (!row) return { ok: false, error: '暂无可用于样张的已完成任务（需要带封面）' }

  const settings = getSettings()
  let sampleFile = row.file_path || ''
  let sampleSize = row.received_bytes || row.total_bytes || 0
  try {
    if (sampleFile && fs.existsSync(sampleFile)) {
      const st = fs.statSync(sampleFile)
      if (st.isDirectory()) {
        const audioFiles = fs
          .readdirSync(sampleFile)
          .filter((f) => AUDIO_EXT.test(f))
          .sort()
        // 目录型任务（整张专辑）：优先挑与标题同名的曲目，让样张字段一致
        const wanted = row.title.trim().toLowerCase()
        const picked = (wanted && audioFiles.find((f) => f.toLowerCase().includes(wanted))) || audioFiles[0]
        if (picked) {
          sampleFile = path.join(sampleFile, picked)
          sampleSize = fs.statSync(sampleFile).size
        }
      } else if (st.isFile()) {
        sampleSize = st.size
      }
    }
  } catch {
    /* ignore */
  }
  let audio: ProbeResult | undefined
  try {
    if (sampleFile && fs.existsSync(sampleFile) && fs.statSync(sampleFile).isFile()) {
      audio = await probe(sampleFile)
    }
  } catch {
    /* probe 失败不影响样张 */
  }

  const started = Date.parse(row.created_at)
  const finished = Date.parse(row.updated_at)
  const elapsed =
    Number.isFinite(started) && Number.isFinite(finished) && finished - started >= 1000 ? finished - started : undefined
  const itemPath = sampleFile || row.file_path || ''
  let relPath: string | undefined
  try {
    if (itemPath) {
      const rel = path.relative(settings.libraryPath, itemPath)
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relPath = rel
    }
  } catch {
    /* ignore */
  }
  const tagYear = /(\d{4})/.exec(audio?.tags?.date || '')?.[1]
  const tagTrack = /(\d+)/.exec(audio?.tags?.track || '')?.[1]
  const artists = row.artists || ''
  const albumArtistTag = audio?.tags?.albumArtist
  const albumArtist =
    artists.includes('/') ? artists.split('/')[0].trim() : albumArtistTag && albumArtistTag !== artists ? albumArtistTag : undefined

  const msg = formatEvent(
    {
      type: 'done',
      taskId: row.id,
      title: row.title,
      artists: row.artists || undefined,
      albumArtist,
      album: row.album || undefined,
      year: row.year || tagYear || undefined,
      trackNo: row.track_no || (tagTrack ? Number(tagTrack) : undefined),
      provider: row.provider,
      quality: row.quality || undefined,
      ext: itemPath ? path.extname(itemPath).slice(1).toLowerCase() || undefined : undefined,
      sizeBytes: sampleSize || undefined,
      elapsedMs: elapsed,
      trackDurationMs: audio?.duration ? Math.round(audio.duration * 1000) : row.duration_ms || undefined,
      bitRate: audio?.bitRate || undefined,
      sampleRate: audio?.sampleRate || undefined,
      bitsPerSample: audio?.bitsPerSample || undefined,
      hasLyric: audio?.tags?.hasLyric,
      via: 'direct',
      filePath: itemPath || undefined,
      relPath,
      coverSize: settings.coverSize,
      completedAt: row.updated_at,
      cover: row.cover || undefined,
    },
    resolveSiteUrl(),
  )
  const result = await sendWecomMessage(msg)
  if (result.ok) logEvent('info', '推送', '企业微信下载完成样张已发送')
  return result
}

/**
 * 发送测试消息（使用已保存的配置）。
 * sample === 'done' 时改为发送最近一条已完成任务的「下载完成」样张（带封面 news）
 */
export async function sendWecomTest(sample?: string): Promise<WecomResult> {
  if (sample === 'done') return sendWecomSampleDone()
  const result = await sendWecomMessage(formatTestMessage(resolveSiteUrl()))
  if (result.ok) logEvent('info', '推送', '企业微信测试消息已发送')
  return result
}

/** 事件通知：fire-and-forget，绝不阻塞或影响调用方 */
export function notifyEvent(ev: NotifyEvent): void {
  try {
    const s = getSettings()
    if (!s.wecomEnabled) return
    if ((ev.type === 'done' && !s.wecomNotifyDone) || (ev.type === 'failed' && !s.wecomNotifyFailed)) return
    if ((ev.type === 'subscription' || ev.type === 'subscriptionFailed') && !s.wecomNotifySubscription) return
    if (!claimOnce(eventKey(ev))) return
    const msg = formatEvent(ev, resolveSiteUrl())
    void sendWecomMessage(msg).catch(() => {
      /* sendWecomMessage 已兜底 */
    })
  } catch {
    /* 通知失败不影响主流程 */
  }
}
