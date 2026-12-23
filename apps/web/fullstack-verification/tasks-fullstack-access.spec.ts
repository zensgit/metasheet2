import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { account, localOrigin, login, request, tokenKey } from './support'

type Row = { id: string, source: string, title: string, href: string }
type Inbox = { items: Row[], sources: Record<string, string> }
type Admission = { namespace: string, hasRole: boolean, enabled: boolean, effective: boolean }

test('losing task access on the second page removes earlier rows but preserves approvals', async ({ browser, baseURL }) => {
  const origin = localOrigin(baseURL)
  const viewer = account('paging')
  const org = viewer.id.slice(0, -'_paging'.length)
  if (!/^tf_[a-f0-9]{12}$/.test(org) || viewer.id !== org + '_paging' ||
      viewer.email !== viewer.id + '@tasks-fullstack.test' || account('admin').id !== org + '_admin' ||
      account('admin').email !== org + '_admin@tasks-fullstack.test') throw new Error('Expected disposable accounts')
  const admin = await login('admin')
  const user = '/api/admin/users/' + encodeURIComponent(viewer.id)
  const roleId = 'b5_' + randomUUID().replace(/-/g, '')
  const changeAccess = async (enabled: boolean) => {
    const result = await request<{ namespaceAdmissions: Admission[] }>('PATCH',
      user + '/namespaces/tasks/admission', { enabled }, admin)
    const tasks = result.namespaceAdmissions.find(row => row.namespace === 'tasks')
    expect(tasks?.hasRole).toBe(true)
    expect(tasks?.enabled).toBe(enabled)
    expect(tasks?.effective).toBe(enabled)
  }
  const role = await request<{ id: string }>('POST', '/api/roles', {
    id: roleId, name: roleId, permissions: ['approvals:read', 'tasks:read', 'tasks:write'],
  }, admin)
  expect(role.id === roleId).toBe(true)
  const setRole = async (held: boolean) => {
    const url = user + '/roles/' + (held ? 'assign' : 'unassign')
    const result = await request<{ roleHeld: boolean }>('POST', url, { roleId }, admin)
    expect(result.roleHeld).toBe(held)
  }

  // Serial projects share the paging account's fixtures and restore access after each walk.
  try {
    await setRole(true)
    await changeAccess(true)
    const value = await login('paging')
    const pending = await request<{ total: number }>('GET', '/api/tasks/pending?limit=1&offset=0', undefined, value)
    expect([0, 101]).toContain(pending.total)
    if (pending.total === 0) {
      for (let index = 1; index <= 101; index++) {
        await request('POST', '/api/tasks', {
          title: 'B5 核对 ' + String(index).padStart(3, '0'), assignees: [viewer.id], completionMode: 'any',
        }, value)
      }
    }
    const approvals = await request<Inbox>('GET', '/api/todo/items?sources=approval', undefined, value)
    expect(approvals.sources.approval).toBe('ok')
    if (approvals.items.length === 0) {
      const template = await request<{ id: string }>('POST', '/api/approval-templates', {
        key: roleId, name: '资料复核',
        formSchema: { fields: [{ id: 'reason', type: 'text', label: '事由', required: true }] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', config: {} },
            { key: 'review', type: 'approval', config: {
              assigneeType: 'user', assigneeIds: [viewer.id], approvalMode: 'single',
            } },
            { key: 'end', type: 'end', config: {} },
          ],
          edges: [
            { key: 'begin', source: 'start', target: 'review' },
            { key: 'finish', source: 'review', target: 'end' },
          ],
        },
      }, admin)
      await request('POST', '/api/approval-templates/' + encodeURIComponent(template.id) + '/publish',
        { policy: { allowRevoke: true }, orgId: org }, admin)
      await request('POST', '/api/approvals', { templateId: template.id, formData: { reason: '待复核' } }, admin)
    }

    const context = await browser.newContext({
      baseURL: origin, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: tokenKey, value }] }] },
    })
    let release!: () => void
    const permissionChanged = new Promise<void>(resolve => { release = resolve })
    try {
      const page = await context.newPage()
      const list = page.getByTestId('todo-center')
      const tasks = list.locator('a[data-testid="todo-center-item"][href^="/tasks/"]')
      const filter = list.getByTestId('todo-filter-task')
      const search = list.getByTestId('todo-search')
      // The server repeats the last row (offset 99). Delay the request, never fabricate its response.
      const more = (url: URL) => url.pathname === '/api/tasks/pending' &&
        url.searchParams.get('limit') === '100' && url.searchParams.get('offset') === '99'
      let inboxReads = 0
      let taskWrites = 0
      page.on('request', req => {
        const path = new URL(req.url()).pathname
        if (path === '/api/todo/items') inboxReads++
        if (path.startsWith('/api/tasks/') && req.method() === 'POST') taskWrites++
      })
      await page.route(more, async route => {
        await permissionChanged
        await route.continue()
      })
      const [first, continuation] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/todo/items' && r.status() === 200),
        page.waitForRequest(r => more(new URL(r.url()))),
        page.goto('/todo', { waitUntil: 'domcontentloaded' }),
      ])
      const inbox: Inbox = await first.json()
      expect(inbox.sources.task).toBe('ok')
      expect(inbox.sources.approval).toBe('ok')
      const batch = inbox.items.filter(row => row.source === 'task')
      const healthy = inbox.items.filter(row => row.source === 'approval')
      expect(batch.length).toBe(100)
      expect(healthy.length).toBe(1)
      await filter.click()
      await expect(filter).toHaveAttribute('aria-pressed', 'true')
      await expect(tasks).toHaveCount(100)

      // Preserve this page instance through readmission so a stale confirmation cannot hide behind a remount.
      const firstRow = list.locator('li').filter({ has: page.locator(`a[href="${batch[0]!.href}"]`) })
      const primary = firstRow.getByTestId('todo-quick-complete')
      const confirm = firstRow.getByTestId('todo-quick-confirm')
      await primary.click()
      await expect(confirm).toBeVisible()
      await changeAccess(false)
      release()
      expect((await continuation.response())?.status()).toBe(403)
      await expect(filter).toHaveCount(0)
      await expect(tasks).toHaveCount(0)
      await expect(list.getByTestId('todo-center-group-task')).toHaveCount(0)
      await expect(list.getByTestId('todo-center-load-failed')).toHaveCount(0)
      await expect(list.getByTestId('todo-more-failed')).toHaveCount(0)
      await expect(list.getByTestId('todo-filter-approval')).toBeVisible()
      const link = list.getByTestId('todo-center-item')
      await expect(link).toHaveCount(1)
      expect(await link.getAttribute('href') === healthy[0]!.href).toBe(true)
      await search.fill(batch[0]!.title)
      await expect(list.getByTestId('todo-no-match')).toBeVisible()
      await expect(tasks).toHaveCount(0)

      expect(inboxReads).toBe(1)
      await search.fill('')
      await changeAccess(true)
      await page.unroute(more)
      const [restored] = await Promise.all([
        page.waitForResponse(r => more(new URL(r.url()))),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ])
      expect(restored.status()).toBe(200)
      const tail: { items: Row[], total: number } = await restored.json()
      expect(tail.total).toBe(101)
      expect(tail.items.length).toBe(2)
      expect(tail.items[0]!.id === batch[99]!.id).toBe(true)
      expect(batch.some(row => row.id === tail.items[1]!.id)).toBe(false)
      await filter.click()
      await expect(filter.locator('span')).toHaveText('101')
      for (const target of [batch[0]!, tail.items[1]!]) {
        await search.fill(target.title)
        await expect(tasks).toHaveCount(1)
        expect(await tasks.getAttribute('href') === target.href).toBe(true)
        await expect(filter.locator('span')).toHaveText('1')
        if (target.id === batch[0]!.id) {
          await expect(primary).toBeEnabled()
          await expect(confirm).toHaveCount(0)
        }
      }
      expect(taskWrites).toBe(0)
    } finally {
      release()
      await context.close()
    }
  } finally {
    try { await changeAccess(false) } finally { await setRole(false) }
  }
})
