import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { account, localOrigin, login, request, tokenKey } from './support'

type Inbox = { count: number, sources: Record<string, string> }
type Items = { items: { source: string, id: string, href: string }[], sources: Record<string, string> }

// The administrator only provisions the fixture through the loopback API.
function client(token: string) {
  return <T>(path: string, body?: object) => request<T>(body ? 'POST' : 'GET', path, body, token)
}

test('a process step is separate from approval decisions and leaves the personal inbox after handling', async ({ browser, browserName, baseURL }, testInfo) => {
  const origin = localOrigin(baseURL)
  const name = `handler_${browserName}` as const
  const viewer = account(name).id
  const org = viewer.slice(0, -name.length - 1)
  if (!/^tf_[a-f0-9]{12}$/.test(org) || viewer !== org + '_' + name ||
      account('admin').id !== org + '_admin' || account('admin').email !== org + '_admin@tasks-fullstack.test') {
    throw new Error('Expected disposable approval fixture')
  }
  const admin = client(await login('admin'))
  const key = 'b3_' + randomUUID().replace(/-/g, '')
  await test.step('grant only read and act to the synthetic handler', async () => {
    const role = await admin<{ id: string }>('/api/roles', {
      id: key, name: key, permissions: ['approvals:read', 'approvals:act'],
    })
    expect(role.id === key).toBe(true)
    const assigned = await admin<{ roleHeld: boolean }>(`/api/admin/users/${encodeURIComponent(viewer)}/roles/assign`, { roleId: key })
    expect(assigned.roleHeld).toBe(true)
  })
  const value = await login(name)
  const member = client(value)
  const decisions = () => member<{ count: number, unreadCount: number }>('/api/approvals/pending-count')
  const count = (source: string) => member<Inbox>('/api/todo/count?sources=' + source)
  const total = () => member<Inbox>('/api/todo/count')
  const items = () => member<Items>('/api/todo/items?sources=handler')
  expect(await decisions()).toEqual({ count: 0, unreadCount: 0 })
  expect(await count('handler')).toEqual({ count: 0, sources: { handler: 'ok' } })
  const before = (await total()).count

  const id = await test.step('publish a handler-only template and submit as the synthetic requester', async () => {
    const template = await admin<{ id: string }>('/api/approval-templates', {
      key, name: '材料归档',
      formSchema: { fields: [{ id: 'reason', type: 'text', label: '说明', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: '开始', config: {} },
          { key: 'archive', type: 'handler', name: '归档', config: {
            assigneeSources: [{ kind: 'static_user', userIds: [viewer] }], handlerMode: 'all', opinionRequired: true,
          } },
          { key: 'end', type: 'end', name: '结束', config: {} },
        ],
        edges: [
          { key: 'begin', source: 'start', target: 'archive' },
          { key: 'finish', source: 'archive', target: 'end' },
        ],
      },
    })
    expect(Boolean(template.id)).toBe(true)
    await admin(`/api/approval-templates/${encodeURIComponent(template.id)}/publish`, { policy: { allowRevoke: true }, orgId: org })
    const instance = await admin<{ id: string }>('/api/approvals', { templateId: template.id, formData: { reason: '归档检查' } })
    expect(Boolean(instance.id)).toBe(true)
    return instance.id
  })

  const href = '/approvals/' + encodeURIComponent(id)
  const results = await items()
  expect(results.sources).toEqual({ handler: 'ok' })
  expect(results.items.length).toBe(1)
  expect(results.items.every(row => row.id === id && row.href === href && row.source === 'handler')).toBe(true)
  expect(await count('handler')).toEqual({ count: 1, sources: { handler: 'ok' } })
  expect(await count('approval')).toEqual({ count: 0, sources: { approval: 'ok' } })
  expect(await decisions()).toEqual({ count: 0, unreadCount: 0 })
  expect((await total()).count).toBe(before + 1)

  const context = await browser.newContext({
    baseURL: origin, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: tokenKey, value }] }] },
  })
  try {
    // Vite serves mock approval details by default during development.
    await context.addInitScript(() => {
      Object.defineProperty(globalThis, '__APPROVAL_MOCK__', { value: false })
    })
    const page = await context.newPage()
    const filter = page.getByTestId('todo-filter-handler')
    const group = page.getByTestId('todo-center-group-handler')
    const entry = group.getByTestId('todo-center-item')
    const badge = page.getByTestId('nav-work-center-count')
    await page.goto('/todo')
    await expect(badge).toHaveText(String(before + 1))
    const menu = page.locator('[data-shell-nav-menu-trigger="work-center"]')
    await menu.click()
    const inbox = page.getByTestId('nav-todo-center')
    await expect(inbox.locator('small')).toHaveText(/含办理 1|Includes 1 process step/)
    await expect(page.getByTestId('nav-approvals').locator('.work-center-nav__count')).toHaveText('0')
    await menu.click()
    await filter.click()
    await expect(filter).toHaveAttribute('aria-pressed', 'true')
    await expect(group.locator('h2')).toHaveText(/办理|Process steps/)
    await expect(entry).toHaveCount(1)
    expect(await entry.getAttribute('href') === href).toBe(true)
    await expect(group.getByTestId('todo-quick-complete')).toHaveCount(0)
    await group.screenshot({
      path: testInfo.outputPath('tasks-fullstack-handler.png'),
      mask: [group.locator('.todo-center__item-title')], maskColor: '#dbeafe',
    })
    const [opened] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api' + href),
      entry.click(),
    ])
    expect(opened.status()).toBe(200)
    await expect(page.getByTestId('approval-handle-button')).toBeEnabled()
    expect(new URL(page.url()).pathname === href).toBe(true)
    await expect(page.getByTestId('approval-approve-button')).toHaveCount(0)
    await expect(page.getByTestId('approval-reject-button')).toHaveCount(0)
    const detail = await member<{ version: number, currentNodeType: string, canDecideCurrentNode: boolean }>('/api' + href)
    expect(detail.currentNodeType).toBe('handler')
    expect(detail.canDecideCurrentNode).toBe(true)
    expect(Number.isSafeInteger(detail.version)).toBe(true)
    await page.getByTestId('approval-handle-button').click()
    const confirm = page.getByTestId('approval-action-dialog-confirm')
    await expect(confirm).toBeDisabled()
    await page.getByTestId('approval-action-dialog').locator('textarea').fill('归档完毕')
    const [reply] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api' + href + '/actions'),
      confirm.click(),
    ])
    expect(reply.status()).toBe(200)
    const body = reply.request().postDataJSON()
    expect(body.action).toBe('handle')
    expect(body.expectedVersion).toBe(detail.version)
    expect((await reply.json()).status).toBe('approved')
    await expect(confirm).toBeHidden()
    await expect(page.getByTestId('approval-handle-button')).toHaveCount(0)
    const back = page.locator('.approval-detail__header .ms-page-header__back')
    await expect(back).toContainText(/待办|to-dos/i)
    await back.click()
    await expect(filter).toHaveAttribute('aria-pressed', 'true')
    await expect(badge).toHaveText(String(before))
    await expect(page).toHaveURL(/\/todo$/)
    await expect(group.getByTestId('todo-center-group-empty')).toBeVisible()
    await expect(entry).toHaveCount(0)
    const after = await items()
    expect(after.sources).toEqual({ handler: 'ok' })
    expect(after.items.length).toBe(0)
    expect(await count('handler')).toEqual({ count: 0, sources: { handler: 'ok' } })
    expect(await decisions()).toEqual({ count: 0, unreadCount: 0 })
    expect((await total()).count).toBe(before)
  } finally {
    await context.close()
  }
})
