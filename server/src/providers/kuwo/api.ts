import { HttpError, sleep, UA } from '../../util/http.js'
import { resizeCover } from '../../util/covers.js'
import type { AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Quality, Track } from '../../types.js'

const SEARCH_BASE = 'https://search.kuwo.cn/r.s'
const MOBI_BASE = 'https://mobi.kuwo.cn/mobi.s'
const MOBI_SOURCE = 'kwplayercar_ar_6.0.0.9_B_jiakong_vh.apk'
const HEADERS = { Referer: 'https://www.kuwo.cn/', 'User-Agent': UA }

function cleanText(input: unknown): string {
  return String(input ?? '')
    .replace(/\\+u0026/gi, '&')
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

function coverUrl(short: unknown, size = 500): string {
  const raw = String(short || '').trim()
  if (!raw) return ''
  if (/^https?:\/\//.test(raw)) return resizeCover(raw, size)
  const path = raw.replace(/^\d+\//, `${size}/`)
  return resizeCover(`https://img1.kuwo.cn/star/albumcover/${path}`, size)
}

function mapSong(s: any): Track {
  const rid = String(s.MUSICRID || '').replace(/^MUSIC_/i, '') || String(s.DC_TARGETID || s.rid || '')
  const artists = cleanText(s.ARTIST)
    .split(/\s*(?:&|\/|、)\s*/)
    .map((x) => x.trim())
    .filter(Boolean)
  const albumId = s.ALBUMID && String(s.ALBUMID) !== '0' ? String(s.ALBUMID) : ''
  const artistId = s.ARTISTID && String(s.ARTISTID) !== '0' ? String(s.ARTISTID) : ''
  // 注意：kwplayer 搜索接口里的 PAY 是位掩码（非 0 不代表不可播放），应以 payInfo.paytype 为准
  const payType = Number(s.payInfo?.paytype || 0)
  const vipOnly = payType > 0
  return {
    provider: 'kuwo',
    id: rid,
    title: cleanText(s.NAME || s.SONGNAME || ''),
    artists: artists.length ? artists : ['未知歌手'],
    artistMids: artistId ? [artistId] : undefined,
    album: cleanText(s.ALBUM || ''),
    albumId,
    durationMs: Number(s.DURATION || 0) * 1000,
    cover: coverUrl(s.web_albumpic_short, 500),
    // 车机通道（mobi.s）可匿名获取 320K MP3 与 FLAC，VIP/付费曲目也能拿到完整文件
    qualities: ['flac', '320', '128'] as Quality[],
    vipOnly,
    payPlay: payType,
  }
}

async function getJson<T = any>(url: string, init: RequestInit = {}, retries = 3): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { ...HEADERS, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new HttpError(`上游返回 ${res.status}`, 502)
      const text = await res.text()
      try {
        return JSON.parse(text) as T
      } catch {
        throw new HttpError(`上游返回非 JSON：${text.slice(0, 100)}`, 502)
      }
    } catch (err) {
      lastError = err
      await sleep(250 * (attempt + 1))
    }
  }
  throw lastError
}

export async function searchSongs(keyword: string, page = 1, pageSize = 30): Promise<Track[]> {
  const params = new URLSearchParams({
    client: 'kt',
    all: keyword,
    pn: String(Math.max(0, page - 1)),
    rn: String(pageSize),
    uid: '0',
    ver: 'kwplayer_ar_9.2.2.1',
    vipver: '1',
    show_copyright_off: '1',
    newver: '1',
    ft: 'music',
    cluster: '0',
    strategy: '2012',
    encoding: 'utf8',
    rformat: 'json',
    mobi: '1',
    issubtitle: '1',
  })
  const data = await getJson<any>(`${SEARCH_BASE}?${params.toString()}`)
  const list = Array.isArray(data?.abslist) ? data.abslist : []
  return list.map(mapSong).filter((t: Track) => t.id)
}

export async function searchAlbums(_keyword: string): Promise<AlbumSummary[]> {
  return []
}

export async function searchArtists(_keyword: string): Promise<ArtistSummary[]> {
  return []
}

export async function getAlbumDetail(_id: string): Promise<AlbumDetail> {
  throw new HttpError('酷我音乐暂不支持专辑详情', 400)
}

export async function getArtistDetail(_id: string): Promise<ArtistDetail> {
  throw new HttpError('酷我音乐暂不支持艺术家详情', 400)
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

interface CarCandidate {
  br: string
  /** 期望音质 */
  quality: Quality
  /** 允许的最低码率（kbps）与格式 */
  formats: string[]
  minBitrate?: number
}

const CAR_CANDIDATES: Record<string, CarCandidate[]> = {
  flac: [
    { br: '2000kflac', quality: 'flac', formats: ['flac'], minBitrate: 500 },
    { br: '320kmp3', quality: '320', formats: ['mp3'], minBitrate: 256 },
    { br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'] },
  ],
  '320': [
    { br: '320kmp3', quality: '320', formats: ['mp3'], minBitrate: 256 },
    { br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'] },
  ],
  '128': [{ br: '128kmp3', quality: '128', formats: ['mp3', 'aac', 'm4a'] }],
}

function ladderFor(quality: Quality): CarCandidate[] {
  if (quality === 'hires' || quality === 'flac') return CAR_CANDIDATES.flac
  if (quality === '320') return CAR_CANDIDATES['320']
  return CAR_CANDIDATES['128']
}

/**
 * 酷我车机通道取链：mobi.s convert_url_with_sign 匿名即可返回 CDN 直链。
 * 必须传 2000kflac（传 flac 可能被降到 48k AAC），按 2000kflac → 320kmp3 → 128kmp3 依次降级。
 */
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
    data = await getJson<any>(`${MOBI_BASE}?${params.toString()}`, {}, 2)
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

export async function getUrl(
  track: Track,
  quality: Quality,
): Promise<{ url: string; ext: string; quality?: Quality } | null> {
  const id = track.id
  let preview = false
  for (const candidate of ladderFor(quality)) {
    const got = await carUrl(id, candidate)
    if (!got) continue
    if (await isPreviewClip(got.url, track.durationMs)) {
      preview = true
      continue
    }
    failures.delete(id)
    const actual = actualQuality(candidate, got.format, got.bitrate)
    return { url: got.url, ext: actual.ext, quality: actual.quality }
  }
  rememberFailure(
    id,
    preview
      ? '该歌曲在酷我音乐仅返回试听片段（可能受版权/付费限制）'
      : '酷我音乐未返回可用播放地址（可能已下架或版权受限）',
  )
  return null
}

export async function unavailableReason(track: Track): Promise<string | null> {
  return failures.get(track.id) || '该歌曲在酷我音乐未返回可用播放地址（可能已下架或版权受限）'
}

export async function getLyric(track: Track): Promise<string | null> {
  const id = track.id
  const headersList: Record<string, string>[] = [
    { Referer: 'https://m.kuwo.cn/', 'User-Agent': UA },
    { Referer: 'https://m.kuwo.cn/', 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1' },
  ]
  for (let attempt = 0; attempt < 3; attempt++) {
    const protocol = attempt === 0 ? 'https' : 'http'
    const headers = headersList[attempt % headersList.length]
    try {
      const data = await getJson<any>(
        `${protocol}://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(id)}`,
        { headers },
        1,
      )
      const list = data?.data?.lrclist
      if (Array.isArray(list) && list.length) {
        const lines = list
          .map((l: any) => {
            const t = Number(l?.time || 0)
            if (!Number.isFinite(t)) return ''
            const mm = Math.floor(t / 60)
            const ss = (t % 60).toFixed(2).padStart(5, '0')
            const text = cleanText(l?.lineLyric || '')
            return text ? `[${mm}:${ss}]${text}` : ''
          })
          .filter(Boolean)
        return lines.length ? lines.join('\n') : null
      }
    } catch {
      /* 重试 */
    }
    await sleep(200 * (attempt + 1))
  }
  return null
}

export async function getPlaylist(_id: string): Promise<{ name: string; tracks: Track[] }> {
  throw new HttpError('酷我音乐暂不支持歌单解析', 400)
}

export async function getUserPlaylists(_uid: string): Promise<{ id: string; name: string; cover: string; count: number }[]> {
  return []
}
