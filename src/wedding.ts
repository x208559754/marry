// src/wedding.ts — 婚礼小程序（wxapp）后端 API（多租户：婚礼数据全部按 ?wid= 隔离）
// 挂载于 /api 下（见 src/index.ts）；统一响应 {ok:true,data} / {ok:false,error}
import { Hono } from 'hono'
import {
  ok,
  fail,
  signToken,
  optionalAuth,
  requireAuth,
  requireWid,
  requireAdmin,
  getOpenid,
  getWid,
  isAdminOpenid,
  isSuperAdminOpenid,
  isWeddingAdmin,
} from './auth'
import type { AppEnv } from './auth'
import { getWxAccessToken } from './wx'
import { checkTexts, collectTexts, attachTarget } from './moderation'
import {
  getWeddingPlan,
  displayPlan,
  allowedTheme,
  getPlans,
  getPlanDef,
  sanitizePlan,
  sanitizeOverrides,
  updatePlan,
  logPlan,
  isExpired,
  ALL_THEMES,
  THEME_NAMES,
  EFFECTS,
  EFFECT_NAMES,
} from './billing'
import { getQiniuDomain, foldConfigMedia, expandConfigMedia } from './qiniu'
import { getYuqueCookieStatus, setYuqueCookie } from './yuque'
import { canCustomizeBgm, getPlatformDefaultBgm, resolvePlayback, storedFromConfig } from './bgm'
import { genUniqueWid, isValidWid } from './wid'
import { registerTrialRoutes } from './trial-routes'

export const wedding = new Hono<AppEnv>()

// ---------------- 小工具 ----------------

// 占位名（不算有效姓名）：与小程序旧版行为一致
const PLACEHOLDER_NAMES = ['特邀宾客', '特邀佳宾', '亲朋好友', '微信宾客', '微信用户']

function cleanName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().slice(0, 64) : ''
  return PLACEHOLDER_NAMES.includes(s) ? '' : s
}

