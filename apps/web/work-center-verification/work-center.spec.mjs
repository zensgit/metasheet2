import { expect } from '@playwright/test'
import { test } from './fixture.mjs'

const menu = (page) => page.locator('[data-shell-nav-menu-trigger="work-center"]')

for (const width of [1360, 390]) {
  test(`keeps personal reminders separate at width ${width}`, async ({ page, openWork }, testInfo) => {
    await page.setViewportSize({ width, height: 800 })
    await openWork()
    await expect(page.getByTestId('todo-center-item')).toHaveCount(8)
    await expect(page.getByTestId('todo-center-item-view-only')).toHaveCount(1)
    await expect(page.getByTestId('nav-work-center')).toHaveAttribute('href', '/todo')
    await menu(page).click()
    for (const [key, href, count] of [
      ['todo-center', '/todo', 8],
      ['approvals', '/approvals', 3],
      ['tasks', '/tasks', 5],
    ]) {
      const link = page.getByTestId('nav-' + key)
      await expect(link).toHaveAttribute('href', href)
      await expect(link).toBeVisible()
      await expect(link).toBeInViewport({ ratio: 0.99 })
      await expect(link.locator('.work-center-nav__count')).toHaveText(String(count))
    }
    await expect(page.getByTestId('nav-work-center-reminder')).toBeVisible()
    await expect(page.getByTestId('nav-work-center-reminder')).toHaveText(/仅逾期\s*1/)
    await expect(page.getByTestId('nav-work-center-count')).toBeVisible()
    await expect(page.getByTestId('nav-work-center-count')).toHaveText('8')
    await page.screenshot({ path: testInfo.outputPath('menu.png'), animations: 'disabled' })
    await page.getByTestId('nav-tasks').click()
    await expect(page).toHaveURL(/\/tasks$/)
    await page.getByTestId('nav-work-center').click()
    await expect(page).toHaveURL(/\/todo$/)
  })
}

test('refreshes the list after returning from an approval', async ({ page, openWork }) => {
  const state = await openWork()
  const href = '/approvals/apv_mock_1'
  const first = page.locator(`main a[href="${href}"]`)
  await first.click()
  await expect(page).toHaveURL(/\/approvals\/apv_mock_1$/)
  await expect(page.locator('.approval-detail__header')).toContainText('出差申请')
  const back = page.locator('.approval-detail__header .ms-page-header__back')
  await expect(back).toContainText('待办')
  state.items = state.items.filter(item => item.href !== href)
  const before = state.reads
  await back.click()
  await expect(page).toHaveURL(/\/todo$/)
  await expect(page.getByTestId('todo-center-item')).toHaveCount(7)
  await expect(first).toHaveCount(0)
  expect(state.reads).toBeGreaterThan(before)
})

test('sorts across 105 tasks and restores the second page on return', async ({ page, openWork }) => {
  await page.setViewportSize({ width: 390, height: 400 })
  const state = await openWork({ total: 105 })
  const rows = page.locator('main a[href^="/tasks/"]')
  const next = page.getByTestId('todo-next')
  const filter = page.getByTestId('todo-filter-task')
  const sort = page.getByTestId('todo-sort')
  await expect(filter).toContainText('105')
  expect(state.offsets).toEqual([100])
  await filter.click()
  await expect(rows).toHaveCount(100)
  await expect(rows.first()).toContainText('2031-05-06')
  await sort.selectOption('due')
  await expect(rows.first()).toHaveAttribute('href', '/tasks/tsk_mock_105')
  const ids = () => rows.evaluateAll(links => links.map(link => link.getAttribute('href')))
  const firstPage = await ids()
  await next.click()
  await expect(rows).toHaveCount(5)
  const secondPage = await ids()
  const all = Array.from({ length: 105 }, (_, index) => '/tasks/tsk_mock_' + (index + 1))
  expect([...firstPage, ...secondPage].sort()).toEqual(all.sort())
  const before = state.reads
  await page.locator('main a[href="/tasks/tsk_mock_104"]').click()
  await expect(page).toHaveURL(/\/tasks\/tsk_mock_104$/)
  await expect(page.getByTestId('tasks-detail-title')).toHaveText('例行工作 104')
  await page.getByTestId('tasks-detail-back-link').click()
  await expect(page).toHaveURL(/\/todo$/)
  await expect(next).toBeDisabled()
  await expect(filter).toHaveAttribute('aria-pressed', 'true')
  await expect(sort).toHaveValue('due')
  await expect.poll(ids).toEqual(secondPage)
  expect(state.reads).toBeGreaterThan(before)
})

