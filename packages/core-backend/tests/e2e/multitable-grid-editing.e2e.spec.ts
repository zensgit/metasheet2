import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import {
  captureEditingCells, createBase, createEditingClient, createField, createRecord, createSheet, createView,
  FE_BASE_URL, getRecord, injectTokenAndGo, patchRecord, pinEditingLocale, requireValue, seedEditingGrid, trackRequests, uniqueLabel,
  type CreatedRecord, type Entity,
} from './multitable-helpers'

async function openGrid(page: Page, request: APIRequestContext) {
  const grid = await seedEditingGrid(page, request)
  const { client, sheetId, a, text, number, date, cell } = grid
  const read = () => getRecord(client, sheetId, a)
  const initial = await read()
  expect(initial.data).toMatchObject({ [text]: 'Alpha', [number]: 1 })
  return { grid, read, initial, text, number, title: cell(a, text), amount: cell(a, number), dateCell: cell(a, date) }
}

async function openEditor(cell: Locator, previous: string) {
  await cell.dblclick()
  const editor = cell.locator('input.meta-cell-editor__input')
  await expect(editor).toHaveValue(previous)
  return editor
}

async function pressAndSave(target: Locator, key: string) {
  const [response] = await Promise.all([
    target.page().waitForResponse((res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/multitable/patch'),
    target.press(key),
  ])
  expect(response.ok()).toBe(true)
  await response.finished()
}

test('Enter saves a text cell and the value survives a reload', async ({ page, request }) => {
  const { title, text, read, initial } = await openGrid(page, request)
  const invalid = await openEditor(title, 'Alpha')
  // Firefox strips U+0000 during fill. Exercise the same input event in all engines.
  await invalid.evaluate((input: HTMLInputElement) => {
    input.value = 'bad\u0000input'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(invalid).toHaveValue('bad\u0000input')
  const [refused] = await Promise.all([
    page.waitForResponse((res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/multitable/patch'),
    invalid.press('Enter'),
  ])
  expect(refused.status()).toBe(400)
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Alpha')
  expect(await read()).toEqual(initial)

  const editor = await openEditor(title, 'Alpha')
  await editor.fill('Edited title')
  await pressAndSave(editor, 'Enter')
  expect(await read()).toMatchObject({ data: { [text]: 'Edited title' }, version: initial.version + 1 })

  await page.reload()
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Edited title')
  await captureEditingCells(title)
})

test('Tab saves a number and moves focus to the next column', async ({ page, request }) => {
  const { grid, amount, number, dateCell, read, initial } = await openGrid(page, request)
  const editor = await openEditor(amount, '1')
  await editor.fill('42')
  await pressAndSave(editor, 'Tab')
  await expect(dateCell).toHaveClass(/meta-grid__cell--focused/)
  expect(await read()).toMatchObject({ data: { [number]: 42 }, version: initial.version + 1 })

  const { a, attachment, cell, client, date, row, sheetId } = grid
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const panel = page.locator('[data-ms-calendar]')
  const expectVisibleOutline = async (locator: Locator) => {
    const { outlineStyle, outlineWidth } = await locator.evaluate((el) => {
      const style = getComputedStyle(el)
      return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth }
    })
    expect.soft(outlineStyle).toBe('solid')
    expect.soft(outlineWidth).toBe('2px')
  }
  await test.step('Grid date rejects invalid text and saves a picked day once on Tab', async () => {
    const before = await read()
    await dateCell.dblclick()
    const day = dateCell.locator('[data-ms-date] input')
    await expect(day).toHaveValue('2026-01-01')
    await day.click()
    await panel.getByRole('button', { name: 'Previous month' }).click()
    await expect(panel.locator('[data-date="2025-12-15"]')).toBeVisible()
    await expect(day).toHaveValue('2026-01-01')
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(day).toBeFocused()
    await page.keyboard.press('Alt+ArrowDown')
    await expect(panel.locator('[data-date="2026-01-01"]')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(panel.locator('[data-date="2025-12-31"]')).toBeFocused()
    await expectVisibleOutline(panel.locator('[data-date="2025-12-31"]'))
    await expect(day).toHaveValue('2026-01-01')
    await page.keyboard.press('Escape')
    await expect(day).toBeFocused()
    await day.fill('2026-01-03')
    await day.dblclick()
    await expect(day).toHaveValue('2026-01-03')
    expect(await day.evaluate((input: HTMLInputElement) => input.selectionStart !== input.selectionEnd)).toBe(true)
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: 'Next month' }).dblclick()
    await expect(panel).toBeVisible()
    await expect(panel.locator('.ms-cal__title')).toHaveText('March 2026')
    await expect(day).toHaveValue('2026-01-03')
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(0)
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(day).toHaveValue('2026-01-03')
    await expect(day).toBeFocused()
    await day.fill('2027-02-29')
    await day.press('Tab')
    await expect(day).toHaveValue('2027-02-29')
    await expect(day).toHaveAttribute('aria-invalid', 'true')
    await expect(day).toBeFocused()
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(0)

    await day.dblclick()
    await amount.click()
    await expect(day).toHaveValue('2027-02-29')
    await expect(day).toHaveAttribute('aria-invalid', 'true')
    await expect(day).toBeFocused()
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(0)

    await day.click()
    await panel.locator('[data-date="2026-01-08"]').click()
    await expect(panel).toHaveCount(0)
    await expect(day).toHaveCount(0)
    await expect(dateCell).toHaveClass(/meta-grid__cell--focused/)
    await expect(page.locator('.meta-grid[role="grid"]')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(cell(a, attachment)).toHaveClass(/meta-grid__cell--focused/)
    await expect(page.locator('.meta-grid[role="grid"]')).toBeFocused()
    await expect.poll(read).toMatchObject({
      data: { [number]: 42, [date]: '2026-01-08' }, version: before.version + 1,
    })
    expect(patches.count()).toBe(1)
  })

  await test.step('Grid date-time crosses leap day in the field zone and keeps the wall clock', async () => {
    const start = await createField(client, sheetId, 'Starts', 'dateTime', { timezone: 'Asia/Kathmandu' })
    const previous = await read()
    // Kathmandu is UTC+05:45. Both local days differ from the UTC date.
    const instant = '2028-02-28T18:35:00.000Z'
    await patchRecord(client, sheetId, a, start.id, instant, previous.version)
    const before = await read()
    expect(before).toMatchObject({ data: { [start.id]: instant }, version: previous.version + 1 })
    await page.reload()
    const starts = row(a).getByRole('gridcell', { name: 'Starts', exact: true })
    const display = starts.locator('.meta-cell-renderer__date-time')
    await expect(display).toHaveText('2028-02-29 00:20', { timeout: 15_000 })
    await expect(dateCell.locator('.meta-cell-renderer__date')).toHaveText('2026-01-08')
    await starts.dblclick()
    const clock = starts.locator('[data-meta-datetime-input]')
    await expect(clock).toBeFocused()
    await page.keyboard.press('Alt+ArrowDown')
    const popup = page.locator('[data-meta-datetime-picker-panel]')
    await expect(popup).toBeVisible()
    await expect(panel.locator('[data-date="2028-02-29"]')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(popup).toHaveCount(0)
    await expect(clock).toBeFocused()
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(1)
    const openMarchDay = async () => {
      await page.keyboard.press('Alt+ArrowDown')
      await expect(panel.locator('[data-date="2028-02-29"]')).toBeFocused()
      await page.keyboard.press('ArrowRight')
      const day = panel.locator('[data-date="2028-03-01"]')
      await expect(day).toBeFocused()
      return day
    }
    const marchDay = await openMarchDay()
    await expectVisibleOutline(marchDay)
    await captureEditingCells(panel)
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(1)
    const time = popup.getByLabel('Time (24-hour)', { exact: true })
    await page.keyboard.press('Tab')
    await expect(time).toBeFocused()
    await expect(popup).toBeVisible()
    await expect(clock).toHaveValue('2028-02-29 00:20')
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(1)
    await panel.locator('[data-date="2028-03-01"]').focus()
    await page.keyboard.press('Enter')
    await expect(panel.locator('[data-date="2028-03-01"]')).toHaveAttribute('aria-selected', 'true')
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(1)
    const outside = page.locator('[data-datetime-tab-target]')
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.type = 'text'
      input.tabIndex = 0
      input.dataset.datetimeTabTarget = ''
      document.body.appendChild(input)
    })
    try {
      await popup.getByRole('button', { name: 'OK', exact: true }).focus()
      await page.keyboard.press('Tab')
      await expect(outside).toBeFocused()
      await expect(popup).toHaveCount(0)
      await expect(clock).toHaveCount(0)
      await expect(outside).toBeFocused()
      expect(await read()).toEqual(before)
      expect(patches.count()).toBe(1)
    } finally {
      await page.evaluate(() => {
        document.querySelector('[data-datetime-tab-target]')?.remove()
      })
    }
    await starts.dblclick()
    await expect(clock).toBeFocused()
    await openMarchDay()
    const ok = popup.getByRole('button', { name: 'OK', exact: true })
    await ok.focus()
    await expect(ok).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(popup).toHaveCount(0)
    await expect(clock).toHaveCount(0)
    expect(await read()).toEqual(before)
    expect(patches.count()).toBe(1)
    await starts.dblclick()
    await expect(clock).toBeFocused()
    await openMarchDay()
    await page.keyboard.press('Enter')
    await ok.click()
    await expect(popup).toHaveCount(0)
    await amount.click()
    await expect(display).toHaveText('2028-03-01 00:20')
    await expect.poll(read).toMatchObject({
      data: { [start.id]: '2028-02-29T18:35:00.000Z', [date]: '2026-01-08' },
      version: before.version + 1,
    })
    await page.reload()
    await expect(display).toHaveText('2028-03-01 00:20', { timeout: 15_000 })
    const saved = await read()
    await starts.dblclick()
    const draft = starts.locator('input[data-meta-datetime-input], [data-ms-date] input')
    await draft.fill('2028-03-02 00:20')
    await draft.dblclick()
    await expect(draft).toHaveValue('2028-03-02 00:20')
    expect(await draft.evaluate((input: HTMLInputElement) => input.selectionStart !== input.selectionEnd)).toBe(true)
    expect(await read()).toEqual(saved)
    expect(patches.count()).toBe(2)
    await draft.fill('2027-02-29')
    await draft.press('Enter')
    await amount.click()
    await expect(draft).toHaveValue('2027-02-29')
    await expect(draft).toHaveAttribute('aria-invalid', 'true')
    await expect(draft).toBeFocused()
    expect(await read()).toEqual(saved)
    expect(patches.count()).toBe(2)
  })
})

test('Escape discards a text draft without sending a patch', async ({ page, request }) => {
  const { title, read, initial } = await openGrid(page, request)
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const editor = await openEditor(title, 'Alpha')
  await editor.fill('Discarded')
  await expect(editor).toHaveValue('Discarded')
  await editor.press('Escape')
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Alpha')
  expect(await read()).toEqual(initial)
  expect(patches.count()).toBe(0)
})

test('Grid undo and redo each persist the corresponding value', async ({ page, request }) => {
  const { title, text, read, initial } = await openGrid(page, request)
  const editor = await openEditor(title, 'Alpha')
  await editor.fill('Revised')
  await pressAndSave(editor, 'Enter')
  expect(await read()).toMatchObject({ data: { [text]: 'Revised' }, version: initial.version + 1 })
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled()

  const grid = page.locator('.meta-grid[role="grid"]')
  await grid.focus()
  await expect(grid).toBeFocused()
  await pressAndSave(grid, 'Control+z')
  expect(await read()).toMatchObject({ data: { [text]: 'Alpha' }, version: initial.version + 2 })
  await expect(grid).toBeFocused()
  await pressAndSave(grid, 'Control+y')
  expect(await read()).toMatchObject({ data: { [text]: 'Revised' }, version: initial.version + 3 })
})

test('Undo inside a text editor leaves the saved grid edit intact', async ({ page, request }) => {
  const { title, text, read, initial } = await openGrid(page, request)
  const editor = await openEditor(title, 'Alpha')
  await editor.fill('Saved')
  await pressAndSave(editor, 'Enter')
  const saved = await read()
  expect(saved).toMatchObject({ data: { [text]: 'Saved' }, version: initial.version + 1 })
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled()

  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const draft = await openEditor(title, 'Saved')
  await draft.press('End')
  await draft.press('x')
  await expect(draft).toHaveValue('Savedx')
  await draft.press('Control+z')
  await expect(draft).toHaveValue('Saved')
  await expect(draft).toBeFocused()
  expect(await read()).toEqual(saved)
  expect(patches.count()).toBe(0)
})

test('Rapid edits to two cells on one record save without a conflict', async ({ page, request }) => {
  const { title, amount, text, number, read, initial } = await openGrid(page, request)
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  // A later successful write could hide an earlier conflict before the final assertion.
  const sawConflict = await page.locator('.mt-workbench').evaluateHandle((root) => {
    const selector = '.mt-workbench__conflict[role="alert"]'
    let seen = !!root.querySelector(selector)
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        change.addedNodes.forEach((node) => {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) seen = true
        })
      }
    })
    observer.observe(root, { childList: true, subtree: true })
    return () => { observer.disconnect(); return seen }
  })

  const first = patches.holdNext()
  try {
    const titleInput = await openEditor(title, 'Alpha')
    await titleInput.fill('Rapid edit')
    await titleInput.press('Enter')
    const amountInput = await openEditor(amount, '1')
    await amountInput.fill('42')
    await amountInput.press('Tab')
    await first
    await expect(amount.locator('.meta-cell-renderer')).toHaveText('42')
    expect(patches.count()).toBe(1)
  } finally {
    patches.release()
  }
  await expect.poll(read).toMatchObject({
    data: { [text]: 'Rapid edit', [number]: 42 },
    version: initial.version + 2,
  })
  expect(patches.count()).toBe(2)
  expect(await sawConflict.evaluate((stop) => stop())).toBe(false)
})

