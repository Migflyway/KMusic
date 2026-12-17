import crypto from 'node:crypto'
import { upsertAccount } from '../../accountStore.js'
import { sleep, UA } from '../../util/http.js'
import type { ProviderAccount } from '../registry.js'

const APPID = 1005
const SRCAPPID = 2919
const CLIENTVER = 20489
const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
const ANDROID_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB\n-----END PUBLIC KEY-----`
const LOGIN_KEY = '90b8382a1bb4ccdcf063102053fd75b8'
const LOGIN_IV = 'f063102053fd75b8'
const RANDOM_ALPHA = '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ'

const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex')

function randomString(len: number): string {
  return Array.from({ length: len }, () => RANDOM_ALPHA[Math.floor(Math.random() * RANDOM_ALPHA.length)]).join('')
}

function qs(params: Record<string, unknown>): string {
  return new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string])).toString()
}

function signWeb(params: Record<string, unknown>, data = ''): string {
  const str = Object.keys(params)
    .map((key) => `${key}=${params[key]}`)
    .sort()
    .join('')
  return md5(`${WEB_SALT}${str}${data}${WEB_SALT}`)
}

function signAndroid(params: Record<string, unknown>, data = ''): string {
  const str = Object.keys(params)
    .sort()
    .map((key) => `${key}=${typeof params[key] === 'object' ? JSON.stringify(params[key]) : params[key]}`)
    .join('')
  return md5(`${ANDROID_SALT}${str}${data}${ANDROID_SALT}`)
}

function signParamsKey(data: string | number): string {
  return md5(`${APPID}${ANDROID_SALT}${CLIENTVER}${data}`)
}

function cipherAlg(key: Buffer): string {
  if (key.length === 16) return 'aes-128-cbc'
  if (key.length === 24) return 'aes-192-cbc'
  return 'aes-256-cbc'
}

function aesEncryptRaw(data: unknown, key: string, iv: string, format: 'hex' | 'base64'): string {
  const keyBuf = Buffer.from(key, 'utf8')
  const cipher = crypto.createCipheriv(cipherAlg(keyBuf), keyBuf, Buffer.from(iv, 'utf8'))
  const plain = typeof data === 'string' ? data : JSON.stringify(data)
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString(format)
}

function aesDecryptRaw(payload: string, key: string, iv: string, format: 'hex' | 'base64'): string {
  const keyBuf = Buffer.from(key, 'utf8')
  const decipher = crypto.createDecipheriv(cipherAlg(keyBuf), keyBuf, Buffer.from(iv, 'utf8'))
  return Buffer.concat([decipher.update(Buffer.from(payload, format)), decipher.final()]).toString('utf8')
}

/** 设备注册/响应使用的 AES：6 位随机串 → md5 前后 16 字节拆成 key/iv，密文 base64 */
function playlistAesEncrypt(data: unknown): { key: string; str: string } {
  const key = randomString(6).toLowerCase()
  const h = md5(key)
  return { key, str: aesEncryptRaw(data, h.slice(0, 16), h.slice(16, 32), 'base64') }
}

function playlistAesDecrypt(payload: string, key: string): any {
  const h = md5(key)
  const text = aesDecryptRaw(payload, h.slice(0, 16), h.slice(16, 32), 'base64')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** login_by_token 等接口使用的随机派生 AES-256-CBC（密文 hex） */
function derivedAesEncrypt(data: unknown): { key: string; str: string } {
  const tempKey = randomString(16).toLowerCase()
  const h = md5(tempKey) // 32 字节 utf8 作为 AES-256 key，iv 取后 16 字节
  return { key: tempKey, str: aesEncryptRaw(data, h, h.slice(16), 'hex') }
}

function derivedAesDecrypt(payload: string, tempKey: string): string {
  const h = md5(tempKey)
  return aesDecryptRaw(payload, h, h.slice(16), 'hex')
}

let rsaCache: { n: bigint; e: bigint; bytes: number } | null = null
function rsaPublic(): { n: bigint; e: bigint; bytes: number } {
  if (rsaCache) return rsaCache
  const key = crypto.createPublicKey(PUBLIC_KEY).export({ format: 'jwk' }) as { n: string; e: string }
  const n = BigInt('0x' + Buffer.from(key.n, 'base64url').toString('hex'))
  const e = BigInt('0x' + Buffer.from(key.e, 'base64url').toString('hex'))
  rsaCache = { n, e, bytes: 128 }
  return rsaCache
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  let b = base % mod
  let x = exp
  while (x > 0n) {
    if (x & 1n) result = (result * b) % mod
    b = (b * b) % mod
    x >>= 1n
  }
  return result
}

/** 标准 RSA-PKCS1 v1.5 加密（设备注册 p 字段），返回小写 hex */
function rsaPkcs1(data: unknown): string {
  const plain = Buffer.from(JSON.stringify(data), 'utf8')
  return crypto.publicEncrypt({ key: PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING }, plain).toString('hex')
}

/** 零填充 raw RSA（login_by_token 的 pk、用户信息接口的 p 字段），返回定长 hex */
function rsaRawZeroPadded(data: unknown): string {
  const { n, e, bytes } = rsaPublic()
  const plain = Buffer.from(JSON.stringify(data), 'utf8')
  const padded = Buffer.alloc(bytes)
  plain.copy(padded, 0, 0, Math.min(plain.length, bytes))
  const m = BigInt('0x' + padded.toString('hex'))
  return modPow(m, e, n).toString(16).padStart(bytes * 2, '0')
}

export interface KugouAccountPayload {
  token: string
  userid: string
  dfid: string
  mid: string
  guid: string
  dev?: string
  vip_token?: string
  vip_type?: number
  is_vip?: number
  nickname?: string
  avatar?: string
  vip?: number
}

export function parseKugouPayload(cookie: string): KugouAccountPayload | null {
  if (!cookie || !cookie.trim().startsWith('{')) return null
  try {
    const p = JSON.parse(cookie)
    if (!p || typeof p !== 'object' || !p.token || !p.userid) return null
    return {
      token: String(p.token),
      userid: String(p.userid),
      dfid: String(p.dfid || ''),
      mid: String(p.mid || ''),
      guid: String(p.guid || ''),
      dev: p.dev ? String(p.dev) : undefined,
      vip_token: p.vip_token ? String(p.vip_token) : '',
      vip_type: Number(p.vip_type || 0),
      is_vip: p.is_vip !== undefined ? Number(p.is_vip) : undefined,
      nickname: p.nickname ? String(p.nickname) : undefined,
      avatar: p.avatar ? String(p.avatar) : undefined,
      vip: p.vip !== undefined ? Number(p.vip) : undefined,
    }
  } catch {
    return null
  }
}

function deviceHeaders(dfid: string, mid: string, clienttime: number): Record<string, string> {
  return {
    dfid,
    mid,
    clienttime: String(clienttime),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  }
}

async function registerDevice(guid: string, mid: string): Promise<string> {
  const clienttime = Math.floor(Date.now() / 1000)
  const dataMap = {
    availableRamSize: 4983533568,
    availableRomSize: 48114719,
    availableSDSize: 48114717,
    basebandVer: '',
    batteryLevel: 100,
    batteryStatus: 3,
    brand: 'Redmi',
    buildSerial: 'unknown',
    device: 'marble',
    imei: guid,
    imsi: '',
    manufacturer: 'Xiaomi',
    uuid: guid,
    accelerometer: false,
    accelerometerValue: '',
    gravity: false,
    gravityValue: '',
    gyroscope: false,
    gyroscopeValue: '',
    light: false,
    lightValue: '',
    magnetic: false,
    magneticValue: '',
    orientation: false,
    orientationValue: '',
    pressure: false,
    pressureValue: '',
    step_counter: false,
    step_counterValue: '',
    temperature: false,
    temperatureValue: '',
  }
  const enc = playlistAesEncrypt(dataMap)
  const p = rsaPkcs1({ aes: enc.key, uid: 0, token: '' })
  const params: Record<string, unknown> = {
    dfid: '-',
    mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime,
    part: 1,
    platid: 1,
    p,
  }
  params.signature = signAndroid(params, enc.str)
  const res = await fetch(`https://userservice.kugou.com/risk/v3/r_register_dev?${qs(params)}`, {
    method: 'POST',
    headers: { 'User-Agent': ANDROID_UA, 'Content-Type': 'application/json; charset=utf-8' },
    body: enc.str,
    signal: AbortSignal.timeout(15_000),
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let body: any
  try {
    body = playlistAesDecrypt(buf.toString('base64'), enc.key)
  } catch {
    throw new Error(`酷狗设备注册失败（返回无法解密，HTTP ${res.status}）`)
  }
  const dfid = body?.data?.dfid
  if (body?.status !== 1 || !dfid) {
    const detail = String(body?.msg || body?.message || body?.error || '').trim()
    throw new Error(
      `酷狗设备注册失败${body?.error_code ? `（${body.error_code}${detail ? ` ${detail}` : ''}）` : detail ? `（${detail}）` : ''}`,
    )
  }
  return String(dfid)
}

