// 语雀视频文档的纯逻辑：临时上传凭证、Lake 视频卡片按日期排序、multipart 拆包。
// 不发网络请求，也不读取 YUQUE_COOKIE。真正的上传在 yuque.ts。

export const DEFAULT_YUQUE_DOC_ID = '294100859'
export const DEFAULT_YUQUE_BOOK_ID = '86318346'
export const VIDEO_UPLOAD_TOKEN_TTL_SEC = 30 * 60
/** 语雀通道不限制视频大小。null 表示调用方不得按字节数拒绝。 */
export const VIDEO_UPLOAD_MAX_BYTES: number | null = null

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|avi|mkv)$/i
const CDN_VIDEO = /^https:\/\/cdn\.nlark\.com\/.+\.(mp4|mov|m4v|webm|avi|mkv)$/i

export type VideoCardInput = {
  name: string
  size: number
  src: string
  videoId?: string
  mime?: string
  date?: string
}

type LakeItem = { date: string; src: string; html: string }

export function formatDateInShanghai(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const pick = (type: string) => parts.find((p) => p.type === type)?.value || ''
  return pick('year') + '-' + pick('month') + '-' + pick('day')
}

export const YUQUE_COOKIE_KEY = 'yuque_cookie'
export const YUQUE_COOKIE_MAX_LEN = 8000

export function ctokenFromCookie(cookie: string): string {
  const m = /(?:^|[;\s])yuque_ctoken=([^;]+)/i.exec(cookie || '')
  if (!m) return ''
  const raw = m[1].trim()
  if (!raw || raw.length > 2000) return ''
  try {
    return raw.includes('%') ? decodeURIComponent(raw) : raw
  } catch {
    return raw
  }
}

export function sessionFromCookie(cookie: string): string {
  const m = /(?:^|[;\s])_yuque_session=([^;]+)/i.exec(cookie || '')
  if (!m) return ''
  const raw = m[1].trim()
  if (!raw || raw.length > 4000) return ''
  try {
    return raw.includes('%') ? decodeURIComponent(raw) : raw
  } catch {
    return raw
  }
}

/** 归一化粘贴内容。缺 _yuque_session 或 yuque_ctoken 时返回错误文案，不回显 Cookie。 */
export function normalizeYuqueCookie(raw: string): { cookie: string } | { error: string } {
  const cookie = String(raw || '').replace(/[\r\n]+/g, ' ').trim()
  if (!cookie) return { error: '请粘贴语雀登录 Cookie' }
  if (cookie.length > YUQUE_COOKIE_MAX_LEN) return { error: 'Cookie 过长' }
  if (!sessionFromCookie(cookie)) return { error: 'Cookie 里缺少 _yuque_session' }
  if (!ctokenFromCookie(cookie)) return { error: 'Cookie 里缺少 yuque_ctoken' }
  return { cookie }
}

export type YuqueCookieSource = 'saved' | 'env' | 'none'

export function pickYuqueCookie(saved: string | null | undefined, envCookie: string | null | undefined): { cookie: string; source: YuqueCookieSource } {
  const fromDb = String(saved || '').trim()
  if (fromDb) return { cookie: fromDb, source: 'saved' }
  const fromEnv = String(envCookie || '').trim()
  if (fromEnv) return { cookie: fromEnv, source: 'env' }
  return { cookie: '', source: 'none' }
}

function maskSecret(value: string): string {
  if (!value) return ''
  if (value.length <= 4) return '****'
  return '····' + value.slice(-4)
}

/** 只露出末四位，便于核对粘贴的是哪一份，不能还原整段 Cookie。 */
export function maskYuqueCookie(cookie: string): string {
  const session = sessionFromCookie(cookie)
  const ctoken = ctokenFromCookie(cookie)
  if (!session && !ctoken) return ''
  return '_yuque_session=' + maskSecret(session) + '; yuque_ctoken=' + maskSecret(ctoken)
}

export type YuqueCookieStatus = {
  configured: boolean
  source: YuqueCookieSource
  updatedAt: string | null
  hint: string
}

