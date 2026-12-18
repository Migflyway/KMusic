import { fetchJson, HttpError, sleep, UA } from '../../util/http.js'
import { resizeCover } from '../../util/covers.js'
import type { AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Quality, Track } from '../../types.js'

/**
 * 酷我音乐 provider。
 *
 * 用的是酷我自家对外的 web / h5 接口（非官方，随时可能变）：
 * - 搜索/歌手/专辑：search.kuwo.cn 的 r.s 接口，返回单引号包裹的类 JSON 文本，需要先归一化
 * - 取播放直链：优先走酷我车机通道 mobi.kuwo.cn/mobi.s（convert_url_with_sign，匿名可用，
 *   可拿 2000kflac/320kmp3/128kmp3，VIP 曲目也可拿到完整文件）；失败再退回 antiserver.kuwo.cn/anti.s
 * - 歌词：m.kuwo.cn/newh5/singles/songinfoandlrc，必须带 Referer 否则 301
 *
 * 注意：酷我返回的字段是「全大写 + 下划线」风格，且字符串里带 &nbsp; 实体，统一在 mapSong 里清洗。
 */

const SEARCH_BASE = 'http://search.kuwo.cn/r.s'
const MOBI_BASE = 'https://mobi.kuwo.cn/mobi.s'
const MOBI_SOURCE = 'kwplayercar_ar_6.0.0.9_B_jiakong_vh.apk'
const H5_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36',
  Referer: 'http://m.kuwo.cn/',
  Accept: 'application/json, text/plain, */*',
}

/** 酷我返回的是单引号 + 部分未加引号键的伪 JSON，先做最小归一化再解析 */
function parseLoose(text: string): any {
  const trimmed = text.trim()
  if (!trimmed) throw new HttpError('酷我返回空内容', 502)
  // 先按标准 JSON 试一次
  try {
    return JSON.parse(trimmed)
  } catch {
    /* 落到宽松解析 */
  }
  // 单引号转双引号；但要避免把内容里的单引号也换掉，这里按「冒号后紧跟单引号」的形态替换
  const normalized = trimmed
    .replace(/([{,]\s*)'([^']*)'(\s*:)/g, '$1"$2"$3')
    .replace(/:\s*'((?:[^'\\]|\\.)*)'/g, (_m, v) => `:${JSON.stringify(v)}`)
  return JSON.parse(normalized)
}

function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** 酷我封面路径有两种：完整 URL 或 `240/xxx.jpg` 这种相对路径 */
function coverUrl(raw: string, size = 500): string {
  const v = String(raw || '').trim()
  if (!v) return ''
  if (/^https?:\/\//i.test(v)) return resizeCover(v, size)
  // web_albumpic_short 形如 120/s4s56/58/291211030.jpg
  const path = v.replace(/^\d+\//, '')
  return resizeCover(`https://img2.kuwo.cn/star/albumcover/${path}`, size)
}

function artistPic(raw: string, size = 300): string {
  const v = String(raw || '').trim()
  if (!v) return ''
  if (/^https?:\/\//i.test(v)) return resizeCover(v, size)
  const path = v.replace(/^\d+\//, '')
  return resizeCover(`https://img2.kuwo.cn/star/artist/${path}`, size)
}

function mapSong(item: any): Track {
  const rid = String(item?.DC_TARGETID || item?.MUSICRID || '').replace(/^MUSIC_/i, '')
  const title = decodeEntities(item?.SONGNAME || item?.NAME || '')
  const artistRaw = decodeEntities(item?.ARTIST || '')
  const artists = artistRaw
    .split(/\s*&\s*|\s*\/\s*|\s*、\s*/)
    .map((a) => a.trim())
    .filter(Boolean)
  return {
    provider: 'kuwo',
    id: rid,
    title,
    artists: artists.length ? artists : ['未知歌手'],
    album: decodeEntities(item?.ALBUM || ''),
    albumId: String(item?.ALBUMID || '') === '0' ? '' : String(item?.ALBUMID || ''),
    durationMs: Number(item?.DURATION || 0) * 1000,
    // 酷我搜索接口不返回专辑封面（web_albumpic_short 恒为空），只有艺人图；
    // 用艺人图兜底，缺失时留空，由上层跨平台刮削补封面。
    cover: coverUrl(item?.web_albumpic_short || item?.PICPATH || '') ||
      artistPic(item?.web_artistpic_short || ''),
    trackNo: Number(item?.TRACK || 0) || undefined,
    year: String(item?.RELEASEDATE || '').slice(0, 4) || undefined,
    // 车机通道可匿名获取 320K MP3 与 FLAC（VIP/付费曲目也可拿到完整文件）
    qualities: ['flac', '320', '128'] as Quality[],
    vipOnly: String(item?.PAY || '0') !== '0',
  }
}

async function getJson(url: string, headers: Record<string, string> = {}, attempts = 3): Promise<any> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers } })
      if (!res.ok) throw new HttpError(`上游返回 ${res.status}`, 502)
      const text = await res.text()
      return parseLoose(text)
    } catch (err) {
      lastError = err
      await sleep(200 * (i + 1))
    }
  }
  throw lastError
}

