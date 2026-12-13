import { expect, test, type Locator, type Page } from '@playwright/test'
import { captureEditingCells, getRecord, seedEditingGrid, trackRequests } from './multitable-helpers'

type Grid = Awaited<ReturnType<typeof seedEditingGrid>>

function file(name: string) {
  return { name, mimeType: 'text/plain', buffer: Buffer.from('Small editing fixture') }
}

async function uploadedId(page: Page, name: string): Promise<string> {
  const response = await page.waitForResponse(res =>
    res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/multitable/attachments',
  )
  expect(response.status()).toBe(201)
  const { attachment } = (await response.json()).data
  expect(attachment.filename).toBe(name)
  expect(attachment.id).toMatch(/\S+/)
  return attachment.id
}

async function upload(page: Page, input: Locator, name: string) {
  const [id] = await Promise.all([uploadedId(page, name), input.setInputFiles(file(name))])
  return id
}

async function storedFiles(grid: Grid, recordId: string) {
  const { data } = await getRecord(grid.client, grid.sheetId, recordId)
  return data[grid.attachment]
}

test('the drawer lists an uploaded file and removes it from the record', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { a, row, attachment } = grid
  expect((await storedFiles(grid, a)) ?? []).toEqual([])
  await row(a).locator('[data-test="grid-open-record"]').click()
  await page.getByRole('tab', { name: 'Attachments', exact: true }).click()
  const group = page.locator(`[data-test="attachments-panel-group"][data-field-id="${attachment}"]`)
  const name = 'drawer.txt'
  const id = await upload(page, group.locator('input[type="file"]'), name)
  await expect.poll(() => storedFiles(grid, a)).toEqual([id])
  await expect(group.locator('.meta-attachment-list__name')).toHaveText(name)

  await group.locator('.meta-attachment-list__remove').click()
  await expect.poll(() => storedFiles(grid, a)).toEqual([])
  await expect(group.locator('.meta-attachment-list__empty')).toBeVisible()
})

test('the grid file editor uploads a file and removes it from the record', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { b, cell, attachment } = grid
  expect((await storedFiles(grid, b)) ?? []).toEqual([])
  const files = cell(b, attachment)
  await files.dblclick()
  const name = 'grid.txt'
  const id = await upload(page, files.locator('input[type="file"]'), name)
  await expect.poll(() => storedFiles(grid, b)).toEqual([id])
  await expect(files.locator('.meta-attachment-list__name')).toHaveText(name)
  await captureEditingCells(files)

  // Upload closes the editor. Reopen it in the cell padding to avoid the download button.
  await files.dblclick({ position: { x: 4, y: 4 } })
  await files.locator('.meta-attachment-list__remove').click()
  await expect.poll(() => storedFiles(grid, b)).toEqual([])
  await expect(files.locator('.meta-attachment-list__name')).toHaveCount(0)
})

test('a pending drawer upload stays with the original record after navigation', async ({ page, request }) => {
  const grid = await seedEditingGrid(page, request)
  const { a, b, row, attachment, text } = grid
  const before = await storedFiles(grid, b)
  expect(before ?? []).toEqual([])
  expect((await storedFiles(grid, a)) ?? []).toEqual([])
  await row(a).locator('[data-test="grid-open-record"]').click()
  const title = page.locator(`input[id="drawer_field_${text}"]`)
  await expect(title).toHaveValue('Alpha')
  const field = page.locator(`.meta-record-drawer__field[data-field-id="${attachment}"]`)
  const uploads = await trackRequests(page, '**/api/multitable/attachments', 'POST')
  const held = uploads.holdNext()
  const name = 'original-row.txt'
  let receipt: Promise<string>
  try {
    await field.locator('input[type="file"]').setInputFiles(file(name))
    await held
    await page.getByRole('button', { name: /^(Previous|Next) record$/, disabled: false }).click()
    await expect(title).toHaveValue('Beta')
    receipt = uploadedId(page, name)
  } finally {
    uploads.release()
  }
  const id = await receipt
  await expect.poll(() => storedFiles(grid, a)).toEqual([id])
  expect(await storedFiles(grid, b)).toEqual(before)
  await expect(field.locator('.meta-attachment-list__name')).toHaveCount(0)
})