export function yuqueCookieStatus(saved: string | null | undefined, envCookie: string | null | undefined, updatedAt: string | null | undefined): YuqueCookieStatus {
  const picked = pickYuqueCookie(saved, envCookie)
  const usable = Boolean(picked.cookie) && !('error' in normalizeYuqueCookie(picked.cookie))
  return {
    configured: usable,
    source: picked.source,
    updatedAt: picked.source === 'saved' ? (updatedAt || null) : null,
    hint: usable ? maskYuqueCookie(picked.cookie) : '',
  }
}

export function yuqueVideoAttachUrl(docId: string, ctoken: string): string {
  const u = new URL('https://www.yuque.com/api/upload/attach')
  u.searchParams.set('attachable_type', 'Doc')
  u.searchParams.set('attachable_id', docId)
  u.searchParams.set('ctoken', ctoken)
  u.searchParams.set('type', 'video')
  return u.toString()
}

export function safeVideoFilename(name: string | undefined): string {
  const base = String(name || '').split(/[/\\]/).pop() || ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\\]/g, '').trim().slice(0, 80)
  if (!cleaned) return 'video.mp4'
  return VIDEO_EXT.test(cleaned) ? cleaned : cleaned + '.mp4'
}

export function videoMime(filename: string, declared?: string): string {
  const d = String(declared || '').toLowerCase().split(';')[0].trim()
  if (d.startsWith('video/')) return d
  if (/\.mov$/i.test(filename)) return 'video/quicktime'
  if (/\.webm$/i.test(filename)) return 'video/webm'
  if (/\.mkv$/i.test(filename)) return 'video/x-matroska'
  return 'video/mp4'
}

export function looksLikeImage(bytes: Uint8Array): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return true
  return false
}

export function isPublicCdnVideoUrl(url: string | null | undefined): boolean {
  const clean = String(url || '').trim().split('#')[0].split('?')[0]
  if (!clean || /yuque\.com\/attachments/i.test(clean)) return false
  return CDN_VIDEO.test(clean)
}

export function publicVideoUrl(url: string): string {
  return url.trim().split('#')[0].split('?')[0]
}

