import { config } from './config.js'
import { getSetting, setSetting } from './db.js'
import { decrypt, encrypt } from './crypto.js'
import type { Quality } from './types.js'

export interface Settings {
  libraryPath: string
  template: string
  quality: Quality
  coverSize: number
  blockWords: string[]
  hideBlocked: boolean
  fallback: boolean
  appleFallback: boolean
  writeNfo: boolean
  writeLrc: boolean
  embedCover: boolean
  embedLyrics: boolean
  concurrency: number
  downloadAccountId: number | null
  // Apple Music：内置 apple-music-dl 引擎 + wrapper（FairPlay 解密）
  appleWrapperUrl: string
  appleAlacDir: string
  appleAtmosDir: string
  appleAacDir: string
  appleStorefront: string
  appleCodec: string
  appleDualDownload: boolean
  appleConvertFlac: boolean
  appleFlacCompat: boolean
  appleLyricType: string
  appleLyricFormat: string
  appleEmbedLyric: boolean
  appleSaveLrc: boolean
  appleCoverSize: string
  // 企业微信推送（自建应用消息）；corp_secret 单独加密存储，不放在 settings JSON 里
  wecomEnabled: boolean
  wecomCorpId: string
  wecomAgentId: string
  wecomToUser: string
  wecomApiBase: string
  /** KMusic 对外访问地址（用于消息里的跳转链接，如 http://nas:8090；留空则自动使用最近访问地址） */
  wecomSiteUrl: string
  wecomNotifyDone: boolean
  wecomNotifyFailed: boolean
  wecomNotifySubscription: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  libraryPath: config.musicDir,
  template: '{artist}/{album}/{track:02d} - {title}',
  quality: 'flac',
  coverSize: 800,
  blockWords: ['伴奏', '消音', 'KTV', '铃声', '试听片段'],
  hideBlocked: false,
  fallback: true,
  appleFallback: false,
  writeNfo: true,
  writeLrc: true,
  embedCover: true,
  embedLyrics: true,
  concurrency: 2,
  downloadAccountId: null,
  appleWrapperUrl: 'http://127.0.0.1:12340',
  appleAlacDir: '/music/Apple/Lossless',
  appleAtmosDir: '/music/Apple/Atmos',
  appleAacDir: '/music/Apple/AAC',
  appleStorefront: 'cn',
  appleCodec: 'alac',
  appleDualDownload: true,
  appleConvertFlac: true,
  appleFlacCompat: true,
  appleLyricType: 'syllable',
  appleLyricFormat: 'lrc',
  appleEmbedLyric: true,
  appleSaveLrc: true,
  appleCoverSize: '3000x3000',
  wecomEnabled: false,
  wecomCorpId: '',
  wecomAgentId: '',
  wecomToUser: '',
  wecomApiBase: 'https://qyapi.weixin.qq.com',
  wecomSiteUrl: '',
  wecomNotifyDone: true,
  wecomNotifyFailed: true,
  wecomNotifySubscription: true,
}

export function getSettings(): Settings {
  return { ...DEFAULT_SETTINGS, ...getSetting<Partial<Settings>>('settings', {}) }
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next = { ...getSettings(), ...patch }
  setSetting('settings', next)
  return next
}

const WECOM_SECRET_KEY = 'wecomSecretEnc'

function getWecomSecretEnc(): string {
  return getSetting<string>(WECOM_SECRET_KEY, '')
}

export function isWecomSecretSet(): boolean {
  return Boolean(getWecomSecretEnc())
}

/** 读取明文 Secret（仅在发送消息时内部使用，绝不外露） */
export function getWecomSecret(): string {
  const enc = getWecomSecretEnc()
  if (!enc) return ''
  try {
    return decrypt(enc)
  } catch {
    return ''
  }
}

/** 写入加密后的 Secret；空值不覆盖旧值 */
export function setWecomSecret(plain: string): void {
  const value = plain.trim()
  if (!value) return
  setSetting(WECOM_SECRET_KEY, encrypt(value))
}

/** 对外返回的设置：不含 Secret 明文/密文，只暴露是否已设置 */
export function getPublicSettings(): Settings & { wecomSecretSet: boolean } {
  return { ...getSettings(), wecomSecretSet: isWecomSecretSet() }
}

const PUBLIC_BASE_KEY = 'publicBaseUrl'

/** 最近一次从浏览器请求头记录到的 KMusic 对外地址 */
export function getRememberedBaseUrl(): string {
  return getSetting<string>(PUBLIC_BASE_KEY, '')
}

export function setRememberedBaseUrl(url: string): void {
  if (!url) return
  if (getSetting<string>(PUBLIC_BASE_KEY, '') === url) return
  setSetting(PUBLIC_BASE_KEY, url)
}
