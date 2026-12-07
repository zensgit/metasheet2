// Drives only a disposable local test app with two pre-provisioned synthetic accounts.
// fixture.json: {teacher:{email,password}, learner:{email,password}}; never log its contents.
// "before" saves product IDs + byte hash. "after" logs in again and streams the original
// video through the learner's normal playback-ticket/Range endpoints without re-upload.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const [phase, base, accountsPath, videoPath, receiptPath, appRoot] = process.argv.slice(2)
assert.ok(['before', 'after'].includes(phase), 'phase must be before or after')
const origin = new URL(base)
assert.ok(['http:', 'https:'].includes(origin.protocol) && origin.hostname === '127.0.0.1' &&
  !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash,
'expected a loopback test app origin')
const accounts = JSON.parse(await readFile(accountsPath, 'utf8'))

async function request(path, { method = 'GET', status = 200, token, json, form, range, ticket } = {}) {
  const url = new URL(path, origin)
  if (ticket) url.searchParams.set('token', ticket)
  const headers = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (json) headers['content-type'] = 'application/json'
  if (range) headers.Range = range
  const response = await fetch(url, {
    method, headers, body: form ?? (json ? JSON.stringify(json) : undefined),
    redirect: 'error', signal: AbortSignal.timeout(45000),
  })
  assert.equal(response.status, status, method + ' ' + path + ' unexpected HTTP status ' + response.status)
  return response
}

async function login(account) {
  const data = await (await request('/api/auth/login', {
    method: 'POST', json: { identifier: account.email, password: account.password },
  })).json()
  assert.ok(data.success && data.data?.token && data.data?.user?.id, 'test login must return a user and token')
  return data.data
}

async function setup(learner) {
  const teacher = await login(accounts.teacher)
  assert.notEqual(teacher.user.id, learner.user.id, 'teacher and learner must be separate users')
  const bytes = await readFile(videoPath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'video/mp4' }), 'offline-upgrade-fixture.mp4')
  const media = await (await request('/api/elearning/media', {
    method: 'POST', status: 201, token: teacher.token, form,
  })).json()
  assert.equal(media.status, 'ready')
  assert.equal(media.sha256, sha256)
  assert.equal(media.sizeBytes, bytes.length)
  assert.ok(media.durationMs > 0, 'uploaded fixture must pass the product media probe')
  const course = await (await request('/api/elearning/courses/publish', {
    method: 'POST', status: 201, token: teacher.token, json: {
      requestId: randomUUID(), title: 'Offline video upgrade ' + randomUUID(), mediaId: media.id,
      passScore: 60, maxAttempts: 3,
      questions: [{ questionType: 'single_choice', prompt: 'Select video.',
        options: [{ id: 'a', text: 'Video' }, { id: 'b', text: 'Text' }], correctOptionIds: ['a'], points: 100 }],
    },
  })).json()
  await request('/api/elearning/courses/' + course.courseId + '/scope', {
    method: 'PUT', token: teacher.token, json: {
      reason: 'Offline storage acceptance', rules: (accounts.learners ?? [learner.user]).map(user => ({ subjectType: 'user', subjectRef: user.id })),
    },
  })
  const registration = await (await request('/api/elearning/me/courses/' + course.courseId + '/enrollments', {
    method: 'POST', status: 201, token: learner.token, json: { requestId: randomUUID() },
  })).json()
  assert.equal(registration.status, 'enrolled')
  return { mediaId: media.id, itemId: course.videoItemId, courseId: course.courseId,
    courseVersionId: course.courseVersionId, enrollmentId: registration.enrollmentId,
    enrolledAt: registration.enrolledAt, sizeBytes: bytes.length, sha256 }
}

