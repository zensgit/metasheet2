import { expect, test, type Page, type WebSocket } from '@playwright/test'
import type { TaskBadgeScope } from '../src/tasks/tasksApi'
import { account, apiAs, statePath } from './support'
import { dueDate, showTasksEntry, titleFor } from './walk'

test.use({ storageState: async ({}, use) => use(statePath('member_a')) })

async function readCount(page: Page): Promise<number> {
  const badge = page.getByTestId('tasks-todo-badge')
  await expect(badge).toHaveAttribute('data-state', 'ready')
  await expect(badge).toHaveAttribute('data-scope', 'on')
  await expect(badge).toBeVisible()
  await expect(badge).toHaveAttribute('data-count', /^\d+$/)
  const count = await badge.getAttribute('data-count')
  await expect(badge).toHaveText(String(count))
  return Number(count)
}

// A document reload can finish before the settings page has fetched the saved scope.
async function reloadSettings(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/task-settings'),
    page.reload(),
  ])
  expect([200, 304]).toContain(response.status())
}

function assignTask(creator: 'member_a' | 'member_b', title: string, days: 30 | -30) {
  return apiAs(creator, 'POST', '/api/tasks', {
    title, assignees: [account('member_a').id], dueDate: dueDate(days), dueTime: null, timeZone: 'Asia/Shanghai',
  })
}

test('the saved badge scope counts an overdue assignment and excludes a future one', async ({ page }, testInfo) => {
  const { badgeScope } = await apiAs<{ badgeScope: TaskBadgeScope }>('member_a', 'GET', '/api/task-settings')
  const next = badgeScope === 'overdue' ? 'overdue_or_today' : 'overdue'
  await page.goto('/tasks/settings')
  await expect(page.getByTestId(`tasks-settings-badge-scope-${badgeScope}`)).toBeChecked()
  const option = page.getByTestId(`tasks-settings-badge-scope-${next}`)
  try {
    await option.check()
    await page.getByTestId('tasks-settings-save').click()
    await expect(page.getByTestId('tasks-settings-saved')).toBeVisible()
    await reloadSettings(page)
    await expect(option).toBeChecked()
    await showTasksEntry(page)
    const before = await readCount(page)

    await assignTask('member_a', titleFor(testInfo, 'Future assignment'), 30)
    await reloadSettings(page)
    await showTasksEntry(page)
    expect(await readCount(page)).toBe(before)
    await assignTask('member_a', titleFor(testInfo, 'Overdue assignment'), -30)
    await reloadSettings(page)
    await expect(option).toBeChecked()
    await showTasksEntry(page)
    expect(await readCount(page)).toBe(before + 1)
    await page.screenshot({ path: testInfo.outputPath('tasks-fullstack-badge-scope.png') })

    // Both enabled scopes count the same distant dates. Switching off must hide a known nonzero badge.
    const off = page.getByTestId('tasks-settings-badge-scope-off')
    await off.check()
    await page.getByTestId('tasks-settings-save').click()
    await expect(page.getByTestId('tasks-settings-saved')).toBeVisible()
    await reloadSettings(page)
    await expect(off).toBeChecked()
    await showTasksEntry(page)
    const badge = page.getByTestId('tasks-todo-badge')
    await expect(badge).toHaveAttribute('data-state', 'ready')
    await expect(badge).toHaveAttribute('data-scope', 'off')
    await expect(badge).toHaveAttribute('data-count', '0')
    await expect(badge).toHaveText('')
    await expect(page.getByTestId('nav-work-center-reminder')).toBeHidden()
    await page.screenshot({ path: testInfo.outputPath('tasks-fullstack-badge-off.png') })
  } finally {
    await apiAs('member_a', 'PATCH', '/api/task-settings', { badgeScope })
  }
})

test('an assignment from another member updates the badge after the socket signal', async ({ page }, testInfo) => {
  const connected = new Set<WebSocket>()
  const events: string[] = []
  let watching = false
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/socket.io/') return
    socket.on('close', () => connected.delete(socket))
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      if (payload.startsWith('40{')) connected.add(socket)
      // Several shell sockets may receive the same user-room event.
      if (watching && connected.has(socket) && payload.startsWith('42["tasks:counts-updated",') && !events.includes('signal')) {
        events.push('signal')
      }
    })
  })

  const openedAt = performance.now()
  await page.goto('/tasks')
  await expect(page.getByTestId('tasks-create-form')).toBeVisible()
  await expect.poll(() => connected.size).toBeGreaterThan(0)
  await showTasksEntry(page)
  const before = await readCount(page)
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) events.push('navigation')
  })
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/tasks/pending-count') events.push('read')
  })

  // Record the first DOM change even if the write finishes after the badge has already updated.
  let changedAt = Infinity
  await page.exposeFunction('recordBadgeChange', (count: string | null) => {
    changedAt = performance.now()
    events.push(count === String(before + 1) ? 'badge' : 'unexpected count')
  })
  await page.getByTestId('tasks-todo-badge').evaluate(node => {
    const observer = new MutationObserver(() => {
      observer.disconnect()
      const target = window as typeof window & { recordBadgeChange: (count: string | null) => Promise<void> }
      void target.recordBadgeChange(node.getAttribute('data-count'))
    })
    observer.observe(node, { attributeFilter: ['data-count'] })
  })
  watching = true
  const startedAt = performance.now()
  await assignTask('member_b', titleFor(testInfo, 'Live assignment'), -30)
  await expect.poll(() => events, { timeout: 10_000 }).toEqual(['signal', 'read', 'badge'])
  expect(changedAt - startedAt).toBeLessThan(10_000)
  expect(changedAt - openedAt).toBeLessThan(60_000)
  expect(await readCount(page)).toBe(before + 1)
  await page.screenshot({ path: testInfo.outputPath('tasks-fullstack-live-badge.png') })
})
