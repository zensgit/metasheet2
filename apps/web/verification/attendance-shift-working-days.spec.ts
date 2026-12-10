import { expect, test, type Page } from '@playwright/test'

const form = '#attendance-admin-shifts'
const input = '#attendance-shift-working-days'
const harness = '/verification/attendance-admin-calendar-policy-move-harness.html?section=attendance-admin-shifts'

// Keep writes in the test: GET and the reopened editor must reflect the submitted array,
// not a hard-coded "expected" response. No application database is required or contacted.
async function openShiftForm(page: Page) {
  const rows: Array<{ id: string; name: string; workingDays: number[] }> = []
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/plugins') {
      return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active', contributes: { views: [] } }] })
    }
    if (path === '/api/attendance/shifts') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as { name: string; workingDays: number[] }
        const shift = { ...body, id: 'created-shift' }
        rows.push(shift)
        return route.fulfill({ status: 201, json: { ok: true, data: { shift } } })
      }
      return route.fulfill({ json: { ok: true, data: { items: rows, total: rows.length } } })
    }
    return route.fulfill({ json: { ok: true, data: { items: [], summary: null, total: 0 } } })
  })
  await page.goto(harness)
  await expect(page.locator(form)).toBeVisible()
  return rows
}

for (const { label, value, days } of [
  { label: 'weekday list with trailing comma', value: '1,2,3,4,5,', days: [1, 2, 3, 4, 5] },
  { label: 'blank list', value: '   ', days: [] },
  { label: 'full-width weekend list', value: '0，6', days: [0, 6] },
  { label: 'ASCII weekend list', value: '0,6', days: [0, 6] },
]) {
  test(`shift working days: ${label} round-trips through create and reopen`, async ({ page }) => {
    const rows = await openShiftForm(page)
    const section = page.locator(form)
    await section.locator('#attendance-shift-name').fill('Working days test')
    await section.locator(input).fill(value, { force: true })
    if (!days.length) await expect(section.getByText('未选择工作日，此设置不安排常规出勤。')).toBeVisible()
    await section.getByRole('button', { name: '创建班次' }).click()
    const row = section.getByRole('row').filter({ hasText: 'Working days test' })
    await expect(row).toBeVisible()
    expect(rows.map(item => item.workingDays)).toEqual([days])

    await page.reload()
    await row.getByRole('button', { name: '编辑' }).click()
    await expect(section.locator(input)).toHaveValue(days.join(','))
    const pressed = section.locator('[data-attendance-weekday][aria-pressed="true"]')
    expect((await pressed.evaluateAll(nodes => nodes.map(n => Number(n.getAttribute('data-attendance-weekday'))))).sort()).toEqual(days)
  })
}

test('shift working days: reject invalid and partially invalid lists without saving', async ({ page }) => {
  const rows = await openShiftForm(page)
  const section = page.locator(form)
  for (const value of ['7', '1,not-a-day,6', '2.5', '0x0']) {
    await section.locator(input).fill(value, { force: true })
    await expect(section.getByRole('alert')).toContainText('工作日请输入 0 至 6')
    await section.getByRole('button', { name: '创建班次' }).click()
    await expect(page.locator('.attendance__status-block--admin .attendance__status--error')).toContainText('工作日请输入 0 至 6')
    expect(rows).toEqual([])
  }
})

test('shift working days: select a weekend using the visible day buttons', async ({ page }) => {
  const rows = await openShiftForm(page)
  const section = page.locator(form)
  const chips = section.locator('[data-attendance-weekday-field]')
  for (const day of [1, 2, 3, 4, 5]) {
    await chips.locator(`[data-attendance-weekday="${day}"]`).click()
  }
  await expect(chips).toContainText('未选择工作日，此设置不安排常规出勤。')
  for (const day of [6, 0]) await chips.locator(`[data-attendance-weekday="${day}"]`).click()
  await expect(section.locator(input)).toHaveValue('0,6')
  await section.getByRole('button', { name: '创建班次' }).click()
  await expect(section.locator('tbody tr')).toHaveCount(1)
  expect(rows.map(item => item.workingDays)).toEqual([[0, 6]])
})
