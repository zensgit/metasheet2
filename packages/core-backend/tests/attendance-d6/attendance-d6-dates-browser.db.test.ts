import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { hash } from 'bcryptjs'
import { chromium, firefox, webkit, type Locator, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from '../../../../apps/web/node_modules/vite/dist/node/index.js'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

// Isolated PostgreSQL, real plugin and real browser requests. No HTTP interception.
const { DATABASE_URL: db, ATTENDANCE_TEST_DATABASE_URL: testDb, METASHEET_ENV_DIR: envDir, ATTENDANCE_BROWSER_OUTPUT_DIR: out } = process.env
if (process.env.NODE_ENV !== 'test' || !db || testDb !== db || !envDir || !out) throw new Error('D6_TEST_ENV_REQUIRED')
const database = new URL(db)
if (!['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) || database.search
    || !/^\/attendance_d6_[a-z0-9_]+$/.test(database.pathname)) throw new Error('D6_ISOLATED_DATABASE_REQUIRED')
const environmentPath = path.resolve(envDir)
const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const password = 'D6-synthetic-Aa1!' + randomUUID()
const leaveId = randomUUID()
const overtimeId = randomUUID()
const shiftId = randomUUID()
const output = path.resolve(out, 'd6')
const day = new Date()
day.setUTCHours(0, 0, 0, 0)
day.setUTCDate(day.getUTCDate() - 4)
if (day.getUTCDate() <= 2) day.setUTCDate(day.getUTCDate() - 2) // Yesterday must be in the same month.
const toDay = (offset: number) => new Date(day.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
const workDate = toDay(-1)
let web: ViteDevServer | undefined
let base = ''

async function login(page: Page, userId: string) {
  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' })
  await page.locator('input[autocomplete="username"]').fill(userId + '@online-clock.test')
  await page.locator('input[autocomplete="current-password"]').fill(password)
  const login = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST')
  await page.locator('.login-submit').click()
  const response = await login
  expect(response.status()).toBe(200)
  const { data } = await response.json()
  expect(data.user.id === userId && data.user.tenantId === fixture.orgId).toBe(true)
  await page.waitForURL(u => u.pathname !== '/login')
  await page.goto(base + '/attendance', { waitUntil: 'domcontentloaded' })
}

async function openRequests(page: Page) {
  const tools = page.locator('[data-attendance-request-tools]')
  await tools.locator(':scope > summary').waitFor()
  if (await tools.getAttribute('open') === null) await tools.locator(':scope > summary').click()
  return tools
}

async function shown(node: Locator, value: string) {
  await vi.waitFor(async () => expect(await node.inputValue({ timeout: 1000 })).toBe(value), { timeout: 15_000 })
}

describe.sequential('D6 attendance work date and leave on isolated PostgreSQL', () => {
  beforeAll(async () => {
    if ((await readdir(environmentPath)).length) throw new Error('D6_EMPTY_ENV_DIR_REQUIRED')
    await mkdir(output, { recursive: true })
    // This pinned Shanghai workday is a day ahead of New York at this instant.
    punchClock.setOnlinePunchInstantForTests(new Date(day.getTime() - 1_800_000).toISOString())
    const admin = await fixture.start()
    await fixture.pool.query("UPDATE users SET role='admin' WHERE id=$1", [admin.userId])
    const rule = await fixture.request('/api/attendance/rules/default', admin.token, {
      orgId: fixture.orgId, timezone: 'Asia/Shanghai', workStartTime: '09:00', workEndTime: '18:00',
      workingDays: [0, 1, 2, 3, 4, 5, 6],
    }, 'PUT')
    expect(rule.status).toBe(200)
    await fixture.pool.query(
      "INSERT INTO attendance_leave_types(id,org_id,code,name,default_minutes_per_day) VALUES($1,$2,'personal_leave','Synthetic D6',450)",
      [leaveId, fixture.orgId],
    )
    await fixture.pool.query(
      "INSERT INTO attendance_overtime_rules(id,org_id,name,rounding_minutes) VALUES($1,$2,'Synthetic D6',30)",
      [overtimeId, fixture.orgId],
    )
    await fixture.pool.query(
      `INSERT INTO attendance_shifts(id,org_id,name,timezone,work_start_time,work_end_time,is_overnight,working_days)
       VALUES($1,$2,'Synthetic D6','Asia/Shanghai','09:00','18:00',false,'[0,1,2,3,4,5,6]'::jsonb)`,
      [shiftId, fixture.orgId],
    )
    for (const requestType of ['leave', 'overtime']) {
      const flow = await fixture.request('/api/attendance/approval-flows', admin.token, {
        orgId: fixture.orgId, name: 'Synthetic D6 ' + requestType, requestType, steps: [{ approverUserIds: [admin.userId] }],
      })
      expect(flow.status).toBe(201)
    }
    const root = path.resolve(__dirname, '../../../../apps/web')
    web = await createServer({
      root, envDir: environmentPath, configFile: path.join(root, 'vite.config.ts'), cacheDir: path.join(output, 'vite-cache'),
      server: { host: '127.0.0.1', port: 0, hmr: false, proxy: { '/api': { target: fixture.getBaseUrl(), changeOrigin: true, ws: true } } },
    })
    await web.listen()
    const address = web.httpServer?.address()
    if (!address || typeof address === 'string') throw new Error('D6_LOCAL_WEB_REQUIRED')
    base = 'http://127.0.0.1:' + address.port
  }, 300_000)

  afterAll(async () => {
    try { await web?.close() } finally { await fixture.stop() }
  }, 60_000)

  for (const engine of [chromium, firefox, webkit]) {
    it(engine.name() + ' preserves Shanghai dates and minutes in a New York browser', async () => {
      const employee = await fixture.user(false)
      await fixture.pool.query("UPDATE users SET password_hash=$1,activation_status='activated',local_password_set=true,must_change_password=false WHERE id=$2", [await hash(password, 8), employee.userId])
      await fixture.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write') ON CONFLICT DO NOTHING", [employee.userId])
      // Overtime attribution requires a unique published shift for the employee on this work date.
      await fixture.pool.query(
        `INSERT INTO attendance_shift_assignments(id,org_id,user_id,shift_id,start_date,end_date,is_active,publish_status)
         VALUES($1,$2,$3,$4,$5,$5,true,'published')`,
        [randomUUID(), fixture.orgId, employee.userId, shiftId, toDay(0)],
      )
      const browser = await engine.launch({ headless: true })
      try {
        const touch = engine === webkit
        const page = await browser.newPage({
          locale: 'zh-CN', timezoneId: 'America/New_York', hasTouch: touch,
          viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        })
        page.setDefaultTimeout(60_000)
        let errors = 0
        let writes = 0
        page.on('pageerror', () => { errors++ })
        page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/attendance/requests') writes++ })
        await login(page, employee.userId)
        await page.locator('[data-attendance-hero-timezone]').filter({ hasText: '北京' }).waitFor()
        const tools = await openRequests(page)
        const date = tools.locator('[data-ms-date] input#attendance-request-work-date')
        const shiftRead = page.waitForResponse(r => {
          const url = new URL(r.url())
          return url.pathname === '/api/attendance/timezone-context/me' && url.searchParams.get('workDate') === toDay(-2)
        })
        await date.fill(toDay(-2).replaceAll('-', ''))
        await shown(date, toDay(-2))
        const shift = (await (await shiftRead).json()).data?.rule
        expect(shift?.workStartTime === '09:00:00' && shift?.workEndTime === '18:00:00').toBe(true)
        await tools.locator('#attendance-request-type').selectOption('leave')
        await tools.locator('#attendance-request-leave-type').selectOption(leaveId)
        await tools.locator('[data-request-timezone-label]').filter({ hasText: toDay(-2) }).waitFor()
        expect(await tools.locator('#attendance-request-leave-type').inputValue() === leaveId).toBe(true)
        await tools.locator('[data-leave-quickfill-kind="full_day"]').click()
        const inlineSubmit = tools.locator('.attendance__request-form').getByRole('button', { name: '提交申请', exact: true })
        expect(await inlineSubmit.isEnabled()).toBe(true)
        await date.fill('2027-02-29')
        await date.press('Tab')
        expect(await date.getAttribute('aria-invalid')).toBe('true')
        if (await inlineSubmit.isEnabled()) await inlineSubmit.click()
        await shown(date, '2027-02-29')
        expect(writes).toBe(0)
        expect((await fixture.counts(employee.userId)).requests).toBe(0)
        await date.press('Escape')
        await shown(date, toDay(-2))
        await tools.locator(':scope > summary').click()
        await page.locator('[data-selfservice-action="leave"]').click()
        const card = page.locator('[data-attendance-leave-request-card]')
        await card.locator('[data-leave-card-type]').selectOption(leaveId)
        await card.locator('[data-request-timezone-label]').filter({ hasText: toDay(0) }).waitFor()
        // D6 must mount two shared date-time controls. No native-input fallback.
        const fields = card.locator('.ms-date-time-picker')
        const dates = fields.locator('[data-ms-date] input')
        const times = fields.locator('.ms-time-picker input')
        await card.locator('[data-leave-card-preset="morning_half"]').click()
        expect(await fields.count()).toBe(2)
        await shown(dates.first(), toDay(0))
        await shown(times.first(), '09:00')
        await shown(times.nth(1), '13:30')
        await card.locator('[data-leave-card-unit-switch]').click()
        const duration = card.locator('[data-leave-card-duration-value] strong')
        expect((await duration.innerText()).trim()).toBe('225')
        await card.locator('[data-leave-card-preset="afternoon_half"]').click()
        await shown(times.first(), '13:30')
        await shown(times.nth(1), '18:00')
        expect((await duration.innerText()).trim()).toBe('225')
        await card.locator('[data-leave-card-preset="full_day"]').click()
        const targetRead = page.waitForResponse(r => {
          const u = new URL(r.url())
          return u.pathname === '/api/attendance/timezone-context/me' && u.searchParams.get('workDate') === workDate
        })
        if (touch) await dates.first().tap()
        else await dates.first().click()
        const yesterday = fields.first().locator('[data-ms-date-popup] [data-date="' + workDate + '"]')
        if (touch) await yesterday.tap()
        else await yesterday.click()
        const targetResponse = await targetRead
        expect(targetResponse.status()).toBe(200)
        const { data: context } = await targetResponse.json()
        expect(context.workDate === workDate && context.timezone === 'Asia/Shanghai' && context.userId === employee.userId && context.orgId === fixture.orgId).toBe(true)
        expect(/^[a-f0-9]{64}$/i.test(context.contextFingerprint)).toBe(true)
        await card.locator('[data-request-timezone-label]').filter({ hasText: workDate }).waitFor()
        await shown(times.first(), '09:00')
        await shown(dates.first(), workDate)
        await dates.nth(1).fill(workDate)
        await times.first().fill('0830')
        await shown(times.first(), '08:30')
        await times.first().fill('0900')
        await times.nth(1).fill('1630')
        await shown(times.nth(1), '16:30')
        await vi.waitFor(async () => expect(await duration.innerText({ timeout: 1000 })).toBe('450'), { timeout: 15_000 })
        await card.locator('[data-leave-card-unit-switch]').click()
        expect((await duration.innerText()).trim()).toBe('7.5')
        await card.locator('[data-leave-card-reason]').fill('Synthetic D6')
        await times.nth(1).fill('24:15')
        await times.nth(1).press('Tab')
        expect(await times.nth(1).getAttribute('aria-invalid')).toBe('true')
        const submit = card.locator('[data-leave-card-submit]')
        if (await submit.isEnabled()) await submit.click()
        await shown(times.nth(1), '24:15')
        expect(writes).toBe(0)
        expect((await fixture.counts(employee.userId)).requests).toBe(0)
        await times.nth(1).press('Escape')
        await shown(times.nth(1), '16:30')
        await card.screenshot({ path: path.join(output, engine.name() + '-leave.png') })
        const creating = page.waitForResponse(r => new URL(r.url()).pathname === '/api/attendance/requests' && r.request().method() === 'POST')
        await submit.click()
        const created = await creating
        expect(created.status()).toBe(201)
        const payload = created.request().postDataJSON()
        const start = workDate + 'T01:00:00.000Z'
        const end = workDate + 'T08:30:00.000Z'
        expect(payload.expectedTimezoneContextFingerprint === context.contextFingerprint && payload.leaveTypeId === leaveId).toBe(true)
        expect([payload.workDate, payload.requestType, payload.requestedInAt, payload.requestedOutAt, payload.minutes]).toEqual([workDate, 'leave', start, end, 450])
        const id = (await created.json()).data.request.id
        const { rows } = await fixture.pool.query(
          "SELECT id=$3 AS same, status, work_date::text AS day, request_type AS kind, requested_in_at AS t1, requested_out_at AS t2, metadata->'minutes' AS mins, metadata->'leaveType'->>'id'=$4 AS matched FROM attendance_requests WHERE org_id=$1 AND user_id=$2",
          [fixture.orgId, employee.userId, id, leaveId],
        )
        expect(rows).toEqual([{ same: true, status: 'pending', day: workDate, kind: 'leave', t1: new Date(start), t2: new Date(end), mins: 450, matched: true }])
        await card.waitFor({ state: 'detached' })
        await page.reload({ waitUntil: 'domcontentloaded' })
        const row = (await openRequests(page)).locator('[data-attendance-request-id="' + id + '"]')
        await row.locator('[data-attendance-request-in]').filter({ hasText: '09:00:00 (+08:00 · 北京)' }).waitFor()
        await row.locator('[data-attendance-request-out]').filter({ hasText: '16:30:00 (+08:00 · 北京)' }).waitFor()
        expect(await row.innerText()).toContain('分钟: 450')
        expect((await fixture.counts(employee.userId)).requests).toBe(1)
        await row.screenshot({ path: path.join(output, engine.name() + '-reloaded.png') })
        expect(writes).toBe(1)

        // Start each shared-form submission from an automatically timed leave draft.
        const today = toDay(0)
        for (const kind of ['leave', 'overtime'] as const) {
          await page.locator('[data-selfservice-action="leave"]').click()
          await card.locator('[data-leave-card-type]').selectOption(leaveId)
          await card.locator('[data-request-timezone-label]').filter({ hasText: today }).waitFor()
          await card.locator('[data-leave-card-preset="full_day"]').click()
          await times.nth(1).fill('1100')
          await openRequests(page)
          const minutes = tools.locator('#attendance-request-minutes')
          await shown(minutes, '120')
          if (kind === 'leave') {
            await dates.first().fill('')
            await shown(times.first(), '')
            await dates.first().fill(toDay(-2))
            await shown(dates.first(), toDay(-2))
            expect(await inlineSubmit.isEnabled()).toBe(false)
            await card.locator('[data-leave-card-cancel="footer"]').click()
            await card.waitFor({ state: 'detached' })
            await shown(date, today)
            await shown(minutes, '')
          } else {
            await tools.locator('#attendance-request-type').selectOption('overtime')
            await tools.locator('#attendance-request-overtime-rule').selectOption(overtimeId)
            await tools.locator('#attendance-request-out').fill(today + 'T12:00')
            await shown(minutes, '180')
          }
          const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/attendance/requests' && r.request().method() === 'POST')
          await inlineSubmit.click()
          const saved = await response
          const result = await saved.json()
          expect(saved.status(), kind + ' ' + result.error?.code).toBe(201)
          const sent = saved.request().postDataJSON()
          const isLeave = kind === 'leave'
          const from = isLeave ? undefined : today + 'T01:00:00.000Z'
          const until = today + (isLeave ? 'T03:00:00.000Z' : 'T04:00:00.000Z')
          expect([sent.workDate, sent.requestType, sent.requestedInAt, sent.requestedOutAt, sent.minutes])
            .toStrictEqual([today, kind, from, until, isLeave ? undefined : 180])
          const stored = await fixture.pool.query(
            "SELECT work_date::text AS day, requested_in_at AS t1, requested_out_at AS t2, metadata->'minutes' AS mins FROM attendance_requests WHERE org_id=$1 AND user_id=$2 AND request_type=$3 AND id=$4",
            [fixture.orgId, employee.userId, kind, result.data.request.id],
          )
          expect(stored.rows).toEqual([{ day: today, t1: from ? new Date(from) : null, t2: new Date(until), mins: isLeave ? 450 : 180 }])
          expect(writes).toBe(isLeave ? 2 : 3)
        }
        expect(errors).toBe(0)
      } finally {
        await browser.close()
      }
    }, 300_000)
  }
})
