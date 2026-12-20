import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { TASKS_ZH } from '../src/tasks/labels'
import { account, apiAs, statePath } from './support'
import { dueDate, showTasksEntry, titleFor } from './walk'

async function capture(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`tasks-fullstack-${name}.png`), fullPage: true })
}

async function createTask(info: TestInfo, prefix: string) {
  const title = titleFor(info, prefix)
  const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
    title, assignees: [account('member_a').id], dueDate: dueDate(30), timeZone: 'Asia/Shanghai',
  })
  expect(id).toBeTruthy()
  return { title, id, path: `/tasks/${encodeURIComponent(id)}` }
}

test('signing in from the login page shows the tasks navigation entry', async ({ page, browserName }, info) => {
  const password = process.env.TASKS_TEST_PASSWORD
  if (!password) throw new Error('TASKS_TEST_PASSWORD is required for the login walk')
  const user = account(`signin_${browserName}`)
  await page.goto('/login')
  await page.getByLabel('账号', { exact: true }).fill(user.email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  const [login] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: '登录', exact: true }).click(),
  ])
  expect(login.status()).toBe(200)
  const result = await login.json()
  expect(result.success === true && result.data?.user?.id === user.id).toBe(true)
  await expect(page).toHaveURL('/home')
  await showTasksEntry(page)
  await capture(page, info, 'signed-in')
  await page.getByTestId('nav-tasks').click()
  await expect(page).toHaveURL('/tasks')
  await expect(page.getByTestId('tasks-create-form')).toBeVisible()
})