async function openUnconfiguredCalendar(page: Page, request: APIRequestContext, withDates: boolean) {
  const { token, client } = await createEditingClient(request)
  const name = uniqueLabel('calendar')
  const base = await createBase(client, name)
  const { id: sheet } = await createSheet(client, base.id, name)
  const title = await createField(client, sheet, 'Title', 'string')
  const amount = await createField(client, sheet, 'Amount', 'number')
  if (withDates) {
    const timezone = 'Asia/Shanghai'
    const start = await createField(client, sheet, 'Starts', 'dateTime', { timezone })
    const end = await createField(client, sheet, 'Ends', 'date')
    const now = new Date()
    await page.clock.setFixedTime(now)
    const month = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(now).slice(0, 7)
    // In the field's zone the event starts on the 11th, not the UTC 10th.
    await createRecord(client, sheet, {
      [title.id]: 'Review', [amount.id]: 3, [start.id]: `${month}-10T16:30:00.000Z`, [end.id]: `${month}-12`,
    })
  }
  const view = await createView(client, sheet, 'Calendar', 'calendar')
  await pinEditingLocale(page)
  await injectTokenAndGo(page, token, `/multitable/${sheet}/${view.id}`)
  return view.id
}

test('Calendar uses date-time and date after title and amount without a saved binding', async ({ page, request }) => {
  await openUnconfiguredCalendar(page, request, true)
  await expect(page.locator('.meta-calendar__field-label strong')).toHaveText('Starts', { timeout: 15_000 })
  const days = page.locator('.meta-calendar__cell').filter({
    has: page.locator('.meta-calendar__event-copy', { hasText: 'Review' }),
  })
  await expect(days.locator('.meta-calendar__day-num')).toHaveText(['11', '12'])
  await captureEditingCells(page.locator('.meta-calendar__header'))
})

