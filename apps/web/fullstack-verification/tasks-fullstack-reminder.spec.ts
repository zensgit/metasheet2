import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { account, apiAs, statePath } from './support'
import { titleFor } from './walk'

const NOW = '2026-12-20T16:01:00.000Z'
const ORIGINAL_REMINDER = '2026-12-20T17:30:47.123Z'
const MOVED_REMINDER = '2026-12-24T17:30:47.123Z'

// The minute cases need future reminders on the server, independent of the fixed page clock.
const MINUTE_YEAR = new Date().getUTCFullYear() + 1
const MINUTE_DAY = `${MINUTE_YEAR}-12-20`
const MINUTE_NEXT_DAY = `${MINUTE_YEAR}-12-21`

type TaskSnapshot = { title: string; remindAt: string | null; version: number }

test.use({
  timezoneId: 'America/Los_Angeles',
  storageState: async ({}, use) => { await use(statePath('member_a')) },
})

async function createReminderTask(info: TestInfo, remindAt: string) {
  const title = titleFor(info, 'reminder')
  const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
    title, assignees: [account('member_a').id], remindAt,
  })
  return {
    title,
    id,
    apiPath: `/api/tasks/${encodeURIComponent(id)}`,
    pagePath: `/tasks/${encodeURIComponent(id)}`,
  }
}

function taskResponse(page: Page, method: 'GET' | 'PATCH' | 'POST', path: string) {
  return page.waitForResponse(response => response.request().method() === method
    && new URL(response.url()).pathname === path, { timeout: 10_000 })
}

function recordPatches(page: Page, path: string): Record<string, unknown>[] {
  const patches: Record<string, unknown>[] = []
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === path) {
      patches.push(request.postDataJSON() as Record<string, unknown>)
    }
  })
  return patches
}

async function advanceClock(page: Page, elapsed: number, now = NOW) {
  await page.clock.setFixedTime(new Date(Date.parse(now) + elapsed))
}

async function openEditor(page: Page, path: string, title: string, now = NOW) {
  await page.clock.setFixedTime(new Date(now))
  await page.goto(path)
  await expect(page.getByTestId('tasks-detail-editor-title')).toHaveValue(title)
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/Los_Angeles')
  // Vue's capture and bubble listeners must observe an instant later than mount.
  await advanceClock(page, 1000, now)
}