function str(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

// 仅接受 http(s) 头像地址（wxfile:// 等本地临时路径不入库）
function httpUrl(v: unknown): string {
  const s = str(v, 500)
  return /^https?:\/\//i.test(s) ? s : ''
}

function nowIso(): string {
  return new Date().toISOString()
}

// 按 +8（中国时间）格式化时间为 'YYYY-MM-DD HH:mm'（不依赖运行环境时区）
function formatCnDateTime(raw: string): string {
  const s = String(raw || '')
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
  if (isNaN(d.getTime())) return '刚刚'
  const t = new Date(d.getTime() + 8 * 3600 * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return t.getUTCFullYear() + '-' + p(t.getUTCMonth() + 1) + '-' + p(t.getUTCDate()) +
    ' ' + p(t.getUTCHours()) + ':' + p(t.getUTCMinutes())
}

// D1 行 → RSVP 输出（camelCase，兼容小程序旧接口形状）
function rsvpOut(r: Record<string, unknown>) {
  return {
    id: r.id,
    name: str(r.name),
    phone: str(r.phone),
    openid: str(r.openid),
    attending: r.attending === 'no' ? 'no' : 'yes',
    guestCount: Number(r.guest_count ?? 1) || 1,
    dietary: str(r.dietary),
    needsShuttle: Boolean(r.need_shuttle),
    blessing: str(r.blessing),
    avatarUrl: str(r.avatar_url),
    source: str(r.source),
    submittedAt: formatCnDateTime(String(r.submitted_at || '')),
  }
}

// users 表 upsert（按 婚礼+openid）：新值非空才覆盖旧值
async function upsertUser(
  db: D1Database,
  openid: string,
  wid: string,
  p: { name?: string; phone?: string; blessing?: string; avatar?: string },
) {
  const now = nowIso()
  await db
    .prepare(
      'INSERT INTO users (openid, wedding_id, name, phone, avatar_url, blessing, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(openid, wedding_id) DO UPDATE SET ' +
        "name = CASE WHEN excluded.name != '' THEN excluded.name ELSE users.name END, " +
        "phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE users.phone END, " +
        "avatar_url = CASE WHEN excluded.avatar_url != '' THEN excluded.avatar_url ELSE users.avatar_url END, " +
        "blessing = CASE WHEN excluded.blessing != '' THEN excluded.blessing ELSE users.blessing END, " +
        'last_seen = excluded.last_seen',
    )
    .bind(openid, wid, p.name || '', p.phone || '', p.avatar || '', p.blessing || '', now, now)
    .run()
}


// 心动次数
async function heartsCountOf(db: D1Database, wid: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM heart_clicks WHERE wedding_id = ?')
    .bind(wid)
    .first<{ n: number }>()
  return Number(row?.n) || 0
}

// 写祝福墙（同一婚礼内 同 openid 同内容去重；返回是否新插入）
async function insertBlessingIfNew(
  db: D1Database,
  wid: string,
  openid: string,
  author: string,
  content: string,
  avatar: string,
): Promise<number> {
  if (openid) {
    const dup = await db
      .prepare('SELECT 1 AS x FROM blessings WHERE wedding_id = ? AND openid = ? AND content = ? LIMIT 1')
      .bind(wid, openid, content)
      .first()
    if (dup) return 0
  }
  const res = await db
    .prepare(
      'INSERT INTO blessings (wedding_id, openid, author, content, avatar_url, likes, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    )
    .bind(wid, openid || null, author || '亲朋好友', content, avatar || '', nowIso())
    .run()
  return res.meta.last_row_id || 1
}

// 婚礼被平台停用时，宾客端写入一律拒绝
async function inactiveReason(db: D1Database, wid: string): Promise<string> {
  try {
    const row = await db.prepare('SELECT status FROM weddings WHERE id = ?').bind(wid).first<{ status: string | null }>()
    if (row && row.status === 'disabled') return '该婚礼请柬已暂停服务'
  } catch {}
  return ''
}

// ---------------- 登录 ----------------

// POST /api/login {code, mockId?, wid?} → {openid, token, exp, isAdmin, mock, wid, widExists}
// 真实微信登录：服务端用 AppSecret 调 jscode2session（AppSecret 永不落客户端）
// 本地开发 mock：仅当 WX_MOCK_LOGIN=1 且未配置 WX_APPSECRET 时启用
wedding.post('/login', async (c) => {
  const secret = c.env.SESSION_SECRET
  if (!secret) return fail(c, '服务端未配置 SESSION_SECRET，请检查 .dev.vars 或 Wrangler Secret', 500)

  const body = (await c.req.json().catch(() => null)) as
    | { code?: string; mockId?: string; wid?: string }
    | null
  const code = str(body?.code, 512)
  const wid = str(body?.wid, 64)
  let openid = ''
  let mock = false

  if (c.env.WX_APPID && c.env.WX_APPSECRET) {
    if (!code) return fail(c, '缺少微信登录 code', 400)
    const url =
      'https://api.weixin.qq.com/sns/jscode2session?appid=' +
      encodeURIComponent(c.env.WX_APPID) +
      '&secret=' +
      encodeURIComponent(c.env.WX_APPSECRET) +
      '&js_code=' +
      encodeURIComponent(code) +
      '&grant_type=authorization_code'
    const res = await fetch(url)
    const data = (await res.json().catch(() => null)) as {
      openid?: string
      errcode?: number
      errmsg?: string
    } | null
    if (!data?.openid) {
      return fail(c, '微信登录失败：' + (data?.errmsg || 'errcode ' + (data?.errcode ?? '未知')), 502)
    }
    openid = data.openid
  } else if (c.env.WX_MOCK_LOGIN === '1') {
    const mockId = str(body?.mockId, 128) || code || 'default'
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wedding-mock:' + mockId))
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    openid = 'wx_guest_' + hex.slice(0, 16)
    mock = true
  } else {
    return fail(c, '服务端未配置微信登录凭据（WX_APPID / WX_APPSECRET）', 500)
  }

  const { token, exp } = await signToken(secret, openid)

  // 携带 wid 时：该婚礼存在则登记用户（login_count +1）并计算是否管理员
  let widExists = false
  let isAdmin = isAdminOpenid(c.env, openid)
  if (wid) {
    const w = await c.env.DB.prepare('SELECT id FROM weddings WHERE id = ?').bind(wid).first<{ id: string }>()
    widExists = Boolean(w)
    if (widExists) {
      const now = nowIso()
      await c.env.DB.prepare(
        'INSERT INTO users (openid, wedding_id, first_seen, last_seen, login_count) VALUES (?, ?, ?, ?, 1) ' +
          'ON CONFLICT(openid, wedding_id) DO UPDATE SET last_seen = excluded.last_seen, login_count = users.login_count + 1',
      )
        .bind(openid, wid, now, now)
        .run()
      const row = await c.env.DB.prepare('SELECT is_admin FROM users WHERE openid = ? AND wedding_id = ?')
        .bind(openid, wid)
        .first<{ is_admin: number }>()
      if (row && Number(row.is_admin) === 1) isAdmin = true
    }
  }

  return ok(c, { openid, token, exp, isAdmin, mock, wid, widExists })
})

// ---------------- 推广页（无 wid 时小程序展示的默认内容） ----------------

// GET /api/promo → 平台推广页配置（config 表 key='promo'；空则客户端用内置默认）
wedding.get('/promo', async (c) => {
  const row = await c.env.DB.prepare("SELECT value FROM config WHERE key = 'promo'").first<{ value: string }>()
  let promo: unknown = {}
  if (row?.value) {
    try {
      promo = JSON.parse(row.value)
    } catch {
      promo = {}
    }
  }
  return ok(c, promo)
})

// ---------------- 婚礼配置（按 wid） ----------------

// 允许写入的顶层字段白名单
// 小程序与网页版共用的可保存字段（photos 走 /api/images，不写入 config）
const CONFIG_ALLOWED_KEYS = [
  'theme',
  'envelopeStyle',
  'sealVariant',
  'groom',
  'bride',
  'date',
  'time',
  'lunarDate',
  'invitationTitle',
  'invitationProse',
  'letterParagraphs',
  'venue',
  'music',
  'bgm',
  'coverImage',
  'story',
  'stories',
  'schedule',
  'contacts',
  'heartsCount',
  'particlesEnabled',
  'danmakuEnabled',
]

// 场地坐标同时提供 lat/lng 与 latitude/longitude，兼容网页版与小程序
function normalizeVenue(venue: unknown): unknown {
  if (!venue || typeof venue !== 'object' || Array.isArray(venue)) return venue
  const v = { ...(venue as Record<string, unknown>) }
  const lat = v.latitude ?? v.lat
  const lng = v.longitude ?? v.lng
  if (lat != null && lat !== '') {
    const n = Number(lat)
    if (!Number.isNaN(n)) {
      v.latitude = n
      v.lat = n
    }
  }
  if (lng != null && lng !== '') {
    const n = Number(lng)
    if (!Number.isNaN(n)) {
      v.longitude = n
      v.lng = n
    }
  }
  return v
}

function pickAllowedConfig(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of CONFIG_ALLOWED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      out[key] = key === 'venue' ? normalizeVenue(input[key]) : input[key]
    }
  }
  return out
}

// GET /api/config?wid= → 对应婚礼的配置 JSON（空则 {}，客户端与内置默认值 merge）
wedding.get('/config', requireWid, async (c) => {
  const wid = getWid(c)
  const row = await c.env.DB.prepare('SELECT config FROM weddings WHERE id = ?')
    .bind(wid)
    .first<{ config: string | null }>()
  if (!row) return fail(c, '婚礼不存在或未开通（请确认扫码链接是否有效）', 404)
  const wp = await getWeddingPlan(c.env.DB, wid)
  if (wp.status === 'disabled') return c.json({ ok: false as const, error: '该请柬已暂停服务' + (wp.disabledReason ? '：' + wp.disabledReason : ''), code: 'WEDDING_DISABLED' }, 403)
  let cfg: unknown = {}
  if (row.config) {
    try {
      cfg = JSON.parse(row.config)
    } catch {
      cfg = {}
    }
  }
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    const obj = cfg as Record<string, unknown>
    if (obj.venue) obj.venue = normalizeVenue(obj.venue)
    if (!obj.theme) {
      try {
        const ltRow = await c.env.DB.prepare('SELECT config FROM lotteries WHERE wedding_id = ?')
          .bind(wid)
          .first<{ config: string | null }>()
        if (ltRow?.config) {
          const ltCfg = JSON.parse(ltRow.config) as { theme?: string }
          if (ltCfg && typeof ltCfg.theme === 'string' && ltCfg.theme) {
            obj.theme = ltCfg.theme
          }
        }
      } catch {}
    }
    // 套餐信息（只读，客户端据此决定是否显示「有囍請柬」标识等）
    if (obj.theme) obj.theme = allowedTheme(wp, obj.theme)
    obj._plan = displayPlan(wp)
    const qiniuDomain = await getQiniuDomain(c.env.DB, c.env)
    expandConfigMedia(obj, qiniuDomain)
    const platformBgm = await getPlatformDefaultBgm(c.env.DB, c.env)
    const playing = resolvePlayback(storedFromConfig(obj), canCustomizeBgm(wp), platformBgm, qiniuDomain)
    obj.music = { url: playing.url, title: playing.title, custom: playing.custom }
    cfg = obj
  }
  return ok(c, cfg)
})

