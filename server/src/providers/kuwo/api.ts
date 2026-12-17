import { HttpError, sleep, UA } from '../../util/http.js'
import { resizeCover } from '../../util/covers.js'
import type { AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Quality, Track } from '../../types.js'

const SEARCH_BASE = 'https://search.kuwo.cn/r.s'
const ANTI_BASE = 'http://antiserver.kuwo.cn/anti.s'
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
    // 酷我公开 Web/车机接口目前只能拿到 128K MP3，会员曲目仅返回试听片段
    qualities: ['128'] as Quality[],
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

async function resolveAntiUrl(rid: string): Promise<string | null> {
  const urls = [
    `${ANTI_BASE}?type=convert_url3&br=128kmp3&format=mp3&response=url&rid=MUSIC_${encodeURIComponent(rid)}`,
    `${ANTI_BASE}?type=convert_url&format=mp3&response=url&rid=MUSIC_${encodeURIComponent(rid)}`,
  ]
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          headers: HEADERS,
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        })
        const text = (await res.text()).trim()
        let found = ''
        if (text.startsWith('{')) {
          try {
            const j = JSON.parse(text)
            if (Number(j?.code) === 200 && typeof j?.url === 'string') found = j.url
          } catch {
            /* 非 JSON */
          }
        } else if (/^https?:\/\//i.test(text)) {
          found = text
        }
        if (!found) {
          const loc = res.headers.get('location') || ''
          if (/^https?:\/\//i.test(loc)) found = loc
        }
        if (found && /^https?:\/\//i.test(found)) return found
      } catch {
        await sleep(200 * (attempt + 1))
      }
    }
  }
  return null
}

/** 检测返回的地址是否是 VIP 曲目的短试听片段（按文件大小估算，128K 码率） */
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

export async function getUrl(
  track: Track,
  quality: Quality,
): Promise<{ url: string; ext: string; quality?: Quality } | null> {
  if (quality !== '128') return null
  const id = track.id
  const url = await resolveAntiUrl(id)
  if (!url) {
    rememberFailure(id, '酷我音乐未返回可用播放地址（可能已下架或版权受限）')
    return null
  }
  if (await isPreviewClip(url, track.durationMs)) {
    rememberFailure(id, '该歌曲在酷我音乐需 VIP/付费购买，公开接口仅提供试听片段')
    return null
  }
  failures.delete(id)
  return { url, ext: 'mp3', quality: '128' }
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
