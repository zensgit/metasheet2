// Two independent native Windows guests. Only the encrypted witness directory contains account data.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const [phase, appRoot, fixtureRoot, backupRoot, origin] = process.argv.slice(2)
const witness = join(backupRoot, 'witness')
const courseFile = join(witness, 'original-course.json')
const accountsFile = join(witness, 'original-learners.json')
const mediaPath = '/api/elearning/media/playback'
const learnerCount = 5
let stage = 'PREFLIGHT'
function setStage(name) { stage = name; console.log('DR_STAGE_' + name) }
function save(file, data) {
  return writeFile(file, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 })
}
async function read(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}
function mediaDriver(mode, accounts, video) {
  const driver = fileURLToPath(new URL('./elearning-offline-media-http.mjs', import.meta.url))
  execFileSync(process.execPath, [driver, mode, origin, accounts, video, courseFile, appRoot],
    { stdio: 'ignore', timeout: 120000, windowsHide: true })
}
async function api(path, method, body, token, expected = 200) {
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  if (response.status !== expected) throw Error('DR_HTTP_' + response.status)
  return response.json()
}
async function enrollSource() {
  const sourceAccounts = join(fixtureRoot, 'accounts.json')
  const { learner, learners } = await read(sourceAccounts)
  assert.equal(learners.length, learnerCount)
  assert.equal(new Set(learners.map(account => account.id)).size, learnerCount)
  assert.equal(learners[0].id, learner.id)
  setStage('UPLOAD_PUBLISH_PRIMARY_ENROLL')
  await mkdir(witness, { recursive: true, mode: 0o700 })
  mediaDriver('before', sourceAccounts, join(fixtureRoot, 'video.mp4'))
  const course = await read(courseFile)
  assert.ok(course.enrollmentId)
  setStage('ENROLL_REMAINING')
  const saved = []
  for (const account of learners) {
    const session = await api('/api/auth/login', 'POST', { identifier: account.email, password: account.password })
    assert.equal(session.data.user.id, account.id)
    const token = session.data.token
    const enrollment = account.id === learner.id ? course : await api(
      '/api/elearning/me/courses/' + course.courseId + '/enrollments', 'POST', { requestId: randomUUID() }, token, 201)
    assert.equal(enrollment.courseVersionId, course.courseVersionId)
    assert.ok(enrollment.enrollmentId && enrollment.enrolledAt)
    saved.push({ id: account.id, email: account.email, password: account.password,
      enrollmentId: enrollment.enrollmentId, enrolledAt: enrollment.enrolledAt })
  }
  await verifyEnrollmentRows(course, saved)
  // The historical HTTP verifier needs the original learner only on the target.
  await save(accountsFile, { learner: saved[0], learners: saved })
}

async function verifyEnrollmentRows(course, learners) {
  const backend = createRequire(join(resolve(appRoot), 'packages/core-backend/package.json'))
  const envFile = await readFile(join(appRoot, 'docker/app.env'), 'utf8')
  const connection = /^DATABASE_URL=(.+)$/m.exec(envFile)?.[1].trim()
  assert.equal(new URL(connection).hostname, '127.0.0.1')
  const db = new (backend('pg').Client)({ connectionString: connection })
  await db.connect()
  try {
    const { rows } = await db.query(
      'SELECT id, user_id, enrolled_at FROM elearning_course_enrollments WHERE course_id=$1 AND course_version_id=$2',
      [course.courseId, course.courseVersionId])
    assert.equal(rows.length, learnerCount)
    for (const learner of learners) {
      const actual = rows.find(row => row.user_id === learner.id)
      assert.equal(actual?.id, learner.enrollmentId)
      assert.equal(actual.enrolled_at.toISOString(), learner.enrolledAt)
    }
  } finally { await db.end() }
}

