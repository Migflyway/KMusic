import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { DEFAULT_SETTINGS, getPublicSettings, saveSettings, setWecomSecret } from '../settings.js'
import { capturePublicBaseUrl, sendWecomTest } from '../notify/wecom.js'

const settingsSchema = z.object({
  libraryPath: z.string().min(1).optional(),
  template: z.string().min(1).optional(),
  quality: z.enum(['hires', 'flac', '320', '128']).optional(),
  coverSize: z.number().int().refine((v) => [300, 500, 800, 1200, 1500].includes(v)).optional(),
  blockWords: z.array(z.string().max(30)).max(100).optional(),
  hideBlocked: z.boolean().optional(),
  fallback: z.boolean().optional(),
  appleFallback: z.boolean().optional(),
  writeNfo: z.boolean().optional(),
  writeLrc: z.boolean().optional(),
  embedCover: z.boolean().optional(),
  embedLyrics: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(5).optional(),
  downloadAccountId: z.number().int().nullable().optional(),
  appleWrapperUrl: z.string().min(1).optional(),
  appleAlacDir: z.string().min(1).optional(),
  appleAtmosDir: z.string().min(1).optional(),
  appleAacDir: z.string().min(1).optional(),
  appleStorefront: z.string().length(2).optional(),
  appleCodec: z.enum(['alac', 'atmos', 'aac']).optional(),
  appleDualDownload: z.boolean().optional(),
  appleConvertFlac: z.boolean().optional(),
  appleFlacCompat: z.boolean().optional(),
  appleLyricType: z.enum(['syllable', 'line']).optional(),
  appleLyricFormat: z.enum(['lrc', 'ttml']).optional(),
  appleEmbedLyric: z.boolean().optional(),
  appleSaveLrc: z.boolean().optional(),
  appleCoverSize: z.string().min(1).optional(),
  wecomEnabled: z.boolean().optional(),
  wecomCorpId: z.string().trim().max(64).optional(),
  wecomAgentId: z
    .union([z.string().max(20), z.number().int()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d*$/.test(v), 'AgentID 必须为数字')
    .optional(),
  wecomToUser: z.string().trim().max(500).optional(),
  wecomApiBase: z
    .string()
    .trim()
    .max(200)
    .refine((v) => {
      if (!v) return true
      try {
        const u = new URL(v)
        return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search && !u.hash
      } catch {
        return false
      }
    }, 'API 地址需为不带账号、查询参数和片段的 http/https 地址')
    .optional(),
  wecomSiteUrl: z
    .string()
    .trim()
    .max(200)
    .refine((v) => {
      if (!v) return true
      try {
        const u = new URL(v)
        return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search && !u.hash
      } catch {
        return false
      }
    }, 'KMusic 对外地址需为不带账号、查询参数和片段的 http/https 地址')
    .optional(),
  wecomCorpSecret: z.string().max(512).optional(),
  wecomNotifyDone: z.boolean().optional(),
  wecomNotifyFailed: z.boolean().optional(),
  wecomNotifySubscription: z.boolean().optional(),
})

export function registerSettingsRoutes(app: FastifyInstance) {
  app.get('/api/settings', async (req) => {
    capturePublicBaseUrl(req.headers as Record<string, unknown>)
    return { settings: getPublicSettings(), defaults: DEFAULT_SETTINGS }
  })

  app.put('/api/settings', async (req, reply) => {
    capturePublicBaseUrl(req.headers as Record<string, unknown>)
    const parsed = settingsSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数错误' })
    }
    const { wecomCorpSecret, ...patch } = parsed.data
    if (patch.libraryPath) {
      try {
        fs.mkdirSync(patch.libraryPath, { recursive: true })
      } catch {
        return reply.code(400).send({ error: '下载路径不可用，请检查权限' })
      }
    }
    if (patch.template && !patch.template.includes('{title}')) {
      return reply.code(400).send({ error: '命名模板必须包含 {title}' })
    }
    saveSettings(patch)
    if (wecomCorpSecret?.trim()) setWecomSecret(wecomCorpSecret)
    return { settings: getPublicSettings() }
  })

  app.post('/api/settings/wecom/test', async (req) => {
    capturePublicBaseUrl(req.headers as Record<string, unknown>)
    const sample = String((req.body as any)?.sample || '')
    return sendWecomTest(sample)
  })
}