export async function searchSongs(keyword: string, page = 1, pageSize = 30): Promise<Track[]> {
  const url =
    `${SEARCH_BASE}?all=${encodeURIComponent(keyword)}&ft=music&itemset=web_2013&client=kt` +
    `&pn=${page - 1}&rn=${pageSize}&rformat=json&encoding=utf8&rver=2`
  const data = await getJson(url)
  const list = data?.abslist || []
  return list.map(mapSong).filter((t: Track) => t.id)
}

export async function searchAlbums(keyword: string): Promise<AlbumSummary[]> {
  const url =
    `${SEARCH_BASE}?all=${encodeURIComponent(keyword)}&ft=album&itemset=web_2013&client=kt` +
    `&pn=0&rn=30&rformat=json&encoding=utf8&rver=2`
  const data = await getJson(url)
  // 专辑搜索结果放在 albumlist，不是 abslist
  const list = data?.albumlist || []
  return list
    .map((a: any) => ({
      id: String(a.albumid || a.ALBUMID || a.DC_TARGETID || ''),
      name: decodeEntities(a.album || a.ALBUM || a.name || ''),
      artist: decodeEntities(a.artist || a.ARTIST || ''),
      cover: coverUrl(a.albumpic || a.web_albumpic_short || a.artistpic || ''),
      year: String(a.releasedate || a.RELEASEDATE || '').slice(0, 4) || undefined,
      trackCount: Number(a.songcnt || a.SONGCNT || 0) || undefined,
    }))
    .filter((a: AlbumSummary) => a.id && a.name)
}

export async function searchArtists(keyword: string): Promise<ArtistSummary[]> {
  const url =
    `${SEARCH_BASE}?artist=${encodeURIComponent(keyword)}&ft=artist&itemset=web_2013&client=kt` +
    `&pn=0&rn=30&rformat=json&encoding=utf8&rver=2`
  const data = await getJson(url)
  const list = data?.abslist || []
  return list
    .map((a: any) => ({
      id: String(a.ARTISTID || a.artistid || ''),
      name: decodeEntities(a.ARTIST || a.artist || ''),
      avatar: artistPic(a.web_artistpic_short || a.PICPATH || ''),
      songCount: Number(a.HIT || a.SONGNUM || 0) || undefined,
      albumCount: Number(a.ALBUMNUM || 0) || undefined,
    }))
    .filter((a: ArtistSummary) => a.id && a.name)
}

/** 按歌手 id 拉歌曲列表（酷我 r.s 的 ft=music + artist 参数） */
async function artistSongs(artistId: string, limit = 50): Promise<Track[]> {
  const url =
    `${SEARCH_BASE}?artistid=${encodeURIComponent(artistId)}&ft=music&itemset=web_2013&client=kt` +
    `&pn=0&rn=${limit}&rformat=json&encoding=utf8&rver=2&sortby=1`
  const data = await getJson(url).catch(() => null)
  const list = data?.abslist || []
  return list.map(mapSong).filter((t: Track) => t.id)
}