async function openCourse(browser, expect, account, course, errors) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  await page.goto(new URL('/login', origin).href)
  await page.locator('input[autocomplete=username]').fill(account.email)
  await page.locator('input[autocomplete=current-password]').fill(account.password)
  const login = page.waitForResponse(r => r.url() === new URL('/api/auth/login', origin).href && r.request().method() === 'POST')
  await Promise.all([page.waitForURL(url => url.pathname !== '/login'),
    page.locator('.login-form button[type=submit]').click()])
  const response = await login
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).data.user.id, account.id)

  page.on('response', r => {
    const url = new URL(r.url())
    if (url.pathname === mediaPath && (url.origin !== origin || r.status() >= 400)) errors.push(r.status())
  })
  const catalog = page.waitForResponse(r => new URL(r.url()).pathname === '/api/elearning/me/courses')
  await page.goto(new URL('/learn', origin).href)
  const original = (await (await catalog).json()).courses.find(c => c.courseId === course.courseId)
  assert.equal(original?.courseVersionId, course.courseVersionId)
  assert.equal(original.enrollment?.status, 'enrolled')
  assert.equal(original.enrollment.enrolledAt, account.enrolledAt)
  const card = page.getByTestId('elearning-course-' + course.courseId)
  await expect(card).toBeVisible()
  const ticketURL = new URL('/api/elearning/watch/items/' + course.itemId + '/playback-ticket', origin).href
  const ticketResponse = page.waitForResponse(r => r.url() === ticketURL && r.request().method() === 'POST')
  await card.getByTestId('elearning-start-watch').click()
  const reply = await ticketResponse
  assert.equal(reply.status(), 200)
  const ticket = await reply.json()
  assert.equal(ticket.mediaId, course.mediaId)
  assert.equal(ticket.itemId, course.itemId)
  assert.ok(ticket.token)
  const video = card.getByTestId('elearning-learner-video')
  await expect(video).toBeVisible()
  return { page, video, ticket: ticket.token }
}

async function beginObservation({ video }) {
  await video.evaluate(v => {
    window.drVideoInterruptions = 0
    for (const event of ['pause', 'waiting', 'stalled', 'seeking', 'ended', 'error']) {
      v.addEventListener(event, () => { window.drVideoInterruptions++ })
    }
  })
}
async function snapshot({ video }) {
  return video.evaluate(v => {
    const quality = v.getVideoPlaybackQuality()
    return { time: v.currentTime, frames: quality.totalVideoFrames - quality.droppedVideoFrames,
      active: !v.paused && !v.ended && !v.error && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
      interruptions: window.drVideoInterruptions, width: v.videoWidth, height: v.videoHeight, duration: v.duration }
  })
}

// Each real Edge context consumes two byte ranges from its own authenticated ticket.
function fetchAllRanges({ page, ticket }, course) {
  return page.evaluate(async ({ ticket, size, path }) => {
    const url = new URL(path, location.origin)
    url.searchParams.set('token', ticket)
    const data = new Uint8Array(size)
    let responses = 0
    for (let offset = 0; offset < size; offset += 1048576) {
      const end = Math.min(size, offset + 1048576) - 1
      const response = await fetch(url, { headers: { Range: 'bytes=' + offset + '-' + end },
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000) })
      if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + offset + '-' + end + '/' + size ||
          response.headers.get('content-type')?.split(';')[0] !== 'video/mp4') throw Error('Invalid video range')
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length !== end - offset + 1) throw Error('Invalid video bytes')
      data.set(bytes, offset)
      responses++
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
    return { sha256: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''), bytes: size, responses }
  }, { ticket, size: course.sizeBytes, path: mediaPath })
}

