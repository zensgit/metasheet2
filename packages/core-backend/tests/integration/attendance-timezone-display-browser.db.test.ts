import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { hash } from 'bcryptjs'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from '../../../../apps/web/node_modules/vite/dist/node/index.js'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('TIMEZONE_DISPLAY_BROWSER_REAL_DATABASE_REQUIRED')
if (!process.env.METASHEET_ENV_DIR) throw new Error('TIMEZONE_DISPLAY_BROWSER_EMPTY_ENV_DIRECTORY_REQUIRED')
const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const output = path.resolve(process.env.ATTENDANCE_BROWSER_OUTPUT_DIR || 'artifacts/attendance-timezone-display-browser')
const password = 'Synthetic-attendance-qualification-Only-2026!'
type Actor = Awaited<ReturnType<typeof fixture.user>>

describe('attendance timezone display on the real backend (#7072 #7080 #7102 #7113 #7116)', () => {
  const DAY = 86_400_000
  function utcDate(ms: number): string { return new Date(ms).toISOString().slice(0, 10) }
  function addUtcDays(isoDate: string, days: number): string {
    const [year, month, day] = isoDate.split('-').map(Number)
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
  }
  // US Eastern DST begins on the second Sunday of March (2026-03-08 in attendanceDayTimeContext.spec.ts).
  function secondSundayOfMarch(year: number): string {
    const weekday = new Date(Date.UTC(year, 2, 1)).getUTCDay()
    const day = 1 + ((7 - weekday) % 7) + 7
    return year + '-03-' + String(day).padStart(2, '0')
  }
  if (secondSundayOfMarch(2026) !== '2026-03-08') throw new Error('NEW_YORK_DST_START_RULE_MISMATCH')
  const now = Date.now()
  const assignFrom = utcDate(now + 3 * DAY)
  const assignTo = utcDate(now + 4 * DAY)
  // Yesterday 23:30 UTC: no UTC, Taipei, Tokyo or New York working window is open,
  // so enabling the policy and adding sources does not hit STARTED_CONTEXT_CONFLICT.
  const quietUtc = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - 30 * 60_000
  const serverNowIso = new Date(quietUtc).toISOString()
  const overrideFrom: Record<string, string> = { 'Asia/Tokyo': serverNowIso, 'America/New_York': serverNowIso }
  const membershipFrom = utcDate(now - 10 * DAY)
  const correctionDate = new Date(quietUtc - 3 * DAY + 8 * 3_600_000).toISOString().slice(0, 10)
  // The three preview rows must all fall after the pinned clock, because employee overrides use that instant as effectiveFrom.
  const clockDate = utcDate(quietUtc)
  let dstYear = new Date(quietUtc).getUTCFullYear()
  let dstStartDay = secondSundayOfMarch(dstYear)
  while (addUtcDays(dstStartDay, -1) <= clockDate) {
    dstYear += 1
    dstStartDay = secondSundayOfMarch(dstYear)
  }
  const dstDayBefore = addUtcDays(dstStartDay, -1)
  const dstDayAfter = addUtcDays(dstStartDay, 1)
  let admin: Actor
  let tokyo: Actor
  let taipeiGroup: Actor
  let newYork: Actor
  let shiftId = ''
  let browser: Browser | undefined
  let web: ViteDevServer | undefined
  let webBase = ''
  let adminContext: BrowserContext | undefined
  let employeeContext: BrowserContext | undefined
  let adminPage: Page
  let employeePage: Page
  const pageErrors: string[] = []
  const calendarReads: Array<Record<string, unknown>> = []
  let correctionRequestId = ''

  async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeout = 30_000): Promise<T> {
    const end = Date.now() + timeout
    let last = await read()
    while (!ok(last)) {
      if (Date.now() > end) throw new Error('UNTIL_TIMEOUT last=' + JSON.stringify(last))
      await new Promise(resolve => setTimeout(resolve, 250))
      last = await read()
    }
    return last
  }
  async function textIs(locator: Locator, want: string | RegExp, timeout = 30_000): Promise<string> {
    return until(async () => ((await locator.count()) ? (await locator.first().innerText()).trim() : '<absent>'),
      value => typeof want === 'string' ? value === want : want.test(value), timeout)
  }
  async function signIn(page: Page, actor: Actor) {
    await page.bringToFront()
    await page.goto(webBase + '/login', { waitUntil: 'domcontentloaded' })
    await page.locator('input[autocomplete="username"]').waitFor({ timeout: 120_000 })
    await page.locator('input[autocomplete="username"]').fill(actor.userId + '@online-clock.test')
    await page.locator('input[autocomplete="current-password"]').fill(password)
    const result = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/login' && response.request().method() === 'POST')
    await page.locator('.login-submit').click()
    expect((await result).status()).toBe(200)
    await page.waitForURL(url => url.pathname !== '/login', { timeout: 60_000 })
  }
  async function openSection(page: Page, id: string) {
    const anchor = page.locator(`[data-admin-anchor="${id}"]`)
    const collapsed = page.locator('.attendance__admin-nav-group-header[aria-expanded="false"]')
    for (let i = 0; i < 12 && (await anchor.count()) === 0 && (await collapsed.count()) > 0; i += 1) {
      await collapsed.first().click()
    }
    await anchor.click()
  }
  async function pickEmployee(page: Page, userId: string) {
    const picker = page.locator('label[for="attendance-assignment-user-id"]')
    const option = picker.locator(`select option[value="${userId}"]`)
    if ((await option.count()) === 0) await picker.getByRole('button', { name: '搜索用户' }).click()
    await until(() => option.count(), count => count === 1)
    const read = page.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/effective-calendar'
      && new URL(response.url()).searchParams.get('userId') === userId)
    await picker.locator('select').selectOption(userId)
    expect((await read).status()).toBe(200)
  }
  async function previewLines(page: Page, expected: string[]) {
    const lines = page.locator('[data-attendance-shift-assignment-preview] [data-shift-assignment-timezone]')
    await until(async () => (await lines.allInnerTexts()).map(text => text.trim()), value => JSON.stringify(value) === JSON.stringify(expected))
    return lines
  }

  beforeAll(async () => {
    await mkdir(output, { recursive: true })
    punchClock.setOnlinePunchInstantForTests(serverNowIso)
    admin = await fixture.start()
    tokyo = await fixture.user(false)
    taipeiGroup = await fixture.user(false)
    newYork = await fixture.user(false)
    const passwordHash = await hash(password, 8)
    const all = [admin, tokyo, taipeiGroup, newYork].map(actor => actor.userId)
    await fixture.pool.query("UPDATE users SET password_hash=$1,activation_status='activated',local_password_set=true,must_change_password=false WHERE id=ANY($2::text[])", [passwordHash, all])
    await fixture.pool.query("UPDATE users SET role='admin', name='管理员' WHERE id=$1", [admin.userId])
    for (const [actor, name] of [[tokyo, '员工甲（东京）'], [taipeiGroup, '员工乙（台北考勤组）'], [newYork, '员工丙（纽约）']] as const) {
      await fixture.pool.query('UPDATE users SET name=$2 WHERE id=$1', [actor.userId, name])
      await fixture.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write') ON CONFLICT DO NOTHING", [actor.userId])
    }
    const flow = await fixture.request('/api/attendance/approval-flows', admin.token, {
      orgId: fixture.orgId, name: 'display time correction', requestType: 'time_correction',
      steps: [{ approverUserIds: [admin.userId] }],
    })
    expect(flow.status, flow.raw).toBe(201)
    const shift = await fixture.request('/api/attendance/shifts', admin.token, {
      orgId: fixture.orgId, name: '台北班 09-18', timezone: 'Asia/Taipei', workStartTime: '09:00', workEndTime: '18:00',
    })
    expect(shift.status, shift.raw).toBeLessThan(300)
    shiftId = shift.body.data?.id ?? shift.body.data?.shift?.id
    expect(typeof shiftId).toBe('string')
    const group = await fixture.request('/api/attendance/groups', admin.token, { name: '台北考勤组', timezone: 'Asia/Taipei' })
    expect(group.status, group.raw).toBeLessThan(300)
    const groupId = group.body.data?.id ?? group.body.data?.group?.id
    const members = await fixture.request(`/api/attendance/groups/${groupId}/members`, admin.token, { userIds: [taipeiGroup.userId] })
    expect(members.status, members.raw).toBeLessThan(300)
    const transition = await fixture.request('/api/attendance-admin/calculation-group-memberships/transition', admin.token, {
      orgId: fixture.orgId, userId: taipeiGroup.userId, targetGroupId: groupId, effectiveOn: membershipFrom, reason: 'display timezone browser coverage',
    })
    expect(transition.status, transition.raw).toBeLessThan(300)
    await writeFile(path.join(output, 'setup.json'), JSON.stringify({
      orgDefaultZone: 'UTC', serverNowIso, assignFrom, assignTo, correctionDate, overrideFrom, membershipFrom,
      dstDayBefore, dstStartDay, dstDayAfter, transition: transition.status,
      shift: { status: shift.status, timezone: shift.body.data?.timezone ?? shift.body.data?.shift?.timezone },
      group: { status: group.status, timezone: group.body.data?.timezone ?? group.body.data?.group?.timezone }, members: members.status,
    }, null, 2))

    const webRoot = path.resolve(__dirname, '../../../../apps/web')
    web = await createServer({
      root: webRoot, configFile: path.join(webRoot, 'vite.config.ts'),
      envDir: process.env.METASHEET_ENV_DIR, cacheDir: path.join(output, 'vite-cache'),
      server: { host: '127.0.0.1', port: 0, hmr: false,
        proxy: { '/api': { target: fixture.getBaseUrl(), changeOrigin: true, ws: true } } },
    })
    await web.listen()
    const address = web.httpServer?.address()
    if (!address || typeof address === 'string') throw new Error('BROWSER_VITE_LOOPBACK_REQUIRED')
    webBase = 'http://127.0.0.1:' + address.port
    browser = await chromium.launch({ headless: true })
    adminContext = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } })
    employeeContext = await browser.newContext({ locale: 'zh-CN', timezoneId: 'America/New_York', viewport: { width: 1280, height: 900 } })
    adminPage = await adminContext.newPage()
    employeePage = await employeeContext.newPage()
    for (const page of [adminPage, employeePage]) {
      page.setDefaultTimeout(90_000)
      page.on('pageerror', error => pageErrors.push(String(error)))
    }
    adminPage.on('response', async response => {
      const url = new URL(response.url())
      if (url.pathname !== '/api/attendance/effective-calendar') return
      try {
        const body = await response.json()
        calendarReads.push({ status: response.status(), userId: url.searchParams.get('userId'), from: url.searchParams.get('from'), to: url.searchParams.get('to'),
          contexts: (body.data?.items ?? []).map((item: { date: string; attendanceTimeContext?: Record<string, unknown> }) => ({ date: item.date, ...item.attendanceTimeContext })) })
      } catch { calendarReads.push({ status: response.status(), unreadable: true }) }
    })
  }, 300_000)

  afterAll(async () => {
    await writeFile(path.join(output, 'effective-calendar-reads.json'), JSON.stringify(calendarReads, null, 2)).catch(() => undefined)
    await writeFile(path.join(output, 'page-errors.json'), JSON.stringify(pageErrors, null, 2)).catch(() => undefined)
    await adminContext?.close()
    await employeeContext?.close()
    await browser?.close()
    await web?.close()
    await fixture.stop()
  }, 60_000)

  it('OFF: the assignment preview names the UTC system default and says multi-timezone is off (#7113)', async () => {
    await signIn(adminPage, admin)
    await adminPage.goto(webBase + '/attendance?tab=admin&section=attendance-admin-assignments', { waitUntil: 'domcontentloaded' })
    const shiftSelect = adminPage.locator('#attendance-assignment-shift-id')
    await until(() => shiftSelect.locator(`option[value="${shiftId}"]`).count(), count => count === 1, 60_000)
    await shiftSelect.selectOption(shiftId)
    await adminPage.locator('#attendance-assignment-start-date').fill(assignFrom)
    await adminPage.locator('#attendance-assignment-end-date').fill(assignTo)
    await adminPage.keyboard.press('Escape')
    await pickEmployee(adminPage, tokyo.userId)
    const off = '班次设置：+08:00 · 台北；当天考勤：+00:00，来自系统默认（多时区未启用）'
    await previewLines(adminPage, [off, off])
    await adminPage.locator('[data-attendance-shift-assignment-preview]').screenshot({ path: path.join(output, '1-assignment-preview-off.png') })
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('saving the policy ON in Settings re-reads the assignment preview on the real backend (#7113)', async () => {
    await openSection(adminPage, 'attendance-admin-settings')
    const panel = adminPage.locator('[data-attendance-timezone-policy]')
    await panel.waitFor()
    await panel.locator('button').first().click()
    await panel.locator('[data-timezone-default]').waitFor()
    await panel.locator('[data-timezone-proposed]').check()
    const preview = adminPage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/timezone-policy/preview')
    await panel.locator('[data-timezone-preview]').click()
    expect((await preview).status()).toBe(200)
    const reread = adminPage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/effective-calendar'
      && new URL(response.url()).searchParams.get('userId') === tokyo.userId)
    const saved = adminPage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/timezone-policy' && response.request().method() === 'PUT')
    await panel.locator('[data-timezone-save]').click()
    expect((await saved).status()).toBe(200)
    expect((await reread).status()).toBe(200)
    expect((await fixture.pool.query('SELECT enabled,version FROM attendance_timezone_policies WHERE org_id=$1', [fixture.orgId])).rows)
      .toEqual([{ enabled: true, version: 1 }])
    await openSection(adminPage, 'attendance-admin-assignments')
    const on = '班次设置：+08:00 · 台北；当天考勤：+00:00，来自系统默认'
    await previewLines(adminPage, [on, on])
    await adminPage.locator('[data-attendance-shift-assignment-preview]').screenshot({ path: path.join(output, '2-assignment-preview-on-system-default.png') })
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('real sources: attendance group (same zone, merged) and employee override (different zone) (#7113)', async () => {
    for (const [actor, zone] of [[tokyo, 'Asia/Tokyo'], [newYork, 'America/New_York']] as const) {
      const policy = await fixture.request('/api/attendance/timezone-policy', admin.token, undefined, 'GET')
      const override = await fixture.request('/api/attendance/timezone-policy/employees/' + actor.userId, admin.token, {
        timezone: zone, effectiveFrom: overrideFrom[zone], effectiveTo: null, expectedPolicyVersion: policy.body.data?.version,
      })
      expect(override.status, override.raw).toBe(201)
    }
    await pickEmployee(adminPage, taipeiGroup.userId)
    const merged = '班次设置与当天考勤时区一致：+08:00 · 台北，来自考勤组'
    const lines = await previewLines(adminPage, [merged, merged])
    for (let i = 0; i < 2; i += 1) expect(await lines.nth(i).getAttribute('data-shift-assignment-timezone-state')).toBe('same')
    await adminPage.locator('[data-attendance-shift-assignment-preview]').screenshot({ path: path.join(output, '3a-assignment-preview-group-same.png') })
    await pickEmployee(adminPage, tokyo.userId)
    const tokyoLine = '班次设置：+08:00 · 台北；当天考勤：+09:00 · 东京，来自员工配置'
    await previewLines(adminPage, [tokyoLine, tokyoLine])
    await adminPage.locator('[data-attendance-shift-assignment-preview]').screenshot({ path: path.join(output, '3b-assignment-preview-employee-override.png') })
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('DST start day in New York shows both offsets on the real calendar (#7116 ②)', async () => {
    expect(dstDayBefore > clockDate).toBe(true)
    await adminPage.locator('#attendance-assignment-start-date').fill(dstDayBefore)
    await adminPage.locator('#attendance-assignment-end-date').fill(dstDayAfter)
    await adminPage.keyboard.press('Escape')
    await pickEmployee(adminPage, newYork.userId)
    await previewLines(adminPage, [
      '班次设置：+08:00 · 台北；当天考勤：-05:00 · 纽约，来自员工配置',
      '班次设置：+08:00 · 台北；当天考勤：-05:00→-04:00 · 纽约，来自员工配置',
      '班次设置：+08:00 · 台北；当天考勤：-04:00 · 纽约，来自员工配置',
    ])
    await adminPage.locator('[data-attendance-shift-assignment-preview]').screenshot({ path: path.join(output, '4-assignment-preview-dst-start.png') })
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('employee overview: loading copy while rules/me is in flight, then the real zone and source (#7112)', async () => {
    await signIn(employeePage, taipeiGroup)
    let held = 0
    await employeePage.route(url => url.pathname === '/api/attendance/rules/me', async route => {
      held += 1
      await new Promise(resolve => setTimeout(resolve, 2_500))
      await route.continue()
    })
    await employeePage.goto(webBase + '/attendance', { waitUntil: 'domcontentloaded' })
    const zone = employeePage.locator('[data-attendance-hero-timezone]')
    await textIs(zone, '正在加载考勤信息…', 20_000)
    await employeePage.locator('[data-testid="attendance-hero-punch"]').screenshot({ path: path.join(output, '5a-overview-hero-loading.png') })
    await textIs(zone, '考勤时区：+08:00 · 台北 · 考勤组')
    await textIs(employeePage.locator('[data-testid="attendance-hero-time"]'), /^\d{2}:\d{2}:\d{2}$/)
    expect(await employeePage.locator('[data-testid="attendance-hero-punch"]').innerText()).not.toContain('不可用')
    expect(held).toBeGreaterThan(0)
    await employeePage.unroute(url => url.pathname === '/api/attendance/rules/me')
    await employeePage.locator('[data-testid="attendance-hero-punch"]').screenshot({ path: path.join(output, '5b-overview-hero-loaded.png') })
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('makeup card names the zone and its source; correction form uses the attendance zone (#7113)', async () => {
    const tile = employeePage.locator('[data-selfservice-action="missing-punch"]')
    await tile.scrollIntoViewIfNeeded()
    await tile.click()
    const card = employeePage.locator('[data-attendance-makeup-request-card]')
    await card.waitFor()
    const label = card.locator('[data-request-timezone-label]')
    await textIs(label, /^考勤时区: \+08:00 · 台北 · \d{4}-\d{2}-\d{2}，来自考勤组$/)
    await textIs(card.locator('[data-request-timezone-hint]'), '申请时间按此时区填写。')
    await card.locator('[data-request-timezone]').scrollIntoViewIfNeeded()
    await card.screenshot({ path: path.join(output, '6-makeup-card-label.png') })
    await writeFile(path.join(output, '6-makeup-card-label.json'), JSON.stringify({ label: (await label.innerText()).trim() }, null, 2))
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('submit a correction, approve it in the admin browser, and the employee sees times in the attendance zone (#7102)', async () => {
    await employeePage.goto(webBase + '/attendance', { waitUntil: 'domcontentloaded' })
    await employeePage.locator('[data-attendance-request-tools] > summary').click()
    await employeePage.locator('#attendance-request-work-date').fill(correctionDate)
    await employeePage.locator('#attendance-request-type').selectOption('time_correction')
    await employeePage.locator('[data-request-timezone]').filter({ hasText: '+08:00 · 台北' }).waitFor({ timeout: 30_000 })
    await employeePage.locator('#attendance-request-in').fill(correctionDate + 'T09:00')
    await employeePage.locator('#attendance-request-out').fill(correctionDate + 'T18:00')
    const requested = employeePage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/requests' && response.request().method() === 'POST')
    await employeePage.locator('.attendance__request-form').getByRole('button', { name: /^(Submit request|提交申请)$/ }).click()
    const created = await requested
    const createdBody = await created.json()
    await writeFile(path.join(output, '7-request-created.json'), JSON.stringify({ status: created.status(), payload: created.request().postDataJSON(), error: createdBody.error ?? null }, null, 2))
    expect(created.status(), JSON.stringify(createdBody.error ?? null)).toBeLessThan(300)
    correctionRequestId = createdBody.data?.request?.id ?? createdBody.data?.id
    expect(typeof correctionRequestId).toBe('string')

    await adminPage.bringToFront()
    const focused = adminPage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/requests/' + correctionRequestId)
    await adminPage.goto(webBase + '/attendance?requestId=' + encodeURIComponent(correctionRequestId), { waitUntil: 'domcontentloaded' })
    expect((await focused).status()).toBe(200)
    const tools = adminPage.locator('[data-attendance-request-tools]')
    await tools.locator('summary').waitFor()
    if (await tools.getAttribute('open') === null) await tools.locator('summary').click()
    const adminRow = adminPage.locator('[data-attendance-request-id="' + correctionRequestId + '"]')
    await adminRow.waitFor()
    const approved = adminPage.waitForResponse(response => new URL(response.url()).pathname === '/api/attendance/requests/' + correctionRequestId + '/approve')
    await adminRow.getByRole('button', { name: /^(Approve|批准)$/ }).click()
    const decision = await approved
    expect(decision.status()).toBe(200)
    expect((await decision.json()).data.status).toBe('approved')
    await adminRow.scrollIntoViewIfNeeded()
    await adminRow.screenshot({ path: path.join(output, '7a-admin-request-row-approved.png') })
    const adminTexts = {
      inOut: await adminRow.locator('[data-attendance-request-in], [data-attendance-request-out]').allInnerTexts(),
      decisions: await adminRow.locator('[data-attendance-request-decision]').allInnerTexts(),
    }

    await employeePage.bringToFront()
    await employeePage.reload({ waitUntil: 'domcontentloaded' })
    const employeeTools = employeePage.locator('[data-attendance-request-tools]')
    await employeeTools.locator('summary').waitFor()
    if (await employeeTools.getAttribute('open') === null) await employeeTools.locator('summary').click()
    const row = employeePage.locator('[data-attendance-request-id="' + correctionRequestId + '"]')
    await row.waitFor({ timeout: 60_000 })
    await row.locator('[data-attendance-request-decision]').first().waitFor({ timeout: 30_000 })
    const firstRead = {
      at: new Date().toISOString(),
      inOut: (await row.locator('[data-attendance-request-in], [data-attendance-request-out]').allInnerTexts()).map(text => text.trim()),
      hero: (await employeePage.locator('[data-attendance-hero-timezone]').allInnerTexts()).map(text => text.trim()),
    }
    let settled: string[] = []
    let settleError: string | null = null
    try {
      settled = await until(async () => (await row.locator('[data-attendance-request-in], [data-attendance-request-out]').allInnerTexts()).map(text => text.trim()),
        value => value.length === 2 && value.every(text => !text.endsWith('--')), 30_000)
    } catch (error) { settleError = String(error) }
    await writeFile(path.join(output, '7-employee-settle.json'), JSON.stringify({ firstRead, settled, settleError,
      heroAfter: (await employeePage.locator('[data-attendance-hero-timezone]').allInnerTexts()).map(text => text.trim()) }, null, 2))
    const employeeTexts = {
      inOut: (await row.locator('[data-attendance-request-in], [data-attendance-request-out]').allInnerTexts()).map(text => text.trim()),
      decisions: (await row.locator('[data-attendance-request-decision]').allInnerTexts()).map(text => text.trim()),
    }
    const dbRow = (await fixture.pool.query('SELECT status, requested_in_at, requested_out_at, resolved_at FROM attendance_requests WHERE id=$1', [correctionRequestId])).rows[0]
    await writeFile(path.join(output, '7-request-display.json'), JSON.stringify({ adminTexts, employeeTexts, dbRow }, null, 2))
    await row.scrollIntoViewIfNeeded()
    await row.screenshot({ path: path.join(output, '7b-employee-request-row.png') })
    const [year, month, day] = correctionDate.split('-').map(Number)
    expect(employeeTexts.inOut).toEqual([`入: ${year}/${month}/${day} 09:00:00 (+08:00 · 台北)`, `出: ${year}/${month}/${day} 18:00:00 (+08:00 · 台北)`])
    expect(employeeTexts.decisions).toHaveLength(1)
    expect(employeeTexts.decisions[0]).toMatch(/^审批通过时间: \d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2} \(\+08:00 · 台北\)$/)
    expect(pageErrors).toEqual([])
  }, 300_000)

  it('uses the signed-in calendar range for work and rest marks in a record inspector (D8)', async () => {
    // Separate context and fixtures. No request interception, extra calendar probe or global policy change.
    if (!browser) throw new Error('D8_BROWSER_REQUIRED')
    const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()
      const [session] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST').then(r => r.json()),
        signIn(page, admin),
      ])
      expect(session.user?.id === admin.userId && typeof session.token === 'string' && !!session.token).toBe(true)
      const create = async (resource: string, key: string, body: Record<string, unknown>): Promise<string> => {
        const result = await fixture.request('/api/multitable/' + resource, session.token, body)
        expect(result.status).toBeGreaterThanOrEqual(200)
        expect(result.status).toBeLessThan(300)
        const id = result.body.data?.[key]?.id
        if (typeof id !== 'string' || !id) throw new Error('D8_SEED_REQUIRED')
        return id
      }
      // Use future dates outside the other cases' current working windows.
      const anchor = new Date(now)
      const rest = utcDate(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 14))
      const work = addUtcDays(rest, 1)
      for (const date of [rest, work]) {
        const holiday = await fixture.request('/api/attendance/holidays', session.token, {
          date, name: date === rest ? 'D8 休息' : 'D8 调班', isWorkingDay: date === work,
        })
        expect(holiday.status).toBe(201)
      }
      const baseId = await create('bases', 'base', { name: 'D8 ' + fixture.orgId })
      const sheetId = await create('sheets', 'sheet', { baseId, name: 'D8' })
      const titleFieldId = await create('fields', 'field', { sheetId, name: '标题', type: 'string' })
      const dateFieldId = await create('fields', 'field', { sheetId, name: '日期', type: 'date' })
      const viewId = await create('views', 'view', {
        sheetId, name: 'D8', type: 'calendar', config: { titleFieldId, dateFieldId },
      })
      const recordId = await create('records', 'record', { sheetId, data: { [titleFieldId]: 'D8', [dateFieldId]: rest } })
      const endpoint = '/api/attendance/effective-calendar'
      let reads = 0
      let unexpected = 0
      page.on('request', req => {
        const url = new URL(req.url())
        if (url.pathname === endpoint) {
          reads++
          if (req.method() !== 'GET' || url.searchParams.get('userId') !== admin.userId) unexpected++
        } else if (url.pathname === '/api/multitable/patch' ||
          (url.pathname.startsWith('/api/') && /calendar|holiday/i.test(url.pathname))) unexpected++
      })
      const visibleRange = async (navigate: () => Promise<unknown>) => {
        const [response] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname === endpoint, { timeout: 90_000 }),
          navigate(),
        ])
        expect(response.status()).toBe(200)
        const { data } = await response.json()
        expect(data.mode).toBe('userId')
        return data as { from: string, to: string, items: Array<{ date: string, effective: { isWorkingDay: boolean } }> }
      }
      let range = await visibleRange(() => page.goto(`${webBase}/multitable/${sheetId}/${viewId}?recordId=${encodeURIComponent(recordId)}`))
      let expectedReads = 1
      if (range.to < work) {
        range = await visibleRange(() => page.locator('.meta-calendar__nav-btn').last().click())
        expectedReads++
      }
      expect(range.from <= rest && range.to >= work).toBe(true)
      for (const date of [rest, work]) {
        expect(range.items.find(item => item.date === date)?.effective).toMatchObject({
          isWorkingDay: date === work, source: 'manual',
        })
      }
      await page.locator('.meta-calendar__holiday--working').first().waitFor()
      await page.locator('.meta-calendar__holiday--rest').first().waitFor()
      const input = page.locator(`input[id="drawer_field_${dateFieldId}"]`)
      await input.click()
      const panel = page.locator('[data-ms-date-popup]')
      const cell = (date: string) => panel.locator(`[data-date="${date}"]`)
      await textIs(cell(rest), /休/)
      await textIs(cell(work), /班/)
      expect(await cell(rest).getAttribute('aria-label')).toMatch(/休/)
      expect(await cell(work).getAttribute('aria-label')).toMatch(/班|工作日/)
      await panel.screenshot({ path: path.join(output, 'd8-calendar-inspector.png') })
      await panel.getByRole('button', { name: '下个月' }).click()
      await cell(rest).waitFor({ state: 'detached' })
      await panel.getByRole('button', { name: '上个月' }).click()
      await textIs(cell(rest), /休/)
      await input.press('Escape')
      expect(await input.inputValue()).toBe(rest)
      expect(reads).toBe(expectedReads)
      expect(unexpected).toBe(0)
    } finally {
      await context.close()
    }
  }, 180_000)
})
