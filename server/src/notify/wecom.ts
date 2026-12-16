import crypto from 'node:crypto'
import { logEvent } from '../logger.js'
import { getSettings, getWecomSecret } from '../settings.js'

const DEFAULT_API_BASE = 'https://qyapi.weixin.qq.com'
const REQUEST_TIMEOUT_MS = 10_000
const DEDUPE_TTL_MS = 7 * 24 * 3600_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX = 20

export type WecomResult =
  | { ok: true; warning?: string }
  | { ok: false; error: string; errcode?: number; errmsg?: string }

export type NotifyEvent =
  | {
      type: 'done'
      taskId: number
      title: string
      artists?: string
      provider?: string
      quality?: string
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

// ---------- 发送 ----------
async function sendRaw(cfg: WecomConfig, content: string): Promise<string | undefined> {
  const key = configKey(cfg)
  const body = {
    touser: cfg.toUser,
    agentid: cfg.agentId,
    msgtype: 'text',
    text: { content: clipBytes(content, 2048) },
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

function clipChars(text: string, limit: number): string {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > limit ? s.slice(0, limit - 1) + '…' : s
}

function titleLine(title: string, artists?: string): string {
  return artists ? `${title} - ${artists}` : title
}

function formatEvent(ev: NotifyEvent): string {
  switch (ev.type) {
    case 'done': {
      const lines = ['🎵 KMusic 下载完成', titleLine(ev.title, ev.artists)]
      const meta: string[] = []
      if (ev.provider) meta.push(`来源：${PROVIDER_LABEL[ev.provider] || ev.provider}`)
      if (ev.quality) meta.push(`音质：${ev.quality}`)
      if (meta.length) lines.push(meta.join(' · '))
      if (ev.filePath) lines.push(`文件：${clipChars(ev.filePath, 300)}`)
      return lines.join('\n')
    }
    case 'failed': {
      const lines = ['⚠️ KMusic 下载失败', titleLine(ev.title, ev.artists)]
      if (ev.provider) lines.push(`来源：${PROVIDER_LABEL[ev.provider] || ev.provider}`)
      lines.push(`原因：${clipChars(ev.error || '未知错误', 400)}`)
      return lines.join('\n')
    }
    case 'subscription':
      return [
        '🔔 KMusic 订阅更新',
        ev.name,
        ev.message || `新增 ${ev.queued} 首`,
      ].join('\n')
    case 'subscriptionFailed':
      return ['⚠️ KMusic 订阅扫描失败', ev.name, `原因：${clipChars(ev.error || '未知错误', 400)}`].join('\n')
  }
}

function eventKey(ev: NotifyEvent): string {
  if (ev.type === 'done' || ev.type === 'failed') return `task:${ev.taskId}`
  return `sub:${ev.subscriptionId}:${ev.scanAt}`
}

// ---------- 对外接口 ----------
/** 发送一条纯文本消息；任何失败只返回脱敏结果，不抛异常 */
export async function sendWecomText(content: string): Promise<WecomResult> {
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
  const result = await sendWecomText('✅ KMusic 企业微信推送测试\n如果你收到这条消息，说明推送配置已生效。')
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
    const content = formatEvent(ev)
    void sendWecomText(content).catch(() => {
      /* sendWecomText 已兜底 */
    })
  } catch {
    /* 通知失败不影响主流程 */
  }
}