export interface KugouQrPublic {
  id: string
  status: 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'ok' | 'error'
  qr: string
  message?: string
  accountId?: number
  nickname?: string
  avatar?: string
  vip?: number
}

interface KugouQrSession extends KugouQrPublic {
  qrcode: string
  dfid: string
  mid: string
  guid: string
  dev: string
  createdAt: number
  polling: boolean
}

const sessions = new Map<string, KugouQrSession>()

function toPublic(s: KugouQrSession): KugouQrPublic {
  return {
    id: s.id,
    status: s.status,
    qr: s.qr,
    message: s.message,
    accountId: s.accountId,
    nickname: s.nickname,
    avatar: s.avatar,
    vip: s.vip,
  }
}

export async function createQrSession(): Promise<KugouQrPublic> {
  const guid = crypto.randomUUID()
  const mid = BigInt('0x' + md5(guid)).toString()
  // 设备注册接口偶发限流/失败，重试几次再放弃
  let dfid = ''
  let lastErr: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      dfid = await registerDevice(guid, mid)
      break
    } catch (err) {
      lastErr = err
      if (attempt < 2) await sleep(600 * (attempt + 1))
    }
  }
  if (!dfid) throw lastErr instanceof Error ? lastErr : new Error('酷狗设备注册失败')

  const clienttime = Math.floor(Date.now() / 1000)
  const params: Record<string, unknown> = {
    dfid,
    mid,
    uuid: '-',
    appid: 1001,
    clientver: CLIENTVER,
    clienttime,
    type: 1,
    plat: 4,
    srcappid: SRCAPPID,
    qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${APPID}&`,
  }
  params.signature = signWeb(params)
  const res = await fetch(`https://login-user.kugou.com/v2/qrcode?${qs(params)}`, {
    headers: { 'User-Agent': UA, ...deviceHeaders(dfid, mid, clienttime) },
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`酷狗二维码接口返回异常：${text.slice(0, 80)}`)
  }
  const key = body?.data?.qrcode
  if (body?.status !== 1 || !key) {
    throw new Error(`获取酷狗登录二维码失败${body?.error_code ? `（${body.error_code}）` : ''}`)
  }
  const rawImg = String(body?.data?.qrcode_img || '')
  if (!rawImg) throw new Error('酷狗未返回二维码图片')
  const qr = rawImg.startsWith('data:') ? rawImg : `data:image/png;base64,${rawImg}`
  const session: KugouQrSession = {
    id: crypto.randomUUID(),
    status: 'waiting',
    qr,
    qrcode: String(key),
    dfid,
    mid,
    guid,
    dev: randomString(10).toUpperCase(),
    createdAt: Date.now(),
    polling: false,
    message: '请使用酷狗音乐 App 扫码',
  }
  sessions.set(session.id, session)
  return toPublic(session)
}