async function verifyRestored() {
  const course = await read(courseFile)
  const { learners } = await read(accountsFile)
  assert.equal(learners.length, learnerCount)
  assert.equal(new Set(learners.map(u => u.id)).size, learnerCount)
  setStage('RESTORED_OBJECT_AND_ENROLLMENTS')
  mediaDriver('after', accountsFile, '-')
  await verifyEnrollmentRows(course, learners)
  setStage('RESTORED_BROWSER_LOGINS')
  const { chromium, expect } = createRequire(join(resolve(appRoot), 'package.json'))('@playwright/test')
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome', args: [
    '--autoplay-policy=no-user-gesture-required', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ] })
  try {
    const errors = []
    const streams = await Promise.all(learners.map(account => openCourse(browser, expect, account, course, errors)))
    assert.equal(new Set(streams.map(stream => stream.ticket)).size, learnerCount)
    setStage('CONCURRENT_VIDEO_START')
    await Promise.all(streams.map(async stream => {
      await stream.video.evaluate(v => v.play())
      await expect.poll(async () => (await snapshot(stream)).frames, { timeout: 20000 }).toBeGreaterThan(0)
    }))
    await Promise.all(streams.map(beginObservation))
    const before = await Promise.all(streams.map(snapshot))
    assert.ok(before.every(v => v.active && v.width > 0 && v.height > 0))
    const started = performance.now()
    setStage('CONCURRENT_VIDEO_RANGES')
    const [bytes, overlap] = await Promise.all([
      Promise.all(streams.map(async stream => {
        const result = await fetchAllRanges(stream, course)
        return { ...result, rangesCompleteMs: Math.ceil(performance.now() - started) }
      })),
      (async () => {
        // Only count intervals in which every real video advanced. Stop at the first
        // pause/buffering/seek, including a normal random learner confirmation.
        // Each timestamp precedes its ending snapshot and follows ALL start snapshots.
        let duration = 0
        let last = before
        while (duration < 3000) {
          await delay(150)
          const end = performance.now()
          const tick = await Promise.all(streams.map(snapshot))
          if (!tick.every((v, i) => v.active && v.interruptions === before[i].interruptions)) break
          if (tick.every((v, i) => v.frames > last[i].frames && v.time > last[i].time)) {
            duration = Math.floor(end - started)
            last = tick
          }
          if (end - started > 8000) break
        }
        return { duration, last }
      })(),
    ])
    const overlapMs = overlap.duration
    if (overlapMs < 500) throw Error('DR_SHORT_OVERLAP')
    const evidence = overlap.last.map((v, i) => {
      assert.ok(v.frames > before[i].frames && v.time > before[i].time)
      assert.ok(v.width > 0 && v.height > 0 && v.duration > 0)
      assert.equal(bytes[i].sha256, course.sha256)
      assert.ok(bytes[i].responses >= 2 && bytes[i].rangesCompleteMs <= overlapMs)
      return { learner: i + 1, displayedFrames: v.frames - before[i].frames,
        playedSeconds: Number((v.time - before[i].time).toFixed(3)), ...bytes[i] }
    })
    assert.equal(errors.length, 0)
    await save(join(fixtureRoot, 'acceptance-concurrent.json'), {
      result: 'pass', learners: learnerCount, overlapMs, originalEnrollments: learnerCount,
      sameCourseVersionItemAndMedia: true, samePrivateObjectAndCredentials: true,
      allRangeResponses206: true, allRangesWithinOverlap: true, mediaHttpErrors: errors.length, videoSha256: course.sha256, streams: evidence,
    })
    setStage('CONCURRENT_PASS')
  } finally { await browser.close() }
}

try {
  assert.equal(new URL(origin).origin, origin)
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  assert.equal(new URL(origin).protocol, 'http:')
  if (phase === 'source') await enrollSource()
  else if (phase === 'target') await verifyRestored()
  else throw Error('Invalid phase')
} catch (error) {
  console.error('DR_FAILED_' + stage)
  if (/^DR_HTTP_[1-5]\d\d$|^DR_SHORT_OVERLAP$/.test(error.message)) console.error(error.message)
  // Native errors and browser call logs can contain test emails and signed URLs.
  process.exitCode = 1
}
