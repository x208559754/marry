// 语雀视频：Cookie 只留在服务端。小程序拿短时凭证把文件传到这里，这里再上传到语雀，并返回公网播放地址。
// 官方 OpenAPI 没有附件上传（会 404）；这里走网页上传接口，type=video 才会得到 cdn.nlark.com 的公开地址。

import {
  DEFAULT_YUQUE_BOOK_ID,
  DEFAULT_YUQUE_DOC_ID,
  VIDEO_UPLOAD_MAX_BYTES,
  buildUpdatedLake,
  collectPublicVideoUrls,
  ctokenFromCookie,
  extractPublicVideoUrlFromText,
  normalizeYuqueCookie,
  pickYuqueCookie,
  YUQUE_COOKIE_KEY,
  yuqueCookieStatus,
  type YuqueCookieStatus,
  formatDateInShanghai,
  parseMultipart,
  pickDraftVersion,
  pickLakeBodies,
  removeVideoFromLake,
  safeVideoFilename,
  sanitizeYuqueMessage,
  videoMime,
  yuqueVideoAttachUrl,
  type ParsedUploadFile,
  type VideoCardInput,
} from './yuque-doc'

export { VIDEO_UPLOAD_MAX_BYTES }

const UPLOAD_RESPONSE_WAIT_MS = 15 * 60 * 1000
const JSON_TIMEOUT_MS = 60_000
const DOC_REFERER = 'https://www.yuque.com/u12413844/qfuozt/gnfp8srtseneyyee'

export type YuqueEnv = {
  YUQUE_COOKIE?: string
  YUQUE_DOC_ID?: string
  YUQUE_BOOK_ID?: string
}

export type YuqueConfig = {
  cookie: string
  ctoken: string
  docId: string
  bookId: string
}

export type UploadedVideo = {
  url: string
  size: number
  filename: string
  mime: string
  videoId: string
  recovered: boolean
}

function newVideoId(): string {
  return 'video-' + Date.now() + '-' + crypto.randomUUID().replace(/-/g, '').slice(0, 8)
}

export class YuqueTimeoutError extends Error {
  constructor() {
    super('语雀长时间没有返回上传结果')
    this.name = 'YuqueTimeoutError'
  }
}

type ConfigDb = { prepare: (sql: string) => any }

async function readSavedYuqueCookie(db: ConfigDb): Promise<{ value: string; updatedAt: string | null }> {
  try {
    const row = (await db.prepare('SELECT value, updated_at FROM config WHERE key = ?').bind(YUQUE_COOKIE_KEY).first()) as { value?: string; updated_at?: string } | null
    return { value: row?.value || '', updatedAt: row?.updated_at || null }
  } catch {
    return { value: '', updatedAt: null }
  }
}

/** 每次上传都读数据库。小程序保存的 Cookie 优先于环境变量，保存后下一次请求即生效，不必重启。 */
export async function getYuqueConfig(db: ConfigDb, env: YuqueEnv): Promise<YuqueConfig | { error: string }> {
  const saved = await readSavedYuqueCookie(db)
  const picked = pickYuqueCookie(saved.value, env.YUQUE_COOKIE)
  if (!picked.cookie) return { error: '还没有语雀 Cookie。请平台总管理员在小程序里保存，或先配置环境变量 YUQUE_COOKIE' }
  const normalized = normalizeYuqueCookie(picked.cookie)
  if ('error' in normalized) return { error: normalized.error }
  const ctoken = ctokenFromCookie(normalized.cookie)
  const docId = String(env.YUQUE_DOC_ID || '').trim() || DEFAULT_YUQUE_DOC_ID
  const bookId = String(env.YUQUE_BOOK_ID || '').trim() || DEFAULT_YUQUE_BOOK_ID
  if (!/^\d+$/.test(docId) || !/^\d+$/.test(bookId)) return { error: '语雀文档编号无效' }
  return { cookie: normalized.cookie, ctoken, docId, bookId }
}

export async function getYuqueCookieStatus(db: ConfigDb, env: YuqueEnv): Promise<YuqueCookieStatus> {
  const saved = await readSavedYuqueCookie(db)
  return yuqueCookieStatus(saved.value, env.YUQUE_COOKIE, saved.updatedAt)
}

