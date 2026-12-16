import crypto from 'node:crypto'
import { logEvent } from '../logger.js'
import { db } from '../db.js'
import { getSettings, getWecomSecret, getRememberedBaseUrl, setRememberedBaseUrl } from '../settings.js'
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

export type WecomResult =
  | { ok: true; warning?: string; msgtype?: 'news' | 'textcard' | 'text' }
  | { ok: false; error: string; errcode?: number; errmsg?: string }

export type NotifyEvent =
  | {
      type: 'done'
      taskId: number
      title: string
      artists?: string
      album?: string
      provider?: string
      quality?: string
      sizeBytes?: number
      durationMs?: number
      filePath?: string
      /** 公网可访问的封面图 URL（平台 CDN），用于 news 卡片 */
      cover?: string
    }
  | {
      type: 'failed'
      taskId: number
      title: string
      artists?: string
      provider?: string
      error?: string
      cover?: string
    }
  | {
      type: 'subscription'
      subscriptionId: number
      name: string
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

function formatTime(d: Date): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d)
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

/** 一条消息的统一结构：news（有公网封面+链接时）→ textcard → 纯文本回退 */
export interface FormattedMessage {
  /** textcard 标题（≤128 字节） */
  title: string
  /** textcard 描述 HTML 片段（≤512 字节）：<div class="normal"> / <div class="gray"> */
  description: string
  /** news 图文标题（≤128 字节） */
  newsTitle: string
  /** news 图文描述（纯文本，≤512 字节） */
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

/** 轻量探测封面图是否可访问且为图片（不跟随到非图片响应，超时 4.5s） */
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

function buildMessage(
  title: string,
  lines: CardLine[],
  url: string,
  textBody: string[],
  news?: { title?: string; lines?: string[]; picurl?: string },
): FormattedMessage {
  const cleanUrl = url && Buffer.byteLength(url, 'utf8') <= MAX_CARD_URL_BYTES ? url : ''
  const plainLines = textBody.map((l) => l.trim()).filter(Boolean)
  if (cleanUrl) plainLines.push(`在 KMusic 中查看：${cleanUrl}`)
  const newsLines = (news?.lines || lines.map((l) => l.text)).map((l) => l.trim()).filter(Boolean)
  const newsDescRaw = newsLines.join('\n')
  return {
    title: cardTitle(title),
    description: buildCardDescription(lines),
    newsTitle: cardTitle(news?.title || title),
    newsDescription: clipBytes(newsDescRaw, MAX_NEWS_DESC_BYTES),
    picurl: cleanUrl ? normalizePicUrl(news?.picurl) : '',
    url: cleanUrl,
    text: clipBytes(plainLines.join('\n'), MAX_TEXT_BYTES),
  }
}

/** 生成事件消息（news + textcard 字段 + 纯文本回退） */
export function formatEvent(ev: NotifyEvent, site = ''): FormattedMessage {
  const base = normalizeOrigin(site)
  const person = (title?: string, artists?: string) => {
    const t = plainText(title, 60)
    const a = plainText(artists, 40)
    return t && a ? `${t} - ${a}` : t || a
  }
  switch (ev.type) {
    case 'done': {
      const spec = [
        qualityLabel(ev.quality),
        providerLabel(ev.provider),
        formatSize(ev.sizeBytes),
        ev.durationMs !== undefined ? `用时 ${formatDuration(ev.durationMs)}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
      const album = plainText(ev.album, 40)
      const name = person(ev.title, ev.artists)
      const lines: CardLine[] = [
        { text: name },
        ...(album ? [{ text: `专辑：${album}`, gray: true }] : []),
        ...(spec ? [{ text: `规格：${spec}`, gray: true }] : []),
      ]
      const text = [
        '🎵 KMusic 下载完成',
        name,
        ...(album ? [`专辑：${album}`] : []),
        ...(spec ? [`规格：${spec}`] : []),
      ]
      const newsLines = [
        '已下载完成',
        ...(album ? [`专辑：${album}`] : []),
        ...(spec ? [spec] : []),
      ]
      return buildMessage(
        `🎵 下载完成 · ${name}`,
        lines,
        base ? `${base}/tasks?task=${ev.taskId}` : '',
        text,
        { title: name || '🎵 下载完成', lines: newsLines, picurl: ev.cover },
      )
    }
    case 'failed': {
      const name = person(ev.title, ev.artists)
      const source = providerLabel(ev.provider)
      const reason = plainText(ev.error || '未知错误', 260)
      const lines: CardLine[] = [
        { text: name },
        ...(source ? [{ text: `来源：${source}`, gray: true }] : []),
        { text: `原因：${reason}`, gray: true },
      ]
      const text = [
        '⚠️ KMusic 下载失败',
        name,
        ...(source ? [`来源：${source}`] : []),
        `原因：${reason}`,
      ]
      const newsLines = [...(source ? [`来源：${source}`] : []), `原因：${reason}`]
      return buildMessage(
        `⚠️ 下载失败 · ${name}`,
        lines,
        base ? `${base}/tasks?task=${ev.taskId}` : '',
        text,
        { title: `⚠️ 下载失败 · ${name}`, lines: newsLines, picurl: ev.cover },
      )
    }
    case 'subscription': {
      const name = plainText(ev.name, 60) || '订阅'
      const tracks = (ev.tracks || []).map((t) => plainText(t, 60)).filter(Boolean)
      const shown = tracks.slice(0, 6)
      const summary = `新增 ${ev.queued} 首${ev.skipped && ev.skipped > 0 ? ` · 跳过 ${ev.skipped} 首` : ''}`
      const lines: CardLine[] = [{ text: summary }]
      if (shown.length) {
        for (const t of shown) lines.push({ text: `· ${t}`, gray: true })
        if (ev.queued > shown.length) lines.push({ text: `… 等共 ${ev.queued} 首`, gray: true })
      } else if (ev.message) {
        lines.push({ text: plainText(ev.message, 80), gray: true })
      }
      const text = ['🔔 KMusic 订阅更新', name, summary, ...shown.map((t) => `· ${t}`)]
      if (ev.queued > shown.length) text.push(`… 等共 ${ev.queued} 首`)
      return buildMessage(
        `🔔 订阅更新 · ${name}`,
        lines,
        base ? `${base}/playlists` : '',
        text,
        { title: `🔔 订阅更新 · ${name}`, lines: lines.map((l) => l.text), picurl: ev.cover },
      )
    }
    case 'subscriptionFailed': {
      const name = plainText(ev.name, 60) || '订阅'
      const reason = plainText(ev.error || '未知错误', 260)
      const lines: CardLine[] = [{ text: name }, { text: `原因：${reason}`, gray: true }]
      const text = ['⚠️ KMusic 订阅扫描失败', name, `原因：${reason}`]
      return buildMessage(`⚠️ 订阅扫描失败 · ${name}`, lines, base ? `${base}/playlists` : '', text)
    }
  }
}

export function formatTestMessage(site = '', now = new Date()): FormattedMessage {
  const base = normalizeOrigin(site)
  const time = formatTime(now)
  const lines: CardLine[] = [
    { text: 'KMusic 企业微信推送配置已生效' },
    { text: '可接收：下载完成 · 下载失败 · 订阅更新', gray: true },
    ...(time ? [{ text: `发送时间：${time}`, gray: true }] : []),
  ]
  const text = [
    '✅ KMusic 企业微信推送测试',
    'KMusic 企业微信推送配置已生效',
    '可接收：下载完成 · 下载失败 · 订阅更新',
    ...(time ? [`发送时间：${time}`] : []),
  ]
  return buildMessage('✅ KMusic 企业微信推送测试', lines, base, text)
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
  const started = Date.parse(row.created_at)
  const finished = Date.parse(row.updated_at)
  const elapsed = Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : undefined
  const msg = formatEvent(
    {
      type: 'done',
      taskId: row.id,
      title: row.title,
      artists: row.artists || undefined,
      album: row.album || undefined,
      provider: row.provider,
      quality: row.quality || undefined,
      sizeBytes: row.received_bytes || row.total_bytes || undefined,
      durationMs: elapsed,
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
