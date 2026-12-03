import assert from 'node:assert/strict'
import test from 'node:test'
import {
  VIDEO_UPLOAD_MAX_BYTES,
  buildUpdatedLake,
  ctokenFromCookie,
  extractPublicVideoUrl,
  extractPublicVideoUrlFromText,
  formatDateInShanghai,
  maskYuqueCookie,
  normalizeYuqueCookie,
  parseMultipart,
  pickYuqueCookie,
  removeVideoFromLake,
  sanitizeYuqueMessage,
  signVideoUploadToken,
  verifyVideoUploadToken,
  videoCardHtml,
  videoTokenResponse,
  yuqueCookieStatus,
  yuqueVideoAttachUrl,
} from '../src/yuque-doc.ts'

const SECRET = 'test-secret'

test('shanghai date rolls over at UTC+8 midnight', () => {
  assert.equal(formatDateInShanghai(new Date('2026-08-19T16:30:00Z')), '2026-08-20')
  assert.equal(formatDateInShanghai(new Date('2026-08-19T15:30:00Z')), '2026-08-19')
})

test('attach url asks yuque for a public video, not a private attachment', () => {
  const url = new URL(yuqueVideoAttachUrl('294100859', 'csrf-token'))
  assert.equal(url.searchParams.get('type'), 'video')
  assert.equal(url.searchParams.get('attachable_type'), 'Doc')
  assert.equal(url.searchParams.get('attachable_id'), '294100859')
  assert.equal(url.searchParams.get('ctoken'), 'csrf-token')
  assert.equal(url.searchParams.get('type'), 'video')
  assert.notEqual(url.searchParams.get('type'), 'attachment')
})

test('ctoken is read from the cookie and never required in source', () => {
  assert.equal(ctokenFromCookie('_yuque_session=abc; yuque_ctoken=tok123; other=1'), 'tok123')
  assert.equal(ctokenFromCookie(''), '')
})

test('temporary token is bound to the wedding and is not a yuque cookie', async () => {
  const minted = await signVideoUploadToken(SECRET, { wid: 'demo', openid: 'wx_guest', gallery: true })
  assert.equal(minted.token.includes('yuque_ctoken'), false)
  assert.equal(minted.token.includes('_yuque_session'), false)
  assert.equal(await verifyVideoUploadToken(SECRET, minted.token, { wid: 'demo', openid: 'wx_guest', gallery: true }), true)
  assert.equal(await verifyVideoUploadToken(SECRET, minted.token, { wid: 'other', openid: 'wx_guest', gallery: true }), false)
  assert.equal(await verifyVideoUploadToken(SECRET, minted.token, { wid: 'demo', openid: 'wx_guest', gallery: false }), false)
  assert.equal(await verifyVideoUploadToken('other-secret', minted.token, { wid: 'demo', openid: 'wx_guest', gallery: true }), false)
  const response = videoTokenResponse({
    token: minted.token,
    uploadUrl: 'https://youxitie.site/api/videos/upload?wid=demo',
    expireAt: minted.expireAt,
    maxSec: 5,
  })
  assert.deepEqual(Object.keys(response).sort(), ['expireAt', 'maxSec', 'token', 'uploadUrl'])
  assert.equal(VIDEO_UPLOAD_MAX_BYTES, null)
  assert.equal('maxBytes' in response, false)
  assert.equal('maxMb' in response, false)
})

test('public cdn url is kept and a private attachment url is ignored', () => {
  const cdn = 'https://cdn.nlark.com/yuque/0/2026/mp4/12791182/abc.mp4'
  assert.equal(extractPublicVideoUrl({ data: { url: cdn, mode: 'public', filename: 'a.mp4' } }), cdn)
  assert.equal(extractPublicVideoUrl({ data: { url: 'https://www.yuque.com/attachments/123', mode: 'private' } }), null)
  assert.equal(extractPublicVideoUrlFromText(JSON.stringify({ data: { url: cdn, mode: 'public' } })), cdn)
})

test('videos are grouped only by date, oldest date first, same day under one label', () => {
  const older = videoCardHtml({
    name: 'old.mp4',
    size: 10,
    src: 'https://cdn.nlark.com/yuque/0/2026/mp4/1/old.mp4',
    videoId: 'video-1',
    mime: 'video/mp4',
  })
  const newer = videoCardHtml({
    name: 'new.webm',
    size: 20,
    src: 'https://cdn.nlark.com/yuque/0/2026/webm/1/new.webm',
    videoId: 'video-2',
    mime: 'video/webm',
  })
  const existing = '<!doctype lake><h1>旧模板</h1><p>2026-08-20</p>' + newer + '<p>请忽略</p>'
  const body = buildUpdatedLake([existing], {
    name: 'old.mp4',
    size: 10,
    src: 'https://cdn.nlark.com/yuque/0/2026/mp4/1/old.mp4',
    videoId: 'video-1',
    date: '2026-01-02',
  }, new Date('2026-08-20T04:00:00Z'))
  assert.equal(body.includes('旧模板'), false)
  assert.equal(body.includes('请忽略'), false)
  assert.equal(body.indexOf('<p>2026-01-02</p>'), body.lastIndexOf('<p>2026-01-02</p>'))
  assert.equal(body.indexOf('<p>2026-08-20</p>'), body.lastIndexOf('<p>2026-08-20</p>'))
  assert.ok(body.indexOf('<p>2026-01-02</p>') < body.indexOf('<p>2026-08-20</p>'))
  assert.ok(body.indexOf('old.mp4') < body.indexOf('new.webm'))
  const again = buildUpdatedLake([body], {
    name: 'same-day.mp4',
    size: 30,
    src: 'https://cdn.nlark.com/yuque/0/2026/mp4/1/same.mp4',
    videoId: 'video-3',
    mime: 'video/mp4',
    date: '2026-08-20',
  }, new Date('2026-08-20T04:00:00Z'))
  assert.equal(again.split('<p>2026-08-20</p>').length, 2)
  assert.ok(again.indexOf('new.webm') < again.indexOf('same-day.mp4'))
  assert.equal(again.includes('video%2Fwebm') && again.includes('video%2Fmp4'), true)
  const removed = removeVideoFromLake([again], 'https://cdn.nlark.com/yuque/0/2026/mp4/1/same.mp4')
  assert.equal(removed.removed, true)
  assert.equal(removed.body.includes('same-day.mp4'), false)
  assert.equal(removed.body.includes('new.webm'), true)
})