export async function setYuqueCookie(db: ConfigDb, raw: string): Promise<{ ok: true; status: YuqueCookieStatus } | { ok: false; error: string }> {
  const normalized = normalizeYuqueCookie(raw)
  if ('error' in normalized) return { ok: false, error: normalized.error }
  const updatedAt = new Date().toISOString()
  const sql = 'INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  await db.prepare(sql).bind(YUQUE_COOKIE_KEY, normalized.cookie, updatedAt).run()
  return { ok: true, status: yuqueCookieStatus(normalized.cookie, '', updatedAt) }
}

function yuqueHeaders(cfg: YuqueConfig, extra?: Record<string, string>, referer?: string): Record<string, string> {
  return {
    Cookie: cfg.cookie,
    'x-csrf-token': cfg.ctoken,
    Referer: referer || 'https://www.yuque.com/',
    Origin: 'https://www.yuque.com',
    Accept: 'application/json, text/plain, */*',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'X-Requested-With': 'XMLHttpRequest',
    ...extra,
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

function concatChunks(chunks: Uint8Array[]): Uint8Array {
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

async function readNodeResponse(res: any): Promise<{ status: number; text: string }> {
  const chunks: Uint8Array[] = []
  for await (const chunk of res) {
    chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
  }
  return { status: Number(res.statusCode) || 0, text: new TextDecoder().decode(concatChunks(chunks)) }
}

/** Node 的全局 fetch 在等响应头时默认大约 5 分钟就会断开。大文件上传改走 https，把等待拉长，并带上 Content-Length。 */
async function postVideoNode(url: string, cfg: YuqueConfig, file: ParsedUploadFile): Promise<{ status: number; text: string } | null> {
  const https = await importNode('node:https')
  const http = await importNode('node:http')
  if (!https?.request || !http?.request) return null
  const target = new URL(url)
  const lib = target.protocol === 'https:' ? https : http
  const boundary = '----YuqueVideo' + crypto.randomUUID().replace(/-/g, '')
  const filename = safeVideoFilename(file.filename).replace(/"/g, '')
  const mime = videoMime(filename, file.type)
  const prefix = new TextEncoder().encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}\r\nContent-Type: ${mime}\r\n\r\n`,
  )
  const suffix = new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
  const payloadSize = file.blob.size
  const total = prefix.byteLength + payloadSize + suffix.byteLength
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err: Error | null, value?: { status: number; text: string }) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value!)
    }
    const req = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        ...yuqueHeaders(cfg),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(total),
      },
    }, (res: any) => {
      if (waitTimer) clearTimeout(waitTimer)
      readNodeResponse(res).then((value) => finish(null, value), (err) => finish(err instanceof Error ? err : new Error(String(err))))
    })
    let waitTimer: ReturnType<typeof setTimeout> | null = null
    req.setTimeout(0)
    req.on('error', (err: Error) => {
      if (err && (err as Error).name === 'YuqueTimeoutError') finish(err)
      else if (!settled && /timeout/i.test(String(err && err.message))) finish(new YuqueTimeoutError())
      else finish(err instanceof Error ? err : new Error('语雀上传失败'))
    })
    const reader = file.blob.stream().getReader()
    const pump = async () => {
      while (true) {
        const next = await reader.read()
        if (next.done) {
          req.end(suffix)
          req.setTimeout(UPLOAD_RESPONSE_WAIT_MS, () => {
            req.destroy()
            finish(new YuqueTimeoutError())
          })
          waitTimer = setTimeout(() => {
            req.destroy()
            finish(new YuqueTimeoutError())
          }, UPLOAD_RESPONSE_WAIT_MS)
          return
        }
        const ok = req.write(next.value)
        if (!ok) await new Promise((resume) => req.once('drain', resume))
      }
    }
    pump().catch((err) => {
      req.destroy()
      finish(err instanceof Error ? err : new Error('语雀上传失败'))
    })
  })
}

async function postVideoFetch(url: string, cfg: YuqueConfig, file: ParsedUploadFile): Promise<{ status: number; text: string }> {
  const filename = safeVideoFilename(file.filename)
  const mime = videoMime(filename, file.type)
  const blob = file.blob.type === mime ? file.blob : file.blob.slice(0, file.blob.size, mime)
  const form = new FormData()
  form.append('file', blob, filename)
  const res = await fetch(url, {
    method: 'POST',
    headers: yuqueHeaders(cfg),
    body: form,
    signal: AbortSignal.timeout(UPLOAD_RESPONSE_WAIT_MS),
  })
  return { status: res.status, text: await res.text() }
}

async function yuqueJson(cfg: YuqueConfig, method: string, path: string, body?: unknown, referer?: string, timeoutMs = JSON_TIMEOUT_MS): Promise<unknown> {
  const res = await fetch('https://www.yuque.com' + path, {
    method,
    headers: yuqueHeaders(cfg, body === undefined ? undefined : { 'Content-Type': 'application/json' }, referer),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json: unknown = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  if (!res.ok) {
    const msg = json && typeof json === 'object'
      ? String((json as any).message || (json as any).error || '')
      : ''
    const err = new Error(sanitizeYuqueMessage(msg || ('语雀请求失败（HTTP ' + res.status + '）')))
    ;(err as { status?: number }).status = res.status
    throw err
  }
  return json
}

function docPaths(cfg: YuqueConfig): string[] {
  return [
    `/api/docs/${cfg.docId}/content`,
    `/api/docs/${cfg.docId}?book_id=${encodeURIComponent(cfg.bookId)}`,
    `/api/attachments?attachable_type=Doc&attachable_id=${cfg.docId}`,
    `/api/video?attachable_type=Doc&attachable_id=${cfg.docId}`,
  ]
}

async function snapshotVideoUrls(cfg: YuqueConfig): Promise<Set<string>> {
  const urls = new Set<string>()
  for (const path of docPaths(cfg)) {
    try {
      for (const url of collectPublicVideoUrls(await yuqueJson(cfg, 'GET', path, undefined, DOC_REFERER, 12_000))) urls.add(url)
    } catch {
      // 列表接口不稳定，拿不到就跳过，不影响上传本身
    }
  }
  return urls
}

async function findNewPublicVideo(cfg: YuqueConfig, before: Set<string>, filename: string): Promise<string | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 5000))
    for (const path of docPaths(cfg)) {
      try {
        const json = await yuqueJson(cfg, 'GET', path, undefined, DOC_REFERER, 20_000)
        const fresh = collectPublicVideoUrls(json).filter((url) => !before.has(url))
        if (!fresh.length) continue
        const text = JSON.stringify(json)
        const named = fresh.find((url) => {
          const at = text.indexOf(url)
          if (at < 0) return false
          return text.slice(Math.max(0, at - 240), at + url.length + 240).includes(filename)
        })
        if (named) return named
        if (fresh.length === 1) return fresh[0]
      } catch {
        // 继续试下一个地址
      }
    }
  }
  return null
}

function isTimeout(err: unknown): boolean {
  if (err instanceof YuqueTimeoutError) return true
  const name = String((err as { name?: string })?.name || '')
  const message = String((err as { message?: string })?.message || '')
  return name === 'TimeoutError' || name === 'AbortError' || /timeout|HeadersTimeout|BodyTimeout/i.test(message)
}

export async function uploadVideoToYuque(cfg: YuqueConfig, file: ParsedUploadFile): Promise<UploadedVideo> {
  // 不按 VIDEO_UPLOAD_MAX_BYTES 拒绝。用户要求先不限制视频大小，大文件只靠更长的等待和失败后的地址回收。
  const filename = safeVideoFilename(file.filename)
  const mime = videoMime(filename, file.type)
  const before = await snapshotVideoUrls(cfg)
  const url = yuqueVideoAttachUrl(cfg.docId, cfg.ctoken)
  let status = 0
  let text = ''
  try {
    const posted = await postVideoNode(url, cfg, { ...file, filename, type: mime }) || await postVideoFetch(url, cfg, { ...file, filename, type: mime })
    status = posted.status
    text = posted.text
  } catch (err) {
    if (!isTimeout(err)) throw new Error(sanitizeYuqueMessage((err as Error).message || '语雀上传失败'))
    const recovered = await findNewPublicVideo(cfg, before, filename)
    if (!recovered) throw new YuqueTimeoutError()
    return { url: recovered, size: file.size, filename, mime, videoId: newVideoId(), recovered: true }
  }
  const playback = extractPublicVideoUrlFromText(text)
  if (playback && status >= 200 && status < 300) {
    return { url: playback, size: file.size, filename, mime, videoId: newVideoId(), recovered: false }
  }
  if (/yuque\.com\/attachments/i.test(text) && !playback) {
    throw new Error('语雀返回了需要登录才能打开的附件地址，视频类型必须是 video')
  }
  if (isTimeout({ message: text }) || status === 0) {
    const recovered = await findNewPublicVideo(cfg, before, filename)
    if (recovered) return { url: recovered, size: file.size, filename, mime, videoId: newVideoId(), recovered: true }
  }
  let detail = ''
  try {
    const json = text ? JSON.parse(text) : null
    detail = json && (json.message || json.error) ? String(json.message || json.error) : ''
  } catch { /* 原文不是 JSON */ }
  throw new Error(sanitizeYuqueMessage(detail || ('语雀上传失败（HTTP ' + status + '）')))
}

let docChain: Promise<void> = Promise.resolve()

function withDocLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = docChain.then(fn, fn)
  docChain = run.then(() => undefined, () => undefined)
  return run
}

async function readDoc(cfg: YuqueConfig): Promise<{ draftVersion: number; bodies: string[] }> {
  let draftVersion = 0
  const bodies: string[] = []
  const seen = new Set<string>()
  let saw = false
  let lastError: Error | null = null
  for (const path of [`/api/docs/${cfg.docId}/content`, `/api/docs/${cfg.docId}?book_id=${encodeURIComponent(cfg.bookId)}`]) {
    try {
      const json = await yuqueJson(cfg, 'GET', path, undefined, DOC_REFERER)
      saw = true
      const version = pickDraftVersion(json)
      if (version != null) draftVersion = version
      for (const body of pickLakeBodies(json)) {
        if (seen.has(body)) continue
        seen.add(body)
        bodies.push(body)
      }
    } catch (err) {
      lastError = err as Error
    }
  }
  if (!saw && lastError) throw lastError
  return { draftVersion, bodies }
}

async function writeDoc(cfg: YuqueConfig, bodyAsl: string, draftVersion: number) {
  const saved = await yuqueJson(cfg, 'PUT', `/api/docs/${cfg.docId}/content`, {
    format: 'lake',
    body_asl: bodyAsl,
    draft_version: draftVersion,
    save_type: 'user',
  }, DOC_REFERER)
  const next = pickDraftVersion(saved) ?? draftVersion
  try {
    await yuqueJson(cfg, 'PUT', `/api/docs/${cfg.docId}/publish`, {
      format: 'lake',
      body_asl: bodyAsl,
      draft_version: next,
    }, DOC_REFERER)
  } catch (err) {
    // 有的发布接口只接收空对象，草稿已经写入后再发布一次，让打开文档时能看到视频。
    try {
      await yuqueJson(cfg, 'PUT', `/api/docs/${cfg.docId}/publish`, {}, DOC_REFERER)
    } catch {
      throw err
    }
  }
}

function isVersionConflict(err: unknown): boolean {
  const status = Number((err as { status?: number })?.status || 0)
  const message = String((err as { message?: string })?.message || '')
  return status === 409 || /draft_version|版本|conflict/i.test(message)
}

export async function appendVideoCard(cfg: YuqueConfig, video: VideoCardInput, now = new Date()): Promise<{ docUpdated: true; date: string }> {
  const date = video.date || formatDateInShanghai(now)
  await withDocLock(async () => {
    let last: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = await readDoc(cfg)
      const body = buildUpdatedLake(state.bodies, { ...video, date }, now)
      try {
        await writeDoc(cfg, body, state.draftVersion)
        return
      } catch (err) {
        last = err
        if (!isVersionConflict(err) || attempt === 2) throw err
      }
    }
    throw last instanceof Error ? last : new Error('语雀文档更新失败')
  })
  return { docUpdated: true, date }
}

export async function removeVideoCard(cfg: YuqueConfig, src: string): Promise<void> {
  await withDocLock(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = await readDoc(cfg)
      const next = removeVideoFromLake(state.bodies, src)
      if (!next.removed) return
      try {
        await writeDoc(cfg, next.body, state.draftVersion)
        return
      } catch (err) {
        if (!isVersionConflict(err) || attempt === 2) throw err
      }
    }
  })
}

export async function readVideoUpload(req: Request): Promise<{ fields: Record<string, string>; file: ParsedUploadFile | null }> {
  return parseMultipart(req.headers.get('content-type') || '', req.body)
}
