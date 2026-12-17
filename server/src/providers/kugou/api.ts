import crypto from 'node:crypto'
import { fetchJson, HttpError, sleep } from '../../util/http.js'
import { resizeCover } from '../../util/covers.js'
import type { AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Quality, Track } from '../../types.js'
import type { ProviderAccount } from '../registry.js'
import { parseKugouPayload } from './login.js'

const HEADERS = { Referer: 'https://www.kugou.com/' }
const MOBILE = 'http://mobilecdn.kugou.com/api/v3'
const GATEWAY = 'https://gateway.kugou.com'
const GATEWAY_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'
const ANDROID_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex')

async function getJson<T = any>(url: string, init: RequestInit = {}): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetchJson<T>(url, { ...init, headers: { ...HEADERS, ...(init.headers as Record<string, string>) } })
    } catch (err) {
      lastError = err
      await sleep(250 * (attempt + 1))
    }
  }
  throw lastError
}

function cleanText(input: unknown): string {
  return String(input ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

function coverUrl(template: string | undefined, size = 400): string {
  if (!template) return ''
  const url = String(template).replace('{size}', String(size)).replace(/^http:\/\//, 'https://')
  return resizeCover(url, size)
}

function artistNames(raw: unknown): string[] {
  const list = cleanText(raw)
    .split(/\s*(?:&|、|;|\/)\s*/)
    .map((x) => x.trim())
    .filter(Boolean)
  return list.length ? list : ['未知歌手']
}

function parseHashes(mediaMid?: string): { h320: string; hSq: string } {
  const [a = '', b = ''] = String(mediaMid || '').split('|')
  return { h320: a.toLowerCase(), hSq: b.toLowerCase() }
}

function hashKey(hash: unknown): string {
  return String(hash || '').trim().toLowerCase()
}

function mapSong(s: any): Track {
  const hash = hashKey(s.hash)
  const h320 = hashKey(s['320hash'])
  const hSq = hashKey(s.sqhash)
  const sqSize = Number(s.sqfilesize || 0)
  const size320 = Number(s['320filesize'] || 0)
  const qualities: Quality[] = []
  if (hSq && sqSize > 0) qualities.push('flac')
  if (h320 && size320 > 0) qualities.push('320')
  qualities.push('128')
  const payPlay = Number(s.pay_type || 0)
  const privilege = Number(s.privilege || 0)
  return {
    provider: 'kugou',
    id: hash,
    title: cleanText(s.songname || s.songname_original || s.filename || ''),
    artists: artistNames(s.singername),
    album: cleanText(s.album_name || ''),
    albumId: s.album_id && String(s.album_id) !== '0' ? String(s.album_id) : '',
    durationMs: Number(s.duration || 0) * 1000,
    cover: coverUrl(s.trans_param?.union_cover, 400),
    mediaMid: h320 || hSq ? `${h320}|${hSq}` : undefined,
    qualities,
    vipOnly: payPlay !== 0 || privilege > 0,
    payPlay,
  }
}

function mapAlbumSong(s: any, album: { id: string; name: string; artist: string; cover: string; year?: string }, index: number): Track {
  const filename = cleanText(s.filename)
  let title = cleanText(s.songname || '')
  let artist = album.artist
  if (!title && filename) {
    const prefix = album.artist ? `${album.artist} - ` : ''
    if (prefix && filename.startsWith(prefix)) {
      title = filename.slice(prefix.length).trim()
    } else {
      const idx = filename.indexOf(' - ')
      if (idx > 0) {
        artist = filename.slice(0, idx).trim()
        title = filename.slice(idx + 3).trim()
      } else {
        title = filename
      }
    }
  }
  if (!artist) {
    const idx = filename.indexOf(' - ')
    if (idx > 0) artist = filename.slice(0, idx).trim()
  }
  const hash = hashKey(s.hash)
  const h320 = hashKey(s['320hash'])
  const hSq = hashKey(s.sqhash)
  const qualities: Quality[] = []
  if (hSq && Number(s.sqfilesize || 0) > 0) qualities.push('flac')
  if (h320 && Number(s['320filesize'] || 0) > 0) qualities.push('320')
  qualities.push('128')
  return {
    provider: 'kugou',
    id: hash,
    title: title || filename || '未知歌曲',
    artists: artistNames(artist || s.singername),
    album: album.name,
    albumId: album.id,
    durationMs: Number(s.duration || 0) * 1000,
    cover: album.cover,
    trackNo: index + 1,
    year: album.year,
    mediaMid: h320 || hSq ? `${h320}|${hSq}` : undefined,
    qualities,
    vipOnly: Number(s.pay_type || 0) !== 0 || Number(s.privilege || 0) > 0,
    payPlay: Number(s.pay_type || 0),
  }
}

export async function search(keyword: string, page = 1, pageSize = 30): Promise<Track[]> {
  const url = `${MOBILE}/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=${page}&pagesize=${pageSize}&showtype=1`
  const data = await getJson<any>(url)
  const list = data?.data?.info || []
  return list.map(mapSong).filter((t: Track) => t.id)
}

export async function searchAlbums(keyword: string): Promise<AlbumSummary[]> {
  const url = `${MOBILE}/search/album?keyword=${encodeURIComponent(keyword)}&page=1&pagesize=20`
  const data = await getJson<any>(url)
  return (data?.data?.info || []).map((a: any) => ({
    id: String(a.albumid || ''),
    name: cleanText(a.albumname),
    artist: cleanText(a.singername),
    cover: coverUrl(a.imgurl, 300),
    year: (String(a.publishtime || '').slice(0, 4) || undefined) as string | undefined,
    trackCount: Number(a.songcount || 0),
  })).filter((a: AlbumSummary) => a.id)
}

export async function searchArtists(keyword: string): Promise<ArtistSummary[]> {
  const url = `${MOBILE}/search/singer?keyword=${encodeURIComponent(keyword)}&page=1&pagesize=20`
  const data = await getJson<any>(url)
  const list = Array.isArray(data?.data) ? data.data : data?.data?.info || []
  return list.map((a: any) => ({
    id: String(a.singerid || ''),
    name: cleanText(a.singername),
    avatar: '',
  })).filter((a: ArtistSummary) => a.id)
}

export async function getAlbumDetail(albumid: string): Promise<AlbumDetail> {
  const [info, songs] = await Promise.all([
    getJson<any>(`${MOBILE}/album/info?albumid=${encodeURIComponent(albumid)}&version=9108`),
    getJson<any>(`${MOBILE}/album/song?albumid=${encodeURIComponent(albumid)}&page=1&pagesize=200&version=9108`),
  ])
  const d = info?.data
  if (!d) throw new HttpError('专辑不存在或未公开', 404)
  const name = cleanText(d.albumname)
  const artist = cleanText(d.singername)
  const cover = coverUrl(d.imgurl, 800)
  const year = String(d.publishtime || '').slice(0, 4) || undefined
  const tracks = (songs?.data?.info || []).map((s: any, i: number) =>
    mapAlbumSong(s, { id: String(albumid), name, artist, cover, year }, i),
  )
  return {
    id: String(albumid),
    name,
    artist,
    cover,
    year,
    trackCount: Number(d.songcount || tracks.length),
    desc: cleanText(d.intro || ''),
    tracks,
  }
}

export async function getArtistDetail(singerid: string): Promise<ArtistDetail> {
  const info = await getJson<any>(`${MOBILE}/singer/info?singerid=${encodeURIComponent(singerid)}`).catch(() => null)
  const d = info?.data || {}
  const name = cleanText(d.singername)
  const [songs, albums] = name
    ? await Promise.all([search(name, 1, 30).catch(() => [] as Track[]), searchAlbums(name).catch(() => [] as AlbumSummary[])])
    : [[] as Track[], [] as AlbumSummary[]]
  return {
    id: String(singerid),
    name,
    avatar: coverUrl(d.imgurl, 300),
    songCount: Number(d.songcount || songs.length),
    albumCount: Number(d.albumcount || albums.length),
    brief: cleanText(d.profile || d.intro || ''),
    songs,
    albums: albums.slice(0, 24),
  }
}

interface TrackerResult {
  url: string
  ext: string
  quality: Quality
}

/** 酷狗公开播放地址（trackercdn）：key = md5(hash + "kgcloudv2")，br=p(128) / hq(320) / sq(FLAC) */
async function tracker(hash: string, br: 'p' | 'hq' | 'sq'): Promise<TrackerResult | null> {
  if (!hash) return null
  const key = md5(hash + 'kgcloudv2')
  const url = `http://trackercdn.kugou.com/i/v2/?key=${key}&hash=${encodeURIComponent(hash)}&br=${br}&appid=1005&pid=2&cmd=25&behavior=play`
  let data: any
  try {
    data = await getJson<any>(url)
  } catch {
    return null
  }
  if (Number(data?.status) !== 1) return null
  const list: unknown[] = Array.isArray(data?.url) ? data.url : data?.url ? [data.url] : []
  const playUrl = list.find((u) => typeof u === 'string' && /^https?:\/\//.test(u))
  if (!playUrl) return null
  if (br === 'sq') return { url: String(playUrl), ext: 'flac', quality: 'flac' }
  if (br === 'hq') return { url: String(playUrl), ext: 'mp3', quality: '320' }
  return { url: String(playUrl), ext: 'mp3', quality: '128' }
}

async function getSongInfo(hash: string): Promise<any> {
  const url = `http://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(hash)}`
  return getJson<any>(url, { headers: { Referer: 'http://m.kugou.com/' } })
}

/** 最近一次取链失败的上游提示（付费/下架等），用于 unavailableReason 兜底 */
const failures = new Map<string, string>()
function rememberFailure(id: string, reason: string) {
  if (!failures.has(id) && failures.size >= 200) {
    const oldest = failures.keys().next().value
    if (oldest) failures.delete(oldest)
  }
  failures.set(id, reason)
}

/** 网关取链（登录态）：gateway.kugou.com/v5/url，x-router: trackercdn.kugou.com */
interface GatewayResult {
  result?: TrackerResult
  failure?: string
}

function gatewayHeaders(dfid: string, mid: string, clienttime: number): Record<string, string> {
  return {
    'User-Agent': GATEWAY_UA,
    'x-router': 'trackercdn.kugou.com',
    dfid,
    mid,
    clienttime: String(clienttime),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  }
}

function signGatewayAndroid(params: Record<string, unknown>, data = ''): string {
  const str = Object.keys(params)
    .sort()
    .map((key) => `${key}=${typeof params[key] === 'object' ? JSON.stringify(params[key]) : params[key]}`)
    .join('')
  return md5(`${ANDROID_SALT}${str}${data}${ANDROID_SALT}`)
}

function describeGatewayFailure(data: any): string {
  const code = Number(data?.error_code || data?.errcode || 0)
  const msg = String(data?.message || data?.msg || data?.error || '').trim()
  const fails = Array.isArray(data?.fail_process) ? data.fail_process.map((x: unknown) => String(x)) : []
  if (code === 20017 || /token|登录|login/i.test(msg)) {
    return '酷狗音乐登录态已失效，请重新扫码登录'
  }
  if (fails.includes('vip') || /VIP|会员/i.test(msg)) {
    return '该歌曲需酷狗音乐 VIP 会员，请使用已开通 VIP 的酷狗账号扫码登录'
  }
  if (fails.includes('buy') || fails.includes('pkg') || /付费|购买|单曲|专辑/i.test(msg)) {
    return '该歌曲需在酷狗音乐购买数字专辑/单曲（付费曲目），当前账号无法获取下载地址'
  }
  if (fails.includes('copyright') || /版权|下架|copyright/i.test(msg)) {
    return '该歌曲在酷狗音乐受版权限制或已下架，当前无法获取下载地址'
  }
  if (Number(data?.priv_status) === 0 || Number(data?.status) === 2) {
    return '该歌曲需酷狗音乐 VIP/付费购买（特权音源），当前无法获取下载地址'
  }
  return `酷狗音乐未返回可用下载地址${msg ? `（${msg}）` : ''}`
}

async function gatewayUrl(hash: string, quality: Quality, payload: ReturnType<typeof parseKugouPayload> & {}): Promise<GatewayResult> {
  if (!payload?.token || !payload.mid) return {}
  const clienttime = Math.floor(Date.now() / 1000)
  const userid = String(payload.userid || 0)
  const requestedQuality = quality === 'hires' || quality === 'flac' ? 'flac' : quality
  const params: Record<string, unknown> = {
    dfid: payload.dfid || '-',
    mid: payload.mid,
    uuid: '-',
    appid: 1005,
    clientver: 11430,
    clienttime,
    album_id: 0,
    area_code: 1,
    hash,
    ssa_flag: 'is_fromtrack',
    version: 11430,
    page_id: 151369488,
    quality: requestedQuality,
    album_audio_id: 0,
    behavior: 'play',
    pid: 2,
    cmd: 26,
    pidversion: 3001,
    IsFreePart: 0,
    ppage_id: '463467626,350369493,788954147',
    cdnBackup: 1,
    module: '',
    token: payload.token,
    userid,
  }
  params.key = md5(`${hash}57ae12eb6890223e355ccfcb74edf70d${params.appid}${params.mid}${userid}`)
  params.signature = signGatewayAndroid(params)
  let data: any
  try {
    const url = `${GATEWAY}/v5/url?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string])).toString()}`
    const res = await fetch(url, {
      headers: gatewayHeaders(payload.dfid || '-', payload.mid, clienttime),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    try {
      data = JSON.parse(text)
    } catch {
      return { failure: `酷狗网关返回异常：${text.slice(0, 80)}` }
    }
  } catch (err) {
    return { failure: `酷狗网关请求失败：${err instanceof Error ? err.message : String(err)}` }
  }
  if (Number(data?.status) === 1) {
    const list: unknown[] = Array.isArray(data?.url) ? data.url : data?.url ? [data.url] : []
    const playUrl = list.find((u) => typeof u === 'string' && /^https?:\/\//.test(u))
    if (playUrl) {
      const extName = String(data?.extName || '').toLowerCase()
      const bitRate = Number(data?.bitRate || 0)
      if (extName === 'flac' || requestedQuality === 'flac' && bitRate >= 900_000) {
        return { result: { url: String(playUrl), ext: 'flac', quality: 'flac' } }
      }
      if (requestedQuality === '320' || bitRate >= 256_000) {
        return { result: { url: String(playUrl), ext: 'mp3', quality: '320' } }
      }
      return { result: { url: String(playUrl), ext: 'mp3', quality: '128' } }
    }
  }
  return { failure: describeGatewayFailure(data) }
}

export async function getUrl(
  track: Track,
  quality: Quality,
  account?: ProviderAccount,
): Promise<{ url: string; ext: string; quality?: Quality } | null> {
  const id = track.id
  const { h320, hSq } = parseHashes(track.mediaMid)

  let targetHash = id
  if (quality === 'hires' || quality === 'flac') {
    if (!hSq) return null
    targetHash = hSq
  } else if (quality === '320') {
    if (!h320 || h320 === id) return null
    targetHash = h320
  }

  // 登录态优先走网关（可解锁 VIP/付费曲目的完整文件）
  let gatewayFailure: string | null = null
  const payload = account?.cookie ? parseKugouPayload(account.cookie) : null
  if (payload?.token && payload.mid) {
    const gw = await gatewayUrl(targetHash, quality, payload)
    if (gw.result) {
      failures.delete(id)
      return gw.result
    }
    if (gw.failure) gatewayFailure = gw.failure
  }

  // 匿名降级：trackercdn /i/v2（128K 再回退 getSongInfo）
  if (quality === 'hires' || quality === 'flac') {
    const res = await tracker(hSq, 'sq')
    if (res) {
      failures.delete(id)
      return res
    }
    if (gatewayFailure) rememberFailure(id, gatewayFailure)
    return null
  }

  if (quality === '320') {
    const res = await tracker(h320, 'hq')
    if (res) {
      failures.delete(id)
      return res
    }
    if (gatewayFailure) rememberFailure(id, gatewayFailure)
    return null
  }

  const low = await tracker(id, 'p')
  if (low) {
    failures.delete(id)
    return low
  }
  try {
    const info = await getSongInfo(id)
    if (Number(info?.status) === 1 && info?.url) {
      failures.delete(id)
      return { url: String(info.url), ext: String(info.extName || 'mp3').toLowerCase() === 'flac' ? 'flac' : 'mp3', quality: '128' }
    }
    const msg = String(info?.error || '').trim()
    if (gatewayFailure) rememberFailure(id, gatewayFailure)
    else if (msg) rememberFailure(id, describeUpstream(msg, info))
  } catch {
    if (gatewayFailure) rememberFailure(id, gatewayFailure)
  }
  return null
}

function describeUpstream(message: string, info?: any): string {
  if (/付费|购买|单曲|专辑/i.test(message)) return '该歌曲需在酷狗音乐单独付费购买，当前无法获取下载地址'
  if (/VIP|会员/i.test(message)) return '该歌曲需酷狗音乐 VIP（VIP 专属），当前无法获取下载地址'
  if (/版权|下架|不存在|无效/i.test(message)) return '该歌曲在酷狗音乐受版权限制或已下架，当前无法获取下载地址'
  const payType = Number(info?.pay_type || 0)
  const privilege = Number(info?.privilege || 0)
  if (payType !== 0 || privilege > 0) return '该歌曲需酷狗音乐 VIP/付费购买（特权音源），当前无法获取下载地址'
  return `酷狗音乐未返回可用下载地址${message ? `（${message}）` : ''}`
}

export async function unavailableReason(track: Track, _account?: ProviderAccount): Promise<string | null> {
  const cached = failures.get(track.id)
  if (cached) return cached
  try {
    const info = await getSongInfo(track.id)
    if (Number(info?.errcode) === 2) return '该歌曲在酷狗音乐不存在或已下架（hash 无效）'
    if (Number(info?.status) === 0) {
      const msg = String(info?.error || '').trim()
      if (msg) return describeUpstream(msg, info)
      return '该歌曲在酷狗音乐未返回可用下载地址（可能已下架或版权受限）'
    }
    if (Number(info?.pay_type || 0) !== 0 || Number(info?.privilege || 0) > 0) return describeUpstream('', info)
    if (!info?.url) {
      return '该歌曲在酷狗音乐未返回可用下载地址（可能版权受限或音质权限不足）'
    }
  } catch {
    /* 详情查询失败时用缓存原因兜底 */
  }
  return failures.get(track.id) || '该歌曲在酷狗音乐未返回可用下载地址'
}

export { getProfile } from './login.js'

export async function getLyric(track: Track): Promise<string | null> {
  const hash = track.id
  const candidates: any[] = []
  for (const withDuration of [true, false]) {
    const params = new URLSearchParams({ ver: '1', man: 'yes', client: 'mobi', keyword: '', hash })
    if (withDuration && track.durationMs > 0) params.set('duration', String(track.durationMs))
    try {
      const data = await getJson<any>(`https://krcs.kugou.com/search?${params.toString()}`)
      if (Array.isArray(data?.candidates)) candidates.push(...data.candidates)
      if (candidates.length) break
    } catch {
      /* 忽略，尝试下一组参数 */
    }
  }
  const cand = candidates.find((c) => c?.id && c?.accesskey)
  if (!cand) return null
  try {
    const dl = await getJson<any>(
      `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(cand.id)}&accesskey=${encodeURIComponent(cand.accesskey)}&fmt=lrc&charset=utf8`,
    )
    const content = String(dl?.content || '')
    if (!content) return null
    const text = Buffer.from(content, 'base64').toString('utf8').replace(/^\uFEFF/, '')
    return text.trim() ? text : null
  } catch {
    return null
  }
}

export async function getPlaylist(_id: string): Promise<{ name: string; tracks: Track[] }> {
  throw new HttpError('酷狗音乐暂不支持歌单解析', 400)
}

export async function getUserPlaylists(_uid: string): Promise<{ id: string; name: string; cover: string; count: number }[]> {
  return []
}