// PUT /api/config?wid=（该婚礼管理员）→ 与已有配置合并后保存；未知字段和 photos 会被去掉，不再整单失败
wedding.put('/config', requireAdmin, async (c) => {
  const wid = getWid(c)
  const raw = await c.req.text()
  if (raw.length > 100 * 1024) return fail(c, '配置过大（超过 100KB 限制）', 413)
  let cfg: unknown
  try {
    cfg = JSON.parse(raw)
  } catch {
    return fail(c, '内容不是有效的 JSON', 400)
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return fail(c, '配置必须是 JSON 对象', 400)

  const incoming = pickAllowedConfig(cfg as Record<string, unknown>)
  const wpPut = await getWeddingPlan(c.env.DB, wid)
  // 自定义背景音乐走 /api/music，未开通高级版时不允许通过配置接口改音乐
  if (!canCustomizeBgm(wpPut)) delete incoming.music

  // 内容安全：只检测本次提交的文字字段（姓名、文案、故事、日程等）
  const texts = collectTexts(incoming)
  if (texts.length) {
    const mod = await checkTexts(c.env, texts, { wid, openid: getOpenid(c), scene: 1, targetType: 'config' })
    if (!mod.ok) return fail(c, mod.message || '内容未通过安全检测', 422)
  }

  let existing: Record<string, unknown> = {}
  const row = await c.env.DB.prepare('SELECT config FROM weddings WHERE id = ?')
    .bind(wid)
    .first<{ config: string | null }>()
  if (!row) return fail(c, '婚礼不存在', 404)
  if (row.config) {
    try {
      const parsed = JSON.parse(row.config)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed
    } catch {
      existing = {}
    }
  }
  delete existing.photos
  const merged = { ...existing, ...incoming }
  if (merged.venue) merged.venue = normalizeVenue(merged.venue)
  const qiniuDomain = await getQiniuDomain(c.env.DB, c.env)
  foldConfigMedia(merged as Record<string, unknown>, qiniuDomain)

  const obj = merged as Record<string, any>
  const groomName =
    obj.groom && typeof obj.groom === 'object' && obj.groom.name ? String(obj.groom.name).slice(0, 64) : ''
  const brideName =
    obj.bride && typeof obj.bride === 'object' && obj.bride.name ? String(obj.bride.name).slice(0, 64) : ''

  const res = await c.env.DB.prepare(
    'UPDATE weddings SET config = ?, groom_name = COALESCE(NULLIF(?, \'\'), groom_name), bride_name = COALESCE(NULLIF(?, \'\'), bride_name), updated_at = ? WHERE id = ?',
  )
    .bind(JSON.stringify(merged), groomName, brideName, nowIso(), wid)
    .run()
  if (res.meta.changes === 0) return fail(c, '婚礼不存在', 404)
  return ok(c, { saved: true, config: merged })
})

// ---------------- 我的档案（按 婚礼+openid） ----------------

// GET /api/me?wid=（登录）→ {matched, name, phone, blessing, rsvp, isAdmin}
wedding.get('/me', requireWid, requireAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  const user = await c.env.DB.prepare('SELECT name, phone, blessing FROM users WHERE openid = ? AND wedding_id = ?')
    .bind(openid, wid)
    .first<Record<string, unknown>>()
  const rsvp = await c.env.DB.prepare('SELECT * FROM rsvps WHERE openid = ? AND wedding_id = ?')
    .bind(openid, wid)
    .first<Record<string, unknown>>()

  const name = str(user?.name) || (rsvp ? str(rsvp.name) : '')
  const phone = str(user?.phone) || (rsvp ? str(rsvp.phone) : '')
  const blessing = str(user?.blessing) || (rsvp ? str(rsvp.blessing) : '')

  return ok(c, {
    matched: Boolean(name || phone || rsvp),
    name,
    phone,
    blessing,
    rsvp: rsvp ? rsvpOut(rsvp) : null,
    isAdmin: await isWeddingAdmin(c, wid, openid),
  })
})

// ---------------- 用户同步（首页填名 / 活跃上报） ----------------

// POST /api/users/sync?wid=（登录）{name?, phone?, blessing?, avatarUrl?}
wedding.post('/users/sync', requireWid, requireAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const name = cleanName(body.name)
  const phone = str(body.phone, 32)
  const blessing = str(body.blessing, 500)
  const avatar = httpUrl(body.avatarUrl ?? body.avatar)
  const off = await inactiveReason(c.env.DB, wid)
  if (off) return fail(c, off, 403)
  // 只检测有变化的字段（首页每次打开都会同步，避免重复调用微信接口）
  const prev = name || blessing
    ? await c.env.DB.prepare('SELECT name, blessing FROM users WHERE openid = ? AND wedding_id = ?').bind(openid, wid).first<{ name: string | null; blessing: string | null }>()
    : null
  const changed = [name && name !== (prev?.name || '') ? name : '', blessing && blessing !== (prev?.blessing || '') ? blessing : '']
  if (changed[0] || changed[1]) {
    const mod = await checkTexts(c.env, changed, { wid, openid, scene: 1, targetType: 'profile', nickname: name })
    if (!mod.ok) return fail(c, mod.message || '内容未通过安全检测', 422)
  }

  await upsertUser(c.env.DB, openid, wid, { name, phone, blessing, avatar })

  // 若填了有效姓名且该婚礼下尚无回执行 → 预建一条初步回执（镜像旧版行为）
  let preCreated = false
  if (name) {
    const now = nowIso()
    const res = await c.env.DB.prepare(
      "INSERT OR IGNORE INTO rsvps (wedding_id, openid, source, name, phone, attending, guest_count, dietary, need_shuttle, blessing, avatar_url, submitted_at, updated_at) " +
        "VALUES (?, ?, 'auto', ?, ?, 'yes', 1, '', 0, ?, ?, ?, ?)",
    )
      .bind(wid, openid, name, phone, blessing, avatar, now, now)
      .run()
    preCreated = res.meta.changes > 0
  }

  // 带祝福语 → 顺手写祝福墙（去重）
  if (blessing) await insertBlessingIfNew(c.env.DB, wid, openid, name || '亲朋好友', blessing, avatar)

  return ok(c, { synced: true, preCreated })
})

// ---------------- 绑定预填宾客（按 wid） ----------------