export async function getAlbumDetail(id: string): Promise<AlbumDetail> {
  const url =
    `${SEARCH_BASE}?albumid=${encodeURIComponent(id)}&ft=music&itemset=web_2013&client=kt` +
    `&pn=0&rn=200&rformat=json&encoding=utf8&rver=2`
  const data = await getJson(url)
  const list = (data?.abslist || []).map(mapSong).filter((t: Track) => t.id)
  if (!list.length) throw new HttpError('专辑不存在或暂无曲目', 404)
  const first = list[0]
  return {
    id,
    name: first.album || '未知专辑',
    artist: first.artists[0] || '',
    cover: first.cover,
    trackCount: list.length,
    tracks: list,
  }
}

export async function getArtistDetail(id: string): Promise<ArtistDetail> {
  const songs = await artistSongs(id)
  const info = songs[0]
  // 歌手名从搜索结果里取更可靠；头像走 r.s 的 ft=artist 精确匹配
  let name = info?.artists[0] || ''
  let avatar = ''
  try {
    const hit = await getJson(
      `${SEARCH_BASE}?artist=${encodeURIComponent(name || id)}&ft=artist&pn=0&rn=1&rformat=json&encoding=utf8&rver=2`,
    )
    const a = hit?.abslist?.[0]
    if (a) {
      name = decodeEntities(a.ARTIST || a.artist || name)
      avatar = artistPic(a.web_artistpic_short || a.PICPATH || '')
    }
  } catch {
    /* 头像拿不到不影响主流程 */
  }
  return { id, name: name || '未知歌手', avatar, songs, albums: [] }
}

interface CarCandidate {
  br: string
  /** 期望音质 */
  quality: Quality
  /** 允许的格式与最低码率（用于过滤被降级的 48k AAC 等） */
  formats: string[]
  minBitrate?: number
}