test('searches all loaded titles on a narrow screen and restores the query after a detail visit', async ({ page, openWork }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 800 })
  const state = await openWork({ total: 105 })
  const field = page.getByTestId('todo-search')
  const items = page.getByTestId('todo-center-item')
  const stored = text => page.evaluate(term => [localStorage, sessionStorage]
    .some(storage => JSON.stringify(storage).includes(term)), text)
  await expect(page.getByTestId('todo-filter-all')).toContainText('108')
  const before = state.reads
  await field.fill('工作 １０５')
  await expect(items).toHaveCount(1)
  await expect(items).toHaveAttribute('href', '/tasks/tsk_mock_105')
  await expect(page.getByTestId('nav-work-center-count')).toHaveAttribute('aria-label', '108 条待办')
  await expect(page.getByTestId('todo-search-clear')).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect(await page.locator('.app-main').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('search.png'), animations: 'disabled' })
  await field.fill('差申')
  await expect(items).toHaveCount(1)
  expect(state.reads).toBe(before)
  expect(state.offsets).toEqual([100])
  await items.click()
  await expect(page).toHaveURL(/\/approvals\/apv_mock_1$/)
  await expect(page.locator('.approval-detail__header')).toContainText('出差申请')
  expect(await stored('差申')).toBe(false)
  await page.locator('.approval-detail__header .ms-page-header__back').click()
  await expect(page).toHaveURL(/\/todo$/)
  await expect(field).toHaveValue('差申')
  expect(await stored('差申')).toBe(false)
  await expect(items).toHaveCount(1)
  await field.fill('无此标题')
  await expect(page.getByTestId('todo-no-match')).toBeVisible()
  await expect(page).toHaveURL(/\/todo$/)
  expect(await stored('无此标题')).toBe(false)
  await page.getByTestId('todo-search-clear').click()
  await expect(field).toHaveValue('')
  await expect(items).toHaveCount(100)
})

test('reports a missing task source without presenting a partial total', async ({ page, openWork }) => {
  await openWork({ partial: true })
  await expect(page.getByTestId('todo-center-group-unavailable')).toBeVisible()
  await expect(page.getByTestId('todo-center-item')).toHaveCount(3)
  await menu(page).click()
  await expect(page.getByTestId('nav-work-center-partial')).toBeVisible()
  await expect(page.getByTestId('nav-work-center-count')).toHaveCount(0)
  await expect(page.getByTestId('nav-approvals').locator('.work-center-nav__count')).toHaveText('3')
  await expect(page.getByTestId('nav-tasks').locator('.work-center-nav__count')).toHaveCount(0)
})

test('a task-only badge 401 preserves the active editor until recovery', async ({ page, openWork }) => {
  const state = await openWork({ taskOnly: true, holdCount: true })
  const draft = page.getByTestId('tasks-create-title')
  const label = '未提交的合成任务'
  try {
    await draft.fill(label)
    await expect.poll(() => state.waiting).toBe(true)
    const signedIn = () => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))
    expect(await signedIn()).toBe(true)
    state.resume()
    const mark = page.locator('.work-center-nav__mark')
    await expect(mark).toBeVisible()
    await expect(page.getByTestId('nav-work-center-count')).toHaveCount(0)
    await expect(page).toHaveURL(/\/tasks$/)
    await expect(draft).toHaveValue(label)
    expect(await signedIn()).toBe(true)
    await menu(page).click()
    await expect(page.getByTestId('nav-work-center-count')).toHaveText('5')
    await expect(page.getByTestId('nav-approvals')).toHaveCount(0)
    await expect(draft).toHaveValue(label)
  } finally {
    state.resume()
  }
})