// POST /api/bind?wid=（登录）{name?, phone?}
// 在「新人预填且未绑定」（openid IS NULL AND source='prefill'）的行上回填 openid；
// 匹配优先级：手机号 > 姓名。本人若已有 auto 初步行则合并后删除；已有正式提交则不动。
wedding.post('/bind', requireWid, requireAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const name = cleanName(body.name)
  const phone = str(body.phone, 32)
  if (!name && !phone) return ok(c, { updated: false })

  let target: { id: number } | null = null
  if (phone) {
    target = await c.env.DB.prepare(
      "SELECT id FROM rsvps WHERE wedding_id = ? AND openid IS NULL AND source = 'prefill' AND phone = ? LIMIT 1",
    )
      .bind(wid, phone)
      .first<{ id: number }>()
  }
  if (!target && name) {
    target = await c.env.DB.prepare(
      "SELECT id FROM rsvps WHERE wedding_id = ? AND openid IS NULL AND source = 'prefill' AND name = ? LIMIT 1",
    )
      .bind(wid, name)
      .first<{ id: number }>()
  }
  if (!target) return ok(c, { updated: false })

  const mine = await c.env.DB.prepare(
    'SELECT id, source, name, phone, blessing, avatar_url FROM rsvps WHERE openid = ? AND wedding_id = ?',
  )
    .bind(openid, wid)
    .first<Record<string, unknown>>()
  if (mine && mine.source === 'form') return ok(c, { updated: false, message: '已有正式回执，无需绑定' })

  // 回填 openid；prefill 行缺的字段用本人已有资料补齐（带 AND openid IS NULL 防并发双绑）
  const upd = await c.env.DB.prepare(
    'UPDATE rsvps SET openid = ?, ' +
      "name = CASE WHEN name IS NULL OR name = '' THEN ? ELSE name END, " +
      "phone = CASE WHEN phone IS NULL OR phone = '' THEN ? ELSE phone END, " +
      "blessing = CASE WHEN (blessing IS NULL OR blessing = '') AND ? != '' THEN ? ELSE blessing END, " +
      "avatar_url = CASE WHEN (avatar_url IS NULL OR avatar_url = '') AND ? != '' THEN ? ELSE avatar_url END, " +
      'updated_at = ? WHERE id = ? AND openid IS NULL',
  )
    .bind(
      openid,
      str(mine?.name),
      str(mine?.phone),
      str(mine?.blessing),
      str(mine?.blessing),
      str(mine?.avatar_url),
      str(mine?.avatar_url),
      nowIso(),
      target.id,
    )
    .run()

  const updated = upd.meta.changes > 0
  if (updated && mine && mine.source === 'auto') {
    await c.env.DB.prepare('DELETE FROM rsvps WHERE id = ?').bind(mine.id).run()
  }
  return ok(c, { updated })
})

// ---------------- 宾客回执（按 wid） ----------------

// POST /api/rsvp?wid=（登录可选）→ 提交/更新回执；字段名兼容新旧两种
wedding.post('/rsvp', requireWid, optionalAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const name = str(body.name, 64)
  if (!name) return fail(c, '请填写宾客姓名或昵称', 400)

  const phone = str(body.phone, 32)
  const attending = body.attending === 'no' || body.status === 'no' ? 'no' : 'yes'
  const rawCount = parseInt(String(body.guestCount ?? body.guestsCount ?? 1), 10)
  const guestCount = attending === 'yes' ? Math.min(Math.max(rawCount || 1, 1), 20) : 0
  const dietary = attending === 'yes' ? str(body.dietary, 32) : ''
  const needShuttle = attending === 'yes' && Boolean(body.needShuttle ?? body.needsShuttle) ? 1 : 0
  const blessing = str(body.blessing, 500)
  const avatar = httpUrl(body.avatarUrl ?? body.avatar)
  const now = nowIso()
  const off = await inactiveReason(c.env.DB, wid)
  if (off) return fail(c, off, 403)
  const mod = await checkTexts(c.env, [name, dietary, blessing], { wid, openid, scene: 1, targetType: 'rsvp', nickname: name })
  if (!mod.ok) return fail(c, mod.message || '内容未通过安全检测', 422)

  if (openid) {
    await c.env.DB.prepare(
      'INSERT INTO rsvps (wedding_id, openid, source, name, phone, attending, guest_count, dietary, need_shuttle, blessing, avatar_url, submitted_at, updated_at) ' +
        "VALUES (?, ?, 'form', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(wedding_id, openid) DO UPDATE SET source = 'form', name = excluded.name, phone = excluded.phone, " +
        'attending = excluded.attending, guest_count = excluded.guest_count, dietary = excluded.dietary, ' +
        'need_shuttle = excluded.need_shuttle, blessing = excluded.blessing, avatar_url = excluded.avatar_url, ' +
        'updated_at = excluded.updated_at',
    )
      .bind(wid, openid, name, phone, attending, guestCount, dietary, needShuttle, blessing, avatar, now, now)
      .run()
    await upsertUser(c.env.DB, openid, wid, { name, phone, blessing, avatar })
  } else {
    // 无登录态：有手机号则按手机号覆盖该婚礼下最近一条未绑定记录，否则新建
    let updated = 0
    if (phone) {
      const res = await c.env.DB.prepare(
        "UPDATE rsvps SET source = 'form', name = ?, attending = ?, guest_count = ?, dietary = ?, " +
          'need_shuttle = ?, blessing = ?, avatar_url = ?, updated_at = ? WHERE wedding_id = ? AND openid IS NULL AND phone = ?',
      )
        .bind(name, attending, guestCount, dietary, needShuttle, blessing, avatar, now, wid, phone)
        .run()
      updated = res.meta.changes
    }
    if (!updated) {
      await c.env.DB.prepare(
        'INSERT INTO rsvps (wedding_id, openid, source, name, phone, attending, guest_count, dietary, need_shuttle, blessing, avatar_url, submitted_at, updated_at) ' +
          "VALUES (?, NULL, 'form', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(wid, name, phone, attending, guestCount, dietary, needShuttle, blessing, avatar, now, now)
        .run()
    }
  }

  // 带祝福 → 写祝福墙（去重，修掉旧版双写 bug）
  if (blessing) await insertBlessingIfNew(c.env.DB, wid, openid, name, blessing, avatar)

  return ok(c, { saved: true })
})

// ---------------- 后台：回执全量列表（该婚礼管理员） ----------------

// GET /api/rsvps?wid=（该婚礼管理员）→ 全量回执（camelCase）
wedding.get('/rsvps', requireWid, requireAdmin, async (c) => {
  const wid = getWid(c)
  const { results } = await c.env.DB.prepare(
    'SELECT id, openid, source, name, phone, attending, guest_count, dietary, need_shuttle, blessing, avatar_url, submitted_at ' +
      'FROM rsvps WHERE wedding_id = ? ORDER BY id DESC LIMIT 1000',
  )
    .bind(wid)
    .all<Record<string, unknown>>()
  return ok(c, (results || []).map(rsvpOut))
})

