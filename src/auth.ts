// src/auth.ts — 登录 token 签发/校验 + 鉴权中间件（多租户：权限按婚礼 wid 判定）
import type { Context, Next } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

// Worker 绑定的资源与环境变量（wrangler.jsonc vars / .dev.vars / Wrangler Secret）
export type Bindings = {
  DB: D1Database
  PHOTOS?: KVNamespace // 旧 Worker 部署用；自建服务器不配置，照片走 ImgBB
  IMGBB_API_KEY: string
  WX_APPID: string
  WX_APPSECRET: string
  WX_MOCK_LOGIN: string
  SESSION_SECRET: string
  // 平台超级管理员 openid 白名单（逗号分隔）：可管理任意婚礼；
  // 单场婚礼的管理员在数据库 users.is_admin 中配置
  ADMIN_OPENIDS: string
  // ---- 内容安全（微信 msgSecCheck / mediaCheckAsync）----
  MODERATION_ENABLED?: string // '0' 关闭；默认开启
  MODERATION_FAIL_OPEN?: string // '0' = 微信接口出错时拦截；默认放行并记录
  MODERATION_BLOCK_REVIEW?: string // '1' = 「疑似」也拦截；默认放行但进入审核队列
  MODERATION_MOCK?: string // '1' = 不请求微信，本地模拟（含「测试违规」视为违规）
  WX_PUSH_TOKEN?: string // 小程序「消息推送」Token（图片异步审核结果回调）
  // ---- 收费 / 微信支付 ----
  PAY_MOCK?: string // '1' = 未接入微信支付时模拟支付成功（仅测试用）
  PAY?: PayProvider // 自建 Node 部署注入（server/wxpay.ts）；Worker 部署没有
  // ---- 平台总后台（仅在库中尚无哈希时作为种子；之后以数据库为准）----
  PLATFORM_ADMIN_PASSWORD?: string
  // ---- 七牛云（视频直传；访问域名优先读数据库 config.qiniu_domain）----
  QINIU_AK?: string
  QINIU_SK?: string
  QINIU_BUCKET?: string
  QINIU_DOMAIN?: string // 仅作 config.qiniu_domain 的兜底
  QINIU_UPLOAD_URL?: string
  QINIU_RS_URL?: string
  // ---- 语雀视频（Cookie 只放环境变量，不下发、不入库）----
  YUQUE_COOKIE?: string
  YUQUE_DOC_ID?: string
  YUQUE_BOOK_ID?: string
}


// 微信支付能力（由 server/wxpay.ts 实现并注入；src 内不直接依赖 node:crypto）
export type PayProvider = {
  configured: boolean
  missing: string[]
  // JSAPI 下单，返回小程序 wx.requestPayment 所需参数
  createJsapiOrder(o: { outTradeNo: string; description: string; totalFen: number; openid: string; attach?: string }): Promise<{
    prepayId: string
    payParams: { timeStamp: string; nonceStr: string; package: string; signType: 'RSA'; paySign: string }
  }>
  // 回调验签 + 解密：返回明文交易对象；验签失败抛错
  parseNotify(headers: Record<string, string>, body: string): Promise<Record<string, any>>
  // 按商户订单号查单
  queryOrder(outTradeNo: string): Promise<Record<string, any>>
  // 申请退款（可选）
  refund?(o: { outTradeNo: string; outRefundNo: string; totalFen: number; refundFen: number; reason?: string }): Promise<Record<string, any>>
}

// Hono 环境：Bindings + 请求级变量（c.set）
export type AppEnv = {
  Bindings: Bindings
  Variables: { openid: string; wid: string }
}

const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60

export function ok<T>(c: Context<AppEnv>, data: T, status: ContentfulStatusCode = 200) {
  return c.json({ ok: true as const, data }, status)
}

export function fail(c: Context<AppEnv>, error: string, status: ContentfulStatusCode = 400) {
  return c.json({ ok: false as const, error }, status)
}

// ---- hex 编解码 ----
function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(Math.floor(hex.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

// 签发 token：openid.exp.sig（真实 openid 字符集不含 "."，分隔安全）
export async function signToken(secret: string, openid: string): Promise<{ token: string; exp: number }> {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS
  const payload = openid + '.' + exp
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(payload))
  return { token: payload + '.' + toHex(sig), exp }
}

// 校验 token；失败返回 null
export async function verifyToken(secret: string, token: string): Promise<{ openid: string; exp: number } | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [openid, expStr, sigHex] = parts
  const exp = Number(expStr)
  if (!openid || !Number.isFinite(exp) || exp * 1000 <= Date.now()) return null
  if (!/^[0-9a-f]+$/i.test(sigHex)) return null
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    fromHex(sigHex),
    new TextEncoder().encode(openid + '.' + expStr),
  )
  return valid ? { openid, exp } : null
}