for (const scenario of [
  { name: 'today after a moved reminder', partial: '今', completed: '今天', key: 'Enter', serverReminder: MOVED_REMINDER },
  { name: 'compact date after a moved reminder', partial: '2026-12-', completed: '20261220', key: 'Tab', serverReminder: MOVED_REMINDER },
  { name: 'today after a cleared reminder', partial: '今', completed: '今天', key: 'Enter', serverReminder: null },
  {
    name: 'today after a skipped time and a moved reminder',
    partial: '今', completed: '今天', key: 'Enter', serverReminder: '2028-03-14T09:30:12.345Z', fromGap: true,
  },
  {
    name: 'compact date after a skipped time and a cleared reminder',
    partial: '2028-03-', completed: '20280311', key: 'Tab', serverReminder: null, fromGap: true,
  },
  {
    name: 'cross-edit followed by a skipped time and a cleared reminder',
    partial: '2028-03-', serverReminder: null, fromGap: true, crossEditTime: true,
  },
  {
    name: 'same-task reload after an undone incomplete time and a moved reminder',
    partial: '今', completed: '今天', key: 'Enter', serverReminder: '2028-03-14T09:30:12.345Z', fromGap: true, incompleteTimeEscape: true,
  },
  {
    name: 'same-task reload after an incomplete time and a cleared reminder',
    partial: '09:3', completed: '09:30', key: 'Tab', serverReminder: null, minute: true, editTitle: false, changeDay: true,
  },
  {
    name: 'same-task reload after an incomplete time and a moved reminder',
    partial: '09:3', completed: '0930', key: 'Tab', serverReminder: `${MINUTE_NEXT_DAY}T18:45:47.123Z`, minute: true, editTitle: true, changeDay: false,
  },
] as const) {
  test(`${scenario.name} keeps an invalid draft and restores the original instant`, async ({ page }, info) => {
    const fromGap = 'fromGap' in scenario
    const crossEditTime = 'crossEditTime' in scenario
    const minute = 'minute' in scenario
    const { now, original, originalDay, originalTime } = fromGap
      ? { now: '2028-03-11T09:10:00.000Z', original: '2028-03-11T10:30:12.345Z', originalDay: '2028-03-11', originalTime: '02:30' }
      : minute
        ? { now: `${MINUTE_DAY}T16:01:00.000Z`, original: `${MINUTE_DAY}T17:30:47.123Z`, originalDay: MINUTE_DAY, originalTime: '09:30' }
        : { now: NOW, original: ORIGINAL_REMINDER, originalDay: '2026-12-20', originalTime: '09:30' }
    const draftDay = crossEditTime ? '2028-03-12' : minute ? originalDay : scenario.partial
    const task = await createReminderTask(info, original)
    const list = await apiAs<{ id: string }>('member_a', 'POST', '/api/task-lists', {
      name: titleFor(info, 'reminder list'),
    })
    const patches = recordPatches(page, task.apiPath)
    await openEditor(page, task.pagePath, task.title, now)

    const title = page.getByTestId('tasks-detail-editor-title')
    const date = page.getByTestId('tasks-detail-editor-remind-at-input')
    const time = page.getByTestId('tasks-detail-editor-remind-at-time')
    const save = page.getByTestId('tasks-detail-editor-submit')
    const gap = page.getByTestId('tasks-detail-editor-remind-at-gap')
    const editTitle = !minute || scenario.editTitle
    const nextTitle = editTitle ? titleFor(info, 'edited') : task.title
    if (editTitle) await title.fill(nextTitle)
    await expect(date).toHaveValue(originalDay)
    await expect(time).toHaveValue(originalTime)
    if (minute) {
      await time.fill(scenario.partial)
      if (scenario.changeDay) {
        await date.fill(MINUTE_NEXT_DAY)
        await page.keyboard.press('Tab')
        await expect(date).toHaveValue(MINUTE_NEXT_DAY)
        await expect(time).toHaveValue(scenario.partial)
        await date.fill(originalDay)
        await page.keyboard.press('Tab')
      }
    }
    if ('incompleteTimeEscape' in scenario) {
      await time.fill('02:')
      await date.fill('2028-03-13')
      await date.press('Tab')
      await date.fill(originalDay)
      await date.press('Tab')
      await expect(time).toHaveValue('02:')
      await time.press('Escape')
      await expect(time).toHaveValue(originalTime)
    }
    if (crossEditTime) {
      await date.fill(scenario.partial)
      await date.press('Tab')
      await time.fill('')
      await time.fill(originalTime)
      await time.press('Tab')
      await expect(date).toHaveValue(scenario.partial)
      await expect(date).toHaveAttribute('aria-invalid', 'true')
      await expect(save).toBeDisabled()
    }
    if (fromGap) {
      await date.fill('2028-03-12')
      await date.press('Tab')
      await expect(gap).toBeVisible()
      await expect(save).toBeDisabled()
    }
    if (!crossEditTime && !minute) {
      await date.fill(scenario.partial)
      await date.press('Tab')
    }
    await expect(date).toHaveValue(draftDay)
    await expect(minute ? time : date).toHaveAttribute('aria-invalid', 'true')
    if (minute) await expect(time).toHaveValue(scenario.partial)
    await expect(save).toBeDisabled()

    const before = await apiAs<TaskSnapshot>('member_a', 'GET', task.apiPath)
    expect(before).toMatchObject({ title: task.title, remindAt: original })
    await apiAs('member_a', 'PATCH', task.apiPath, {
      expectedVersion: before.version, remindAt: scenario.serverReminder,
    })

    const itemsPath = `/api/task-lists/${encodeURIComponent(list.id)}/items`
    const select = page.getByTestId('tasks-detail-lists-add-select')
    await select.focus()
    await expect(select).toBeFocused()
    await select.selectOption(list.id)
    await advanceClock(page, 1500, now)
    const [addResponse, reloadResponse] = await Promise.all([
      taskResponse(page, 'POST', itemsPath),
      taskResponse(page, 'GET', task.apiPath),
      page.getByTestId('tasks-detail-lists-add-submit').click(),
    ])
    expect(addResponse.status()).toBe(200)
    expect(addResponse.request().postDataJSON()).toEqual({ taskId: task.id })
    expect(reloadResponse.status()).toBe(200)
    const current = await reloadResponse.json() as TaskSnapshot
    expect(current).toMatchObject({ remindAt: scenario.serverReminder })
    if (minute) expect(current.version).toBe(before.version + 1)

    await expect(title).toHaveValue(nextTitle)
    await expect(date).toHaveValue(draftDay)
    await expect(minute ? time : date).toHaveAttribute('aria-invalid', 'true')
    if (minute) await expect(time).toHaveValue(scenario.partial)
    await expect(save).toBeDisabled()
    if (fromGap) await expect(gap).toBeVisible()
    if (crossEditTime) await expect(time).toHaveValue(originalTime)
    expect(patches).toEqual([])

    await expect(date).toBeEnabled()
    await advanceClock(page, 2000, now)
    if (crossEditTime) {
      await page.locator('[data-testid="tasks-detail-editor-reminder"] [data-ms-date-button]').click()
      await page.locator(`[data-ms-calendar] [data-date="${originalDay}"]`).click()
    } else {
      await (minute ? time : date).fill(scenario.completed)
      await page.keyboard.press(scenario.key)
    }
    await expect(gap).toHaveCount(0)
    await expect(save).toBeEnabled()
    const dayBeforeSave = await date.isVisible() ? await date.inputValue() : null
    const timeBeforeSave = await time.isVisible() ? await time.inputValue() : null
    const [saveResponse, savedReadResponse] = await Promise.all([
      taskResponse(page, 'PATCH', task.apiPath),
      taskResponse(page, 'GET', task.apiPath),
      save.click(),
    ])
    expect(saveResponse.status()).toBe(200)
    expect(savedReadResponse.status()).toBe(200)
    const expectedPatch = editTitle
      ? { expectedVersion: current.version, title: nextTitle, remindAt: original }
      : { expectedVersion: current.version, remindAt: original }
    expect(saveResponse.request().postDataJSON()).toEqual(expectedPatch)
    expect(patches).toEqual([expectedPatch])
    expect(dayBeforeSave).toBe(originalDay)
    expect(timeBeforeSave).toBe(originalTime)
    if (minute) {
      const saved = { id: task.id, remindAt: original, version: current.version + 1 }
      expect(await saveResponse.json()).toEqual(saved)
      expect(await savedReadResponse.json()).toMatchObject({ ...saved, title: nextTitle })
    }

    expect(await apiAs('member_a', 'GET', task.apiPath)).toMatchObject({
      title: nextTitle, remindAt: original, version: current.version + 1,
    })
    await page.reload()
    await expect(date).toBeEnabled()
    await expect(page.getByTestId('tasks-detail-title')).toHaveText(nextTitle)
    await expect(title).toHaveValue(nextTitle)
    await expect(date).toHaveValue(originalDay)
    await expect(time).toHaveValue(originalTime)
    expect(patches).toEqual([expectedPatch])
  })
}

