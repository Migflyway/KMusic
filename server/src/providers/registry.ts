import {
  getAlbumDetail,
  getArtistDetail,
  getLyric,
  getPlaylist,
  getProfile,
  getUnavailableReason,
  getUinFromCookie,
  getVkey,
  getUserPlaylists,
  search,
  searchAlbums,
  searchArtists,
} from './qq/api.js'
import * as ne from './netease/api.js'
import * as qs from './qishui/api.js'
import * as ap from './apple/api.js'
import * as kw from './kuwo/api.js'
import * as mg from './migu/api.js'
import * as kg from './kugou/api.js'
import * as kl from './kugou_lite/api.js'
import * as sp from './spotify/api.js'
import type { AlbumDetail, AlbumSummary, ArtistDetail, ArtistSummary, Quality, Track } from '../types.js'

export interface ProviderAccount {
  cookie: string
  uin: string
}

export interface Provider {
  id: string
  name: string
  color: string
  search: (keyword: string, page: number) => Promise<Track[]>
  searchAlbums: (keyword: string) => Promise<AlbumSummary[]>
  searchArtists: (keyword: string) => Promise<ArtistSummary[]>
  album: (id: string) => Promise<AlbumDetail>
  artist: (id: string) => Promise<ArtistDetail>
  getUrl: (
    track: Track,
    quality: Quality,
    account?: ProviderAccount,
  ) => Promise<{ url: string; ext: string; quality?: Quality } | null>
  /** 所有音质均无可用地址时，补充更具体的失败原因（可空，空则用通用文案） */
  unavailableReason?: (track: Track, account?: ProviderAccount) => Promise<string | null>
  lyric: (track: Track) => Promise<string | null>
  playlist: (id: string, account?: ProviderAccount) => Promise<{ name: string; tracks: Track[] }>
  userPlaylists: (uin: string, account?: ProviderAccount) => Promise<{ id: string; name: string; cover: string; count: number }[]>
  profile: (account: ProviderAccount) => Promise<{ nickname: string; avatar: string; vip: number; setCookie?: string[] }>
  /** 曲目失效（如下架换 id）时，按元数据重新匹配一版 */
  repair?: (track: import('../types.js').Track) => Promise<import('../types.js').Track[]>
}

