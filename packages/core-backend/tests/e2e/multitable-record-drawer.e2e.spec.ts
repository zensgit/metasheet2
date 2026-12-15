import { expect, test, type Locator, type Page } from '@playwright/test'
import { API_BASE_URL, captureEditingCells, getRecord, patchRecord, seedEditingGrid, trackRequests } from './multitable-helpers'

type Grid = Awaited<ReturnType<typeof seedEditingGrid>>

function drawerInput(page: Page, fieldId: string) {
  return page.locator(`input[id="drawer_field_${fieldId}"]`)
}

async function openDrawer(page: Page, grid: Grid) {
  await grid.row(grid.a).locator('[data-test="grid-open-record"]').click()
  const title = drawerInput(page, grid.text)
  await expect(title).toHaveValue('Alpha')
  return title
}

async function commit(input: Locator, value: string) {
  await input.fill(value)
  await input.blur()
}

test('a saved drawer edit is visible in the grid after closing the drawer', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { client, sheetId, a, text, cell } = grid
  const before = await getRecord(client, sheetId, a)
  expect(before.data[text]).toBe('Alpha')
  const title = await openDrawer(page, grid)
  await commit(title, 'Edited in drawer')
  await expect.poll(() => getRecord(client, sheetId, a)).toMatchObject({
    data: { [text]: 'Edited in drawer' }, version: before.version + 1,
  })
  await page.getByRole('button', { name: 'Close record drawer' }).click()
  await expect(title).toBeHidden()
  await expect(cell(a, text)).toContainText('Edited in drawer')
  await captureEditingCells(grid.row(a))
})

test('drawer saves a date and a number when the first write is still pending', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { client, sheetId, a, date, number } = grid
  const before = await getRecord(client, sheetId, a)
  expect(before.data).toMatchObject({ [date]: '2026-01-01', [number]: 1 })
  await openDrawer(page, grid)
  const dateInput = drawerInput(page, date)
  const amount = drawerInput(page, number)
  await expect(dateInput).toHaveValue('2026-01-01')
  await expect(amount).toHaveValue('1')

  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const held = patches.holdNext()
  try {
    await commit(dateInput, '2026-02-14')
    await held
    await commit(amount, '42')
    expect(patches.count()).toBe(1)
  } finally {
    patches.release()
  }
  await expect.poll(() => getRecord(client, sheetId, a)).toMatchObject({
    data: { [date]: '2026-02-14', [number]: 42 }, version: before.version + 2,
  })
  expect(patches.count()).toBe(2)
})

test('switching records while saving keeps each drawer edit on its original row', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { client, sheetId, a, b, text } = grid
  const titles = async () => Promise.all([a, b].map(async id => (await getRecord(client, sheetId, id)).data[text]))
  expect(await titles()).toEqual(['Alpha', 'Beta'])
  const title = await openDrawer(page, grid)
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const held = patches.holdNext()
  try {
    await commit(title, 'Edited Alpha')
    await held
    // The two rows may be returned in either order.
    await page.getByRole('button', { name: /^(Previous|Next) record$/, disabled: false }).click()
    await expect(title).toHaveValue('Beta')
    await commit(title, 'Edited Beta')
    await expect.poll(() => patches.count()).toBe(2)
  } finally {
    patches.release()
  }
  await expect.poll(titles).toEqual(['Edited Alpha', 'Edited Beta'])
})

async function overwriteTitle(grid: Grid) {
  const { client, sheetId, a, text } = grid
  const before = await getRecord(client, sheetId, a)
  expect(before.data[text]).toBe('Alpha')
  await patchRecord(client, sheetId, a, text, 'from elsewhere', before.version)
  const updated = await getRecord(client, sheetId, a)
  expect(updated.data[text]).toBe('from elsewhere')
  expect(updated.version).toBe(before.version + 1)
  return updated.version
}

async function rejectEdit(page: Page, grid: Grid, version: number, save: () => Promise<void>) {
  const { client, sheetId, a, text } = grid
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/multitable/patch'),
    save(),
  ])
  expect(response.status()).toBe(409)
  expect((await response.json()).error.code).toBe('VERSION_CONFLICT')
  const banner = page.locator('.mt-workbench__conflict[role="alert"]')
  await expect(banner).toBeVisible()
  expect(await getRecord(client, sheetId, a)).toMatchObject({ data: { [text]: 'from elsewhere' }, version })
  return banner
}

