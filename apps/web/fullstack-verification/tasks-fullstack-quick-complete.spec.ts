import { test, expect } from '@playwright/test'
import { account, apiAs, localOrigin, login, tokenKey } from './support'
import { dueDate } from './walk'

type Detail = {
  status: string
  version: number
  completionMode: 'all' | 'any'
  assignees: { userId: string, completedAt: string | null }[]
}

test.use({ storageState: async ({ browserName, baseURL }, use) => {
  const value = await login(`signin_${browserName}`)
  await use({ cookies: [], origins: [{ origin: localOrigin(baseURL), localStorage: [{ name: tokenKey, value }] }] })
} })

test('personal completion, concurrent mode change and revoked assignment', async ({ page, browserName }) => {
  const viewer = account(`signin_${browserName}`).id
  const peer = account('member_a').id
  const assign = (title: string, assignees = [viewer, peer], days: 30 | -30 = 30) =>
    apiAs<{ id: string, version: number }>('member_b', 'POST', '/api/tasks', {
      title, assignees, completionMode: 'all', dueDate: dueDate(days), timeZone: 'Asia/Shanghai',
    })
  // A distinct due date keeps the peer edit from legitimately reordering these rows.
  const control = await assign('核对资料', [viewer], -30)
  const shared = await assign('本月报告Xy')
  const changed = await assign('上月报告Xy')
  const revoked = await assign('季度报告Xy')
  const taskPath = (id: string) => '/api/tasks/' + id
  const read = (id: string) => apiAs<Detail>('member_b', 'GET', taskPath(id))
  const peerPending = async () => {
    const { items } = await apiAs<{ items: { id: string }[] }>('member_a', 'GET', '/api/tasks/pending?limit=100&offset=0')
    for (const target of [shared, changed, revoked]) {
      expect(items.filter(item => item.id === target.id)).toHaveLength(1)
    }
  }
  await peerPending()
  await page.goto('/todo')
  const list = page.getByTestId('todo-center')
  const links = list.getByTestId('todo-center-item')
  const search = list.getByTestId('todo-search')
  const source = list.getByTestId('todo-filter-task')
  const sort = list.getByTestId('todo-sort')
  const count = page.getByTestId('nav-work-center-count')
  const notice = page.getByTestId('todo-quick-notice')
  // The control task stays in the header total while the full-width search hides it.
  const phrase = '  报告ｘＹ  '
  const row = (id: string) => list.locator('li').filter({ has: page.locator(`a[href="/tasks/${id}"]`) })
  await expect(links).toHaveCount(4)
  await expect(count).toHaveText('4')
  await source.click()
  await sort.selectOption('due')
  await search.fill(phrase)
  await expect(links).toHaveCount(3)
  await expect(row(control.id)).toHaveCount(0)

  const writes: string[] = []
  const details: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && /^\/api\/tasks\/[^/]+\/complete$/.test(path)) writes.push(path)
    if (request.method() === 'GET' && [shared, changed, revoked].some(t => path === taskPath(t.id))) details.push(path)
  })

  async function click(target: typeof shared, status: number, mutate?: () => Promise<unknown>) {
    const path = taskPath(target.id) + '/complete'
    if (mutate) {
      // Gate the real write until a different principal changes the same real database row.
      // No response or request content is fabricated.
      await page.route(url => url.pathname === path, async route => {
        await mutate()
        await route.continue()
      }, { times: 1 })
    }
    const button = row(target.id).getByTestId('todo-quick-complete')
    await expect(button).toBeEnabled()
    const [reply] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST'),
      button.click(),
    ])
    expect(reply.request().postDataJSON()).toEqual({ pending: { version: target.version, completionMode: 'all' } })
    expect(reply.status()).toBe(status)
    expect(details.filter(p => p === taskPath(target.id))).toHaveLength(1)
    await expect(notice).toBeVisible()
    if (status === 200) {
      expect(await reply.json()).toEqual({ done: false, version: target.version })
      await expect(notice).toContainText(/已完成|completed/i)
    } else {
      expect(await reply.json()).toEqual({ error: { code: status === 409 ? 'PENDING_CHANGED' : 'NOT_FOUND' } })
      await expect(notice).not.toContainText(/已完成|completed/i)
      await expect(notice).toHaveText(/\S/)
    }
    await expect(page).toHaveURL(/\/todo$/)
  }

  async function verifyList(total: number) {
    await expect(links).toHaveCount(total - 1)
    await expect(count).toHaveText(String(total), { timeout: 10_000 })
    await expect(search).toHaveValue(phrase)
    await expect(source).toHaveAttribute('aria-pressed', 'true')
    await expect(sort).toHaveValue('due')
    await expect(page.getByTestId('todo-center-load-failed')).toHaveCount(0)
    await expect(page.getByTestId('todo-center-group-unavailable')).toHaveCount(0)
  }

  await test.step('complete just one assignment and retain the other pending row', async () => {
    await click(shared, 200)
    await expect(row(shared.id)).toHaveCount(0)
    await verifyList(3)
    const detail = await read(shared.id)
    expect(detail.status).toBe('open')
    expect(detail.completionMode).toBe('all')
    expect(detail.assignees).toHaveLength(2)
    expect(detail.assignees.find(a => a.userId === viewer)?.completedAt).toMatch(/^\d{4}-/)
    expect(detail.assignees).toContainEqual({ userId: peer, completedAt: null })
    await peerPending()
  })

  await test.step('changing the mode without bumping version rejects the stale write', async () => {
    await click(changed, 409, () => apiAs('member_b', 'PATCH', taskPath(changed.id) + '/completion-mode', { completionMode: 'any' }))
    await verifyList(3)
    await expect(row(changed.id)).toHaveCount(1)
    const detail = await read(changed.id)
    expect(detail.status).toBe('open')
    expect(detail.version).toBe(changed.version)
    expect(detail.completionMode).toBe('any')
    expect(detail.assignees).toHaveLength(2)
    for (const userId of [viewer, peer]) expect(detail.assignees).toContainEqual({ userId, completedAt: null })
  })

  await test.step('removing an assignee before write does not complete the other assignment', async () => {
    await click(revoked, 404, () => apiAs('member_b', 'DELETE', taskPath(revoked.id) + '/assignees/' + viewer))
    await expect(row(revoked.id)).toHaveCount(0)
    await verifyList(2)
    const detail = await read(revoked.id)
    expect(detail.status).toBe('open')
    expect(detail.assignees).toEqual([{ userId: peer, completedAt: null }])
    await peerPending()
  })
  await list.getByTestId('todo-search-clear').click()
  await expect(links).toHaveCount(2)
  await expect(row(control.id)).toHaveCount(1)
  await expect(row(changed.id)).toHaveCount(1)
  expect(writes).toEqual([shared, changed, revoked].map(t => taskPath(t.id) + '/complete'))

  await test.step('any mode requires a separate confirmation and supports cancel', async () => {
    const target = row(changed.id)
    const primary = target.getByTestId('todo-quick-complete')
    const confirm = target.getByTestId('todo-quick-confirm')
    await primary.click()
    await expect(primary).toHaveCount(0)
    await expect(confirm).toBeVisible()
    await target.getByTestId('todo-quick-cancel').click()
    await expect(primary).toBeEnabled()
    expect(writes).toHaveLength(3)
    // Complete a real background read between press and release. A loading banner
    // that moves the row can swallow this click after the first confirmation is cancelled.
    const items = /\/api\/todo\/items(?:\?|$)/
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    await page.route(items, async route => {
      await gate
      await route.continue()
    }, { times: 1 })
    try {
      await Promise.all([
        page.waitForRequest(items, { timeout: 10_000 }),
        apiAs('member_b', 'PATCH', taskPath(control.id) + '/completion-mode', { completionMode: 'any' }),
      ])
      await expect(source.locator('span')).toHaveText('—')
      await page.screenshot({ path: test.info().outputPath('tasks-fullstack-todo-refresh.png'), fullPage: true })
      const before = await primary.boundingBox()
      await primary.hover()
      await page.mouse.down()
      const refreshed = page.waitForResponse(items)
      resume()
      expect((await refreshed).status()).toBe(200)
      await expect(source.locator('span')).toHaveText('2')
      expect(await primary.boundingBox()).toEqual(before)
      await page.mouse.up()
    } finally {
      resume()
    }
    await expect(confirm).toBeVisible()
    expect(details.filter(p => p === taskPath(changed.id))).toHaveLength(3)
    expect(writes).toHaveLength(3)
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === taskPath(changed.id) + '/complete' && r.request().method() === 'POST'),
      confirm.click(),
    ])
    expect(response.status()).toBe(200)
    expect(response.request().postDataJSON()).toEqual({ pending: { version: changed.version, completionMode: 'any' } })
    expect(await response.json()).toEqual({ done: true, version: changed.version + 1 })
    await expect(target).toHaveCount(0)
    await expect(links).toHaveCount(1)
    await expect(row(control.id)).toHaveCount(1)
    await expect(count).toHaveText('1')
    expect(writes).toHaveLength(4)
    const finished = await read(changed.id)
    expect(finished.status).toBe('done')
    expect(finished.assignees).toHaveLength(2)
    expect(finished.assignees.every(a => a.completedAt !== null)).toBe(true)
  })
})