const CAR_CANDIDATES: Record<string, CarCandidate[]> = {
  flac: [
    { br: '2000kflac', quality: 'flac', formats: ['flac'], minBitrate: 500 },
    { br: '320kmp3', quality: '320', formats: ['mp3'], minBitrate: 256 },
    { br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'], minBitrate: 96 },
  ],
  '320': [
    { br: '320kmp3', quality: '320', formats: ['mp3'], minBitrate: 256 },
    { br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'], minBitrate: 96 },
  ],
  '128': [{ br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'], minBitrate: 96 }],
}

function carLadderFor(quality: Quality): CarCandidate[] {
  if (quality === 'hires' || quality === 'flac') return CAR_CANDIDATES.flac
  if (quality === '320') return CAR_CANDIDATES['320']
  return CAR_CANDIDATES['128']
}

/** 酷我车机通道取链：convert_url_with_sign 匿名即可返回 CDN 直链 */
async function carUrl(rid: string, candidate: CarCandidate): Promise<{ url: string; format: string; bitrate: number } | null> {
  const params = new URLSearchParams({
    f: 'web',
    source: MOBI_SOURCE,
    from: 'PC',
    type: 'convert_url_with_sign',
    br: candidate.br,
    rid,
    user: `C_APK_guanwang_${Date.now()}`,
  })
  let data: any
  try {
    const res = await fetch(`${MOBI_BASE}?${params.toString()}`, {
      headers: { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return null
    data = JSON.parse(await res.text())
  } catch {
    return null
  }
  const d = data?.data
  const url = typeof d?.url === 'string' && /^https?:\/\//i.test(d.url) ? d.url : ''
  if (Number(data?.code) !== 200 || !url) return null
  const format = String(d.format || '').toLowerCase()
  const bitrate = Number(d.bitrate || 0)
  if (format && !candidate.formats.includes(format)) return null
  if (candidate.minBitrate && bitrate && bitrate < candidate.minBitrate) return null
  return { url, format, bitrate }
}

function actualQuality(candidate: CarCandidate, format: string, bitrate: number): { quality: Quality; ext: string } {
  if (format === 'flac' || bitrate >= 1000) return { quality: 'flac', ext: 'flac' }
  if (format === 'mp3') {
    if (bitrate >= 256 || candidate.quality === '320') return { quality: '320', ext: 'mp3' }
    return { quality: '128', ext: 'mp3' }
  }
  if (format === 'aac' || format === 'm4a') return { quality: '128', ext: 'm4a' }
  return candidate.quality === 'flac'
    ? { quality: 'flac', ext: 'flac' }
    : candidate.quality === '320'
      ? { quality: '320', ext: 'mp3' }
      : { quality: '128', ext: 'mp3' }
}

/** 最近一次取链失败的原因（VIP/试听片段/下架等），供 unavailableReason 使用 */
const failures = new Map<string, string>()
function rememberFailure(id: string, reason: string) {
  if (!failures.has(id) && failures.size >= 200) {
    const oldest = failures.keys().next().value
    if (oldest) failures.delete(oldest)
  }
  failures.set(id, reason)
}

/** 检测返回的地址是否是 VIP 曲目的短试听片段（按文件大小估算，保守按 128K 码率） */
async function isPreviewClip(url: string, durationMs: number): Promise<boolean> {
  if (durationMs <= 30_000) return false
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return false
    const len = Number(res.headers.get('content-length') || 0)
    if (!len) return false
    const expected = (durationMs / 1000) * (128_000 / 8)
    return len < expected * 0.6
  } catch {
    return false
  }
}

const TONE: Record<Quality, string[]> = {
  hires: ['flac', 'mp3'],
  flac: ['flac', 'mp3'],
  '320': ['mp3'],
  '128': ['mp3'],
}
const FORMAT_BY_TONE: Record<string, string> = { flac: 'flac', mp3: 'mp3' }

/** antiserver 兜底取链（仅在车机通道全部失败时使用） */
async function antiserverUrl(id: string, quality: Quality) {
  const rid = `MUSIC_${String(id).replace(/^MUSIC_/i, '')}`
  for (const fmt of TONE[quality] || ['mp3']) {
    const url = `http://antiserver.kuwo.cn/anti.s?type=convert_url&format=${fmt}&response=url&rid=${rid}`
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'http://m.kuwo.cn/' } })
      if (!res.ok) continue
      const text = (await res.text()).trim()
      if (!/^https?:\/\//i.test(text)) continue
      const ext = FORMAT_BY_TONE[fmt] || 'mp3'
      const actual: Quality = ext === 'flac' ? 'flac' : quality === 'hires' || quality === 'flac' ? '320' : quality
      return { url: text, ext, quality: actual }
    } catch {
      continue
    }
  }
  return null
}

/**
 * 取播放直链：优先酷我车机通道（2000kflac → 320kmp3 → 128kmp3，过滤 48k AAC 降级），
 * 全部失败再退回 antiserver；拿不到返回 null，由上层提示。
 */
export async function getUrl(id: string, quality: Quality, durationMs = 0) {
  const cleanId = String(id).replace(/^MUSIC_/i, '')
  let preview = false
  for (const candidate of carLadderFor(quality)) {
    const got = await carUrl(cleanId, candidate)
    if (!got) continue
    if (await isPreviewClip(got.url, durationMs)) {
      preview = true
      continue
    }
    failures.delete(cleanId)
    const actual = actualQuality(candidate, got.format, got.bitrate)
    return { url: got.url, ext: actual.ext, quality: actual.quality }
  }
  const fallback = await antiserverUrl(cleanId, quality)
  if (fallback) {
    failures.delete(cleanId)
    return fallback
  }
  rememberFailure(
    cleanId,
    preview
      ? '该歌曲在酷我音乐仅返回试听片段（可能受版权/付费限制）'
      : '酷我音乐未返回可用播放地址（可能已下架或版权受限）',
  )
  return null
}

export async function unavailableReason(id: string): Promise<string | null> {
  return failures.get(String(id).replace(/^MUSIC_/i, '')) || '该歌曲在酷我音乐未返回可用播放地址（可能已下架或版权受限）'
}

/**
 * 歌词。酷我自家的 m.kuwo 接口不稳定（会随机返回 301「音乐查询失败」），
 * 所以先试原接口，失败再走 LRCLIB 公共歌词库兜底（按「歌名 + 艺人」匹配）。
 */
export async function getLyric(id: string, title?: string, artist?: string): Promise<string | null> {
  const musicId = String(id).replace(/^MUSIC_/i, '')
  const url = `http://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(musicId)}`
  const headers = {
    ...H5_HEADERS,
    Referer: `http://m.kuwo.cn/newh5app/play_detail/${musicId}`,
  }
  try {
    const res = await fetch(url, { headers })
    if (res.ok) {
      const data = parseLoose(await res.text())
      const lines = data?.data?.lrclist
      if (Array.isArray(lines) && lines.length) {
        const body = lines
          .map((l: any) => {
            const sec = Number(l.time || 0)
            if (!Number.isFinite(sec)) return ''
            const mm = Math.floor(sec / 60)
            const ss = (sec % 60).toFixed(2).padStart(5, '0')
            return `[${String(mm).padStart(2, '0')}:${ss}]${l.lineLyric || ''}`
          })
          .filter(Boolean)
          .join('\n')
        if (body) return body
      }
    }
  } catch {
    /* 落到 LRCLIB */
  }
  return lyricFromLrclib(title, artist)
}

/** LRCLIB 公共歌词库兜底（酷我自家歌词接口时常 301） */
async function lyricFromLrclib(title?: string, artist?: string): Promise<string | null> {
  const t = String(title || '').trim()
  if (!t) return null
  const q = `${t} ${String(artist || '').trim()}`.trim()
  try {
    const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    })
    if (!res.ok) return null
    const list = (await res.json()) as any[]
    if (!Array.isArray(list) || !list.length) return null
    // 优先带同步歌词（syncedLyrics）的条目
    const synced = list.find((x) => typeof x?.syncedLyrics === 'string' && x.syncedLyrics.trim())
    if (synced) return String(synced.syncedLyrics).trim()
    const plain = list.find((x) => typeof x?.plainLyrics === 'string' && x.plainLyrics.trim())
    return plain ? String(plain.plainLyrics).trim() : null
  } catch {
    return null
  }
}

export async function getPlaylist(id: string) {
  const url =
    `${SEARCH_BASE}?playlistid=${encodeURIComponent(id)}&ft=music&itemset=web_2013&client=kt` +
    `&pn=0&rn=200&rformat=json&encoding=utf8&rver=2`
  const data = await getJson(url)
  const list = (data?.abslist || []).map(mapSong).filter((t: Track) => t.id)
  return { name: decodeEntities(data?.NAME || data?.name || '酷我歌单'), tracks: list }
}

export async function getUserPlaylists() {
  // 酷我的「我的歌单」需要登录 cookie，当前实现不做，返回空
  return [] as { id: string; name: string; cover: string; count: number }[]
}

/** 读 cookie 里的一个字段（值可能被 encodeURIComponent 过） */
function cookieValue(cookie: string, name: string): string {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookie || '')
  if (!m) return ''
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

export async function getProfile(cookie: string) {
  // 扫码登录成功后的 cookie 形如 uid=...; sid=...; nickname=...; avatar=...; vip=...
  const uid = cookieValue(cookie, 'uid')
  return {
    nickname: cookieValue(cookie, 'nickname') || (uid ? `酷我音乐 ${uid}` : '酷我账号'),
    avatar: cookieValue(cookie, 'avatar'),
    vip: Number(cookieValue(cookie, 'vip')) > 0 ? 1 : 0,
    uid,
  }
}

// ===== 扫码登录 =====
// 酷我 PC 客户端扫码登录协议（i.kuwo.cn/qrlogin/*，纯 HTTP GET，不需签名）：
//   1) GET /qrlogin/token?devId=...&devName=PC&src=mbox&devResolution=1024*768&from=pc&devType=PC → { token }
//   2) GET /qrlogin/qrcode/pc/<token>                       → 二维码图片字节（JPEG）
//   3) GET /qrlogin/check/<token>                           → ret=0 且 uid/sid → 已确认（userInfo.nickName）
//      GET /qrlogin/check/checkScan/<token>                  → ret=0 → 已扫码待确认
//      GET /qrlogin/check/checkCancel/<token>                → ret=0 → 已取消/过期
//   不是以上情况（如 ret=1001）→ 等待扫码

const KW_QR_BASE = 'http://i.kuwo.cn'

/** 设备随机串（32 位字母数字），进程内固定复用 */
let kwQrDevIdCache = ''
function kwQrDevId(): string {
  if (!kwQrDevIdCache) {
    const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    kwQrDevIdCache = Array.from({ length: 32 }, () => charset[Math.floor(Math.random() * charset.length)]).join('')
  }
  return kwQrDevIdCache
}

export interface KwQrCheck {
  status: 'waiting' | 'scanned' | 'expired' | 'confirmed'
  uid?: string
  sid?: string
  nickname?: string
  avatar?: string
  vip?: number
}

export async function qrCreate(): Promise<{ key: string; qr: string }> {
  const q = new URLSearchParams({
    devId: kwQrDevId(),
    devName: 'PC',
    src: 'mbox',
    devResolution: '1024*768',
    from: 'pc',
    devType: 'PC',
  })
  const data = await fetchJson<any>(`${KW_QR_BASE}/qrlogin/token?${q.toString()}`, { timeoutMs: 15_000 })
  const token = String(data?.token || '').trim()
  if (!token) throw new HttpError('获取酷我二维码失败', 502)
  const res = await fetch(`${KW_QR_BASE}/qrlogin/qrcode/pc/${encodeURIComponent(token)}`, {
    headers: { 'User-Agent': UA },
  })
  if (!res.ok) throw new HttpError(`酷我二维码图片返回 ${res.status}`, 502)
  const buf = Buffer.from(await res.arrayBuffer())
  return { key: token, qr: `data:image/jpeg;base64,${buf.toString('base64')}` }
}

export async function qrCheck(token: string): Promise<KwQrCheck> {
  const t = encodeURIComponent(token)
  const check = await fetchJson<any>(`${KW_QR_BASE}/qrlogin/check/${t}`, { timeoutMs: 15_000 }).catch(() => null)
  if (Number(check?.ret) === 0) {
    const uid = String(check?.uid ?? '')
    const sid = String(check?.sid ?? '')
    if (uid && uid !== '0' && sid && sid !== '0') {
      const info = check?.userInfo || {}
      return {
        status: 'confirmed',
        uid,
        sid,
        nickname: String(info.nickName ?? info.name ?? '').trim() || `酷我 ${uid}`,
        avatar: String(info.pic ?? ''),
        vip: Number(info.vip ?? 0) > 0 ? 1 : 0,
      }
    }
  }
  const scanned = await fetchJson<any>(`${KW_QR_BASE}/qrlogin/check/checkScan/${t}`, { timeoutMs: 15_000 }).catch(() => null)
  if (Number(scanned?.ret) === 0 && String(scanned?.token ?? '') === token) return { status: 'scanned' }
  const cancel = await fetchJson<any>(`${KW_QR_BASE}/qrlogin/check/checkCancel/${t}`, { timeoutMs: 15_000 }).catch(() => null)
  if (Number(cancel?.ret) === 0 && String(cancel?.token ?? '') === token) return { status: 'expired' }
  return { status: 'waiting' }
}