interface KugouError extends Error {
  code?: number
}

function upstreamError(body: any, fallback: string): KugouError {
  const code = Number(body?.error_code || body?.errcode || 0) || undefined
  const msg = String(body?.message || body?.msg || body?.error || '').trim()
  const err = new Error(msg || (code ? `${fallback}（${code}）` : fallback)) as KugouError
  err.code = code
  return err
}

async function callLoginByToken(payload: KugouAccountPayload): Promise<KugouAccountPayload> {
  const dateNow = Date.now()
  const p3 = aesEncryptRaw({ clienttime: Math.floor(dateNow / 1000), token: payload.token }, LOGIN_KEY, LOGIN_IV, 'hex')
  const encryptParams = derivedAesEncrypt({})
  const pk = rsaRawZeroPadded({ clienttime_ms: dateNow, key: encryptParams.key })
  const dataMap = {
    dfid: payload.dfid || '-',
    p3,
    plat: 1,
    t1: 0,
    t2: 0,
    t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
    pk,
    params: encryptParams.str,
    userid: payload.userid || '0',
    clienttime_ms: dateNow,
  }
  const clienttime = Math.floor(dateNow / 1000)
  const params: Record<string, unknown> = {
    dfid: payload.dfid || '-',
    mid: payload.mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime,
    token: payload.token,
    userid: payload.userid,
  }
  const bodyStr = JSON.stringify(dataMap)
  params.signature = signAndroid(params, bodyStr)
  const res = await fetch(`http://login.user.kugou.com/v5/login_by_token?${qs(params)}`, {
    method: 'POST',
    headers: {
      'User-Agent': ANDROID_UA,
      'Content-Type': 'application/json; charset=utf-8',
      ...deviceHeaders(payload.dfid || '-', payload.mid, clienttime),
    },
    body: bodyStr,
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`酷狗登录态刷新返回异常：${text.slice(0, 80)}`)
  }
  if (Number(body?.status) !== 1) throw upstreamError(body, '酷狗登录态刷新失败')
  const data: any = { ...(body?.data || {}) }
  if (data.secu_params) {
    try {
      const dec = derivedAesDecrypt(String(data.secu_params), encryptParams.key)
      try {
        const parsed = JSON.parse(dec)
        if (parsed && typeof parsed === 'object') Object.assign(data, parsed)
      } catch {
        if (dec) data.token = dec
      }
    } catch {
      /* 解密失败时保留响应里的 token */
    }
  }
  const next: KugouAccountPayload = {
    ...payload,
    token: String(data.token || payload.token),
    userid: String(data.userid || payload.userid),
    vip_token: String(data.vip_token ?? payload.vip_token ?? ''),
    vip_type: Number(data.vip_type ?? payload.vip_type ?? 0),
    is_vip: data.is_vip !== undefined ? Number(data.is_vip) : payload.is_vip,
  }
  return next
}