test('IME Escape keeps the draft while ordinary Escape cancels a skipped reminder time', async ({ page }, info) => {
  const originalReminder = '2027-03-13T10:30:47.123Z'
  const task = await createReminderTask(info, originalReminder)
  const patches = recordPatches(page, task.apiPath)
  await openEditor(page, task.pagePath, task.title)

  const title = page.getByTestId('tasks-detail-editor-title')
  const date = page.getByTestId('tasks-detail-editor-remind-at-input')
  const time = page.getByTestId('tasks-detail-editor-remind-at-time')
  const save = page.getByTestId('tasks-detail-editor-submit')
  const gap = page.getByTestId('tasks-detail-editor-remind-at-gap')
  await title.fill(titleFor(info, 'IME edited'))
  await expect(date).toHaveValue('2027-03-13')
  await expect(time).toHaveValue('02:30')
  await date.fill('2027-03-14')
  await date.press('Tab')
  await expect(gap).toBeVisible()
  await expect(time).toHaveAccessibleDescription(/不存在|does not exist/)
  await expect(save).toBeDisabled()

  const escape = await date.evaluate(input => {
    const field = input as HTMLInputElement
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.value = '今天'
    field.dispatchEvent(new InputEvent('input', {
      bubbles: true, data: '今天', inputType: 'insertCompositionText', isComposing: true,
    }))
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '今天' }))
    const event = new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'Escape', code: 'Escape', isComposing: false,
    })
    Object.defineProperty(event, 'keyCode', { value: 229 })
    return { dispatched: field.dispatchEvent(event), prevented: event.defaultPrevented }
  })
  expect(escape).toEqual({ dispatched: true, prevented: false })
  await expect(date).toHaveValue('今天')
  await expect(gap).toBeVisible()
  await expect(save).toBeDisabled()
  expect(patches).toEqual([])

  await date.press('Escape')
  await expect(date).toHaveValue('2027-03-14')
  await expect(time).toHaveValue('02:30')
  await expect(gap).toBeVisible()
  await expect(save).toBeDisabled()
  expect(patches).toEqual([])

  await date.press('Escape')
  await expect(date).toHaveValue('2027-03-13')
  await expect(time).toHaveValue('02:30')
  await expect(gap).toHaveCount(0)
  await expect(save).toBeEnabled()
  expect(patches).toEqual([])
})