// ---------------- 祝福墙（按 wid） ----------------

// GET /api/blessings?wid= → 倒序列表
wedding.get('/blessings', requireWid, async (c) => {
  const wid = getWid(c)
  const { results } = await c.env.DB.prepare(
    "SELECT id, author, content, avatar_url, likes, created_at FROM blessings WHERE wedding_id = ? AND status <> 'hidden' ORDER BY id DESC LIMIT 200",
  )
    .bind(wid)
    .all<Record<string, unknown>>()
  const list = (results || []).map((r) => ({
    id: r.id,
    author: str(r.author) || '亲朋好友',
    avatar: str(r.avatar_url),
    content: str(r.content),
    likes: Number(r.likes) || 0,
    createdAt: formatCnDateTime(String(r.created_at || '')),
  }))
  return ok(c, list)
})

// POST /api/blessings?wid=（登录可选）{author, content, avatar?}
wedding.post('/blessings', requireWid, optionalAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const content = str(body.content ?? body.text, 500)
  if (!content) return fail(c, '祝福内容不能为空', 400)
  const author = str(body.author ?? body.name, 64) || '亲朋好友'
  const avatar = httpUrl(body.avatar)
  const off = await inactiveReason(c.env.DB, wid)
  if (off) return fail(c, off, 403)
  const mod = await checkTexts(c.env, [author === '亲朋好友' ? '' : author, content], { wid, openid, scene: 2, targetType: 'blessing', nickname: author })
  if (!mod.ok) return fail(c, mod.message || '内容未通过安全检测', 422)
  const createdId = await insertBlessingIfNew(c.env.DB, wid, openid, author, content, avatar)
  if (createdId) await attachTarget(c.env.DB, mod.logId, createdId)
  const created = Boolean(createdId)
  return ok(c, { created, message: created ? '祝福已送达' : '已收到重复祝福，未重复记录' })
})

// POST /api/blessings/:id/like → 点赞 +1，返回最新 likes（id 全局唯一，无需 wid）
wedding.post('/blessings/:id/like', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return fail(c, '无效的 id', 400)
  // 先 UPDATE 再 SELECT（MySQL 不支持 UPDATE ... RETURNING）
  const upd = await c.env.DB.prepare('UPDATE blessings SET likes = likes + 1 WHERE id = ?').bind(id).run()
  const row = upd.meta.changes
    ? await c.env.DB.prepare('SELECT likes FROM blessings WHERE id = ?').bind(id).first<{ likes: number }>()
    : null
  if (!row) return fail(c, '祝福不存在', 404)
  return ok(c, { likes: row.likes })
})


// GET /api/hearts?wid= → { count }  「为新人送上新婚祝愿」累计点击次数
wedding.get('/hearts', requireWid, async (c) => {
  const wid = getWid(c)
  const count = await heartsCountOf(c.env.DB, wid)
  return ok(c, { count })
})

// POST /api/hearts?wid=（登录可选）→ 记一次点击并返回最新 count
wedding.post('/hearts', requireWid, optionalAuth, async (c) => {
  const wid = getWid(c)
  const openid = getOpenid(c)
  // 同一登录用户 20 秒内最多 40 次，防止误触刷屏；未登录不按人限流
  if (openid) {
    const since = new Date(Date.now() - 20 * 1000).toISOString()
    const recent = await c.env.DB
      .prepare(
        'SELECT COUNT(*) AS n FROM heart_clicks WHERE wedding_id = ? AND openid = ? AND created_at >= ?',
      )
      .bind(wid, openid, since)
      .first<{ n: number }>()
    if ((Number(recent?.n) || 0) >= 40) {
      const count = await heartsCountOf(c.env.DB, wid)
      return ok(c, { created: false, count })
    }
  }
  await c.env.DB
    .prepare('INSERT INTO heart_clicks (wedding_id, openid, created_at) VALUES (?, ?, ?)')
    .bind(wid, openid || null, nowIso())
    .run()
  const count = await heartsCountOf(c.env.DB, wid)
  return ok(c, { created: true, count })
})

// ---------------- 平台：婚礼管理（支持超级管理员口令与 ADMIN_OPENIDS 鉴权） ----------------

// 辅助：从数据库获取当前设置的超级管理员口令（默认 'root@123' 并自动持久化在 config 表）
async function getSuperAdminPasscode(db: D1Database): Promise<string> {
  const row = await db.prepare("SELECT value FROM config WHERE key = 'super_admin_passcode'").first<{ value: string }>()
  if (row?.value) return row.value
  const def = 'root@123'
  await db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('super_admin_passcode', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(def).run().catch(() => {})
  return def
}

async function checkSuperAdminAuth(c: any): Promise<boolean> {
  const headerCode = c.req.header('x-admin-passcode') || c.req.query('passcode') || ''
  const valid = await getSuperAdminPasscode(c.env.DB)
  if (headerCode && headerCode === valid) return true
  const openid = getOpenid(c)
  if (openid && (await isSuperAdminOpenid(c.env, openid))) return true
  return false
}

// POST /api/superadmin/login → 校验超级管理员口令
wedding.post('/superadmin/login', optionalAuth, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const passcode = str(body.passcode, 64)
  const validPasscode = await getSuperAdminPasscode(c.env.DB)
  if (!passcode || passcode !== validPasscode) {
    return fail(c, '超级管理员口令错误，请重新输入', 403)
  }

  const openid = getOpenid(c)
  if (openid) {
    // 将该 openid 写入数据库超管白名单，后续永久免输口令
    try {
      const row = await c.env.DB.prepare("SELECT value FROM config WHERE key = 'super_admin_openids'").first<{ value: string }>()
      const existing = (row?.value || '').split(',').map((s) => s.trim()).filter(Boolean)
      if (!existing.includes(openid)) {
        existing.push(openid)
        await c.env.DB.prepare("INSERT INTO config (key, value, updated_at) VALUES ('super_admin_openids', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(existing.join(',')).run()
      }
    } catch (e) {
      console.warn('记录超级管理员 openid 异常:', e)
    }
  }

  // 顺带查询出当前所有婚礼
  const { results } = await c.env.DB.prepare(
    'SELECT w.id, w.groom_name, w.bride_name, w.config, w.created_at, w.updated_at, ' +
      '(SELECT COUNT(*) FROM users u WHERE u.wedding_id = w.id) AS user_count, ' +
      '(SELECT COUNT(*) FROM rsvps r WHERE r.wedding_id = w.id) AS rsvp_count ' +
      'FROM weddings w ORDER BY w.updated_at DESC LIMIT 500',
  ).all<Record<string, unknown>>()

  return ok(c, {
    isSuperAdmin: true,
    passcode: validPasscode,
    openid: openid || '',
    weddings: results || []
  })
})

// GET /api/superadmin/weddings → 超管拉取全部婚礼列表
wedding.get('/superadmin/weddings', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const { results } = await c.env.DB.prepare(
    'SELECT w.id, w.groom_name, w.bride_name, w.config, w.created_at, w.updated_at, ' +
      '(SELECT COUNT(*) FROM users u WHERE u.wedding_id = w.id) AS user_count, ' +
      '(SELECT COUNT(*) FROM rsvps r WHERE r.wedding_id = w.id) AS rsvp_count ' +
      'FROM weddings w ORDER BY w.updated_at DESC LIMIT 500',
  ).all<Record<string, unknown>>()
  return ok(c, results || [])
})