test.describe('task member', () => {
  test.use({ storageState: async ({}, use) => { await use(statePath('member_a')) } })

  test('a task created from the tasks page keeps its due date after reload', async ({ page }, info) => {
    const title = titleFor(info, 'Create')
    const date = dueDate(30)
    await page.goto('/tasks')
    await page.getByTestId('tasks-create-title').fill(title)
    await page.getByTestId('tasks-create-assign-self').check()
    await page.getByTestId('tasks-create-due-date').fill(date)
    await page.getByTestId('tasks-create-submit').click()
    const row = page.getByTestId('tasks-list-item').filter({ hasText: title })
    await expect(row.getByTestId('tasks-list-item-link')).toHaveText(title)
    await expect(row.getByTestId('tasks-list-item-due')).toHaveText(date)
    await page.reload()
    await expect(row.getByTestId('tasks-list-item-link')).toHaveText(title)
    const due = row.getByTestId('tasks-list-item-due')
    await expect(due).toHaveText(date)
    await due.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await expect(due).toBeInViewport()
    await capture(page, info, 'due-date')
  })

  for (const form of [
    { name: 'tasks-create', title: 'tasks-create-title', submit: 'tasks-create-submit', error: 'tasks-create-error', item: 'tasks-list-item', link: 'tasks-list-item-link' },
    { name: 'list-create', title: 'list-create-title', submit: 'list-create-submit', error: 'list-create-message', item: 'tasks-list-detail-item', link: 'tasks-list-detail-item-link' },
  ] as const) {
    test(`${form.name} retries a lost acknowledgement with one create key and one stored task`, async ({ page }, info) => {
      const title = titleFor(info, 'Lost ACK')
      await page.goto('/tasks')
      if (form.name === 'list-create') {
        const name = titleFor(info, 'Lost ACK list')
        await page.getByTestId('tasks-lists-create-input').fill(name)
        await page.getByTestId('tasks-lists-create-submit').click()
        await expect(page.getByTestId('tasks-list-detail-title')).toHaveText(name)
      }
      const input = page.getByTestId(form.title)
      const submit = page.getByTestId(form.submit)
      await input.fill(title)
      const attempts: { body: { title?: unknown; createKey?: unknown }; id: string }[] = []
      await page.route('**/api/tasks', async route => {
        if (route.request().method() !== 'POST') return route.fallback()
        const body = route.request().postDataJSON() as { title?: unknown; createKey?: unknown }
        const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 })
        expect(response.status()).toBe(200)
        const result = await response.json() as { id?: unknown }
        if (typeof result.id !== 'string' || !result.id) throw new Error('Task create returned no id')
        attempts.push({ body, id: result.id })
        if (attempts.length === 1) return route.abort()
        await route.fulfill({ response })
      })

      await submit.click()
      await expect(page.getByTestId(form.error)).toBeVisible()
      await expect(submit).toBeEnabled()
      await expect(input).toHaveValue(title)
      expect(attempts).toHaveLength(1)
      const first = attempts[0]!
      expect(first.body.title).toBe(title)
      expect(first.body.createKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/)

      await submit.click()
      const row = page.getByTestId(form.item).filter({ hasText: title })
      const link = row.getByTestId(form.link)
      await expect(row).toHaveCount(1)
      await expect(link).toHaveText(title)
      await expect(link).toHaveAttribute('href', `/tasks/${encodeURIComponent(first.id)}`)
      expect(attempts).toHaveLength(2)
      expect(attempts[1]!.body).toEqual(first.body)
      expect(attempts[1]!.id).toBe(first.id)

      const stored = await apiAs<{ items: { id: string; title: string }[] }>(
        'member_a', 'GET', `/api/tasks?view=created&status=all&q=${encodeURIComponent(title)}`,
      )
      expect(stored.items).toEqual([expect.objectContaining({ id: first.id, title })])
      if (form.name === 'list-create') {
        await page.reload()
        await expect(row).toHaveCount(1)
        await expect(link).toHaveAttribute('href', `/tasks/${encodeURIComponent(first.id)}`)
      }
    })
  }

  test('completing and reopening a task both survive reload', async ({ page }, info) => {
    const task = await createTask(info, 'Complete')
    await page.goto(task.path)
    const status = page.getByTestId('tasks-detail-status')
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(task.title)
    await expect(status).toHaveText(TASKS_ZH.statusOpen)
    await page.getByTestId('tasks-detail-complete-button').click()
    await expect(status).toHaveText(TASKS_ZH.statusDone)
    await page.reload()
    await expect(status).toHaveText(TASKS_ZH.statusDone)
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(task.title)
    await capture(page, info, 'completed')
    await page.getByTestId('tasks-detail-reopen-button').click()
    await expect(status).toHaveText(TASKS_ZH.statusOpen)
    await page.reload()
    await expect(status).toHaveText(TASKS_ZH.statusOpen)
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(task.title)
    const activity = page.getByTestId('tasks-detail-activity-toggle')
    await expect(activity).toHaveAttribute('aria-expanded', 'false')
    await activity.press('Enter')
    await expect(page.getByTestId('tasks-detail-activity-event-type')).toHaveText([
      '重开了自己的部分', '完成了任务', '创建了任务',
    ])
    await capture(page, info, 'reopened')
    await activity.click()
    await expect(page.getByTestId('tasks-detail-activity-panel')).toHaveCount(0)
  })

  test('a second member sees a shared list item and its removal', async ({ browser, page, baseURL }, info) => {
    const task = await createTask(info, 'Shared item')
    const parent = await createTask(info, 'Unshared parent')
    await page.goto(task.path)
    await page.getByTestId('tasks-detail-pick-parent').click()
    await page.getByTestId('task-picker-search').fill(parent.title)
    await page.getByTestId('task-picker-row').filter({ hasText: parent.title }).getByTestId('task-picker-choice').check()
    await page.getByTestId('task-picker-confirm').click()
    const parentLink = page.getByTestId('tasks-detail-parent-link')
    await expect(parentLink).toHaveText(parent.title)
    await expect(parentLink).toHaveAttribute('href', parent.path)
    await capture(page, info, 'parent-title')
    const name = titleFor(info, 'Shared list')
    const member = account('member_b')
    await page.goto('/tasks')
    await page.getByTestId('tasks-lists-create-input').fill(name)
    await page.getByTestId('tasks-lists-create-submit').click()
    await expect(page.getByTestId('tasks-list-detail-title')).toHaveText(name)
    await page.getByTestId('tasks-list-detail-members').click()
    await page.getByTestId('tasks-list-add-member-input').fill(member.id)
    await page.getByTestId('tasks-list-add-member-role').selectOption('read')
    await page.getByTestId('tasks-list-add-member-submit').click()
    await expect(page.getByTestId('tasks-list-member').and(page.locator(`[data-user-id="${member.id}"]`))).toHaveAttribute('data-role', 'read')
    await page.getByTestId('tasks-list-members-close').click()
    await page.getByTestId('tasks-list-detail-add-task-by-id-toggle').click()
    await page.getByTestId('tasks-list-detail-add-task-input').fill(task.id)
    await page.getByTestId('tasks-list-detail-add-task-submit').click()
    const item = page.getByTestId('tasks-list-detail-item').filter({ hasText: task.title })
    await expect(item.getByTestId('tasks-list-detail-item-link')).toHaveAttribute('href', task.path)

    const context = await browser.newContext({
      storageState: statePath('member_b'), baseURL, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    })
    try {
      const reader = await context.newPage()
      await reader.goto('/tasks')
      await reader.getByTestId('tasks-lists-item-link').filter({ hasText: name }).click()
      await expect(reader.getByTestId('tasks-list-detail-title')).toHaveText(name)
      await expect(reader.getByTestId('tasks-list-detail-role')).toHaveAttribute('data-role', 'read')
      const link = reader.getByTestId('tasks-list-detail-item-link').filter({ hasText: task.title })
      await expect(link).toBeVisible()
      await expect(link).toHaveAttribute('href', task.path)
      await capture(reader, info, 'shared-item')
      const [denied] = await Promise.all([
        reader.waitForResponse(response => new URL(response.url()).pathname === '/api' + parent.path),
        link.click(),
      ])
      expect(denied.status()).toBe(404)
      await expect(reader.getByTestId('tasks-detail-parent-link')).toHaveText(parent.id)
      await expect(reader.getByTestId('tasks-detail-parent')).not.toContainText(parent.title)
      await reader.goBack()
      await expect(link).toBeVisible()
      await item.getByTestId('tasks-list-detail-item-remove').click()
      await item.getByTestId('tasks-list-detail-item-remove-confirm-yes').click()
      await expect(page.getByTestId('tasks-list-detail-items-empty')).toBeVisible()
      await reader.reload()
      await expect(reader.getByTestId('tasks-list-detail-title')).toHaveText(name)
      await expect(reader.getByTestId('tasks-list-detail-items-empty')).toBeVisible()
      await expect(link).not.toBeAttached()
      await capture(reader, info, 'shared-item-removed')
    } finally {
      await context.close()
    }
  })

  test('a task stays in its new personal group after reload', async ({ page }, info) => {
    const task = await createTask(info, 'Grouped task')
    const name = titleFor(info, 'Personal group')
    await page.goto('/tasks')
    await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-scope', 'user')
    await page.getByTestId('tasks-groups-create-input').fill(name)
    await page.getByTestId('tasks-groups-create-submit').click()
    const group = page.getByTestId('tasks-group').filter({
      has: page.getByTestId('tasks-group-name').filter({ hasText: name }),
    })
    await expect(group.getByTestId('tasks-group-name')).toHaveText(name)
    const row = page.getByTestId('tasks-list-item').filter({ hasText: task.title })
    await row.getByTestId('tasks-group-move-to').selectOption({ label: name })
    // A move appears optimistically. Wait for the write and board reads before reloading.
    await expect(page.getByTestId('tasks-groups-live')).toContainText(name)
    const placed = group.getByTestId('tasks-list-item-link').filter({ hasText: task.title })
    await expect(placed).toHaveAttribute('href', task.path)
    await page.reload()
    await expect(group.getByTestId('tasks-group-name')).toHaveText(name)
    await expect(placed).toHaveAttribute('href', task.path)
    const columns = page.getByTestId('tasks-group-name')
    const before = await columns.allTextContents()
    const index = before.indexOf(name)
    expect(index).toBeGreaterThan(0)
    const after = [...before]
    after.splice(index - 1, 2, name, before[index - 1])
    const [write] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'PUT'
        && new URL(response.url()).pathname === '/api/task-groups/order'),
      group.getByTestId('tasks-group-column-up').press('Enter'),
    ])
    expect(write.status()).toBe(200)
    await expect(columns).toHaveText(after)
    await page.reload()
    await expect(columns).toHaveText(after)
    await expect(placed).toHaveAttribute('href', task.path)
    await placed.scrollIntoViewIfNeeded()
    await capture(page, info, 'personal-group')
  })

  test('a user with a role but no task access cannot become an assignee', async ({ page }, info) => {
    const task = await createTask(info, 'Assignee access')
    const personId = account('role_only').id
    const readIds = async () => {
      const detail = await apiAs<{ assignees: { userId: string }[] }>('member_a', 'GET', `/api${task.path}`)
      return detail.assignees.map(({ userId }) => userId)
    }
    const before = await readIds()
    expect(before).toEqual([account('member_a').id])
    await page.goto(task.path)
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(task.title)
    await expect(page.getByTestId('tasks-detail-assignee')).toHaveCount(before.length)
    await page.getByTestId('tasks-detail-pick-assignee').click()
    await page.getByTestId('task-people-picker-search').fill(personId)
    const person = page.getByTestId('task-people-picker-row')
    await expect(person).toHaveAttribute('data-person-id', personId)
    await expect(person.getByTestId('task-people-picker-no-access')).toBeVisible()
    await expect(person.getByTestId('task-people-picker-check')).toBeDisabled()
    await capture(page, info, 'assignee-disabled')
    await page.getByTestId('task-people-picker-cancel').click()

    // The secondary ID form exercises the server refusal even when the picker blocks selection.
    await page.getByTestId('tasks-detail-add-assignee-by-id-toggle').click()
    await page.getByTestId('tasks-detail-add-assignee-input').fill(personId)
    const [response] = await Promise.all([
      page.waitForResponse(res =>
        res.request().method() === 'POST' && new URL(res.url()).pathname === `/api${task.path}/assignees`,
      ),
      page.getByTestId('tasks-detail-add-assignee-submit').click(),
    ])
    expect(response.status()).toBe(422)
    expect(await response.json()).toEqual({ error: { code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' } })
    const error = page.getByTestId('tasks-detail-membership-error')
    await expect(error).toBeVisible()
    await expect(error).toHaveText(TASKS_ZH.codeAssigneeTaskAccessRequired)
    await error.scrollIntoViewIfNeeded()
    await capture(page, info, 'assignee-refused')
    await page.reload()
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(task.title)
    await expect(page.getByTestId('tasks-detail-assignee')).toHaveCount(before.length)
    expect(await readIds()).toEqual(before)
  })
})

test.describe('user without a tasks role', () => {
  test.use({ storageState: async ({}, use) => { await use(statePath('no_role')) } })

  test('the tasks route redirects home and the navigation has no tasks entry', async ({ page }, info) => {
    const [me] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/auth/me'),
      page.goto('/tasks'),
    ])
    expect(me.status()).toBe(200)
    const { data } = await me.json()
    expect(data?.user?.id === account('no_role').id).toBe(true)
    expect(data.features.tasks).toBe(true)
    expect((data.user.permissions ?? []).includes('tasks:read')).toBe(false)
    await expect(page).toHaveURL('/home')
    await expect(page.getByTestId('nav-brand-link')).toBeVisible()
    await expect(page.getByTestId('nav-tasks')).not.toBeAttached()
    await capture(page, info, 'no-tasks-role')
  })
})