for (const scenario of [
  { name: 'after list reload by typing the last digit', reload: true, compact: false },
  { name: 'after list reload via compact HHmm', reload: true, compact: true },
  { name: 'without reload', reload: false, compact: false },
] as const) {
  test(`deadline change reconfirms the original reminder ${scenario.name}`, async ({ page }, info) => {
    const timeZone = 'America/Los_Angeles'
    const dueDate = '2031-01-15'
    const original = `${dueDate}T17:30:00.000Z`
    const initialTitle = titleFor(info, 'deadline reminder')
    const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
      title: initialTitle,
      dueDate, dueTime: '10:00', timeZone,
      assignees: [account('member_a').id],
    })
    const apiPath = `/api/tasks/${encodeURIComponent(id)}`
    const before = await apiAs<TaskSnapshot>('member_a', 'GET', apiPath)
    expect(before).toMatchObject({
      title: initialTitle, dueDate, dueTime: '10:00:00', timeZone, remindAt: original,
    })
    const list = scenario.reload
      ? await apiAs<{ id: string }>('member_a', 'POST', '/api/task-lists', {
        name: titleFor(info, 'deadline list'),
      })
      : null

    const patches = recordPatches(page, apiPath)
    await page.goto(`/tasks/${encodeURIComponent(id)}`)
    const title = page.getByTestId('tasks-detail-editor-title')
    const dueTime = page.getByTestId('tasks-detail-editor-due-time')
    const reminderDate = page.getByTestId('tasks-detail-editor-remind-at-input')
    const reminderTime = page.getByTestId('tasks-detail-editor-remind-at-time')
    const save = page.getByTestId('tasks-detail-editor-submit')
    await expect(title).toHaveValue(initialTitle)
    await expect(reminderDate).toHaveValue(dueDate)
    await expect(reminderTime).toHaveValue('09:30')

    await dueTime.fill('11:00')
    await reminderTime.fill('09:3')
    await reminderTime.press('Tab')
    await expect(reminderTime).toHaveValue('09:3')
    await expect(save).toBeDisabled()

    const nextTitle = list ? titleFor(info, 'updated') : initialTitle
    let current = before
    if (list) {
      expect(await apiAs('member_a', 'PATCH', apiPath, {
        expectedVersion: before.version, title: nextTitle,
      })).toMatchObject({ id, version: before.version + 1 })

      const itemsPath = `/api/task-lists/${encodeURIComponent(list.id)}/items`
      const select = page.getByTestId('tasks-detail-lists-add-select')
      await select.focus()
      await expect(select).toBeFocused()
      await select.selectOption(list.id)
      const [addResponse, reloadResponse] = await Promise.all([
        taskResponse(page, 'POST', itemsPath),
        taskResponse(page, 'GET', apiPath),
        page.getByTestId('tasks-detail-lists-add-submit').click(),
      ])
      expect(addResponse.status()).toBe(200)
      expect(addResponse.request().postDataJSON()).toEqual({ taskId: id })
      expect(reloadResponse.status()).toBe(200)
      current = await reloadResponse.json() as TaskSnapshot
      expect(current).toMatchObject({ title: nextTitle, remindAt: original, version: before.version + 1 })
      await expect(title).toHaveValue(nextTitle)
      await expect(dueTime).toHaveValue('11:00')
      await expect(reminderTime).toHaveValue('09:3')
      await expect(save).toBeDisabled()
    }

    expect(patches).toEqual([])
    if (scenario.compact) {
      await reminderTime.fill('0930')
    } else {
      await reminderTime.focus()
      await reminderTime.press('End')
      for (let i = 0; i < 4; i += 1) await reminderTime.press('ArrowRight')
      await reminderTime.press('0')
    }
    await reminderTime.press('Tab')
    await expect(reminderTime).toHaveValue('09:30')
    await expect(save).toBeEnabled()

    const expectedPatch = { expectedVersion: current.version, dueTime: '11:00', timeZone, remindAt: original }
    const [saveResponse, savedReadResponse] = await Promise.all([
      taskResponse(page, 'PATCH', apiPath),
      taskResponse(page, 'GET', apiPath),
      save.click(),
    ])
    expect(saveResponse.status()).toBe(200)
    expect(savedReadResponse.status()).toBe(200)
    expect(saveResponse.request().postDataJSON()).toEqual(expectedPatch)
    const saved = { id, remindAt: original, version: current.version + 1 }
    const persisted = { ...saved, title: nextTitle, dueDate, dueTime: '11:00:00', timeZone }
    expect(await saveResponse.json()).toEqual(saved)
    expect(await savedReadResponse.json()).toMatchObject(persisted)
    expect(await apiAs('member_a', 'GET', apiPath)).toMatchObject(persisted)

    await page.reload()
    await expect(title).toHaveValue(nextTitle)
    await expect(dueTime).toHaveValue('11:00')
    await expect(reminderDate).toHaveValue(dueDate)
    await expect(reminderTime).toHaveValue('09:30')
    expect(patches).toEqual([expectedPatch])
  })
}

