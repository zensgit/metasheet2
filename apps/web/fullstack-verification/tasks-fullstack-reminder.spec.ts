import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { account, apiAs, statePath } from './support'
import { titleFor } from './walk'

const NOW = '2026-12-20T16:01:00.000Z'
const ORIGINAL_REMINDER = '2026-12-20T17:30:47.123Z'
const MOVED_REMINDER = '2026-12-24T17:30:47.123Z'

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
    partial: '09:3', completed: '0930', key: 'Tab', serverReminder: '2026-12-21T18:45:47.123Z', minute: true, editTitle: true, changeDay: false,
  },
] as const) {
  test(`${scenario.name} keeps an invalid draft and restores the original instant`, async ({ page }, info) => {
    const fromGap = 'fromGap' in scenario
    const crossEditTime = 'crossEditTime' in scenario
    const minute = 'minute' in scenario
    const { now, original, originalDay, originalTime } = fromGap
      ? { now: '2028-03-11T09:10:00.000Z', original: '2028-03-11T10:30:12.345Z', originalDay: '2028-03-11', originalTime: '02:30' }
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
        await date.fill('2026-12-21')
        await page.keyboard.press('Tab')
        await expect(date).toHaveValue('2026-12-21')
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
