import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { expect, test } from '@playwright/test'
import { account, localOrigin, login, request, tokenKey } from './support'

type Count = { count: number, sources: { approval?: string } }
type History = { items: { action: string, actor_id: string, comment: string | null }[], total: number }

// Keep the administrator out of the page, trace and browser storage for this walk.
function client(token: string) {
  return <T>(path: string, body?: object) => request<T>(body ? 'POST' : 'GET', path, body, token)
}

test('personal approvals preserve details, cancel without writing and confirm each decision once', async ({ browser, browserName, baseURL }) => {
  const origin = localOrigin(baseURL)
  const name = `decision_${browserName}` as const
  const viewer = account(name)
  const org = viewer.id.slice(0, -name.length - 1)
  if (!/^tf_[a-f0-9]{12}$/.test(org) || viewer.id !== org + '_' + name ||
      viewer.email !== viewer.id + '@tasks-fullstack.test' || account('admin').id !== org + '_admin' ||
      account('admin').email !== org + '_admin@tasks-fullstack.test') throw new Error('Expected disposable accounts')
  const admin = client(await login('admin'))
  const key = 'b4_' + randomUUID().replace(/-/g, '')
  const roles = '/api/admin/users/' + encodeURIComponent(viewer.id) + '/roles/'
  const role = await admin<{ id: string }>('/api/roles', {
    id: key, name: key, permissions: ['approvals:read', 'approvals:act'],
  })
  expect(role.id === key).toBe(true)
  expect((await admin<{ roleHeld: boolean }>(roles + 'assign', { roleId: key })).roleHeld).toBe(true)
  try {
    const value = await login(name)
    const counts = () => client(value)<Count>('/api/todo/count?sources=approval')
    const before = await counts()
    expect(before.sources.approval).toBe('ok')
    const template = await admin<{ id: string }>('/api/approval-templates', {
      key, name: '材料复核',
      formSchema: { fields: [{ id: 'reason', type: 'text', label: '事由', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'review', type: 'approval', config: {
            assigneeType: 'user', assigneeIds: [viewer.id], approvalMode: 'single',
            nodeOperationPolicy: { commentRequired: 'reject_only' },
          } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [
          { key: 'begin', source: 'start', target: 'review' },
          { key: 'finish', source: 'review', target: 'end' },
        ],
      },
    })
    expect(Boolean(template.id)).toBe(true)
    await admin('/api/approval-templates/' + encodeURIComponent(template.id) + '/publish', { policy: { allowRevoke: true }, orgId: org })
    const create = async (reason: string) => {
      const instance = await admin<{ id: string }>('/api/approvals', { templateId: template.id, formData: { reason } })
      expect(Boolean(instance.id)).toBe(true)
      return '/approvals/' + encodeURIComponent(instance.id)
    }
    const approve = await create('归档复核')
    const reject = await create('补充材料')
    expect(approve !== reject).toBe(true)
    expect((await counts()).count).toBe(before.count + 2)
    const context = await browser.newContext({
      baseURL: origin, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: tokenKey, value }] }] },
    })
    try {
      await context.addInitScript(() => Object.defineProperty(globalThis, '__APPROVAL_MOCK__', { value: false }))
      const page = await context.newPage()
      const reads: string[] = []
      const writes: string[] = []
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (!path.startsWith('/api/approvals/')) return
        if (request.method() === 'GET' && path.endsWith('/inbox-decision')) reads.push(path)
        if (request.method() !== 'GET' && request.method() !== 'OPTIONS') writes.push(path)
      })
      const dialog = page.locator('dialog.qa')
      const button = (suffix: string) => dialog.getByTestId('todo-approval-' + suffix)
      const submit = button('submit')
      const comment = button('comment')
      const link = (href: string) => page.locator(`a[data-testid="todo-center-item"][href="${href}"]`)
      const refreshInbox = async () => {
        const [response] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/todo/items'),
          page.evaluate(() => window.dispatchEvent(new Event('focus'))),
        ])
        return response
      }
      await page.goto('/todo')
      await expect(link(approve)).toBeVisible()
      await expect(link(reject)).toBeVisible()
      expect(reads.length).toBe(0)

      for (const action of ['approve', 'reject'] as const) {
        const accepting = action === 'approve'
        const href = accepting ? approve : reject
        const path = '/api' + href
        const endpoint = path + '/inbox-decision'
        const detail = () => admin<{ status: string }>(path)
        const history = () => admin<History>(path + '/history')
        const open = async () => {
          const [response] = await Promise.all([
            page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === endpoint),
            page.locator('li').filter({ has: link(href) }).getByTestId('todo-approval-open').click(),
          ])
          expect(response.status()).toBe(200)
          const preview = await response.json()
          expect(preview.commentRequired).toBe('reject_only')
          expect(preview.expected.version).toBe(0)
          await expect(button('approve')).toBeVisible()
          expect(Boolean(preview.title) && await dialog.locator('.qa-title').textContent() === preview.title).toBe(true)
          await expect(submit).toBeDisabled()
          await expect(comment).toHaveValue('')
          return preview.expected
        }
        if (accepting) {
          await open()
          await button('reject').click()
          await comment.fill('不应保存')
          await button('cancel').click()
          await expect(dialog).toBeHidden()
          await expect(link(href)).toBeVisible()
          expect(writes.length).toBe(0)
          expect((await detail()).status).toBe('pending')
          expect((await history()).items.map(row => row.action)).toEqual(['created'])

          await open()
          await button('reject').click()
          await comment.fill('权限回收前草稿')
          expect((await admin<{ roleHeld: boolean }>(roles + 'unassign', { roleId: key })).roleHeld).toBe(false)
          try {
            expect((await refreshInbox()).status()).toBe(403)
            await expect(link(href)).toHaveCount(0)
            await expect(dialog).toBeHidden()
            await expect(dialog.locator('.qa-title')).toHaveCount(0)
            await expect(comment).toHaveCount(0)
            expect(writes.length).toBe(0)
            expect((await detail()).status).toBe('pending')
          } finally {
            expect((await admin<{ roleHeld: boolean }>(roles + 'assign', { roleId: key })).roleHeld).toBe(true)
          }
          await page.reload()
          await expect(link(href)).toBeVisible()
          await expect(dialog).toBeHidden()
        }

        const expected = await open()
        await button(action).click()
        await expect(button(action)).toHaveAttribute('aria-pressed', 'true')
        if (!accepting) {
          await expect(dialog.locator('.qa-warn')).toHaveText(/结束整张申请|ends the entire request/i)
          await expect(submit).toHaveText(/确认驳回并结束申请|Confirm rejection and close the request/i)
          await expect(submit).toBeDisabled()
          await comment.fill('   ')
          await expect(submit).toBeDisabled()
          await comment.fill('请补充材料')
        }
        await expect(submit).toBeEnabled()
        expect(writes.length).toBe(accepting ? 0 : 1)
        expect((await detail()).status).toBe('pending')

        const target = localOrigin(process.env.TASKS_TEST_API_URL) + endpoint
        let release!: () => void
        const hold = new Promise<void>(resolve => { release = resolve })
        let postedStatus = 0
        // Let the server commit, but keep the browser waiting while focus refreshes the inbox.
        await page.route(target, async route => {
          if (route.request().method() !== 'POST') return route.fallback()
          const response = await route.fetch({ maxRetries: 0 })
          postedStatus = response.status()
          await hold
          await route.fulfill({ response })
        })
        const waitForRefresh = async () => {
          await submit.click()
          await expect.poll(() => postedStatus).toBe(200)
          expect((await detail()).status).toBe(accepting ? 'approved' : 'rejected')
          const inbox = await refreshInbox()
          expect(inbox.status()).toBe(200)
          expect((await inbox.json()).sources.approval).toBe('ok')
          if (accepting) await expect(link(reject)).toBeVisible()
          await expect(link(href)).toHaveCount(0)
          await expect(dialog).toBeVisible()
          await expect(dialog.locator('.qa-title')).toHaveCount(0)
          await expect(comment).toHaveCount(0)
          await expect(submit).toHaveCount(0)
          await expect(dialog.getByRole('status')).toHaveText(/正在提交|Submitting/)
          await page.keyboard.press('Escape')
          await expect(dialog).toBeVisible()
          expect(writes.filter(url => url === endpoint).length).toBe(1)
        }
        const [response] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'POST' && r.url() === target),
          waitForRefresh().finally(async () => {
            release()
            await page.unrouteAll({ behavior: 'wait' })
          }),
        ])
        expect(response.status()).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        const body = response.request().postDataJSON()
        expect(isDeepStrictEqual(body, { action, expected, ...(accepting ? {} : { comment: '请补充材料' }) })).toBe(true)
        await expect(button('notice')).toHaveText(/已提交|Submitted/)
        await expect(submit).toHaveCount(0)
        await button('cancel').click()
        await expect(dialog).toBeHidden()
        await expect(link(href)).toHaveCount(0)
        await expect(page.getByTestId('todo-center-load-failed')).toHaveCount(0)
        await expect(page.getByTestId('todo-center-group-unavailable')).toHaveCount(0)
        expect(new URL(page.url()).pathname === '/todo').toBe(true)
        expect((await detail()).status).toBe(accepting ? 'approved' : 'rejected')
        const records = (await history()).items.filter(row => ['approve', 'reject'].includes(row.action))
        expect(records.length).toBe(1)
        expect(records.every(row => row.action === action && row.actor_id === viewer.id &&
          (accepting ? !row.comment : row.comment === '请补充材料'))).toBe(true)
        expect((await counts()).count).toBe(before.count + (accepting ? 1 : 0))
        expect(writes.filter(url => url === endpoint).length).toBe(1)
      }
      const previews = [approve, approve, approve, reject].map(href => '/api' + href + '/inbox-decision')
      expect(isDeepStrictEqual(reads, previews)).toBe(true)
      expect(writes.length).toBe(2)
    } finally {
      await context.close()
    }
  } finally {
    expect((await admin<{ roleHeld: boolean }>(roles + 'unassign', { roleId: key })).roleHeld).toBe(false)
  }
})