for (const scenario of [
  { name: 'by clicking the original selected day', action: 'click' },
  { name: 'by pressing Enter on the original selected day', action: 'enter' },
  { name: 'after ArrowRight and ArrowLeft then Enter', action: 'arrows' },
  { name: 'by clicking then reloading through list membership', action: 'reload' },
] as const) {
  test(`calendar reselection keeps the original reminder ${scenario.name}`, async ({ page }, info) => {
    const timeZone = 'America/Los_Angeles'
    const dueDate = '2031-01-15'
    const nextDueDate = '2031-01-16'
    const original = `${dueDate}T17:30:00.000Z`
    const initialTitle = titleFor(info, 'calendar reminder')
    const { id } = await apiAs<{ id: string }>('member_a', 'POST', '/api/tasks', {
      title: initialTitle,
      dueDate, dueTime: '10:00', timeZone,
      assignees: [account('member_a').id],
    })
    const apiPath = `/api/tasks/${encodeURIComponent(id)}`
    const before = await apiAs<TaskSnapshot>('member_a', 'GET', apiPath)
    expect(before).toMatchObject({
      title: initialTitle, dueDate, dueTime: '10:00:00', timeZone, remindAt: original,
    })
    const list = scenario.action === 'reload'
      ? await apiAs<{ id: string }>('member_a', 'POST', '/api/task-lists', {
        name: titleFor(info, 'calendar list'),
      })
      : null

    const patches = recordPatches(page, apiPath)
    await page.goto(`/tasks/${encodeURIComponent(id)}`)
    const title = page.getByTestId('tasks-detail-editor-title')
    const dueDateInput = page.getByTestId('tasks-detail-editor-due-date')
    const reminderDate = page.getByTestId('tasks-detail-editor-remind-at-input')
    const reminderTime = page.getByTestId('tasks-detail-editor-remind-at-time')
    const save = page.getByTestId('tasks-detail-editor-submit')
    await expect(title).toHaveValue(initialTitle)
    await expect(reminderDate).toHaveValue(dueDate)
    await expect(reminderTime).toHaveValue('09:30')

    await dueDateInput.fill(nextDueDate)
    const calendar = page.locator('[data-ms-date]').filter({ has: reminderDate })
    await calendar.locator('[data-ms-date-button]').click()
    const popup = calendar.locator('[data-ms-date-popup]')
    const originalDay = popup.locator(`[data-date="${dueDate}"]`)
    await expect(popup).toBeVisible()
    await expect(originalDay).toHaveAttribute('aria-selected', 'true')
    if (scenario.action === 'click' || scenario.action === 'reload') {
      await originalDay.click()
    } else {
      await originalDay.focus()
      await expect(originalDay).toBeFocused()
      if (scenario.action === 'arrows') {
        await page.keyboard.press('ArrowRight')
        await expect(popup.locator(`[data-date="${nextDueDate}"]`)).toBeFocused()
        await page.keyboard.press('ArrowLeft')
        await expect(originalDay).toBeFocused()
      }
      await page.keyboard.press('Enter')
    }
    await expect(popup).toHaveCount(0)
    await expect(dueDateInput).toHaveValue(nextDueDate)
    await expect(reminderDate).toHaveValue(dueDate)
    expect(patches).toEqual([])

    const nextTitle = list ? titleFor(info, 'updated') : initialTitle
    let current = before
    if (list) {
      expect(await apiAs('member_a', 'PATCH', apiPath, {
        expectedVersion: before.version, title: nextTitle,
      })).toMatchObject({ id, version: before.version + 1 })

      const itemsPath = `/api/task-lists/${encodeURIComponent(list.id)}/items`
      const select = page.getByTestId('tasks-detail-lists-add-select')
      await select.focus()
      await expect(select).toBeFocused()
      await select.selectOption(list.id)
      const [addResponse, reloadResponse] = await Promise.all([
        taskResponse(page, 'POST', itemsPath),
        taskResponse(page, 'GET', apiPath),
        page.getByTestId('tasks-detail-lists-add-submit').click(),
      ])
      expect(addResponse.status()).toBe(200)
      expect(addResponse.request().postDataJSON()).toEqual({ taskId: id })
      expect(reloadResponse.status()).toBe(200)
      current = await reloadResponse.json() as TaskSnapshot
      expect(current).toMatchObject({ title: nextTitle, remindAt: original, version: before.version + 1 })
      await expect(title).toHaveValue(nextTitle)
      await expect(dueDateInput).toHaveValue(nextDueDate)
      await expect(reminderDate).toHaveValue(dueDate)
      expect(patches).toEqual([])
    }

    await expect(save).toBeEnabled()
    const expectedPatch = { expectedVersion: current.version, dueDate: nextDueDate, timeZone, remindAt: original }
    const [saveResponse, savedReadResponse] = await Promise.all([
      taskResponse(page, 'PATCH', apiPath),
      taskResponse(page, 'GET', apiPath),
      save.click(),
    ])
    expect(saveResponse.status()).toBe(200)
    expect(savedReadResponse.status()).toBe(200)
    expect(saveResponse.request().postDataJSON()).toEqual(expectedPatch)
    const saved = { id, remindAt: original, version: current.version + 1 }
    const persisted = { ...saved, title: nextTitle, dueDate: nextDueDate, dueTime: '10:00:00', timeZone }
    expect(await saveResponse.json()).toEqual(saved)
    expect(await savedReadResponse.json()).toMatchObject(persisted)
    expect(await apiAs('member_a', 'GET', apiPath)).toMatchObject(persisted)

    await page.reload()
    await expect(title).toHaveValue(nextTitle)
    await expect(dueDateInput).toHaveValue(nextDueDate)
    await expect(reminderDate).toHaveValue(dueDate)
    await expect(reminderTime).toHaveValue('09:30')
    expect(patches).toEqual([expectedPatch])
  })
}