// POST /api/superadmin/wedding → 超管创建/保存任意婚礼信息
wedding.post('/superadmin/wedding', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  let id = str(body.wid || body.id, 32)
  if (!id) id = await genUniqueWid(c.env.DB)
  else if (!isValidWid(id)) return fail(c, '婚礼标识(wid)需为 2-32 位字母/数字/下划线/中划线', 400)
  const groom = str(body.groomName, 64)
  const bride = str(body.brideName, 64)
  const adminOpenid = str(body.adminOpenid, 128)
  const cfg = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {}

  const now = nowIso()
  await c.env.DB.prepare(
    'INSERT INTO weddings (id, groom_name, bride_name, config, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET groom_name = excluded.groom_name, bride_name = excluded.bride_name, config = excluded.config, updated_at = excluded.updated_at',
  )
    .bind(id, groom, bride, JSON.stringify(cfg), now)
    .run()

  if (adminOpenid) {
    await c.env.DB.prepare(
      'INSERT INTO users (openid, wedding_id, is_admin, first_seen, last_seen, login_count) VALUES (?, ?, 1, ?, ?, 0) ' +
        'ON CONFLICT(openid, wedding_id) DO UPDATE SET is_admin = 1',
    )
      .bind(adminOpenid, id, now, now)
      .run()
  }
  return ok(c, { id, saved: true })
})

// 语雀登录 Cookie：全平台一份，存在 config.yuque_cookie。只允许平台总管理员读写状态或更换。
// 响应不含完整 Cookie。保存后下一次上传即使用新值，不必重启。
wedding.get('/superadmin/yuque-cookie', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  return ok(c, await getYuqueCookieStatus(c.env.DB, c.env))
})
wedding.put('/superadmin/yuque-cookie', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const cookie = typeof body.cookie === 'string' ? body.cookie : ''
  const saved = await setYuqueCookie(c.env.DB, cookie)
  if (!saved.ok) return fail(c, saved.error, 400)
  return ok(c, saved.status)
})

// PUT /api/superadmin/passcode → 修改超级管理员口令（存入数据库）
wedding.put('/superadmin/passcode', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const newPasscode = str(body.newPasscode, 64)
  if (!newPasscode || newPasscode.length < 4) return fail(c, '口令至少需 4 位字符', 400)
  await c.env.DB.prepare("INSERT INTO config (key, value, updated_at) VALUES ('super_admin_passcode', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(newPasscode)
    .run()
  return ok(c, { updated: true, passcode: newPasscode })
})

// GET /api/superadmin/users?q=&filter=all|registered|admin → 查看全部注册/授权用户及其婚礼与套餐
wedding.get('/superadmin/users', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const db = c.env.DB
  const q = str(c.req.query('q'), 64).toLowerCase()
  const filter = str(c.req.query('filter'), 16) || 'all'
  const limit = Math.min(200, Math.max(10, Math.floor(Number(c.req.query('limit')) || 100)))

  const [accRes, usrRes, wedRes, plansAll] = await Promise.all([
    db.prepare('SELECT openid, phone, created_at, updated_at FROM accounts ORDER BY updated_at DESC LIMIT 1000').all<any>().catch(() => ({ results: [] })),
    db.prepare('SELECT openid, wedding_id, name, phone, is_admin, first_seen, last_seen, login_count FROM users ORDER BY last_seen DESC LIMIT 2000').all<any>(),
    db.prepare('SELECT id, groom_name, bride_name, plan, plan_expires_at, status FROM weddings LIMIT 1000').all<any>(),
    getPlans(db),
  ])

  const planNameOf = (code: string) => plansAll.find((p) => p.code === code)?.name || code
  const wedMap = new Map<string, { id: string; couple: string; plan: string; planName: string; expired: boolean; status: string }>()
  for (const w of wedRes.results || []) {
    const expired = Boolean(w.plan && w.plan !== 'free' && isExpired(w.plan_expires_at))
    const code = expired ? 'free' : (w.plan || 'free')
    const couple = [w.groom_name, w.bride_name].filter(Boolean).join(' & ') || w.id
    wedMap.set(w.id, {
      id: w.id,
      couple,
      plan: code,
      planName: planNameOf(code) + (expired ? '（已过期）' : ''),
      expired,
      status: w.status === 'disabled' ? 'disabled' : 'active',
    })
  }

  type UserAgg = {
    openid: string
    phone: string
    name: string
    isAdmin: boolean
    logins: number
    firstSeen: string
    lastSeen: string
    weddings: { id: string; couple: string; plan: string; planName: string; isAdmin: boolean; status: string }[]
    _seenWids: Set<string>
  }
  const byOpenid = new Map<string, UserAgg>()
  const ensure = (openid: string): UserAgg => {
    let cur = byOpenid.get(openid)
    if (!cur) {
      cur = { openid, phone: '', name: '', isAdmin: false, logins: 0, firstSeen: '', lastSeen: '', weddings: [], _seenWids: new Set() }
      byOpenid.set(openid, cur)
    }
    return cur
  }

  for (const a of accRes.results || []) {
    if (!a.openid) continue
    const u = ensure(a.openid)
    if (a.phone) u.phone = String(a.phone).trim()
    if (a.created_at && (!u.firstSeen || a.created_at < u.firstSeen)) u.firstSeen = a.created_at
    if (a.updated_at && (!u.lastSeen || a.updated_at > u.lastSeen)) u.lastSeen = a.updated_at
  }

  for (const r of usrRes.results || []) {
    if (!r.openid) continue
    const u = ensure(r.openid)
    if (!u.phone && r.phone) u.phone = String(r.phone).trim()
    const nm = cleanName(r.name)
    if (!u.name && nm) u.name = nm
    const rowAdmin = Number(r.is_admin) === 1
    if (rowAdmin) u.isAdmin = true
    u.logins += Number(r.login_count) || 0
    if (r.first_seen && (!u.firstSeen || r.first_seen < u.firstSeen)) u.firstSeen = r.first_seen
    if (r.last_seen && (!u.lastSeen || r.last_seen > u.lastSeen)) u.lastSeen = r.last_seen
    if (r.wedding_id && !u._seenWids.has(r.wedding_id)) {
      u._seenWids.add(r.wedding_id)
      const w = wedMap.get(r.wedding_id)
      u.weddings.push({
        id: r.wedding_id,
        couple: w ? w.couple : r.wedding_id,
        plan: w ? w.plan : 'free',
        planName: w ? w.planName : '免费版',
        isAdmin: rowAdmin,
        status: w ? w.status : 'active',
      })
    }
  }

  const all = [...byOpenid.values()].sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''))
  const registeredCount = all.filter((u) => Boolean(u.phone)).length
  const adminCount = all.filter((u) => u.isAdmin).length

  const filtered = all.filter((u) => {
    if (filter === 'registered' && !u.phone) return false
    if (filter === 'admin' && !u.isAdmin) return false
    if (!q) return true
    if (u.phone.toLowerCase().includes(q) || u.name.toLowerCase().includes(q) || u.openid.toLowerCase().includes(q)) return true
    return u.weddings.some((w) => w.id.toLowerCase().includes(q) || w.couple.toLowerCase().includes(q))
  })

  return ok(c, {
    total: all.length,
    registeredCount,
    adminCount,
    matched: filtered.length,
    items: filtered.slice(0, limit).map((u) => ({
      id: u.openid.length > 12 ? u.openid.slice(0, 6) + '…' + u.openid.slice(-4) : u.openid,
      phone: u.phone,
      phoneMasked: u.phone ? u.phone.replace(/^(\d{3})\d{4}(\d+)$/, '$1****$2') : '',
      hasPhone: Boolean(u.phone),
      name: u.name || '',
      isAdmin: u.isAdmin,
      logins: u.logins,
      firstSeen: u.firstSeen ? formatCnDateTime(u.firstSeen) : '',
      lastSeen: u.lastSeen ? formatCnDateTime(u.lastSeen) : '',
      weddings: u.weddings.slice(0, 5),
    })),
  })
})