async function rejectAndReload(page: Page, grid: Grid, version: number, save: () => Promise<void>) {
  const banner = await rejectEdit(page, grid, version, save)
  await banner.getByRole('button', { name: 'Reload latest' }).click()
  await expect(grid.cell(grid.a, grid.text)).toContainText('from elsewhere')
}

test('a drawer conflict preserves the newer title and reloads it into the field', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const title = await openDrawer(page, grid)
  const version = await overwriteTitle(grid)
  await expect(title).toHaveValue('Alpha')
  await rejectAndReload(page, grid, version, () => commit(title, 'from drawer'))
  await captureEditingCells(title)
  await expect(title).toHaveValue('from elsewhere')
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(page.locator('.mt-workbench__conflict')).toHaveCount(0)
  expect(await getRecord(grid.client, grid.sheetId, grid.a)).toMatchObject({
    data: { [grid.text]: 'from elsewhere' }, version,
  })
})

test('a grid conflict preserves the newer title and reloads it into the cell', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const cell = grid.cell(grid.a, grid.text)
  await cell.dblclick()
  const editor = cell.locator('.meta-cell-editor__input[type="text"]')
  await expect(editor).toHaveValue('Alpha')
  const version = await overwriteTitle(grid)
  await expect(editor).toHaveValue('Alpha')
  await editor.fill('from grid')
  await rejectAndReload(page, grid, version, () => editor.press('Enter'))
})

test('reloading a drawer conflict hides a row the editor can no longer read', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request, 'editor')
  const { client, sheetId, viewId, a, b, text } = grid
  const title = await openDrawer(page, grid)
  const version = await overwriteTitle(grid)
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  const banner = await rejectEdit(page, grid, version, () => commit(title, 'from drawer'))
  await expect(title).toHaveValue('from drawer')
  await expect(title).toHaveAttribute('aria-invalid', 'true')
  const drawer = page.locator('.meta-record-drawer')
  await expect(drawer).toBeVisible()

  // Apply a real rule to just this test's sheet after the editor has seen the conflict.
  const sheet = `${API_BASE_URL}/api/multitable/sheets/${sheetId}`
  const headers = { Authorization: `Bearer ${grid.token}` }
  const rules = [{ id: 'deny-a', fieldId: text, operator: 'eq', value: 'from elsewhere', effect: 'deny_read' }]
  const rule = await request.put(`${sheet}/conditional-rules`, { headers, data: { rules }, maxRedirects: 0 })
  expect(rule.status()).toBe(200)
  const flag = await request.put(`${sheet}/row-level-read-deny`, { headers, data: { enabled: true }, maxRedirects: 0 })
  expect(flag.status()).toBe(200)

  // Remember even a success toast that disappears while the UI assertions are waiting.
  const sawSuccess = await page.locator('.meta-toast-container').evaluateHandle(container => {
    let seen = false
    const observer = new MutationObserver(() => {
      if (container.querySelector('.meta-toast--success')) seen = true
    })
    observer.observe(container, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      return seen
    }
  })
  const read = (path: string) => page.waitForResponse(response => {
    const { pathname, searchParams } = new URL(response.url())
    return response.request().method() === 'GET' && pathname === path
      && searchParams.get('sheetId') === sheetId && searchParams.get('viewId') === viewId
  })
  const [view, denied] = await Promise.all([
    read('/api/multitable/view'),
    read(`/api/multitable/records/${a}`),
    banner.getByRole('button', { name: 'Reload latest' }).click(),
  ])
  expect(view.status()).toBe(200)
  expect((await view.json()).data.rows.map((row: { id: string }) => row.id)).toEqual([b])
  expect(denied.status()).toBe(403)
  const body = await denied.json()
  expect(body.error.code).toBe('FORBIDDEN')
  expect(body).not.toHaveProperty('data')
  await Promise.all([
    expect.soft(grid.row(a)).toHaveCount(0),
    expect.soft(drawer).toBeHidden(),
    expect.soft(banner).toBeHidden(),
  ])
  await expect(grid.cell(b, text)).toBeVisible()
  await expect(grid.cell(b, text)).toHaveText('Beta')
  expect.soft(await page.locator('.meta-grid__row').count()).toBe(1)
  expect(await sawSuccess.evaluate(finish => finish())).toBe(false)
  expect(patches.count()).toBe(1)
  expect(await getRecord(client, sheetId, a)).toMatchObject({ data: { [text]: 'from elsewhere' }, version })
})