test('pending deadline filters keep local days, intersect search and survive a detail round trip', async ({ page, browserName }, info) => {
  // Keep the viewer away from midnight, but let time advance between Vue's
  // capture handler and the router click. A frozen event clock forces a reload.
  const now = Date.now()
  const localTime = (now + 8 * 3_600_000) % 86_400_000
  if (localTime >= 86_400_000 - 120_000) await page.clock.install({ time: now - 120_000 })
  const local = await page.evaluate(() => {
    const date = new Date()
    return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate(), weekday: date.getDay(), offset: date.getTimezoneOffset() }
  })
  expect(local.offset).toBe(-480)
  const dateAt = (n: number) => new Date(Date.UTC(local.year, local.month, local.day + n)).toISOString().slice(0, 10)
  const monday = 1 - (local.weekday || 7)
  const prefix = '日程验收'
  const viewer = account(`signin_${browserName}`).id
  const assign = async (label: string, day?: number, dueTime?: string) => {
    const { id } = await apiAs<{ id: string }>('member_b', 'POST', '/api/tasks', {
      title: prefix + ' ' + label, assignees: [viewer], completionMode: 'all',
      ...(day === undefined ? {} : { dueDate: dateAt(day), timeZone: 'UTC', dueTime: dueTime ?? null }),
    })
    return '/tasks/' + id
  }

  // All-day UTC ends tomorrow in Shanghai. Yesterday at 16:00 UTC is already due at local midnight.
  const today = await assign('复核资料', 0)
  const midnight = await assign('交接', -1, '16:00')
  const tomorrow = await assign('复核明细', 1)
  const lastSun = await assign('上周日', monday - 1)
  const mon = await assign('周一', monday)
  const sun = await assign('周日', monday + 6)
  const nextMon = await assign('下周一', monday + 7)
  const undated = await assign('待定')
  const all = [today, midnight, tomorrow, lastSun, mon, sun, nextMon, undated]
  const todayRows = [today, midnight, ...(monday === 0 ? [mon] : []), ...(monday === -6 ? [sun] : [])]

  await page.goto('/todo')
  const list = page.getByTestId('todo-center')
  const filter = list.getByTestId('todo-due-filter')
  const source = list.getByTestId('todo-filter-task')
  const search = list.getByTestId('todo-search')
  const sort = list.getByTestId('todo-sort')
  const links = list.getByTestId('todo-center-item')
  async function check(rows: string[]) {
    await expect(source.locator('span')).toHaveText(String(rows.length))
    await expect.poll(() => links.evaluateAll(nodes => nodes.map(n => n.getAttribute('href')).sort())).toEqual([...rows].sort())
  }

  await expect(filter).toHaveValue('all')
  await expect(filter.locator('option[value="date"]')).toHaveCount(1)
  await source.click()
  await sort.selectOption('due')
  await search.fill(prefix)
  await check(all)
  await filter.selectOption('date')
  const chosen = list.getByTestId('todo-due-date')
  await chosen.fill(dateAt(0).replace(/-/g, ''))
  await expect(chosen).toHaveValue(dateAt(0))
  await check(todayRows)
  await chosen.fill('2027-02-29')
  await chosen.press('Enter')
  await expect(chosen).toHaveAttribute('aria-invalid', 'true')
  await expect(links).toHaveCount(0)
  await chosen.press('Escape')
  await expect(chosen).toHaveValue(dateAt(0))
  await check(todayRows)
  const desktop = page.viewportSize()!
  await page.setViewportSize({ width: 375, height: 740 })
  await chosen.click()
  const popup = page.locator('[data-ms-date-popup]')
  await expect(popup).toBeInViewport({ ratio: 1 })
  await expect(chosen).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('tasks-fullstack-todo-due-calendar.png') })
  await popup.locator(`[data-date="${dateAt(0)}"]`).click()
  await expect(chosen).toBeFocused()
  await page.setViewportSize(desktop)
  await chosen.clear()
  await expect(filter).toHaveValue('all')
  await check(all)
  await filter.selectOption('tomorrow')
  await check([tomorrow, ...(monday === -5 ? [sun] : []), ...(monday === -6 ? [nextMon] : [])])
  await filter.selectOption('week')
  await check([today, midnight, mon, sun, ...(monday === -6 ? [] : [tomorrow])])
  await filter.selectOption('overdue')
  await check([lastSun, midnight, ...(monday < 0 ? [mon] : [])])
  await filter.selectOption('today')
  await check(todayRows)
  await page.screenshot({ path: info.outputPath('tasks-fullstack-todo-due.png'), fullPage: true })
  const narrowed = prefix + ' 复核'
  await search.fill(narrowed)
  await check([today])
  await links.click()
  await expect(page.getByTestId('tasks-detail-title')).toHaveText(narrowed + '资料')
  const back = page.getByTestId('tasks-detail-back-link')
  await expect(back).toHaveAttribute('href', '/todo')
  await back.click()
  await expect(page).toHaveURL(/\/todo$/)
  await expect(source).toHaveAttribute('aria-pressed', 'true')
  await expect(sort).toHaveValue('due')
  await expect(filter).toHaveValue('today')
  await expect(search).toHaveValue(narrowed)
  await check([today])
  await filter.selectOption('all')
  await expect(search).toHaveValue(narrowed)
  await check([today, tomorrow])
  await search.fill(prefix)
  await check(all)
  await list.getByTestId('todo-search-clear').click()
  await expect(search).toHaveValue('')
  await expect(filter).toHaveValue('all')
  await expect(list.locator(`a[href="${undated}"]`)).toHaveCount(1)
})