// 平台超管（环境变量白名单 或 数据库 config 表）
export async function isSuperAdminOpenid(env: Bindings, openid: string): Promise<boolean> {
  if (!openid) return false
  if (isAdminOpenid(env, openid)) return true
  try {
    const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'super_admin_openids'")
      .first<{ value: string }>()
    if (row?.value) {
      const ids = row.value.split(',').map((s) => s.trim()).filter(Boolean)
      if (ids.includes(openid)) return true
    }
  } catch {}
  return false
}

// 平台超管（环境变量白名单）
export function isAdminOpenid(env: Bindings, openid: string): boolean {
  if (!openid) return false
  return (env.ADMIN_OPENIDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(openid)
}

// 请求是否携带了与数据库一致的总管口令（不回落到默认口令：库中没有则视为未配置）
export async function hasSuperAdminPasscode(c: Context<AppEnv>): Promise<boolean> {
  const headerCode = (c.req.header('x-admin-passcode') || c.req.query('passcode') || '').trim()
  if (!headerCode) return false
  try {
    const row = await c.env.DB.prepare("SELECT value FROM config WHERE key = 'super_admin_passcode'").first<{ value: string }>()
    return Boolean(row?.value && headerCode === row.value)
  } catch {
    return false
  }
}

// 婚礼管理员判定：总管口令 或 平台超管 openid 或 该婚礼 users.is_admin = 1
export async function isWeddingAdmin(c: Context<AppEnv>, wid: string, openid: string): Promise<boolean> {
  if (!wid) return false
  if (await hasSuperAdminPasscode(c)) return true
  if (!openid) return false
  if (await isSuperAdminOpenid(c.env, openid)) return true
  try {
    const row = await c.env.DB.prepare('SELECT is_admin FROM users WHERE openid = ? AND wedding_id = ?')
      .bind(openid, wid)
      .first<{ is_admin: number }>()
    return Boolean(row && Number(row.is_admin) === 1)
  } catch {
    return false
  }
}

// token 提取：优先 Authorization 头；二维码等 <image> 场景回退到 ?token=
function readToken(c: Context<AppEnv>): string {
  const auth = c.req.header('Authorization') || ''
  if (auth.startsWith('Bearer ')) return auth.slice(7)
  return c.req.query('token') || ''
}

// 默认测试场：请求未带 wid 时落入 demo，方便本地预览和未扫码进入
export const DEFAULT_WID = 'demo'

// 婚礼标识：所有婚礼接口统一用 ?wid= 指定（GET/POST/PUT 一致以 query 为准）
export function getWid(c: Context<AppEnv>): string {
  const wid = (c.req.query('wid') || '').trim().slice(0, 64)
  return wid || DEFAULT_WID
}

// 可选鉴权：无 token / token 无效都不拦，能解析出 openid 就写入变量
export async function optionalAuth(c: Context<AppEnv>, next: Next) {
  const secret = c.env.SESSION_SECRET
  const token = readToken(c)
  if (secret && token) {
    const payload = await verifyToken(secret, token)
    if (payload) c.set('openid', payload.openid)
  }
  await next()
}

export function getOpenid(c: Context<AppEnv>): string {
  try {
    return c.get('openid') || ''
  } catch {
    return ''
  }
}

// 必须登录：token 无效 → 401
export async function requireAuth(c: Context<AppEnv>, next: Next) {
  const secret = c.env.SESSION_SECRET
  if (!secret) return fail(c, '服务端未配置 SESSION_SECRET，请检查 .dev.vars 或 Wrangler Secret', 500)
  const token = readToken(c)
  const payload = token ? await verifyToken(secret, token) : null
  if (!payload) return fail(c, '未登录或登录已过期', 401)
  c.set('openid', payload.openid)
  await next()
}

// 婚礼级接口：必须带 wid（无 wid 属于推广页场景，不该请求婚礼数据）
export async function requireWid(c: Context<AppEnv>, next: Next) {
  const wid = getWid(c)
  c.set('wid', wid)
  await next()
}

// 婚礼管理员：总管口令（网页后台可免微信登录）或 已登录且（平台超管 / 该婚礼 is_admin=1）
export async function requireAdmin(c: Context<AppEnv>, next: Next) {
  const secret = c.env.SESSION_SECRET
  if (!secret) return fail(c, '服务端未配置 SESSION_SECRET，请检查 .dev.vars 或 Wrangler Secret', 500)
  const wid = getWid(c)
  if (!wid) return fail(c, '缺少 wid 参数', 400)

  const token = readToken(c)
  const payload = token ? await verifyToken(secret, token) : null
  if (payload) c.set('openid', payload.openid)
  c.set('wid', wid)

  if (await hasSuperAdminPasscode(c)) {
    await next()
    return
  }
  if (!payload) return fail(c, '未登录（请先在小程序内完成登录，或携带总管口令）', 401)
  const admin = await isWeddingAdmin(c, wid, payload.openid)
  if (!admin) return fail(c, '当前账号不是该婚礼的管理员（管理员在 users.is_admin 中配置）', 403)
  await next()
}