test('multipart upload keeps the whole file and the temporary token', async () => {
  const bytes = new Uint8Array(1024 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + 9) & 255
  const marker = new TextEncoder().encode('\r\n--not-the-boundary\r\n')
  bytes.set(marker, 1000)
  const form = new FormData()
  form.set('token', 'yuque1.demo')
  form.set('title', '婚礼视频')
  form.set('gallery', '1')
  form.set('file', new Blob([bytes], { type: 'video/mp4' }), '原始成片.mp4')
  const req = new Request('https://youxitie.site/api/videos/upload', { method: 'POST', body: form })
  const parsed = await parseMultipart(req.headers.get('content-type') || '', req.body)
  try {
    assert.ok(parsed.file)
    assert.equal(parsed.file.size, bytes.length)
    assert.equal(parsed.file.size > 50 * 1024 * 1024 || parsed.file.size === bytes.length, true)
    assert.equal(parsed.fields.token, 'yuque1.demo')
    assert.equal(parsed.fields.gallery, '1')
    assert.equal(parsed.fields.title, '婚礼视频')
    assert.match(parsed.file.filename, /原始成片\.mp4$/)
    const out = new Uint8Array(await parsed.file.blob.arrayBuffer())
    assert.equal(out.byteLength, bytes.byteLength)
    assert.equal(Buffer.compare(out, bytes), 0)
  } finally {
    if (parsed.file) await parsed.file.cleanup()
  }
})

test('saved cookie wins over the env fallback and status never includes the secret', () => {
  const session = 'session-value-do-not-leak-9f3a'
  const ctoken = 'ctoken-value-do-not-leak-77c1'
  const cookie = '_yuque_session=' + session + '; yuque_ctoken=' + ctoken
  const missing = normalizeYuqueCookie('_yuque_session=' + session)
  assert.equal('error' in missing, true)
  const ok = normalizeYuqueCookie('\n' + cookie + '\n')
  assert.equal('cookie' in ok && ok.cookie.includes('_yuque_session='), true)
  assert.deepEqual(pickYuqueCookie(cookie, 'env-cookie'), { cookie, source: 'saved' })
  assert.equal(pickYuqueCookie('  ', 'YUQUE_ENV=1; _yuque_session=abc; yuque_ctoken=def').source, 'env')
  const status = yuqueCookieStatus(cookie, 'other', '2026-12-03T08:00:00.000Z')
  assert.deepEqual(Object.keys(status).sort(), ['configured', 'hint', 'source', 'updatedAt'])
  assert.equal(status.configured, true)
  assert.equal(status.source, 'saved')
  assert.equal(status.hint.includes(session), false)
  assert.equal(status.hint.includes(ctoken), false)
  assert.equal(status.hint.endsWith('77c1'), true)
  assert.equal(maskYuqueCookie(cookie).includes(session), false)
})

test('messages do not keep the yuque cookie', () => {
  const cleaned = sanitizeYuqueMessage('bad yuque_ctoken=sekret-value; _yuque_session=session-value ctoken=abc-value')
  assert.equal(cleaned.includes('sekret-value'), false)
  assert.equal(cleaned.includes('session-value'), false)
  assert.equal(cleaned.includes('abc-value'), false)
})

test('parser does not truncate a file past the old 50MB cap', async () => {
  const size = 51 * 1024 * 1024
  const bytes = new Uint8Array(size)
  bytes[0] = 9
  bytes[size - 1] = 8
  const form = new FormData()
  form.set('token', 't')
  form.set('file', new Blob([bytes], { type: 'video/mp4' }), 'big.mp4')
  const req = new Request('https://youxitie.site/api/videos/upload', { method: 'POST', body: form })
  const parsed = await parseMultipart(req.headers.get('content-type') || '', req.body)
  try {
    assert.ok(parsed.file)
    assert.equal(parsed.file.size, size)
    const head = new Uint8Array(await parsed.file.blob.slice(0, 1).arrayBuffer())
    const tail = new Uint8Array(await parsed.file.blob.slice(size - 1, size).arrayBuffer())
    assert.equal(head[0], 9)
    assert.equal(tail[0], 8)
  } finally {
    if (parsed.file) await parsed.file.cleanup()
  }
})