// The Windows lane also proves that the application's persisted media row resolves
// to these bytes in the installation's private Silo bucket. HTTP success alone
// would also be possible with an incorrectly configured filesystem-backed server.
async function verifyObjectStore(receipt) {
  const backend = createRequire(join(resolve(appRoot), 'packages/core-backend/package.json'))
  const env = {}
  const candidates = [join(appRoot, 'app.env'), join(appRoot, 'docker/app.env')]
  const present = await Promise.all(candidates.map(async file => {
    try { return (await stat(file)).isFile() } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  }))
  assert.equal(present.filter(Boolean).length, 1, 'require one active app.env')
  const source = await readFile(candidates[present.indexOf(true)], 'utf8')
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    const cut = line.indexOf('=')
    if (cut <= 0 || line.startsWith('#')) continue
    const key = line.slice(0, cut).trim()
    let value = line.slice(cut + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    if (!Object.hasOwn(env, key)) env[key] = value
  }
  assert.equal(env.NODE_ENV, 'production')
  const endpoint = new URL(env.ELEARNING_MEDIA_S3_ENDPOINT)
  assert.equal(endpoint.hostname, '127.0.0.1')
  assert.equal(endpoint.port, '19443')
  assert.equal(endpoint.protocol, 'https:')
  assert.equal(env.ELEARNING_MEDIA_S3_BUCKET, 'elearning-videos')
  assert.equal(env.ELEARNING_MEDIA_S3_FORCE_PATH_STYLE, 'true')
  assert.ok(env.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET?.length >= 32)
  assert.ok(env.ELEARNING_MEDIA_S3_CA_FILE && env.ELEARNING_MEDIA_S3_ACCESS_KEY_ID && env.ELEARNING_MEDIA_S3_SECRET_ACCESS_KEY)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(env.DATABASE_URL).hostname),
    'disposable Windows lane requires a local PostgreSQL database')
  const { Pool } = backend('pg')
  const { databaseConnectionConfig } = backend('./dist/src/integration/db/connection-config.js')
  const { createElearningMediaS3Provider } = backend('./dist/src/services/elearning-media-s3.js')
  const pool = new Pool(databaseConnectionConfig({ get: (key) => env[key] }, env))
  try {
    const { rows } = await pool.query(
      'SELECT storage_key, sha256, size_bytes, status FROM elearning_media WHERE id=$1',
      [receipt.mediaId],
    )
    assert.equal(rows.length, 1)
    const media = rows[0]
    assert.equal(media.status, 'ready')
    assert.equal(media.sha256, receipt.sha256)
    assert.equal(Number(media.size_bytes), receipt.sizeBytes)
    assert.match(media.storage_key, /^elearning-media\//)
    if (phase === 'after') assert.equal(media.storage_key, receipt.storageKey)
    const store = createElearningMediaS3Provider(env)
    const digest = createHash('sha256')
    for (let offset = 0; offset < receipt.sizeBytes; offset += 1024 * 1024) {
      const end = Math.min(offset + 1024 * 1024, receipt.sizeBytes) - 1
      const bytes = await store.downloadRangeByKey(media.storage_key, offset, end)
      assert.equal(bytes.length, end - offset + 1)
      digest.update(bytes)
    }
    assert.equal(digest.digest('hex'), receipt.sha256, 'actual private Silo object differs from upload')
    const configurationHash = createHash('sha256').update(JSON.stringify([
      env.ELEARNING_MEDIA_S3_ENDPOINT, env.ELEARNING_MEDIA_S3_REGION, env.ELEARNING_MEDIA_S3_BUCKET,
      env.ELEARNING_MEDIA_S3_ACCESS_KEY_ID, env.ELEARNING_MEDIA_S3_SECRET_ACCESS_KEY,
      env.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET, await readFile(env.ELEARNING_MEDIA_S3_CA_FILE),
    ])).digest('hex')
    if (phase === 'after') assert.equal(configurationHash, receipt.configurationHash,
      'storage connection, credentials, CA or playback signer changed')
    receipt.configurationHash = configurationHash
    receipt.storageKey = media.storage_key
  } finally {
    await pool.end()
  }
}

const learner = await login(accounts.learner)
const receipt = phase === 'before' ? await setup(learner) : JSON.parse(await readFile(receiptPath, 'utf8'))
const list = await (await request('/api/elearning/me/courses', { token: learner.token })).json()
const course = list.courses.find(entry => entry.courseId === receipt.courseId &&
  entry.courseVersionId === receipt.courseVersionId)
assert.ok(course, 'original course/version missing from learner catalog')
assert.equal(course.access.kind, 'visibility')
assert.ok(course.enrollment, 'original enrollment missing')
assert.equal(course.enrollment.status, 'enrolled')
assert.equal(course.enrollment.enrolledAt, receipt.enrolledAt)
const ticket = await (await request('/api/elearning/watch/items/' + receipt.itemId + '/playback-ticket', {
  method: 'POST', token: learner.token, json: {},
})).json()
assert.equal(ticket.mediaId, receipt.mediaId)
assert.equal(ticket.itemId, receipt.itemId)
const digest = createHash('sha256')
for (let start = 0; start < receipt.sizeBytes;) {
  const end = Math.min(start + 1024 * 1024 - 1, receipt.sizeBytes - 1)
  const response = await request('/api/elearning/media/playback', {
    ticket: ticket.token, range: 'bytes=' + start + '-' + end, status: 206,
  })
  assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + receipt.sizeBytes)
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'video/mp4')
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.length, end - start + 1)
  digest.update(bytes)
  start = end + 1
}
assert.equal(digest.digest('hex'), receipt.sha256, 'learner playback bytes differ from uploaded MP4')
if (appRoot) await verifyObjectStore(receipt)
if (phase === 'before') await writeFile(receiptPath, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
console.log(phase + ': original course, enrollment, media ID and complete protected MP4 checksum verified')