interface KugouProfileInfo {
  nickname?: string
  avatar?: string
  vip?: number
}

async function fetchUserInfo(payload: KugouAccountPayload): Promise<KugouProfileInfo> {
  const clienttime = Date.now()
  const p = rsaRawZeroPadded({ clienttime, token: payload.token }).toUpperCase()
  const dataMap = {
    p,
    appid: APPID,
    mid: payload.mid,
    clientver: CLIENTVER,
    source: 0,
    clienttime,
    uuid: '-',
    userid: Number(payload.userid),
    key: signParamsKey(clienttime),
  }
  const ctSec = Math.floor(clienttime / 1000)
  const params: Record<string, unknown> = {
    dfid: payload.dfid || '-',
    mid: payload.mid,
    uuid: '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: ctSec,
    token: payload.token,
    userid: payload.userid,
  }
  const bodyStr = JSON.stringify(dataMap)
  params.signature = signAndroid(params, bodyStr)
  const res = await fetch(`http://relation.user.kugou.com/v1/get_my_userinfo?${qs(params)}`, {
    method: 'POST',
    headers: {
      'User-Agent': ANDROID_UA,
      'Content-Type': 'application/json; charset=utf-8',
      ...deviceHeaders(payload.dfid || '-', payload.mid, ctSec),
    },
    body: bodyStr,
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`酷狗用户信息返回异常：${text.slice(0, 80)}`)
  }
  if (Number(body?.status) !== 1) throw upstreamError(body, '获取酷狗用户信息失败')
  const d = body?.data || {}
  const nickname = String(d.nickname || d.nick_name || d.user_name || d.username || '').trim()
  const avatar = String(d.pic || d.pic_url || d.avatar || d.headimg || d.img || '').trim()
  // get_my_userinfo 通常不带 vip 字段（svip_level 是历史等级，不代表当前有效会员），
  // 这里只在接口明确返回时取值，否则留空由 v5/login_by_token 的 is_vip/vip_type 决定
  const rawVip = d.vip_type ?? d.vipType ?? d.vip ?? d.is_vip
  return {
    nickname: nickname || undefined,
    avatar: avatar || undefined,
    vip: rawVip !== undefined ? (Number(rawVip) > 0 ? 1 : 0) : undefined,
  }
}

