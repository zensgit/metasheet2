import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import {
  AUTH_STORAGE_KEYS,
  captureEditingCells,
  getRecord,
  makeAuthClient,
  resolveSecondE2EAuthToken,
  seedEditingGrid,
  trackRequests,
  type AuthClient,
} from './multitable-helpers'

async function openGrid(page: Page, request: APIRequestContext) {
  const { client, sheetId, a, text, number, cell } = await seedEditingGrid(page, request)
  const read = () => getRecord(client, sheetId, a)
  const { data, version } = await read()
  expect(data).toMatchObject({ [text]: 'Alpha', [number]: 1 })
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')
  return { client, read, version, patches, text, number, title: cell(a, text), amount: cell(a, number) }
}

async function secondAccount(request: APIRequestContext, first: AuthClient) {
  const token = await resolveSecondE2EAuthToken(request)
  const [a, b] = await Promise.all([first, makeAuthClient(request, token)].map(async (client) => {
    const me = await client.get<{ user: { id: string } }>('/api/auth/me').catch(() => null)
    return me?.data?.user?.id
  }))
  expect(Boolean(a && b && a !== b), 'Both accounts must be valid and distinct').toBe(true)
  return token
}

async function switchAccount(page: Page, token: string) {
  await page.evaluate(({ keys, value }) => {
    for (const key of keys) localStorage.setItem(key, value)
  }, { keys: [...AUTH_STORAGE_KEYS], value: token })
}

async function edit(cell: Locator, previous: string, value: string) {
  await cell.dblclick()
  const editor = cell.locator('input.meta-cell-editor__input')
  await expect(editor).toHaveValue(previous)
  await editor.fill(value)
  await expect(editor).toHaveValue(value)
  await editor.press('Enter')
  await expect(editor).toHaveCount(0)
}

async function queueTwoEdits(grid: Awaited<ReturnType<typeof openGrid>>, switchTo?: string) {
  const { patches, title, amount } = grid
  const first = patches.holdNext()
  try {
    await edit(title, 'Alpha', 'First edit')
    await first
    await edit(amount, '1', '42')
    await expect(amount.locator('.meta-cell-renderer')).toHaveText('42')
    expect(patches.count()).toBe(1)
    if (switchTo) await switchAccount(title.page(), switchTo)
  } finally {
    patches.release()
  }
}

test('Two queued edits both save when the account stays the same', async ({ page, request }) => {
  const grid = await openGrid(page, request)
  await queueTwoEdits(grid)
  await expect.poll(grid.read).toMatchObject({
    data: { [grid.text]: 'First edit', [grid.number]: 42 },
    version: grid.version + 2,
  })
  expect(grid.patches.count()).toBe(2)
  await captureEditingCells(grid.amount)
})

test('Switching accounts prevents the queued edit from being sent', async ({ page, request }) => {
  const grid = await openGrid(page, request)
  const other = await secondAccount(request, grid.client)
  await queueTwoEdits(grid, other)
  await expect(page.locator('.meta-toast--error .meta-toast__message')).toHaveText(
    'You switched accounts, so this change was not saved. Refresh the page and try again.',
  )
  expect(await grid.read()).toMatchObject({
    data: { [grid.text]: 'First edit', [grid.number]: 1 },
    version: grid.version + 1,
  })
  expect(grid.patches.count()).toBe(1)
})

test('A new edit after switching accounts cannot save on the still-open grid', async ({ page, request }) => {
  const { client, read, title, text, patches, version } = await openGrid(page, request)
  const other = await secondAccount(request, client)
  await edit(title, 'Alpha', 'Saved')
  await expect.poll(read).toMatchObject({ data: { [text]: 'Saved' }, version: version + 1 })
  expect(patches.count()).toBe(1)

  await switchAccount(page, other)
  await edit(title, 'Saved', 'After switch')
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Saved')
  expect(await read()).toMatchObject({ data: { [text]: 'Saved' }, version: version + 1 })
  expect(patches.count()).toBe(1)
})

test('Keeps a queued edit when a late reply arrives after an organization change', async ({ page, request }) => {
  const { read, title, amount, text, number, version, patches } = await openGrid(page, request)
  const held = patches.holdNext()
  try {
    await edit(title, 'Alpha', 'First edit')
    await held

    await edit(amount, '1', '42')
    await expect(amount.locator('.meta-cell-renderer')).toHaveText('42')

    const previousTenantId = await page.evaluate(() => {
      const previous = localStorage.getItem('tenantId')
      localStorage.setItem('tenantId', 'synthetic-other-organization')
      return previous
    })

    try {
      await edit(amount, '42', '99')
      await expect(amount.locator('.meta-cell-renderer')).toHaveText('42')
      expect(patches.count()).toBe(1)
    } finally {
      await page.evaluate((tenantId) => {
        if (tenantId === null) {
          localStorage.removeItem('tenantId')
        } else {
          localStorage.setItem('tenantId', tenantId)
        }
      }, previousTenantId)
    }
  } finally {
    patches.release()
  }

  await expect.poll(read).toMatchObject({
    data: {
      [text]: 'First edit',
      [number]: 42,
    },
    version: version + 2,
  })
  expect(patches.count()).toBe(2)
})