// GET /api/superadmin/wedding/:id/plan → 查看某场婚礼的套餐、状态与单场权益覆盖
wedding.get('/superadmin/wedding/:id/plan', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const db = c.env.DB
  const id = c.req.param('id')
  const [wp, plans, row] = await Promise.all([
    getWeddingPlan(db, id),
    getPlans(db),
    db.prepare('SELECT groom_name, bride_name FROM weddings WHERE id = ?').bind(id).first<{ groom_name: string | null; bride_name: string | null }>(),
  ])
  if (!wp.exists) return fail(c, '婚礼不存在', 404)
  let expiresDate = ''
  if (wp.expiresAt) {
    const t = Date.parse(wp.expiresAt)
    if (Number.isFinite(t)) expiresDate = new Date(t + 8 * 3600_000).toISOString().slice(0, 10)
  }
  return ok(c, {
    id,
    couple: [row?.groom_name, row?.bride_name].filter(Boolean).join(' & ') || id,
    status: wp.status,
    disabledReason: wp.disabledReason,
    plan: wp.storedPlan,
    effectivePlan: wp.plan,
    planName: wp.planName,
    expired: wp.expired,
    expiresAt: wp.expiresAt,
    expiresDate,
    note: wp.note,
    photoLimit: wp.photoLimit,
    overrides: wp.overrides,
    base: wp.base,
    ent: wp.ent,
    plans,
    allThemes: ALL_THEMES,
    themeNames: THEME_NAMES,
    effects: EFFECTS,
    effectNames: EFFECT_NAMES,
  })
})

// POST /api/superadmin/wedding/:id/plan {plan, expiresAt?: 'YYYY-MM-DD' | '', note?} → 手动切换套餐
wedding.post('/superadmin/wedding/:id/plan', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const db = c.env.DB
  const id = c.req.param('id')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const code = typeof body.plan === 'string' ? body.plan : 'free'
  const def = await getPlanDef(db, code)
  if (!def) return fail(c, '套餐不存在', 400)
  const before = await getWeddingPlan(db, id)
  if (!before.exists) return fail(c, '婚礼不存在', 404)
  let expiresAt: string | null = null
  const ex = typeof body.expiresAt === 'string' ? body.expiresAt.trim() : ''
  if (ex && code !== 'free') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ex)) return fail(c, '到期日期格式应为 YYYY-MM-DD', 400)
    const t = Date.parse(ex + 'T23:59:59+08:00')
    if (!Number.isFinite(t)) return fail(c, '到期日期无效', 400)
    expiresAt = new Date(t).toISOString()
  }
  const note = str(body.note, 200)
  const now = nowIso()
  await db
    .prepare('UPDATE weddings SET plan = ?, plan_activated_at = ?, plan_order_no = ?, plan_expires_at = ?, plan_note = ? WHERE id = ?')
    .bind(code, code === 'free' ? null : now, code === 'free' ? null : 'MANUAL', expiresAt, note || null, id)
    .run()
  await logPlan(db, id, 'manual', before.plan, code, { expiresAt, note, operator: 'platform' })
  return ok(c, { id, plan: code, expiresAt })
})

// PUT /api/superadmin/wedding/:id/overrides {overrides, note?} → 单独调整/清除本场婚礼权益覆盖
wedding.put('/superadmin/wedding/:id/overrides', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const db = c.env.DB
  const id = c.req.param('id')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const before = await getWeddingPlan(db, id)
  if (!before.exists) return fail(c, '婚礼不存在', 404)
  const ov = sanitizeOverrides(body.overrides)
  if (ov.photos !== undefined && ov.photos > before.photoLimit) return fail(c, '相册上限最多 ' + before.photoLimit + ' 张', 400)
  const empty = Object.keys(ov).length === 0
  const note = str(body.note, 200)
  await db.prepare('UPDATE weddings SET plan_overrides = ? WHERE id = ?').bind(empty ? null : JSON.stringify(ov), id).run()
  await logPlan(db, id, empty ? 'clear' : 'override', before.plan, before.plan, { note, detail: ov, operator: 'platform' })
  const after = await getWeddingPlan(db, id)
  return ok(c, { id, overrides: after.overrides, ent: after.ent })
})

// POST /api/superadmin/wedding/:id/status {status: 'active'|'disabled', reason?} → 启用/停用婚礼
wedding.post('/superadmin/wedding/:id/status', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const id = c.req.param('id')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const status = body.status === 'disabled' ? 'disabled' : 'active'
  const reason = str(body.reason, 200)
  await c.env.DB.prepare('UPDATE weddings SET status = ?, disabled_reason = ? WHERE id = ?')
    .bind(status, status === 'disabled' ? reason || null : null, id)
    .run()
  return ok(c, { id, status })
})