function vipFromPayload(payload: KugouAccountPayload): number | undefined {
  if (payload.is_vip !== undefined || payload.vip_type !== undefined) {
    return Number(payload.is_vip || 0) > 0 || Number(payload.vip_type || 0) > 0 ? 1 : 0
  }
  return payload.vip
}

function saveAccount(payload: KugouAccountPayload, info: KugouProfileInfo): { accountId: number; nickname: string; avatar: string; vip: number } {
  const nickname = info.nickname || payload.nickname || `酷狗 ${payload.userid}`
  const avatar = info.avatar || payload.avatar || ''
  const vip = info.vip ?? vipFromPayload(payload) ?? 0
  const stored: KugouAccountPayload = { ...payload, nickname, avatar, vip }
  const accountId = upsertAccount('kugou', String(payload.userid), { nickname, avatar, vip }, JSON.stringify(stored))
  return { accountId, nickname, avatar, vip }
}

export async function pollQrSession(id: string): Promise<KugouQrPublic> {
  const s = sessions.get(id)
  if (!s) throw new Error('二维码会话不存在')
  if (s.status === 'ok' || s.status === 'expired' || s.status === 'error') return toPublic(s)
  if (s.polling) return toPublic(s)
  s.polling = true
  try {
    const clienttime = Math.floor(Date.now() / 1000)
    // 注意：出码（/v2/qrcode）用 appid=1001，但轮询查询登录结果必须用 APPID（1005），
    // 否则签发的 token 会绑定到 1001，后续 v5/login_by_token 与网关取链都会返回 20018（平台不匹配）
    const params: Record<string, unknown> = {
      dfid: s.dfid,
      mid: s.mid,
      uuid: '-',
      appid: APPID,
      clientver: CLIENTVER,
      clienttime,
      plat: 4,
      srcappid: SRCAPPID,
      qrcode: s.qrcode,
      dev: s.dev,
    }
    params.signature = signWeb(params)
    const res = await fetch(`https://login-user.kugou.com/v2/get_userinfo_qrcode?${qs(params)}`, {
      headers: { 'User-Agent': UA, ...deviceHeaders(s.dfid, s.mid, clienttime) },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let body: any
    try {
      body = JSON.parse(text)
    } catch {
      throw new Error(`酷狗扫码状态返回异常：${text.slice(0, 80)}`)
    }
    if (Number(body?.status) !== 1) throw upstreamError(body, '酷狗扫码状态查询失败')
    const d = body?.data || {}
    const st = Number(d.status)
    if (st === 0) {
      s.status = 'expired'
      s.message = '二维码已失效，请重新获取'
    } else if (st === 2) {
      s.status = 'scanned'
      s.message = '已扫码，请在酷狗音乐 App 中确认登录'
    } else if (st === 4) {
      const token = String(d.token || '')
      const userid = String(d.userid || '')
      if (!token || !userid) throw new Error('酷狗授权成功但未返回登录凭据')
      s.status = 'confirmed'
      let payload: KugouAccountPayload = {
        token,
        userid,
        dfid: s.dfid,
        mid: s.mid,
        guid: s.guid,
        dev: s.dev,
        vip_token: String(d.vip_token || ''),
        vip_type: Number(d.vip_type || 0),
      }
      let info: KugouProfileInfo = {}
      try {
        payload = await callLoginByToken(payload)
      } catch {
        /* 刷新失败时先用扫码返回的 token */
      }
      try {
        info = await fetchUserInfo(payload)
      } catch {
        /* 昵称头像允许降级 */
      }
      const saved = saveAccount(payload, info)
      s.status = 'ok'
      s.accountId = saved.accountId
      s.nickname = saved.nickname
      s.avatar = saved.avatar
      s.vip = saved.vip
      s.qr = ''
    } else {
      s.status = 'waiting'
      s.message = '请使用酷狗音乐 App 扫码'
    }
  } catch (err) {
    s.status = 'error'
    s.message = err instanceof Error ? err.message : '酷狗扫码登录失败'
  } finally {
    s.polling = false
  }
  return toPublic(s)
}

/** 判断一个上游错误是否明确表示登录态失效（20017=未登录/20018=平台或 token 不匹配/20001） */
function isAuthFailure(err: unknown): boolean {
  const e = err as KugouError
  if (!e) return false
  if (e.code === 20017 || e.code === 20018 || e.code === 20001) return true
  if (e.code === 20010 || e.code === 20006) return false
  return /token|登录|login|未登录|过期|20017/i.test(e.message || '')
}

function isNetworkError(err: unknown): boolean {
  const e = err as Error
  return !!e && /返回异常|timeout|fetch failed|abort|network|ECONN|ENOTFOUND/i.test(e.message || '')
}

/** 校验登录态并尽量刷新 token；供账号检测/定时保活/registry.profile 使用 */
export async function getProfile(account: ProviderAccount): Promise<{ nickname: string; avatar: string; vip: number }> {
  const payload = parseKugouPayload(account.cookie)
  if (!payload) throw new Error('酷狗音乐登录态无效，请重新扫码登录')
  let current = payload

  let info: KugouProfileInfo | null = null
  let infoErr: unknown = null
  try {
    info = await fetchUserInfo(current)
  } catch (err) {
    infoErr = err
  }

  // 刷新 token 成功本身也说明登录态有效（v5/login_by_token），并可顺带延长有效期
  let refreshOk = false
  let refreshErr: unknown = null
  try {
    const refreshed = await callLoginByToken(current)
    if (refreshed.token) {
      current = { ...current, ...refreshed }
      refreshOk = true
    }
  } catch (err) {
    refreshErr = err
  }

  if (!info && !refreshOk) {
    const errs = [infoErr, refreshErr]
    if (errs.some((e) => isAuthFailure(e))) throw new Error('酷狗音乐登录态已失效，请重新扫码登录')
    if (errs.some((e) => isNetworkError(e))) {
      // 网络抖动：保留已有登录态，不刷新资料
      return {
        nickname: current.nickname || `酷狗 ${current.userid}`,
        avatar: current.avatar || '',
        vip: current.vip ?? vipFromPayload(current) ?? 0,
      }
    }
    const first = (infoErr || refreshErr) as Error
    throw new Error(`酷狗音乐登录态校验失败：${first?.message || '未知错误'}`)
  }

  // 刷新后如果之前资料没拿到，用新 token 再试一次
  if (!info && refreshOk) {
    try {
      info = await fetchUserInfo(current)
    } catch {
      /* 资料拿不到不影响登录态有效 */
    }
  }

  const merged: KugouProfileInfo = {
    nickname: info?.nickname || current.nickname || `酷狗 ${current.userid}`,
    avatar: info?.avatar || current.avatar || '',
    vip: info?.vip ?? vipFromPayload(current) ?? current.vip ?? 0,
  }
  saveAccount(current, merged)
  return { nickname: merged.nickname || '', avatar: merged.avatar || '', vip: merged.vip || 0 }
}
