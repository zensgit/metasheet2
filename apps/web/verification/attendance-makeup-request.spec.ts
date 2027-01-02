import { expect, test, type Page } from '@playwright/test'
import { mockAttendance, proof, targetFingerprint } from './attendance-makeup-request-fixture'

const cardSelector = '[data-attendance-makeup-request-card]'

async function assertFits(page: Page, selector = cardSelector) {
  const card = page.locator(selector)
  const outer = await card.boundingBox()
  expect(outer).not.toBeNull()
  for (const control of await card.locator('input, select, button, textarea').all()) {
    await expect(control).toBeVisible()
    const box = await control.boundingBox()
    expect(box!.x).toBeGreaterThanOrEqual(outer!.x - 1)
    expect(box!.x + box!.width).toBeLessThanOrEqual(outer!.x + outer!.width + 1)
  }
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect(size.scroll).toBeLessThanOrEqual(size.client)
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}x${viewport.height}: leave duration and mutually exclusive makeup cards`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    const { posts, unexpected } = await mockAttendance(page, true)
    await page.goto('/verification/attendance-makeup-request-harness.html')
    const leave = page.locator('[data-attendance-leave-request-card]')
    await page.locator('[data-selfservice-action="leave"]').click()
    await expect(leave).toBeVisible()
    await expect(page.locator(cardSelector)).toHaveCount(0)
    await leave.locator('[data-leave-card-preset="full_day"]').click()
    await leave.locator('[data-leave-card-unit-switch]').click()
    await expect(leave.locator('[data-leave-card-duration-value]')).toContainText('450')
    await leave.locator('[data-leave-card-end]').fill('')
    await expect(leave.locator('[data-leave-card-duration-value]')).toHaveText('—')
    await expect(page.locator('#attendance-request-minutes')).toHaveValue('')
    await leave.locator('[data-leave-card-end]').fill('2026-04-15')
    await leave.locator('.ms-date-time-picker .ms-time-picker input').last().fill('16:30')
    await leave.locator('[data-leave-card-attachment]').fill(proof)
    await leave.locator('[data-leave-card-reason]').fill('Synthetic leave')
    await assertFits(page, '[data-attendance-leave-request-card]')
    await leave.screenshot({ path: testInfo.outputPath(`leave-${viewport.width}.png`) })
    await leave.locator('[data-leave-card-submit]').click()
    await expect(leave).toHaveCount(0)
    expect(posts).toEqual([{ workDate: '2026-04-15', requestType: 'leave', requestedInAt: '2026-04-15T01:00:00.000Z', requestedOutAt: '2026-04-15T08:30:00.000Z', expectedTimezoneContextFingerprint: targetFingerprint, leaveTypeId: 'annual', minutes: 450, reason: 'Synthetic leave', attachmentUrl: proof, orgId: 'synthetic-org' }])
    await page.locator('[data-selfservice-action="missing-punch"]').click()
    await expect(page.locator(cardSelector)).toBeVisible()
    await expect(leave).toHaveCount(0)
    await expect(page.locator('[data-makeup-card-time]')).toHaveValue('')
    await page.locator('[data-makeup-card-time]').fill('2026-04-15T09:30')
    await page.locator('[data-makeup-card-submit]').click()
    await expect(page.locator(cardSelector)).toHaveCount(0)
    expect(posts[1]).toEqual({ workDate: '2026-04-15', requestType: 'missed_check_in', requestedInAt: '2026-04-15T01:30:00.000Z', expectedTimezoneContextFingerprint: targetFingerprint, reason: 'Synthetic leave', attachmentUrl: proof, orgId: 'synthetic-org' })
    await page.locator('[data-selfservice-action="leave"]').click()
    await expect(leave).toBeVisible()
    await expect(page.locator(cardSelector)).toHaveCount(0)
    await expect(leave.locator('[data-leave-card-duration-value]')).toHaveText('—')
    expect(posts).toHaveLength(2)
    expect(unexpected).toEqual([])
  })

  test(`${viewport.width}x${viewport.height}: reopening clears a different-date draft before submitting`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    const { posts, unexpected } = await mockAttendance(page)
    await page.goto('/verification/attendance-makeup-request-harness.html')
    const open = page.locator('[data-selfservice-action="missing-punch"]')
    const card = page.locator(cardSelector)
    await open.click()
    await card.locator('[data-makeup-card-anomaly]').selectOption('yesterday-in::2026-04-14')
    await card.locator('[data-makeup-card-time]').fill('2026-04-14T09:00')
    await card.locator('[data-makeup-card-attachment]').fill(proof)
    await card.locator('[data-makeup-card-cancel="footer"]').click()
    await open.click()
    await expect(card.locator('[data-makeup-card-anomaly]')).toHaveValue('today-in::2026-04-15')
    await expect(card.locator('[data-makeup-card-time]')).toHaveValue('')
    await card.locator('[data-makeup-card-submit]').click()
    await expect(page.locator('body')).toContainText('补签上班时间为必填项')
    expect(posts).toEqual([])
    await card.locator('[data-makeup-card-time]').fill('2026-04-15T09:00')
    await assertFits(page)
    await card.screenshot({ path: testInfo.outputPath(`reopen-${viewport.width}.png`) })
    await card.locator('[data-makeup-card-submit]').click()
    await expect(card).toHaveCount(0)
    expect(posts).toEqual([
      { workDate: '2026-04-15', requestType: 'missed_check_in', requestedInAt: '2026-04-15T01:00:00.000Z', expectedTimezoneContextFingerprint: targetFingerprint, attachmentUrl: proof, orgId: 'synthetic-org' },
    ])
    expect(unexpected).toEqual([])
  })

  test(`${viewport.width}x${viewport.height}: real parent attachment retry and anomaly date reset`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    const { posts, unexpected } = await mockAttendance(page)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/verification/attendance-makeup-request-harness.html')
    const card = page.locator(cardSelector)
    const tools = page.locator('[data-attendance-request-tools]')
    await expect(page.locator('[data-selfservice-action="missing-punch"]')).toBeVisible()
    await expect(card).toHaveCount(0)
    await page.locator('[data-selfservice-action="missing-punch"]').click()
    await expect(card).toBeVisible()
    await expect(tools).toHaveJSProperty('open', false)
    const time = card.locator('[data-makeup-card-time]')
    const anomaly = card.locator('[data-makeup-card-anomaly]')
    await anomaly.selectOption('today-in::2026-04-15')
    await time.fill('2026-04-15T09:00')
    await anomaly.selectOption('yesterday-in::2026-04-14')
    await expect(time).toHaveValue('')
    await card.locator('[data-makeup-card-submit]').click()
    await expect(card).toBeVisible()
    expect(posts).toEqual([])
    await time.fill('2026-04-14T09:00')
    // Same-date type change retains the entered time in the correct field.
    await anomaly.selectOption('yesterday-out::2026-04-14')
    await expect(time).toHaveValue('2026-04-14T09:00')
    await anomaly.selectOption('today-in::2026-04-15')
    await expect(time).toHaveValue('')
    await time.fill('2026-04-15T09:00')
    await card.locator('[data-makeup-card-reason]').fill('Synthetic proof')
    await card.locator('[data-makeup-card-submit]').click()
    await expect.poll(() => posts.length).toBe(1)
    await expect(page.getByText('MAKEUP_PUNCH_ATTACHMENT_REQUIRED', { exact: false })).toBeVisible()
    await expect(tools).toHaveJSProperty('open', false)
    const attachment = card.locator('[data-makeup-card-attachment]')
    await expect(attachment).toBeVisible()
    await attachment.fill(proof)
    await assertFits(page)
    await card.screenshot({ path: testInfo.outputPath(`card-${viewport.width}.png`) })
    await page.screenshot({ path: testInfo.outputPath(`retry-${viewport.width}.png`), fullPage: true })
    await card.locator('[data-makeup-card-submit]').click()
    await expect(card).toHaveCount(0)
    await expect(page.locator('body')).toContainText('申请已提交。')
    expect(posts).toEqual([
      { workDate: '2026-04-15', requestType: 'missed_check_in', requestedInAt: '2026-04-15T01:00:00.000Z', expectedTimezoneContextFingerprint: targetFingerprint, reason: 'Synthetic proof', orgId: 'synthetic-org' },
      { workDate: '2026-04-15', requestType: 'missed_check_in', requestedInAt: '2026-04-15T01:00:00.000Z', expectedTimezoneContextFingerprint: targetFingerprint, reason: 'Synthetic proof', orgId: 'synthetic-org', attachmentUrl: proof },
    ])
    await expect(tools).toHaveJSProperty('open', false)
    await page.locator('[data-selfservice-action="missing-punch"]').click()
    await card.locator('[data-makeup-card-cancel="footer"]').click()
    await expect(card).toHaveCount(0)
    expect(posts).toHaveLength(2)
    expect(unexpected).toEqual([])
    expect(errors).toEqual([])
  })
}

// Synthetic browser acceptance: server fixtures are independent from device wall time.
for (const scenario of [
  { name: 'available-shanghai', width: 1440, serverAt: '2026-04-15T02:00:00.000Z', timezone: 'Asia/Shanghai', expectedTime: /^10:00:/, expectedTimezone: '考勤时区：+08:00 · 北京 · 系统默认' },
  { name: 'available-singapore-correction', width: 390, serverAt: '2026-04-14T16:30:00.000Z', timezone: 'Asia/Singapore', expectedTime: /^00:30:/, expectedTimezone: '考勤时区：+08:00 · 新加坡 · 系统默认' },
  { name: 'unavailable-sample', width: 1440, serverAt: '2026-04-15T02:00:00.000Z', timezone: 'Asia/Shanghai', unavailable: true },
  { name: 'unavailable-bfcache-recovery', width: 390, serverAt: '2026-04-15T02:00:00.000Z', timezone: 'Asia/Shanghai', recovery: true },
]) {
  test(`server clock: ${scenario.name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.width === 390 ? 844 : 900 })
    const fixture = await mockAttendance(page, false, { ...scenario, browserAt: '2026-04-20T20:00:00Z' })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/verification/attendance-makeup-request-harness.html')
    const hero = page.locator('[data-testid="attendance-hero-punch"]')
    const time = hero.locator('[data-testid="attendance-hero-time"]')
    if (scenario.recovery) {
      await expect(time).toHaveText(/^10:00:/)
      // Freeze the monotonic input and fail the new sample: old calibration cannot survive recovery.
      await page.route('**/api/attendance/rules/me*', route => route.fulfill({ status: 503, json: { ok: false, error: { code: 'SYNTHETIC_UNAVAILABLE' } } }))
      await page.evaluate(() => {
        const frozen = performance.now()
        Object.defineProperty(performance, 'now', { value: () => frozen })
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      })
    }
    if (scenario.unavailable || scenario.recovery) {
      await expect(time).toHaveText('服务器时间不可用')
      await expect(page.locator('[data-attendance-hero-timezone]')).toHaveText('考勤时区不可用')
      await expect(page.locator('[data-attendance-overview-greeting]')).toContainText('服务器日期不可用')
    } else {
      await expect(time).toHaveText(scenario.expectedTime!)
      await expect(page.locator('[data-attendance-hero-timezone]')).toHaveText(scenario.expectedTimezone!)
      await expect(page.locator('[data-attendance-overview-greeting]')).toContainText('2026-04-15')
      expect(fixture.rulesRequests).toEqual(scenario.timezone === 'Asia/Singapore' ? ['', '?asOf=2026-04-15'] : [''])
    }
    for (const button of await hero.locator('.attendance__hero-actions button').all()) await expect(button).toBeEnabled()
    await assertFits(page, '[data-testid="attendance-hero-punch"]')
    await page.locator('[data-attendance-overview-primary]').screenshot({ path: testInfo.outputPath(`${scenario.name}.png`) })
    expect(errors).toEqual([])
    expect(fixture.unexpected).toEqual([])
  })
}