// GET /api/superadmin/plans → 获取全部套餐与权益限制定义
wedding.get('/superadmin/plans', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  return ok(c, {
    plans: await getPlans(c.env.DB),
    allThemes: ALL_THEMES,
    themeNames: THEME_NAMES,
    effects: EFFECTS,
    effectNames: EFFECT_NAMES,
  })
})

// PUT /api/superadmin/plans/:code → 编辑某档套餐的价格、有效期与权益限制
wedding.put('/superadmin/plans/:code', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '口令无效或未授权', 403)
  const code = c.req.param('code')
  const cur = await getPlanDef(c.env.DB, code)
  if (!cur) return fail(c, '套餐不存在', 404)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const next = sanitizePlan(body, cur)
  await updatePlan(c.env.DB, next)
  return ok(c, next)
})

// GET /api/weddings（兼容原有平台超管接口）→ 婚礼列表
wedding.get('/weddings', optionalAuth, async (c) => {
  if (!(await checkSuperAdminAuth(c))) return fail(c, '仅平台超级管理员可访问', 403)
  const { results } = await c.env.DB.prepare(
    'SELECT w.id, w.groom_name, w.bride_name, w.created_at, w.updated_at, ' +
      '(SELECT COUNT(*) FROM users u WHERE u.wedding_id = w.id) AS user_count, ' +
      '(SELECT COUNT(*) FROM rsvps r WHERE r.wedding_id = w.id) AS rsvp_count ' +
      'FROM weddings w ORDER BY w.created_at DESC LIMIT 500',
  ).all<Record<string, unknown>>()
  return ok(c, results || [])
})

// POST /api/weddings（平台超管）→ 创建/更新婚礼 {id, groomName?, brideName?, adminOpenid?, config?}
wedding.post('/weddings', requireAuth, async (c) => {
  if (!isAdminOpenid(c.env, getOpenid(c))) return fail(c, '仅平台超级管理员可创建婚礼', 403)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  let id = str(body.id || body.wid, 32)
  if (!id) id = await genUniqueWid(c.env.DB)
  else if (!isValidWid(id)) return fail(c, 'wid 需为 2-32 位字母/数字/下划线/中划线', 400)
  const groom = str(body.groomName, 64)
  const bride = str(body.brideName, 64)
  const adminOpenid = str(body.adminOpenid, 128)
  const cfg =
    body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {}

  const now = nowIso()
  await c.env.DB.prepare(
    'INSERT INTO weddings (id, groom_name, bride_name, config, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET groom_name = excluded.groom_name, bride_name = excluded.bride_name, updated_at = excluded.updated_at',
  )
    .bind(id, groom, bride, JSON.stringify(cfg), now)
    .run()

  if (adminOpenid) {
    await c.env.DB.prepare(
      'INSERT INTO users (openid, wedding_id, is_admin, first_seen, last_seen, login_count) VALUES (?, ?, 1, ?, ?, 0) ' +
        'ON CONFLICT(openid, wedding_id) DO UPDATE SET is_admin = 1',
    )
      .bind(adminOpenid, id, now, now)
      .run()
  }
  return ok(c, { id, saved: true })
})

// ---------------- 微信手机号 ----------------

// POST /api/wechat/phone {code} → {phoneNumber}（微信官方 getPhoneNumber 的 code 换取）
// 未配置微信凭据（本地开发）→ 返回演示号码；小程序端有“可直接输入手机号”兜底
wedding.post('/wechat/phone', optionalAuth, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const code = str(body.code, 512)
  if (!c.env.WX_APPID || !c.env.WX_APPSECRET) {
    return ok(c, { phoneNumber: '13888888888', mock: true })
  }
  if (!code) return fail(c, '缺少手机号授权 code', 400)
  try {
    const token = await getWxAccessToken(c.env.DB, c.env.WX_APPID, c.env.WX_APPSECRET)
    const res = await fetch(
      'https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=' + encodeURIComponent(token),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      },
    )
    const data = (await res.json().catch(() => null)) as {
      phone_info?: { phoneNumber?: string; purePhoneNumber?: string; countryCode?: string }
      errmsg?: string
    } | null
    const info = data?.phone_info
    if (!info?.phoneNumber) return fail(c, '获取手机号失败：' + (data?.errmsg || '未知错误'), 502)
    return ok(c, {
      phoneNumber: info.phoneNumber,
      purePhoneNumber: info.purePhoneNumber || '',
      countryCode: info.countryCode || '86',
    })
  } catch (e) {
    return fail(c, '获取手机号失败：' + (e instanceof Error ? e.message : String(e)), 502)
  }
})

// ---------------- 小程序码（该婚礼管理员） ----------------

// GET /api/admin/qrcode?wid=&env=release|trial|develop → 返回 PNG 小程序码（scene = wid）
// 说明：<image> 标签无法带 Authorization 头，因此本接口额外支持 ?token= 方式鉴权
wedding.get('/admin/qrcode', requireAdmin, async (c) => {
  const wid = getWid(c)
  if (!c.env.WX_APPID || !c.env.WX_APPSECRET) {
    return fail(c, '服务端未配置微信凭据（WX_APPID / WX_APPSECRET），无法生成小程序码', 500)
  }
  const envRaw = c.req.query('env') || 'release'
  const envVersion = ['release', 'trial', 'develop'].includes(envRaw) ? envRaw : 'release'
  try {
    const token = await getWxAccessToken(c.env.DB, c.env.WX_APPID, c.env.WX_APPSECRET)
    const res = await fetch(
      'https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=' + encodeURIComponent(token),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scene: wid,
          page: 'pages/index/index',
          check_path: false,
          env_version: envVersion,
          width: 430,
        }),
      },
    )
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('application/json')) {
      const data = (await res.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null
      // access_token 失效：清缓存，下次重取
      if (data && (data.errcode === 40001 || data.errcode === 42001)) {
        await c.env.DB.prepare("DELETE FROM config WHERE key = 'wx_access_token'").run()
      }
      const hint =
        envVersion === 'develop'
          ? '（开发版码需在开发者工具里上传过开发版；正式使用请切换到体验版/正式版）'
          : '（请确认小程序已有对应环境的版本）'
      return fail(c, '生成小程序码失败：' + ((data && data.errmsg) || '未知错误') + hint, 502)
    }
    const buf = await res.arrayBuffer()
    return new Response(buf, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
    })
  } catch (e) {
    return fail(c, '生成小程序码失败：' + (e instanceof Error ? e.message : String(e)), 502)
  }
})

registerTrialRoutes(wedding)
