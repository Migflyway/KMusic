import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

interface QishuiLibInternals {
  createClient: (options: any) => any
  resolveAudio: (client: any, track: any, quality: string) => Promise<any>
}

let internals: QishuiLibInternals | null = null

function loadInternals(): QishuiLibInternals {
  if (internals) return internals
  // qishui-music-api 的 package exports 只暴露入口文件，内部模块需要按入口所在目录直接加载
  const dir = path.dirname(require.resolve('qishui-music-api'))
  const { createClient } = require(path.join(dir, 'src', 'client.cjs'))
  const { resolveAudio } = require(path.join(dir, 'src', 'playback.cjs'))
  if (typeof createClient !== 'function' || typeof resolveAudio !== 'function') {
    throw new Error('qishui-music-api internals are unavailable')
  }
  internals = { createClient, resolveAudio }
  return internals
}

const clients = new WeakMap<object, any>()

function clientFor(sessions: any) {
  let client = clients.get(sessions)
  if (!client) {
    const { createClient } = loadInternals()
    client = createClient({ sessions, fetch: globalThis.fetch, log: console.info, warn: console.warn })
    clients.set(sessions, client)
  }
  return client
}

const SEARCH_PAGES = 3

/** 在 /search/ 结果里按 track_id 找带 player_info 的原始曲目 */
async function findRawTrack(client: any, query: string, trackId: string): Promise<any | null> {
  const searchId = randomUUID()
  let cursor = 0
  for (let page = 0; page < SEARCH_PAGES; page++) {
    const data = await client.platform('/search/', {
      q: query,
      cursor: String(cursor),
      search_id: searchId,
      from_search_id: searchId,
      search_method: 'input',
      search_type: 'track',
      search_scene: 'normal',
      scene_name: 'search',
      ab_param: '',
      last_viewed_media: {},
    })
    const groups: any[] = Array.isArray(data?.result_groups) ? data.result_groups : []
    const group = groups.find((g) => g.id === 'tracks') || groups[0]
    if (!group) break
    const rows: any[] = Array.isArray(group.data) ? group.data : []
    for (const row of rows) {
      const track = row?.entity?.track
      if (!track) continue
      const id = String(track.base_info?.id || track.id || '')
      if (id === trackId && track.player_info) return track
    }
    const next = Number(group.next_cursor)
    if (!group.has_more || !rows.length || !Number.isSafeInteger(next) || next <= cursor) break
    cursor = next
  }
  return null
}

/**
 * 2026-12 起 /media/mget/ 的 track_entity 不再带 player_info，导致库的 audio 操作报
 * "Qishui returned no player information"。用同账号会话走 /search/ 按歌名+歌手找回
 * 同一 track_id 且带 player_info 的条目，再交给库的 resolveAudio() 解析明文地址。
 */
export async function resolveAudioBySearch(
  sessions: any,
  trackId: string,
  title: string,
  artist: string,
): Promise<any | null> {
  const client = clientFor(sessions)
  const { resolveAudio } = loadInternals()
  const queries = [`${title} ${artist}`.trim()]
  if (title && artist) queries.push(title)
  let raw: any = null
  for (const query of queries) {
    if (!query) continue
    raw = await findRawTrack(client, query, trackId)
    if (raw) break
  }
  if (!raw) return null
  return resolveAudio(client, raw, 'standard')
}