export const qqProvider: Provider = {
  id: 'qq',
  name: 'QQ 音乐',
  color: '#31c27c',
  search: (keyword, page) => search(keyword, page),
  searchAlbums: (keyword) => searchAlbums(keyword),
  searchArtists: (keyword) => searchArtists(keyword),
  album: (id) => getAlbumDetail(id),
  artist: (id) => getArtistDetail(id),
  async getUrl(track, quality, account) {
    const res = await getVkey(track.id, quality, { cookie: account?.cookie, uin: account?.uin, mediaMid: track.mediaMid })
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  unavailableReason: (track) => getUnavailableReason(track.id),
  lyric: (track) => getLyric(track.id),
  async playlist(id, account) {
    const pl = await getPlaylist(id, { cookie: account?.cookie, uin: account?.uin })
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists(uin, account) {
    return getUserPlaylists(uin, account?.cookie)
  },
  async profile(account) {
    const p = await getProfile(account.cookie, account.uin)
    return { nickname: p.nickname, avatar: p.avatar, vip: p.vip, setCookie: p.setCookie }
  },
}

export const neteaseProvider: Provider = {
  id: 'netease',
  name: '网易云音乐',
  color: '#c20c0c',
  search: (keyword, page) => ne.searchSongs(keyword, page),
  searchAlbums: (keyword) => ne.searchAlbums(keyword),
  searchArtists: (keyword) => ne.searchArtists(keyword),
  album: (id) => ne.getAlbumDetail(id),
  artist: (id) => ne.getArtistDetail(id),
  async getUrl(track, quality, account) {
    const res = await ne.getUrl(track.id, quality, account?.cookie)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  lyric: (track) => ne.getLyric(track.id),
  async playlist(id, account) {
    const pl = await ne.getPlaylist(id, account?.cookie)
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists(uin, account) {
    if (!account?.cookie) return []
    return ne.getUserPlaylists(uin, account.cookie)
  },
  async profile(account) {
    const p = await ne.getProfile(account.cookie)
    return { nickname: p.nickname, avatar: p.avatar, vip: p.vip }
  },
}

export const qishuiProvider: Provider = {
  async repair(track) {
    return qs.resolveCandidates(track.title, track.artists)
  },
  id: 'qishui',
  name: '汽水音乐',
  color: '#fe2c55',
  search: (keyword, page) => qs.searchSongs(keyword, page),
  searchAlbums: (keyword) => qs.searchAlbums(keyword),
  searchArtists: (keyword) => qs.searchArtists(keyword),
  album: (id) => qs.getAlbumDetail(id),
  artist: (id) => qs.getArtistDetail(id),
  async getUrl(track, quality) {
    const res = await qs.getUrl(track.id, quality)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  lyric: (track) => qs.getLyric(track.id),
  async playlist(id) {
    const pl = await qs.getPlaylist(id)
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists() {
    return qs.getUserPlaylists('')
  },
  async profile() {
    const user = await qs.getProfile()
    return { nickname: user.nickname || '汽水账号', avatar: user.avatar || '', vip: user.isVip ? 1 : 0 }
  },
}

export const appleProvider: Provider = {
  id: 'apple',
  name: 'Apple Music',
  color: '#fa243c',
  search: (keyword, page) => ap.searchSongs(keyword, page),
  searchAlbums: (keyword) => ap.searchAlbums(keyword),
  searchArtists: (keyword) => ap.searchArtists(keyword),
  album: (id) => (id.startsWith('pl.') ? ap.getPlaylistDetail(id) : ap.getAlbumDetail(id)),
  artist: (id) => ap.getArtistDetail(id),
  async getUrl(track, quality) {
    return ap.getUrl(track.id, quality)
  },
  async lyric() {
    return null
  },
  async playlist(id) {
    return ap.getPlaylist(id)
  },
  async userPlaylists() {
    return []
  },
  async profile() {
    return { nickname: 'Apple Music', avatar: '', vip: 1 }
  },
}

export const kuwoProvider: Provider = {
  id: 'kuwo',
  name: '酷我音乐',
  color: '#ffcd00',
  search: (keyword, page) => kw.searchSongs(keyword, page),
  searchAlbums: (keyword) => kw.searchAlbums(keyword),
  searchArtists: (keyword) => kw.searchArtists(keyword),
  album: (id) => kw.getAlbumDetail(id),
  artist: (id) => kw.getArtistDetail(id),
  async getUrl(track, quality) {
    const res = await kw.getUrl(track.id, quality, track.durationMs)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  unavailableReason: (track) => kw.unavailableReason(track.id),
  lyric: (track) => kw.getLyric(track.id, track.title, track.artists[0]),
  async playlist(id) {
    const pl = await kw.getPlaylist(id)
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists() {
    return kw.getUserPlaylists()
  },
  async profile(account) {
    const p = await kw.getProfile(account.cookie)
    return { nickname: p.nickname, avatar: p.avatar, vip: p.vip }
  },
}

export const miguProvider: Provider = {
  id: 'migu',
  name: '咪咕音乐',
  color: '#ff6600',
  search: (keyword, page) => mg.searchSongs(keyword, page),
  searchAlbums: (keyword) => mg.searchAlbums(keyword),
  searchArtists: (keyword) => mg.searchArtists(keyword),
  album: (id) => mg.getAlbumDetail(id),
  artist: (id) => mg.getArtistDetail(id),
  async getUrl(track, quality) {
    const res = await mg.getUrl(track.id, quality, track.mediaMid)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  lyric: (track) => mg.getLyric(track.id, track.lyricUrl),
  async playlist(id) {
    const pl = await mg.getPlaylist(id)
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists() {
    return mg.getUserPlaylists()
  },
  async profile(account) {
    const p = await mg.getProfile(account.cookie)
    return { nickname: p.nickname, avatar: p.avatar, vip: p.vip }
  },
}

export const kugouProvider: Provider = {
  id: 'kugou',
  name: '酷狗音乐',
  color: '#2fa8e6',
  search: (keyword, page) => kg.searchSongs(keyword, page),
  searchAlbums: (keyword) => kg.searchAlbums(keyword),
  searchArtists: (keyword) => kg.searchArtists(keyword),
  album: (id) => kg.getAlbumDetail(id),
  artist: (id) => kg.getArtistDetail(id),
  async getUrl(track, quality, account) {
    const res = await kg.getUrl(track.id, quality, account?.cookie)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  async unavailableReason(_track, account) {
    // 酷狗匿名取链已失效，明确告知需要登录，而不是笼统说「无版权」
    return kg.hasLogin(account?.cookie)
      ? '酷狗已登录但取链失败（可能是会员曲目或该曲目已下架）'
      : '酷狗音乐需要登录后才能取播放地址（匿名直链已失效），请先在「账号」页扫码登录酷狗（或导入 Cookie）'
  },
  lyric: (track) => kg.getLyric(track.id, track.mediaMid),
  async playlist(id) {
    const pl = await kg.getPlaylist(id)
    return { name: pl.name, tracks: pl.tracks }
  },
  async userPlaylists() {
    return kg.getUserPlaylists()
  },
  async profile(account) {
    const p = await kg.getProfile(account.cookie)
    return { nickname: p.nickname, avatar: p.avatar, vip: p.vip }
  },
}

export const kugouLiteProvider: Provider = {
  id: 'kugou_lite',
  name: '酷狗音乐概念版',
  color: '#2fa8e6',
  search: (keyword, page) => kl.searchSongs(keyword, page),
  searchAlbums: (keyword) => kl.searchAlbums(keyword),
  searchArtists: (keyword) => kl.searchArtists(keyword),
  album: (id) => kl.getAlbumDetail(id),
  artist: (id) => kl.getArtistDetail(id),
  async getUrl(track, quality, account) {
    const res = await kl.getUrl(track, quality, account?.cookie)
    return res ? { url: res.url, ext: res.ext, quality: res.quality } : null
  },
  unavailableReason: (track, account) => kl.unavailableReason(track, account?.cookie),
  lyric: (track) => kl.getLyric(track.id, track.mediaMid),
  playlist: (id) => kl.getPlaylist(id),
  async userPlaylists() {
    return kl.getUserPlaylists()
  },
  async profile(account) {
    return kl.getProfile(account.cookie)
  },
}

export const spotifyProvider: Provider = {
  id: 'spotify',
  name: 'Spotify',
  color: '#1db954',
  search: (keyword, page) => sp.searchSongs(keyword, page),
  searchAlbums: (keyword) => sp.searchAlbums(keyword),
  searchArtists: (keyword) => sp.searchArtists(keyword),
  album: (id) => sp.getAlbumDetail(id),
  artist: (id) => sp.getArtistDetail(id),
  async getUrl() {
    // Spotify 没有可下载的音频直链（DRM），交给通用管线的跨平台严格匹配兜底
    return null
  },
  unavailableReason: () => sp.unavailableReason(),
  async lyric() {
    return null
  },
  playlist: (id) => sp.getPlaylist(id),
  async userPlaylists() {
    return []
  },
  async profile() {
    return sp.getProfile()
  },
}

export const providers: Record<string, Provider> = {
  qq: qqProvider,
  netease: neteaseProvider,
  qishui: qishuiProvider,
  apple: appleProvider,
  kuwo: kuwoProvider,
  migu: miguProvider,
  kugou: kugouProvider,
  kugou_lite: kugouLiteProvider,
  spotify: spotifyProvider,
}

export function getProvider(id: string): Provider {
  const p = providers[id]
  if (!p) throw new Error(`未知平台：${id}`)
  return p
}

export { getUinFromCookie }
