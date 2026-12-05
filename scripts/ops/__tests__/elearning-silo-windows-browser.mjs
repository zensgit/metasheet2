// Play the very same original course as its learner after a fresh browser login.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const [appRoot, origin, accountsFile, courseFile, evidence] = process.argv.slice(2)
const { chromium, expect } = createRequire(join(resolve(appRoot), 'package.json'))('@playwright/test')
assert.equal(new URL(origin).hostname, '127.0.0.1')
const { learner } = JSON.parse(await readFile(accountsFile, 'utf8'))
const original = JSON.parse(await readFile(courseFile, 'utf8'))
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'msedge' : 'chrome',
  args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-networking'],
})
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  await page.goto(new URL('/login', origin).href)
  await page.locator('input[autocomplete=username]').fill(learner.email)
  await page.locator('input[autocomplete=current-password]').fill(learner.password)
  await Promise.all([
    page.waitForURL(url => url.pathname !== '/login'),
    page.locator('.login-form button[type=submit]').click(),
  ])
  await page.goto(new URL('/learn', origin).href)
  const card = page.getByTestId('elearning-course-' + original.courseId)
  await expect(card).toBeVisible()
  const ticketResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/elearning/watch/items/' + original.itemId + '/playback-ticket'
      && response.request().method() === 'POST',
  )
  await card.getByTestId('elearning-start-watch').click()
  const response = await ticketResponse
  assert.equal(response.status(), 200)
  const ticket = await response.json()
  assert.equal(ticket.mediaId, original.mediaId)
  assert.equal(ticket.itemId, original.itemId)

  const video = card.getByTestId('elearning-learner-video')
  await expect(video).toBeVisible()
  await video.evaluate(element => element.play())
  await expect.poll(() => video.evaluate(element => element.currentTime), { timeout: 15000 }).toBeGreaterThan(0.3)
  const playback = await video.evaluate(element => {
    const q = element.getVideoPlaybackQuality()
    return {
      width: element.videoWidth, height: element.videoHeight, duration: element.duration,
      currentTime: element.currentTime, displayedFrames: q.totalVideoFrames - q.droppedVideoFrames,
    }
  })
  assert.ok(playback.displayedFrames > 0 && playback.width > 0 && playback.height > 0 && playback.duration > 0)
  const url = new URL('/api/elearning/media/playback', origin)
  url.searchParams.set('token', ticket.token)
  const digest = createHash('sha256')
  for (let start = 0; start < original.sizeBytes; start += 1048576) {
    const end = Math.min(original.sizeBytes, start + 1048576) - 1
    const chunk = await fetch(url, { headers: { Range: 'bytes=' + start + '-' + end }, redirect: 'error', signal: AbortSignal.timeout(15000) })
    assert.equal(chunk.status, 206)
    assert.equal(chunk.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + original.sizeBytes)
    const bytes = Buffer.from(await chunk.arrayBuffer())
    assert.equal(bytes.length, end - start + 1)
    digest.update(bytes)
  }
  const sha256 = digest.digest('hex')
  assert.equal(sha256, original.sha256)
  await writeFile(evidence, JSON.stringify({ ...playback, sha256, bytes: original.sizeBytes }), { mode: 0o600, flag: 'wx' })
  console.log('Fresh browser decoded the original course video and its playback ticket returned the complete original MP4.')
} finally {
  await browser.close()
}