function decodeAttr(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function attr(tag: string, name: string): string {
  const re = new RegExp('\\b' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i')
  const m = re.exec(tag)
  return decodeAttr((m && (m[2] != null ? m[2] : m[3])) || '')
}

export function videoCardHtml(video: VideoCardInput): string {
  const payload = {
    status: 'done',
    name: video.name,
    size: video.size,
    videoId: video.videoId || ('video-' + Date.now()),
    cover: null,
    download: false,
    videoSrc: '',
    src: video.src,
    originSrc: '',
    type: video.mime || 'video/mp4',
  }
  return '<card type="block" name="video" value="data:' + encodeURIComponent(JSON.stringify(payload)) + '"></card>'
}

function cardSrc(tag: string): string {
  const value = attr(tag, 'value')
  const data = value.startsWith('data:') ? value.slice(5) : value
  let jsonText = data
  try { jsonText = decodeURIComponent(data) } catch { /* 保留原文 */ }
  try {
    const obj = JSON.parse(jsonText) as { src?: unknown }
    if (typeof obj.src === 'string' && obj.src) return publicVideoUrl(obj.src)
  } catch { /* 非 JSON 卡片仍保留原文 */ }
  return 'raw:' + value.slice(0, 180)
}

function parseLake(body: string): { metas: string[]; items: LakeItem[] } {
  const metas: string[] = []
  const items: LakeItem[] = []
  let date = ''
  const re = /<meta\b[^>]*>|<p>\s*(\d{4}-\d{2}-\d{2})\s*<\/p>|<card\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(body))) {
    const tag = m[0]
    if (/^<meta/i.test(tag)) {
      metas.push(tag)
      continue
    }
    if (m[1]) {
      date = m[1]
      continue
    }
    if (!/\bname\s*=\s*["']video["']/i.test(tag)) continue
    const html = /\/\s*>$/.test(tag) ? tag : tag + '</card>'
    items.push({ date, src: cardSrc(tag), html })
  }
  return { metas, items }
}

/** 把已有正文里的视频卡片和新视频合成一份 Lake：只按日期分组，日期从早到晚，同一天放在同一个日期下。 */
export function buildUpdatedLake(existingBodies: string[], video: VideoCardInput, now: Date): string {
  const items: LakeItem[] = []
  const indexBySrc = new Map<string, number>()
  const metas: string[] = []
  const seenMeta = new Set<string>()
  const add = (item: LakeItem) => {
    const prevIdx = indexBySrc.get(item.src)
    if (prevIdx == null) {
      indexBySrc.set(item.src, items.length)
      items.push(item)
      return
    }
    const prev = items[prevIdx]
    if (item.date && (!prev.date || item.date < prev.date)) prev.date = item.date
  }
  for (const body of existingBodies) {
    const parsed = parseLake(body || '')
    for (const meta of parsed.metas) {
      if (seenMeta.has(meta)) continue
      seenMeta.add(meta)
      metas.push(meta)
    }
    for (const item of parsed.items) add(item)
  }
  const src = publicVideoUrl(video.src)
  const date = video.date || formatDateInShanghai(now)
  add({
    date,
    src,
    html: videoCardHtml({ ...video, src }),
  })
  return renderLake(metas, items)
}

export function removeVideoFromLake(existingBodies: string[], src: string): { body: string; removed: boolean } {
  const target = publicVideoUrl(src)
  const items: LakeItem[] = []
  const indexBySrc = new Map<string, number>()
  const metas: string[] = []
  const seenMeta = new Set<string>()
  let removed = false
  for (const body of existingBodies) {
    const parsed = parseLake(body || '')
    for (const meta of parsed.metas) {
      if (seenMeta.has(meta)) continue
      seenMeta.add(meta)
      metas.push(meta)
    }
    for (const item of parsed.items) {
      if (item.src === target) {
        removed = true
        continue
      }
      if (indexBySrc.has(item.src)) continue
      indexBySrc.set(item.src, items.length)
      items.push(item)
    }
  }
  return { body: renderLake(metas, items), removed }
}

function renderLake(metas: string[], items: LakeItem[]): string {
  const groups = new Map<string, LakeItem[]>()
  for (const item of items) {
    const key = item.date || ''
    const list = groups.get(key)
    if (list) list.push(item)
    else groups.set(key, [item])
  }
  let out = '<!doctype lake>'
  for (const meta of metas) out += meta
  const orphans = groups.get('') || []
  for (const item of orphans) out += item.html
  const dates = [...groups.keys()].filter(Boolean).sort()
  for (const date of dates) {
    out += '<p>' + date + '</p>'
    for (const item of groups.get(date) || []) out += item.html
  }
  return out
}

export function extractPublicVideoUrl(payload: unknown): string | null {
  const explicit = explicitPublicUrl(payload)
  if (explicit) return explicit
  const found: string[] = []
  walkUrls(payload, found)
  return found.find((url) => isPublicCdnVideoUrl(url)) || null
}

function explicitPublicUrl(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as Record<string, unknown>
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : root
  const mode = String(data.mode || '').toLowerCase()
  if (mode && mode !== 'public') return null
  const file = data.file && typeof data.file === 'object' ? data.file as Record<string, unknown> : null
  const url = typeof data.url === 'string' ? data.url : (file && typeof file.url === 'string' ? file.url : '')
  if (!url || !isPublicCdnVideoUrl(url)) return null
  return publicVideoUrl(url)
}

function walkUrls(value: unknown, out: string[]) {
  if (typeof value === 'string') {
    if (isPublicCdnVideoUrl(value)) out.push(publicVideoUrl(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) walkUrls(item, out)
    return
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) walkUrls(item, out)
  }
}

export function collectPublicVideoUrls(payload: unknown): string[] {
  const found: string[] = []
  walkUrls(payload, found)
  return [...new Set(found)]
}

export function pickDraftVersion(payload: unknown): number | null {
  const found = findNumberByKey(payload, 'draft_version', 0)
  return found
}

function findNumberByKey(value: unknown, key: string, depth: number): number | null {
  if (!value || typeof value !== 'object' || depth > 6) return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const n = findNumberByKey(item, key, depth + 1)
      if (n != null) return n
    }
    return null
  }
  const obj = value as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(obj, key)) {
    const n = Number(obj[key])
    if (Number.isFinite(n) && n >= 0) return n
  }
  for (const item of Object.values(obj)) {
    const n = findNumberByKey(item, key, depth + 1)
    if (n != null) return n
  }
  return null
}

