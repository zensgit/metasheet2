import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { captureEditingCells, getRecord, seedEditingGrid, trackRequests } from './multitable-helpers'

async function openGrid(page: Page, request: APIRequestContext) {
  const { client, sheetId, a, text, number, date, cell } = await seedEditingGrid(page, request)
  const read = () => getRecord(client, sheetId, a)
  const initial = await read()
  expect(initial.data).toMatchObject({ [text]: 'Alpha', [number]: 1 })
  return { read, initial, text, number, title: cell(a, text), amount: cell(a, number), dateCell: cell(a, date) }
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
  const { amount, number, dateCell, read, initial } = await openGrid(page, request)
  const editor = await openEditor(amount, '1')
  await editor.fill('42')
  await pressAndSave(editor, 'Tab')
  await expect(dateCell).toHaveClass(/meta-grid__cell--focused/)
  expect(await read()).toMatchObject({ data: { [number]: 42 }, version: initial.version + 1 })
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