test('Calendar offers the manual picker for a sheet with only text and number fields', async ({ page, request }) => {
  const viewId = await openUnconfiguredCalendar(page, request, false)
  const picker = page.locator('.meta-calendar__field-select')
  await expect(picker.locator('option')).toHaveText(['— Choose field —', 'Title', 'Amount'], { timeout: 15_000 })
  await expect(picker).toHaveValue('')
  await expect(page.locator('.meta-calendar__grid')).toHaveCount(0)
  await captureEditingCells(picker)

  const saved = page.waitForResponse(response =>
    response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/multitable/views/${viewId}`,
  )
  await picker.selectOption({ label: 'Title' })
  expect((await saved).ok()).toBe(true)
  await page.reload()
  await expect(page.locator('.meta-calendar__field-label strong')).toHaveText('Title', { timeout: 15_000 })
})

test('Seeded product totals recalculate after a quantity edit and survive reload', async ({ page, request }) => {
  const { token, client } = await createEditingClient(request)
  const name = uniqueLabel('seeded-products')
  const base = await createBase(client, name)
  const created = await client.post<{ sheet: Entity }>('/api/multitable/sheets', { baseId: base.id, name, seed: true })
  const { id: sheetId } = requireValue(created.data?.sheet, 'seeded sheet')
  const views = await client.get<{ views: (Entity & { type: string })[] }>(`/api/multitable/views?sheetId=${sheetId}`)
  const grid = requireValue(views.data?.views.find(v => v.type === 'grid'), 'default grid')
  const result = await client.get<{ fields: (Entity & { name: string })[]; rows: CreatedRecord[] }>(
    `/api/multitable/view?sheetId=${sheetId}&viewId=${grid.id}`,
  )
  const { fields, rows } = requireValue(result.data, 'seeded grid')
  const field = (name: string) => requireValue(fields.find(f => f.name === name), name).id
  const [product, qty, price, total] = ['产品名称', '数量', '单价', '总价'].map(field)
  const record = requireValue(rows.find(r => r.data[product] === '产品A'), 'sample product')
  expect(record.data).toMatchObject({ [qty]: 10, [price]: 100, [total]: 1000 })

  await pinEditingLocale(page)
  await injectTokenAndGo(page, token, `/multitable/${sheetId}/${grid.id}`)
  const row = page.locator('.meta-grid__row').filter({
    has: page.getByRole('gridcell', { name: '产品名称', exact: true }).filter({ hasText: '产品A' }),
  })
  const cell = (name: string) => row.getByRole('gridcell', { name, exact: true })
  const amount = cell('总价').locator('.meta-cell-renderer')
  await expect(amount).toHaveText('1000', { timeout: 15_000 })
  const editor = await openEditor(cell('数量'), '10')
  await editor.fill('7')
  await pressAndSave(editor, 'Enter')
  await expect(amount).toHaveText('700')
  const saved = await getRecord(client, sheetId, record.id)
  expect(saved.data).toMatchObject({ [qty]: 7, [price]: 100, [total]: 700 })
  await page.reload()
  await expect(amount).toHaveText('700', { timeout: 15_000 })
  await captureEditingCells(row)
})

test('Chinese inbox shows its controls without an API path', async ({ page, request }) => {
  const { token } = await createEditingClient(request)
  await page.addInitScript(() => localStorage.setItem('metasheet_locale', 'zh-CN'))
  await injectTokenAndGo(page, token, '/multitable/comments/inbox')
  const inbox = page.locator('.mt-comment-inbox')
  await expect(inbox.locator('h1')).toHaveText('多维表格评论收件箱', { timeout: 15_000 })
  await expect(inbox.locator('.mt-comment-inbox__refresh')).toHaveText('刷新')
  await expect(inbox).not.toContainText('/api/')
  await captureEditingCells(inbox.locator('.mt-comment-inbox__header'))
})

test('Chinese public form explains missing access before sign-in', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('metasheet_locale', 'zh-CN'))
  await page.goto(`${FE_BASE_URL}/multitable/public-form/sample/form`)
  const card = page.locator('.public-multitable-form__card')
  await expect(card.locator('h1')).toHaveText('多维表格公开表单', { timeout: 15_000 })
  await expect(card.locator('.public-multitable-form__state-message')).toHaveText('缺少公开表单访问凭证')
  await expect(card.locator('.public-multitable-form__subtitle')).toHaveCount(0)
  await captureEditingCells(card)
})
