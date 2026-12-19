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