const LAKE_BODY_KEYS = ['body_asl', 'body_draft_asl', 'body_draft', 'body']

export function pickLakeBodies(payload: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const take = (value: unknown) => {
    if (typeof value !== 'string' || !value) return
    if (!/<!doctype\s+lake|<card\b|<p>\s*\d{4}-\d{2}-\d{2}\s*<\/p>/i.test(value)) return
    if (seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 6) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const obj = value as Record<string, unknown>
    for (const key of LAKE_BODY_KEYS) take(obj[key])
    for (const item of Object.values(obj)) visit(item, depth + 1)
  }
  visit(payload, 0)
  return out
}

export type VideoTokenResponse = {
  token: string
  uploadUrl: string
  expireAt: number
  maxSec: number
}

/** 发给小程序的凭证。只有我们自己的短时 token 和上传地址，没有语雀 Cookie，也没有大小上限。 */
export function videoTokenResponse(input: VideoTokenResponse): VideoTokenResponse {
  return {
    token: input.token,
    uploadUrl: input.uploadUrl,
    expireAt: input.expireAt,
    maxSec: input.maxSec,
  }
}

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): string | null {
  try {
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function signVideoUploadToken(
  secret: string,
  input: { wid: string; openid: string; gallery: boolean },
): Promise<{ token: string; expireAt: number }> {
  const exp = Math.floor(Date.now() / 1000) + VIDEO_UPLOAD_TOKEN_TTL_SEC
  const nonce = crypto.randomUUID().replace(/-/g, '')
  const body = ['yuque1', b64url(input.wid), b64url(input.openid || ''), input.gallery ? '1' : '0', String(exp), nonce].join('.')
  const sig = await hmacHex(secret, body)
  return { token: body + '.' + sig, expireAt: exp }
}

export async function verifyVideoUploadToken(
  secret: string,
  token: string,
  input: { wid: string; openid: string; gallery: boolean },
): Promise<boolean> {
  const parts = String(token || '').split('.')
  if (parts.length !== 7 || parts[0] !== 'yuque1') return false
  const wid = fromB64url(parts[1])
  const openid = fromB64url(parts[2])
  if (wid == null || openid == null || wid !== input.wid) return false
  if (openid && input.openid && openid !== input.openid) return false
  if ((parts[3] === '1') !== input.gallery) return false
  const exp = Number(parts[4])
  const now = Math.floor(Date.now() / 1000)
  if (!Number.isFinite(exp) || exp < now || exp > now + 24 * 60 * 60) return false
  const sig = hexToBytes(parts[6])
  if (!sig) return false
  const body = parts.slice(0, 6).join('.')
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(body))
}

export function sanitizeYuqueMessage(message: string): string {
  return String(message || '')
    .replace(/yuque_ctoken=[^;\s]+/gi, 'yuque_ctoken')
    .replace(/_yuque_session=[^;\s]+/gi, '_yuque_session')
    .replace(/ctoken=[^&\s]+/gi, 'ctoken')
    .slice(0, 180)
}

// ---------------- multipart（文件流式落到临时文件或内存，不设大小上限）----------------

export type ParsedUploadFile = {
  filename: string
  type: string
  size: number
  blob: Blob
  cleanup: () => Promise<void>
}

export type ParsedUpload = {
  fields: Record<string, string>
  file: ParsedUploadFile | null
}

type Spool = {
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<{ blob: Blob; size: number; cleanup: () => Promise<void> }>
  discard(): Promise<void>
}

function memorySpool(): Spool {
  const chunks: Uint8Array[] = []
  let size = 0
  return {
    async write(chunk) {
      size += chunk.byteLength
      chunks.push(chunk)
    },
    async finish() {
      const blob = new Blob(chunks, { type: 'application/octet-stream' })
      return { blob, size, cleanup: async () => {} }
    },
    async discard() {
      chunks.length = 0
    },
  }
}

async function importNode(specifier: string): Promise<any | null> {
  try {
    const load = new Function('s', 'return import(s)') as (s: string) => Promise<any>
    return await load(specifier)
  } catch {
    return null
  }
}

async function diskSpool(): Promise<Spool | null> {
  const fs = await importNode('node:fs')
  const os = await importNode('node:os')
  const path = await importNode('node:path')
  if (!fs || !os || !path || typeof fs.createWriteStream !== 'function') return null
  const tmp = path.join(os.tmpdir(), 'yuque-upload-' + crypto.randomUUID())
  const ws = fs.createWriteStream(tmp)
  let size = 0
  let settled = false
  const close = () => new Promise<void>((resolve, reject) => {
    ws.end((err: Error | null | undefined) => (err ? reject(err) : resolve()))
  })
  return {
    write(chunk: Uint8Array) {
      size += chunk.byteLength
      if (ws.write(chunk)) return Promise.resolve()
      return new Promise((resolve, reject) => {
        ws.once('drain', resolve)
        ws.once('error', reject)
      })
    },
    async finish() {
      settled = true
      await close()
      let blob: Blob
      if (typeof fs.openAsBlob === 'function') blob = await fs.openAsBlob(tmp, { type: 'application/octet-stream' })
      else blob = new Blob([await fs.promises.readFile(tmp)])
      return {
        blob,
        size,
        cleanup: async () => { await fs.promises.unlink(tmp).catch(() => {}) },
      }
    },
    async discard() {
      if (settled) return
      settled = true
      await close().catch(() => {})
      await fs.promises.unlink(tmp).catch(() => {})
    },
  }
}

async function createSpool(memory: boolean): Promise<Spool> {
  if (!memory) {
    const disk = await diskSpool()
    if (disk) return disk
  }
  return memorySpool()
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  if (!needle.length || hay.length < needle.length) return -1
  const last = hay.length - needle.length
  for (let i = from; i <= last; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { ok = false; break }
    }
    if (ok) return i
  }
  return -1
}

