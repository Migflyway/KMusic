import crypto from 'node:crypto'
import { logEvent } from '../logger.js'
import { getSettings, getWecomSecret, getRememberedBaseUrl, setRememberedBaseUrl } from '../settings.js'

const DEFAULT_API_BASE = 'https://qyapi.weixin.qq.com'
const REQUEST_TIMEOUT_MS = 10_000
const DEDUPE_TTL_MS = 7 * 24 * 3600_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX = 20
const MAX_MESSAGE_BYTES = 2048

export type WecomResult =
  | { ok: true; warning?: string }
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
    }
  | {
      type: 'failed'
      taskId: number
      title: string
      artists?: string
      provider?: string
      error?: string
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
  throw new WecomError('企业微信响应格式异常')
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
    if (!res.ok) throw new WecomError(`企业微信 HTTP 状态 ${res.status}`)
    const value = parseJsonObject(await res.text())
    const code = value.errcode
    if (code !== 0 || typeof value.access_token !== 'string' || !value.access_token) {
      throw new WecomError(`获取企业微信令牌失败，错误码 ${code ?? 'unknown'}`, code, sanitizeErrmsg(value.errmsg))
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
async function sendRaw(cfg: WecomConfig, content: string): Promise<string | undefined> {
  const key = configKey(cfg)
  // 企业微信自建应用 message/send 支持 markdown（≤2048 字节 UTF-8）
  const body = {
    touser: cfg.toUser,
    agentid: cfg.agentId,
    msgtype: 'markdown',
    markdown: { content: clipBytes(content, MAX_MESSAGE_BYTES) },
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
    if (!res.ok) throw new WecomError(`企业微信 HTTP 状态 ${res.status}`)
    const value = parseJsonObject(await res.text())
    const code = value.errcode
    if ((code === 40014 || code === 42001) && attempt === 0) {
      // 令牌失效/过期：清缓存后重试一次
      invalidateToken(key)
      continue
    }
    if (code !== 0) {
      throw new WecomError(`企业微信发送失败，错误码 ${code ?? 'unknown'}`, code, sanitizeErrmsg(value.errmsg))
    }
    if (value.invaliduser || value.invalidparty || value.invalidtag || value.unlicenseduser) {
      return '企业微信已接受消息，但部分接收人无效或无接口许可，请检查应用可见范围'
    }
    return undefined
  }
  throw new WecomError('企业微信令牌刷新后发送仍失败')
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

/** 动态文本清洗：折叠空白、截断、避免破坏 markdown 结构 */
function mdText(value: unknown, limit: number): string {
  const s = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  const clipped = s.length > limit ? s.slice(0, limit - 1) + '…' : s
  return clipped.replace(/\*/g, '＊').replace(/`/g, "'").replace(/\[/g, '［').replace(/\]/g, '］')
}

function quoteLines(lines: string[]): string {
  return lines
    .filter((l) => Boolean(l && l.trim()))
    .map((l) => `> ${l}`)
    .join('\n')
}

function joinSections(sections: string[]): string {
  return sections
    .filter((s) => Boolean(s && s.trim()))
    .join('\n\n')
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

function titleBlock(title?: string, artists?: string): string {
  const t = mdText(title, 60)
  const a = mdText(artists, 40)
  if (t && a) return `**${t}** · ${a}`
  if (t) return `**${t}**`
  if (a) return a
  return ''
}

function trailingLink(url: string, label: string): string {
  return url ? `[${label}](${url})` : ''
}

/** 生成事件消息的 markdown 文本（企业微信自建应用 markdown 子集） */
export function formatEventMarkdown(ev: NotifyEvent, site = ''): string {
  const base = normalizeOrigin(site)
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
      const album = mdText(ev.album, 40)
      const quote = quoteLines([
        album ? `专辑：${album}` : '',
        spec ? `规格：${spec}` : '',
      ])
      return clipBytes(
        joinSections([
          '### 🎵 下载完成',
          titleBlock(ev.title, ev.artists),
          quote,
          trailingLink(base ? `${base}/tasks?task=${ev.taskId}` : '', '在 KMusic 中查看 ›'),
        ]),
        MAX_MESSAGE_BYTES,
      )
    }
    case 'failed': {
      const quote = quoteLines([
        providerLabel(ev.provider) ? `来源：${providerLabel(ev.provider)}` : '',
        `原因：${mdText(ev.error || '未知错误', 300)}`,
      ])
      return clipBytes(
        joinSections([
          '### ⚠️ 下载失败',
          titleBlock(ev.title, ev.artists),
          quote,
          trailingLink(base ? `${base}/tasks?task=${ev.taskId}` : '', '在 KMusic 中查看 ›'),
        ]),
        MAX_MESSAGE_BYTES,
      )
    }
    case 'subscription': {
      const tracks = (ev.tracks || []).map((t) => mdText(t, 80)).filter(Boolean)
      const shown = tracks.slice(0, 8)
      const lines: string[] = [`新增 **${ev.queued}** 首`]
      if (ev.skipped && ev.skipped > 0) lines.push(`跳过 ${ev.skipped} 首（已存在或命中屏蔽词）`)
      for (const t of shown) lines.push(`· ${t}`)
      if (ev.queued > shown.length) lines.push(`… 等共 ${ev.queued} 首`)
      if (!tracks.length && ev.message) lines.push(mdText(ev.message, 120))
      return clipBytes(
        joinSections([
          '### 🔔 订阅更新',
          titleBlock(ev.name),
          quoteLines(lines),
          trailingLink(base ? `${base}/playlists` : '', '在 KMusic 中查看 ›'),
        ]),
        MAX_MESSAGE_BYTES,
      )
    }
    case 'subscriptionFailed': {
      return clipBytes(
        joinSections([
          '### ⚠️ 订阅扫描失败',
          titleBlock(ev.name),
          quoteLines([`原因：${mdText(ev.error || '未知错误', 300)}`]),
          trailingLink(base ? `${base}/playlists` : '', '在 KMusic 中查看 ›'),
        ]),
        MAX_MESSAGE_BYTES,
      )
    }
  }
}

export function formatTestMessage(site = '', now = new Date()): string {
  const base = normalizeOrigin(site)
  const time = formatTime(now)
  return clipBytes(
    joinSections([
      '### ✅ 企业微信推送测试',
      '**KMusic** 已成功连接企业微信',
      quoteLines(['下载完成 · 下载失败 · 订阅更新', time ? `发送时间：${time}` : '']),
      trailingLink(base, '打开 KMusic ›'),
    ]),
    MAX_MESSAGE_BYTES,
  )
}

function eventKey(ev: NotifyEvent): string {
  if (ev.type === 'done' || ev.type === 'failed') return `task:${ev.taskId}`
  return `sub:${ev.subscriptionId}:${ev.scanAt}`
}

// ---------- 对外接口 ----------
/** 发送一条 markdown 消息；任何失败只返回脱敏结果，不抛异常 */
export async function sendWecomMarkdown(content: string): Promise<WecomResult> {
  try {
    const cfgResult = readConfig()
    if (!cfgResult.ok) return { ok: false, error: cfgResult.error }
    if (rateLimited()) {
      logEvent('warn', '推送', '企业微信发送过于频繁，已跳过')
      return { ok: false, error: '推送过于频繁，请稍后再试' }
    }
    const warning = await sendRaw(cfgResult.cfg, content)
    if (warning) logEvent('warn', '推送', '企业微信发送提示', warning)
    return warning ? { ok: true, warning } : { ok: true }
  } catch (err) {
    const we = toWecomError(err)
    logEvent('warn', '推送', '企业微信发送失败', we.message)
    return { ok: false, error: we.message, errcode: we.errcode, errmsg: we.errmsg }
  }
}

/** 发送测试消息（使用已保存的配置） */
export async function sendWecomTest(): Promise<WecomResult> {
  const result = await sendWecomMarkdown(formatTestMessage(resolveSiteUrl()))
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
    const content = formatEventMarkdown(ev, resolveSiteUrl())
    void sendWecomMarkdown(content).catch(() => {
      /* sendWecomMarkdown 已兜底 */
    })
  } catch {
    /* 通知失败不影响主流程 */
  }
}