for (const [peer, first, finish, expectedTime, afterClear, fullClock] of [
  ['moved', 'click', 'Escape', '08:45'],
  ['cleared', 'Enter', 'Escape', null],
  ['moved', '09:30', 'Escape', '08:45'],
  ['cleared', 'click', '09:30', '09:30'],
  ['moved', '09:15', 'date', '09:15'],
  ['moved', '09:30', 'Escape', '08:45', 'insert'],
  ['cleared', '09:15', 'Escape', null, 'insert'],
  ['moved', '09:15', 'Escape', '08:45', 'retype'],
  ['cleared', '09:30', 'Escape', null, 'retype'],
  ['moved', '09:30', 'Enter', '09:30', 'retype'],
  ['cleared', '09:15', 'Enter', '09:15', 'retype'],
  ['moved', '09:30', 'Escape', '08:45', 'insert', true],
  ['cleared', '09:15', 'Escape', null, 'retype', true],
  ['cleared', '09:30', 'Enter', '09:30', 'retype', true],
] as const) {
  const action = afterClear ? `clear ${fullClock ? 'full ' : ''}time and ${afterClear} ${first}` : first
  test(`dual reminder drafts after a ${peer} reminder, ${action} then ${finish}`, async ({ page }, info) => {
    const timeZone = 'America/Los_Angeles'
    const dueDate = '2031-01-15'
    const nextDueDate = '2031-01-16'
    const original = `${dueDate}T17:30:00.000Z`
    const peerValue = peer === 'moved' ? `${dueDate}T16:45:47.123Z` : null
    const initialTitle = titleFor(info, 'dual reminder')
    const peerTitle = titleFor(info, 'peer edit')
    const { id, version } = await apiAs<{ id: string; version: number }>('member_a', 'POST', '/api/tasks', {
      title: initialTitle, dueDate, dueTime: '10:00', timeZone,
      assignees: [account('member_a').id, account('member_b').id],
    })
    const apiPath = `/api/tasks/${encodeURIComponent(id)}`
    const initial = { id, version, title: initialTitle, dueDate, dueTime: '10:00:00', timeZone, remindAt: original }
    expect(await apiAs('member_a', 'GET', apiPath)).toMatchObject(initial)
    const list = await apiAs<{ id: string }>('member_a', 'POST', '/api/task-lists', {
      name: titleFor(info, 'dual reminder list'),
    })

    const patches = recordPatches(page, apiPath)
    await page.goto(`/tasks/${encodeURIComponent(id)}`)
    const title = page.getByTestId('tasks-detail-editor-title')
    const deadline = page.getByTestId('tasks-detail-editor-due-date')
    const date = page.getByTestId('tasks-detail-editor-remind-at-input')
    const time = page.getByTestId('tasks-detail-editor-remind-at-time')
    const save = page.getByTestId('tasks-detail-editor-submit')
    await expect(title).toHaveValue(initialTitle)
    await expect(date).toHaveValue(dueDate)
    await expect(time).toHaveValue('09:30')
    await deadline.fill(nextDueDate)
    if (!fullClock) await time.fill('09:3')
    await date.fill(dueDate.slice(0, -1))
    await expect(date).toHaveAttribute('aria-invalid', 'true')
    if (fullClock) await expect(time).toHaveValue('09:30')
    else await expect(time).toHaveAttribute('aria-invalid', 'true')
    await expect(save).toBeDisabled()
    expect(patches).toEqual([])

    const updated = { id, version: version + 1, remindAt: peerValue }
    expect(await apiAs('member_b', 'PATCH', apiPath, {
      expectedVersion: version, title: peerTitle, remindAt: peerValue,
    })).toEqual(updated)
    const select = page.getByTestId('tasks-detail-lists-add-select')
    await select.focus()
    await select.selectOption(list.id)
    const [added, loaded] = await Promise.all([
      taskResponse(page, 'POST', `/api/task-lists/${encodeURIComponent(list.id)}/items`),
      taskResponse(page, 'GET', apiPath),
      page.getByTestId('tasks-detail-lists-add-submit').click(),
    ])
    expect(added.status()).toBe(200)
    expect(added.request().postDataJSON()).toEqual({ taskId: id })
    expect(loaded.status()).toBe(200)
    expect(await loaded.json()).toMatchObject({ ...initial, ...updated, title: peerTitle })
    await expect(title).toHaveValue(peerTitle)
    await expect(deadline).toHaveValue(nextDueDate)
    await expect(date).toHaveValue(dueDate.slice(0, -1))
    await expect(time).toHaveValue(fullClock ? '09:30' : '09:3')
    await expect(save).toBeDisabled()

    async function selectDay(key: 'click' | 'Enter') {
      const calendar = page.locator('[data-ms-date]').filter({ has: date })
      await calendar.locator('[data-ms-date-button]').click()
      const day = calendar.locator(`[data-ms-date-popup] [data-date="${dueDate}"]`)
      await expect(day).toHaveAttribute('aria-selected', 'true')
      if (key === 'click') await day.click()
      else await day.press('Enter')
      await expect(calendar.locator('[data-ms-date-popup]')).toHaveCount(0)
      await expect(date).toHaveValue(dueDate)
    }

    if (first === 'click' || first === 'Enter') {
      await selectDay(first)
      await expect(time).toHaveValue('09:3')
      await expect(save).toBeDisabled()
      if (finish === 'Escape') await time.press('Escape')
      else await time.fill(finish)
    } else {
      if (afterClear) {
        await time.press('ControlOrMeta+a')
        await time.press('Backspace')
        await expect(time).toHaveValue('')
        await expect(date).toHaveValue(dueDate.slice(0, -1))
        await expect(save).toBeDisabled()
        expect(patches).toEqual([])
        if (afterClear === 'insert') await page.keyboard.insertText(first)
        else await time.pressSequentially(first)
      } else {
        await time.fill(first)
      }
      await expect(time).toHaveValue(first)
      await expect(date).toHaveValue(dueDate.slice(0, -1))
      await expect(save).toBeDisabled()
      if (finish === 'Escape') await date.press('Escape')
      else if (finish === 'Enter') await selectDay(finish)
      else await date.fill(dueDate)
    }
    await expect(save).toBeEnabled()
    expect(patches).toEqual([])

    const chosen = first === '09:15' ? `${dueDate}T17:15:00.000Z` : original
    const remindAt = finish === 'Escape' ? peerValue : chosen
    const expectedPatch = {
      expectedVersion: updated.version, dueDate: nextDueDate, timeZone,
      ...(finish === 'Escape' ? {} : { remindAt }),
    }
    const [change, detail] = await Promise.all([
      taskResponse(page, 'PATCH', apiPath),
      taskResponse(page, 'GET', apiPath),
      save.click(),
    ])
    expect(change.status()).toBe(200)
    expect(detail.status()).toBe(200)
    const saved = { id, version: updated.version + 1, remindAt }
    const persisted = { ...initial, ...saved, title: peerTitle, dueDate: nextDueDate }
    const response = await change.json()
    const readback = await detail.json()
    await page.reload()
    await expect(title).toHaveValue(peerTitle)
    await expect(deadline).toHaveValue(nextDueDate)
    const refreshed = await apiAs('member_b', 'GET', apiPath)
    expect(patches).toEqual([expectedPatch])
    expect(response).toEqual(saved)
    expect(readback).toMatchObject(persisted)
    expect(refreshed).toMatchObject(persisted)
    if (expectedTime === null) {
      await expect(page.getByTestId('tasks-detail-editor-remind-none')).toBeChecked()
    } else {
      await expect(date).toHaveValue(dueDate)
      await expect(time).toHaveValue(expectedTime)
    }
  })
}