function decodeDisposition(headerBlock: string): { name: string; filename?: string; type: string } {
  let name = ''
  let filename: string | undefined
  let type = ''
  for (const line of headerBlock.split(/\r\n/)) {
    const lower = line.toLowerCase()
    if (lower.startsWith('content-disposition:')) {
      const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(line)
      if (star) {
        try { filename = decodeURIComponent(star[1]) } catch { filename = star[1] }
      } else {
        const quoted = /filename\s*=\s*"([^"]*)"/i.exec(line) || /filename\s*=\s*([^;\s]+)/i.exec(line)
        if (quoted) filename = quoted[1]
      }
      const named = /name\s*=\s*"([^"]*)"/i.exec(line) || /name\s*=\s*([^;\s]+)/i.exec(line)
      if (named) name = named[1]
    } else if (lower.startsWith('content-type:')) {
      type = line.slice(line.indexOf(':') + 1).trim()
    }
  }
  return { name, filename, type }
}

export async function parseMultipart(
  contentType: string,
  body: ReadableStream<Uint8Array> | null,
  opts?: { memory?: boolean },
): Promise<ParsedUpload> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '')
  if (!boundaryMatch) throw new Error('上传内容不是 multipart')
  const boundary = boundaryMatch[1] || boundaryMatch[2]
  if (!boundary || boundary.length > 200) throw new Error('无效的上传格式')
  if (!body) throw new Error('没有上传内容')

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const firstDelim = encoder.encode('--' + boundary)
  const delim = encoder.encode('\r\n--' + boundary)
  const headerEnd = encoder.encode('\r\n\r\n')
  const reader = body.getReader()
  let pending = new Uint8Array(0)
  let mode: 'seek' | 'after' | 'headers' | 'body' | 'done' = 'seek'
  const fields: Record<string, string> = {}
  let file: ParsedUploadFile | null = null
  let current: { name: string; filename?: string; type: string; isFile: boolean; spool: Spool | null; text: Uint8Array[] } | null = null
  const spools: Spool[] = []

  const pull = async () => {
    const next = await reader.read()
    if (next.done || !next.value) return false
    pending = concatBytes(pending, new Uint8Array(next.value))
    return true
  }
  const fail = async (message: string): Promise<never> => {
    await Promise.all(spools.map((spool) => spool.discard().catch(() => {})))
    throw new Error(message)
  }

  try {
    while (true) {
      if (mode === 'seek') {
        const idx = indexOfBytes(pending, firstDelim)
        if (idx < 0) {
          const keep = firstDelim.length - 1
          if (pending.length > keep) pending = pending.slice(pending.length - keep)
          if (!(await pull())) return await fail('视频上传不完整')
          continue
        }
        pending = pending.slice(idx + firstDelim.length)
        mode = 'after'
        continue
      }

      if (mode === 'after') {
        if (pending.length < 2) {
          if (!(await pull())) return await fail('视频上传不完整')
          continue
        }
        if (pending[0] === 45 && pending[1] === 45) break
        if (pending[0] === 13 && pending[1] === 10) pending = pending.slice(2)
        else if (pending[0] === 10) pending = pending.slice(1)
        else return await fail('无效的上传格式')
        mode = 'headers'
        continue
      }

      if (mode === 'headers') {
        const idx = indexOfBytes(pending, headerEnd)
        if (idx < 0) {
          if (pending.length > 64 * 1024) return await fail('上传头过大')
          if (!(await pull())) return await fail('视频上传不完整')
          continue
        }
        const headerText = decoder.decode(pending.slice(0, idx))
        pending = pending.slice(idx + headerEnd.length)
        const disp = decodeDisposition(headerText)
        const isFile = disp.name === 'file'
        let spool: Spool | null = null
        if (isFile && !file) {
          spool = await createSpool(!!opts?.memory)
          spools.push(spool)
        }
        current = { name: disp.name, filename: disp.filename, type: disp.type, isFile, spool, text: [] }
        mode = 'body'
        continue
      }

      const idx = indexOfBytes(pending, delim)
      if (idx < 0) {
        const keep = delim.length - 1
        if (pending.length > keep) {
          const emit = pending.slice(0, pending.length - keep)
          pending = pending.slice(pending.length - keep)
          await writePart(current, emit)
        }
        if (!(await pull())) return await fail('视频上传不完整')
        continue
      }
      await writePart(current, pending.slice(0, idx))
      pending = pending.slice(idx + delim.length)
      if (current?.isFile && current.spool && !file) {
        const finished = await current.spool.finish()
        file = {
          filename: safeVideoFilename(current.filename),
          type: current.type,
          size: finished.size,
          blob: finished.blob,
          cleanup: finished.cleanup,
        }
      } else if (current && !current.isFile && current.name) {
        const text = decoder.decode(concatList(current.text))
        if (text.length > 16_000) return await fail('上传字段过长')
        fields[current.name] = text
      }
      current = null
      mode = 'after'
    }
  } catch (err) {
    await Promise.all(spools.map((spool) => spool.discard().catch(() => {})))
    if (file) await file.cleanup().catch(() => {})
    throw err
  }

  return { fields, file }
}

function concatList(chunks: Uint8Array[]): Uint8Array {
  let size = 0
  for (const chunk of chunks) size += chunk.byteLength
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function writePart(
  current: { isFile: boolean; spool: Spool | null; text: Uint8Array[] } | null,
  chunk: Uint8Array,
) {
  if (!current || !chunk.byteLength) return
  if (current.isFile) {
    if (current.spool) await current.spool.write(chunk)
    return
  }
  let size = chunk.byteLength
  for (const part of current.text) size += part.byteLength
  if (size <= 16_000) current.text.push(chunk)
}

export function extractPublicVideoUrlFromText(text: string): string | null {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const url = extractPublicVideoUrl(JSON.parse(trimmed))
      if (url) return url
    } catch { /* 再从原文里找公网地址 */ }
  }
  const re = /https:\/\/cdn\.nlark\.com\/[^\s"'<>]+?\.(?:mp4|mov|m4v|webm|avi|mkv)/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(trimmed))) {
    const url = publicVideoUrl(match[0])
    if (isPublicCdnVideoUrl(url)) return url
  }
  return null
}
