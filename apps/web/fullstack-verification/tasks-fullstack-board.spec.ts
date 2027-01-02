import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { TASKS_ZH } from '../src/tasks/labels'
import { addCivilDays } from '../src/shared/date/calendarDate'
import { account, apiAs, statePath } from './support'
import { dueDate, showTasksEntry, titleFor } from './walk'

async function capture(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`tasks-fullstack-${name}.png`), fullPage: true })
}

async function checkTaskDateWords(page: Page, info: TestInfo, timeZone: string) {
  // Freeze only this tab's current instant. Derive civil days independently of the product parser.
  const clock = new Date()
  clock.setUTCSeconds(30, 0)
  await page.clock.setFixedTime(clock)
  await page.goto('/tasks')
  const days = await page.evaluate(() => {
    const now = new Date()
    const day = (offset: number) => {
      const local = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12)
      return [local.getFullYear(), local.getMonth() + 1, local.getDate()]
        .map(part => String(part).padStart(2, '0')).join('-')
    }
    return {
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      today: day(0), tomorrow: day(1), monday: day(7 - ((now.getDay() + 6) % 7)),
    }
  })
  expect(days.zone).toBe(timeZone)
  const title = titleFor(info, '今天')
  const name = page.getByTestId('tasks-create-title')
  const due = page.getByTestId('tasks-create-due-date')
  const submit = page.getByTestId('tasks-create-submit')
  let creates = 0
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/tasks') creates++
  })
  await name.fill('今天')
  // Vue's capture and bubble listeners must see a keystroke later than mount.
  await page.clock.setFixedTime(new Date(clock.getTime() + 1000))
  await name.press('Tab')
  await expect(name).toHaveValue('今天')
  await expect(due).toHaveValue('')
  await name.fill(title)
  await page.getByTestId('tasks-create-assign-self').check()
  for (const [word, expected] of [
    ['今天', days.today], ['明天', days.tomorrow], ['下周一', days.monday],
    ['tomorrow', days.tomorrow], ['today', days.today],
  ] as const) {
    await due.clear()
    await expect(due).toHaveValue('')
    await due.fill(word)
    await due.press('Tab')
    await expect(due).toHaveValue(expected)
    await expect(submit).toBeEnabled()
  }

  // The last valid day must not be silently submitted after an ambiguous edit.
  for (const phrase of ['今天或明天', 'today or tomorrow', 'next Monday at noon']) {
    await due.fill(phrase)
    await due.press('Tab')
    await expect(due).toHaveValue(phrase)
    await expect(due).toHaveAttribute('aria-invalid', 'true')
    await expect(submit).toBeDisabled()
    await name.press('Enter')
    await expect(name).toHaveValue(title)
  }
  await due.fill('next Monday')
  await expect(submit).toBeDisabled()
  await due.press('Enter')
  await expect(due).toBeFocused()
  await expect(due).toHaveValue(days.monday)
  await expect(due).not.toHaveAttribute('aria-invalid', 'true')
  expect(creates).toBe(0)
  await expect(submit).toBeEnabled()
  await expect(name).toHaveValue(title)
  await capture(page, info, 'date-words')
  expect(creates).toBe(0)
  const [created] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/tasks'),
    submit.click(),
  ])
  expect(created.status()).toBe(200)
  const body = created.request().postDataJSON()
  expect(body).toMatchObject({ title, dueDate: days.monday, timeZone })
  expect(body).not.toHaveProperty('dueTime')
  expect(body).not.toHaveProperty('remindAt')
  const { id } = await created.json()
  expect(id).toMatch(/^tsk_[A-Za-z0-9]+$/)
  await expect(name).toHaveValue('')
  await expect(due).toHaveValue('')
  const path = `/tasks/${encodeURIComponent(id)}`
  await page.goto(path)
  await expect(page.getByTestId('tasks-detail-title')).toHaveText(title)
  await expect(page.getByTestId('tasks-detail-editor-due-date')).toHaveValue(days.monday)
  expect(await apiAs('member_a', 'GET', '/api' + path)).toMatchObject({
    title, dueDate: days.monday, dueTime: null, timeZone,
  })
  expect(creates).toBe(1)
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

  test('a task created from the tasks page keeps its due date after reload', async ({ page, browser, baseURL }, info) => {
    const title = titleFor(info, 'Create')
    const date = dueDate(30)
    await page.goto('/tasks')
    await page.getByTestId('tasks-create-title').fill(title)
    await page.getByTestId('tasks-create-assign-self').check()
    const input = page.getByTestId('tasks-create-due-date')
    const time = page.getByTestId('tasks-create-due-time')
    const timeZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
    const creates: Record<string, unknown>[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/tasks') {
        const body = request.postDataJSON() as Record<string, unknown>
        creates.push(Object.fromEntries(Object.entries(body).filter(([key]) =>
          ['dueDate', 'dueTime', 'timeZone', 'remindAt'].includes(key))))
      }
    })

    const previous = page.getByTestId('tasks-create-pick-assignees')
    await expect(previous).toBeEnabled()
    await previous.press('Tab')
    await expect(input).toBeFocused()
    await expect(page.locator('[data-ms-date-popup]')).toHaveCount(0)
    await expect(time).toBeDisabled()
    await input.fill(date)
    await input.click()
    const calendar = page.locator('[data-ms-date-popup]')
    await expect(calendar).toBeInViewport({ ratio: 1 })
    await capture(page, info, 'date-create')
    await calendar.locator(`[data-date="${date}"]`).click()
    await expect(input).toBeFocused()
    await time.fill('09:30')
    await expect(time).toHaveValue('09:30')
    await input.clear()
    await expect(input).toHaveValue('')
    await expect(time).toHaveValue('')
    await expect(time).toBeDisabled()

    // Replacing a valid date with an impossible one must neither reuse it nor create an undated task.
    await input.fill(date)
    await input.fill('2031-02-30')
    await input.press('Tab')
    await page.getByTestId('tasks-create-title').press('Enter')
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await expect(input).toHaveValue('2031-02-30')
    // WebKit's default keyboard setting includes buttons with Option+Tab.
    await input.press(info.project.name === 'webkit' ? 'Alt+Tab' : 'Tab')
    const open = page.locator('[data-ms-date-button]')
    await expect(open).toBeFocused()
    await open.press('Enter')
    await expect(calendar).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(calendar).toHaveCount(0)
    expect(creates).toHaveLength(0)

    // One insertion, as for pasted text, without a dependency on system clipboard permissions.
    await input.selectText()
    await page.keyboard.insertText(date)
    await input.press('Tab')
    await expect(input).toHaveValue(date)
    await expect(input).not.toHaveAttribute('aria-invalid', 'true')
    await page.getByTestId('tasks-create-submit').click()
    const row = page.getByTestId('tasks-list-item').filter({ hasText: title })
    await expect(row.getByTestId('tasks-list-item-link')).toHaveText(title)
    await expect(row.getByTestId('tasks-list-item-due')).toHaveText(date)
    await page.reload()
    await expect(row.getByTestId('tasks-list-item-link')).toHaveText(title)
    const due = row.getByTestId('tasks-list-item-due')
    await expect(due).toHaveText(date)
    await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-scope', 'user')
    await due.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await expect(due).toBeInViewport()
    await capture(page, info, 'due-date')
    expect(creates).toEqual([{ dueDate: date, timeZone }])

    await row.getByTestId('tasks-list-item-link').click()
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(title)
    const path = '/api' + new URL(page.url()).pathname
    const original = await apiAs<{ version: number }>('member_a', 'GET', path)
    expect(original).toMatchObject({ title, dueDate: date, dueTime: null, timeZone })
    const editor = page.getByTestId('tasks-detail-editor-due-date')
    const next = addCivilDays(date, 1)!
    await expect(editor).toHaveValue(date)
    await editor.selectText()
    await page.keyboard.insertText(next.replace(/-/g, ''))
    await editor.press('Tab')
    await expect(editor).toHaveValue(next)
    await expect(page.getByTestId('tasks-detail-editor-remind-hint')).toBeVisible()
    const [saved] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname === path),
      page.getByTestId('tasks-detail-editor-submit').click(),
    ])
    expect(saved.status()).toBe(200)
    expect(saved.request().postDataJSON()).toEqual({ expectedVersion: original.version, dueDate: next, timeZone })
    await expect(page.getByTestId('tasks-detail-due')).toContainText(next)
    await page.reload()
    await expect(editor).toHaveValue(next)
    await expect(page.getByTestId('tasks-detail-editor-due-time')).toHaveValue('')
    expect(await apiAs('member_a', 'GET', path)).toMatchObject({ title, dueDate: next, dueTime: null, timeZone })
    await editor.evaluate(input => input.scrollIntoView({ block: 'center' }))
    await expect(editor).toBeInViewport({ ratio: 1 })
    await capture(page, info, 'due-date-edited')

    await test.step('recognize complete date words only in the ordinary due field', async () => {
      const zone = 'America/New_York'
      const context = await browser.newContext({
        storageState: statePath('member_a'), baseURL, locale: 'zh-CN', timezoneId: zone,
      })
      try {
        await checkTaskDateWords(await context.newPage(), info, zone)
      } finally {
        await context.close()
      }
    })
  })

  test('a timed deadline and a local reminder keep their distinct time zones', async ({ page }, info) => {
    const day = dueDate(30)
    const timeZone = 'America/Los_Angeles'
    const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
      title: titleFor(info, 'Reminder'), assignees: [account('member_a').id],
      dueDate: day, dueTime: '17:30', timeZone, remindAt: null,
    })
    const path = `/api/tasks/${encodeURIComponent(id)}`
    const original = await apiAs<{ version: number }>('member_a', 'GET', path)
    const patches: unknown[] = []
    page.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === path) patches.push(request.postDataJSON())
    })
    await page.goto(`/tasks/${encodeURIComponent(id)}`)
    const due = page.getByTestId('tasks-detail-editor-due-date')
    const time = page.getByTestId('tasks-detail-editor-due-time')
    await expect(time).toHaveValue('17:30')
    await due.clear()
    await expect(due).toHaveValue('')
    await expect(time).toHaveValue('')
    await due.fill(day)
    await time.fill('1845')
    await expect(time).toHaveValue('18:45')
    await page.getByTestId('tasks-detail-editor-remind-at').check()
    const reminderDate = page.getByTestId('tasks-detail-editor-remind-at-input')
    const reminderTime = page.getByTestId('tasks-detail-editor-remind-at-time')
    await reminderDate.fill(day)
    await reminderTime.fill('09:15')
    await reminderDate.fill('20270229')
    await reminderDate.press('Enter')
    await expect(reminderDate).toHaveAttribute('aria-invalid', 'true')
    expect(patches).toHaveLength(0)
    await reminderDate.press('Escape')
    await expect(reminderDate).toHaveValue(day)
    await expect(reminderTime).toHaveValue('09:15')
    const [saved] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname === path),
      page.getByTestId('tasks-detail-editor-submit').click(),
    ])
    expect(saved.status()).toBe(200)
    // The browser is in Shanghai. Only the task deadline belongs to Los Angeles.
    const remindAt = `${day}T01:15:00.000Z`
    expect(patches).toEqual([{ expectedVersion: original.version, dueTime: '18:45', timeZone, remindAt }])
    await page.reload()
    await expect(time).toHaveValue('18:45')
    await expect(reminderDate).toHaveValue(day)
    await expect(reminderTime).toHaveValue('09:15')
    expect(await apiAs('member_a', 'GET', path)).toMatchObject({ dueDate: day, timeZone, remindAt, version: original.version + 1 })
    expect(patches).toHaveLength(1)
    await reminderDate.evaluate(input => input.scrollIntoView({ block: 'center' }))
    await expect(reminderTime).toBeInViewport({ ratio: 1 })
    await capture(page, info, 'date-reminder')
  })

  test.describe('Pacific reminder boundaries', () => {
    test.use({ timezoneId: 'America/Los_Angeles' })

    test('a skipped minute is rejected and reverting to a repeated minute keeps the second instant', async ({ page }, info) => {
      // The original reminder is the second 01:30 on the day clocks go back.
      const remindAt = '2026-11-01T09:30:45.123Z'
      const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
        title: titleFor(info, 'Clock change'), assignees: [account('member_a').id], remindAt,
      })
      const path = `/api/tasks/${encodeURIComponent(id)}`
      const patches: unknown[] = []
      page.on('request', request => {
        if (request.method() === 'PATCH' && new URL(request.url()).pathname === path) patches.push(request.postDataJSON())
      })
      await page.goto(`/tasks/${encodeURIComponent(id)}`)
      const date = page.getByTestId('tasks-detail-editor-remind-at-input')
      const time = page.getByTestId('tasks-detail-editor-remind-at-time')
      const save = page.getByTestId('tasks-detail-editor-submit')
      await expect(date).toHaveValue('2026-11-01')
      await expect(time).toHaveValue('01:30')
      await date.fill('2026-11-02')
      await expect(save).toBeEnabled()
      await date.fill('2026-11-01')
      await expect(save).toBeDisabled()

      await date.fill('2027-03-14')
      await time.fill('02:30')
      await time.press('Enter')
      await expect(time).toHaveValue('02:30')
      await expect(time).toHaveAttribute('aria-invalid', 'true')
      await expect(save).toBeDisabled()
      const message = page.getByTestId('tasks-detail-editor-remind-at-gap')
      await expect(message).toBeVisible()
      await expect(time).toHaveAccessibleDescription(/不存在|does not exist/)
      expect(patches).toHaveLength(0)
      expect(await apiAs('member_a', 'GET', path)).toMatchObject({ remindAt })
      await time.press('Escape')
      await expect(message).toHaveCount(0)
      await expect(time).toHaveValue('01:30')
      await expect(date).toHaveValue('2027-03-14')
      await time.fill('03:30')
      await expect(save).toBeEnabled()
      const [saved] = await Promise.all([
        page.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname === path),
        save.click(),
      ])
      expect(saved.status()).toBe(200)
      expect(patches).toEqual([{ expectedVersion: 1, remindAt: '2027-03-14T10:30:00.000Z' }])
      await page.reload()
      await expect(date).toHaveValue('2027-03-14')
      await expect(time).toHaveValue('03:30')
    })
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
    await page.getByTestId('tasks-list-add-member-toggle').click()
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
    // The shared walkthrough can fill a page. Reordering requires the complete list.
    const loadBoard = async () => {
      await expect(group.getByTestId('tasks-group-name')).toHaveText(name)
      const more = page.getByTestId('tasks-list-load-more')
      if (await more.isVisible()) {
        await more.click()
        await expect(more).toHaveCount(0)
      }
    }
    await loadBoard()
    const row = page.getByTestId('tasks-list-item').filter({ hasText: task.title })
    await row.getByTestId('tasks-group-move-to').selectOption({ label: name })
    // A move appears optimistically. Wait for the write and board reads before reloading.
    await expect(page.getByTestId('tasks-groups-live')).toContainText(name)
    const placed = group.getByTestId('tasks-list-item-link').filter({ hasText: task.title })
    await expect(placed).toHaveAttribute('href', task.path)
    await page.reload()
    await loadBoard()
    await expect(placed).toHaveAttribute('href', task.path)
    const columns = page.getByTestId('tasks-group-name')
    const before = await columns.allTextContents()
    const index = before.indexOf(name)
    expect(index).toBeGreaterThan(0)
    const after = [...before]
    after.splice(index - 1, 2, name, before[index - 1])
    await expect(group.getByTestId('tasks-group-column-up')).toBeEnabled()
    const [write] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'PUT'
        && new URL(response.url()).pathname === '/api/task-groups/order'),
      group.getByTestId('tasks-group-column-up').press('Enter'),
    ])
    expect(write.status()).toBe(200)
    await expect(columns).toHaveText(after)
    await page.reload()
    await loadBoard()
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
