import { expect, test } from '@playwright/test'
import { mockAttendance, proof, targetFingerprint } from '../verification/attendance-makeup-request-fixture'

test('D6 New York DST gap cannot reuse a valid Shanghai-browser draft', async ({ page }, testInfo) => {
  const serverAt = '2026-03-08T13:00:00.000Z'
  const timezone = 'America/New_York'
  const { posts, unexpected } = await mockAttendance(page, true, { serverAt, browserAt: serverAt, timezone })
  // The original test helper fixes its window to UTC+08. On the spring-forward
  // Sunday New York 09:00 and 18:00 are 13:00Z and 22:00Z.
  await page.route('**/api/attendance/timezone-context/me?workDate=2026-03-08', route => route.fulfill({
    json: { ok: true, data: {
      workDate: '2026-03-08', timezone, orgId: 'synthetic-org', userId: 'synthetic-employee',
      frozen: false, contextFingerprint: targetFingerprint, referenceId: 'synthetic-default-rule',
      provenance: {
        timezone, source: 'system_default', mode: 'default_only', referenceId: 'synthetic-default-rule',
        version: 1, policyVersion: 0, calculationGroupMembership: null,
      },
      window: { startAt: serverAt, endAt: '2026-03-08T22:00:00.000Z' },
      rule: { workStartTime: '09:00', workEndTime: '18:00' }, isWorkingDay: true,
    } },
  }))
  await page.route('**/api/attendance/effective-calendar*', route => route.fulfill({
    json: { ok: true, data: { mode: 'userId', from: '2026-03-01', to: '2026-03-31', timezone, items: [] } },
  }))
  await page.goto('/verification/attendance-makeup-request-harness.html')
  const card = page.locator('[data-attendance-leave-request-card]')
  await expect(page.locator('[data-attendance-overview-greeting]')).toContainText('2026-03-08')
  await page.locator('[data-selfservice-action="leave"]').click()
  await card.locator('[data-leave-card-preset="full_day"]').click()
  await test.step('navigate across the month boundary without closing the leave picker', async () => {
    const start = card.locator('[data-leave-card-start]')
    await card.locator('[data-ms-date-button]').first().press('Enter')
    await expect(card.locator('[data-date="2026-03-08"]')).toBeFocused()
    // Vue ignores bubbled keys stamped at the same instant the grid listener was attached.
    await page.clock.setFixedTime(new Date(Date.parse(serverAt) + 1))
    await page.keyboard.press('ArrowUp')
    await expect(card.locator('[data-date="2026-03-01"]')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(card.locator('[data-date="2026-02-28"]')).toBeFocused()
    await expect(start).toHaveValue('2026-03-08')
    await page.keyboard.press('Escape')
    await expect(start).toBeFocused()
    await expect(start).toHaveValue('2026-03-08')
  })
  const times = card.locator('.ms-date-time-picker .ms-time-picker input')
  const submit = card.locator('[data-leave-card-submit]')
  await card.locator('[data-leave-card-attachment]').fill(proof)
  await card.locator('[data-leave-card-reason]').fill('Synthetic D6')
  await times.first().fill('02:30')
  await times.nth(1).fill('04:30')
  await expect(card.locator('[data-request-timezone]')).toContainText('这个当地时间不存在')
  if (await submit.isEnabled()) await submit.click()
  await expect(card).toBeVisible()
  await expect(times.first()).toHaveValue('02:30')
  expect(posts).toEqual([])
  await card.screenshot({ path: testInfo.outputPath(testInfo.project.name + '-d6-gap.png') })
  await test.step('correct', async () => {
    await times.first().fill('03:30')
    await times.first().press('Tab')
    await expect(times.first()).toHaveValue('03:30')
    await expect(card.locator('[data-request-timezone]')).not.toContainText('这个当地时间不存在')
    await expect(card.locator('[data-leave-card-duration-value] strong')).toHaveText('1')
    await expect(submit).toBeEnabled()
    expect(posts).toEqual([])
  })
  await test.step('submit', async () => {
    const [created, refreshed] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/attendance/requests'),
      page.waitForResponse(r => posts.length === 1 && r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/attendance/requests'),
      submit.click(),
    ])
    expect(created.status()).toBe(200)
    expect(refreshed.status()).toBe(200)
    await expect(card).toHaveCount(0)
  })
  expect(posts).toEqual([{
    workDate: '2026-03-08', requestType: 'leave', requestedInAt: '2026-03-08T07:30:00.000Z',
    requestedOutAt: '2026-03-08T08:30:00.000Z', minutes: 60, leaveTypeId: 'annual',
    attachmentUrl: proof, reason: 'Synthetic D6', orgId: 'synthetic-org', expectedTimezoneContextFingerprint: targetFingerprint,
  }])
  expect(unexpected).toEqual([])
})
