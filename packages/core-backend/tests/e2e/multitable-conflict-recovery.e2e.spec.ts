import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page, type Request, type Response } from '@playwright/test'
import { createField, getRecord, patchRecord, seedEditingGrid, trackRequests } from './multitable-helpers'

type SeededGrid = Awaited<ReturnType<typeof seedEditingGrid>>
type Surface = 'grid' | 'drawer'
type CloseTiming = 'close-pending' | 'close-before' | 'grid-closed'

const PATCH_PATH = '/api/multitable/patch'
const VIEW_PATH = '/api/multitable/view'
const LATEST_TEXT = 'Loaded the latest row state'

function drawerField(page: Page, fieldId: string): Locator {
  return page.locator(`input[id="drawer_field_${fieldId}"]`)
}

function reloadLatest(page: Page): Locator {
  return page.getByRole('button', { name: 'Reload latest' })
}

function successToast(page: Page): Locator {
  return page.locator('.meta-toast--success .meta-toast__message').filter({ hasText: LATEST_TEXT })
}

async function viewRow(response: Response, id: string) {
  const { data } = await response.json()
  return data.rows.find((row: { id: string }) => row.id === id)
}

function isPatchPost(response: Response): boolean {
  return response.request().method() === 'POST' && new URL(response.url()).pathname === PATCH_PATH
}

function isViewGet(response: Response): boolean {
  return response.request().method() === 'GET' && new URL(response.url()).pathname === VIEW_PATH
}

async function watchEditing(page: Page, { sheetId, viewId }: SeededGrid) {
  expect(new URL(page.url()).pathname.split('/').at(-1) === viewId).toBe(true)
  const calls = { writes: 0, responses: 0, finished: 0, failed: 0, started: 0 }
  const targets = (request: Request, path: string): boolean => {
    const url = new URL(request.url())
    return request.method() === 'GET'
      && url.pathname === path
      && url.searchParams.get('sheetId') === sheetId
      && url.searchParams.get('viewId') === viewId
  }
  const isView = (request: Request): boolean => targets(request, VIEW_PATH)
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname.replace(/\/$/, '')
    if (request.method() === 'POST' && path === PATCH_PATH) calls.writes += 1
    if (isView(request)) calls.started += 1
  })
  page.on('response', (response) => {
    if (isView(response.request())) calls.responses += 1
  })
  page.on('requestfinished', (request) => {
    if (isView(request)) calls.finished += 1
  })
  page.on('requestfailed', (request) => {
    if (isView(request)) calls.failed += 1
  })
  const counter = await page.locator('.meta-toast-container').evaluateHandle((container, latestText) => {
    const found = new Set<Element>()
    new MutationObserver(() => {
      for (const node of container.querySelectorAll('.meta-toast--success .meta-toast__message')) {
        if (node.textContent?.includes(latestText)) found.add(node)
      }
    }).observe(container, { childList: true, subtree: true })
    return () => found.size
  }, LATEST_TEXT)
  return {
    calls,
    targets,
    isView,
    successCount: () => counter.evaluate((read: () => number) => read()),
    loading: page.locator('.meta-grid__loading'),
  }
}

async function exerciseOffline(page: Page, context: BrowserContext, run: () => Promise<void>): Promise<void> {
  await context.setOffline(true)
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
    await run()
  } finally {
    await context.setOffline(false)
  }
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true)
}

async function beginEditing(
  page: Page,
  seeded: SeededGrid,
  surface: Surface,
): Promise<{ title: Locator; field: Locator }> {
  const title = seeded.cell(seeded.a, seeded.text)
  const field = surface === 'drawer' ? drawerField(page, seeded.text) : title.locator('.meta-cell-editor__input')
  if (surface === 'drawer') {
    await seeded.row(seeded.a).locator('[data-test="grid-open-record"]').click()
  } else {
    await title.dblclick()
  }
  await expect(field).toHaveValue('Alpha')
  return { title, field }
}

async function commitStaleDraft(page: Page, field: Locator, surface: Surface, draft: string): Promise<unknown> {
  const pending = page.waitForResponse(isPatchPost)
  await field.fill(draft)
  if (surface === 'drawer') await field.blur()
  else await field.press('Enter')
  const conflict = await pending
  expect(conflict.status()).toBe(409)
  const body = await conflict.json()
  expect(body.error.code).toBe('VERSION_CONFLICT')
  await expect(reloadLatest(page)).toBeVisible()
  return body.error.serverVersion
}

async function retryOfflineView(
  page: Page,
  request: APIRequestContext,
  context: BrowserContext,
  surface: Surface,
): Promise<void> {
  // Installed before the first view read so Playwright will not satisfy the offline reload from cache.
  await page.route((url) => url.pathname === VIEW_PATH, (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.continue()
  })
  const seeded = await seedEditingGrid(page, request)
  const { client, sheetId, a, text } = seeded
  const watch = await watchEditing(page, seeded)
  const before = await getRecord(client, sheetId, a)
  expect(before.data[text]).toBe('Alpha')
  const { title, field } = await beginEditing(page, seeded, surface)
  await patchRecord(client, sheetId, a, text, 'Updated', before.version)
  const expected = { version: before.version + 1, data: { [text]: 'Updated' } }
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  await commitStaleDraft(page, field, surface, 'Rejected')
  const reload = reloadLatest(page)
  const success = successToast(page)
  const drawer = page.locator('.meta-record-drawer')
  await expect(success).toHaveCount(0)
  await exerciseOffline(page, context, async () => {
    const denied = page.waitForEvent('requestfailed', { predicate: watch.isView, timeout: 12_000 })
    await reload.click()
    const failure = await denied
    expect(Boolean(failure.failure()?.errorText)).toBe(true)
    await expect(watch.loading).toBeVisible()
    await expect.poll(() => watch.calls.failed, { timeout: 14_000, intervals: [50, 100, 250] }).toBe(3)
    await expect(watch.loading).toHaveCount(0, { timeout: 15_000 })
    expect(watch.calls).toEqual({ started: 3, failed: 3, responses: 0, finished: 0, writes: 1 })
    if (surface === 'drawer') await expect(field).toHaveAttribute('aria-invalid', 'true')
    await expect(reload).toBeVisible()
    await expect(title.locator('.meta-cell-renderer')).toHaveText('Alpha')
    if (surface === 'drawer') await expect(field).toHaveValue('Rejected')
    expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
    expect(await watch.successCount()).toBe(0)
  })
  const accepted = page.waitForResponse((response) => watch.isView(response.request()))
  await reload.click()
  const received = await accepted
  expect(received.status()).toBe(200)
  await received.finished()
  expect(await viewRow(received, a)).toMatchObject(expected)
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Updated')
  await expect(success).toBeVisible()
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  await expect(reload).toHaveCount(0)
  if (surface === 'drawer') {
    await expect(field).toHaveValue('Updated')
    await expect(field).not.toHaveAttribute('aria-invalid', 'true')
  }
  expect(await watch.successCount()).toBe(1)
  expect(watch.calls).toEqual({ started: 4, failed: 3, responses: 1, finished: 1, writes: 1 })
  if (surface === 'grid') await expect(drawer).toBeHidden()
}

async function reloadCachedView(
  page: Page,
  request: APIRequestContext,
  context: BrowserContext,
  surface: Surface,
): Promise<void> {
  // Keep routing disabled so Firefox can serve the original view from its HTTP cache.
  const initial = page.waitForResponse(isViewGet)
  const seeded = await seedEditingGrid(page, request)
  const { client, sheetId, a, b, text, cell } = seeded
  const watch = await watchEditing(page, seeded)
  const first = await initial
  const before = await getRecord(client, sheetId, a)
  expect(first.status()).toBe(200)
  expect(await viewRow(first, a)).toMatchObject({
    version: before.version,
    data: { [text]: 'Alpha' },
  })
  const { title, field } = await beginEditing(page, seeded, surface)
  await patchRecord(client, sheetId, a, text, 'Updated', before.version)
  const expected = { version: before.version + 1, data: { [text]: 'Updated' } }
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  const serverVersion = await commitStaleDraft(page, field, surface, 'Rejected')
  expect(serverVersion).toBe(expected.version)
  const reload = reloadLatest(page)
  await exerciseOffline(page, context, async () => {
    const read = page.waitForResponse((response) => watch.isView(response.request()))
    await reload.click()
    const cached = await read
    await cached.finished()
    expect(cached.status()).toBe(200)
    expect(await viewRow(cached, a)).toMatchObject({
      version: before.version,
      data: { [text]: 'Alpha' },
    })
    expect(cached.url() === first.url()).toBe(true)
    expect(await page.evaluate(() => navigator.onLine)).toBe(false)
    expect(cached.fromServiceWorker()).toBe(false)
    await expect(watch.loading).toHaveCount(0)
    await expect(reload).toBeVisible()
    await expect(title.locator('.meta-cell-renderer')).toHaveText('Alpha')
    if (surface === 'drawer') {
      await expect(field).toHaveValue('Rejected')
      await expect(field).toHaveAttribute('aria-invalid', 'true')
    }
    expect(await watch.successCount()).toBe(0)
    expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  })
  const accepted = page.waitForResponse((response) => watch.isView(response.request()))
  await reload.click()
  const current = await accepted
  expect(current.status()).toBe(200)
  expect(await viewRow(current, a)).toMatchObject(expected)
  await expect(title.locator('.meta-cell-renderer')).toHaveText('Updated')
  await expect(cell(b, text)).toHaveText('Beta')
  await expect(reload).toHaveCount(0)
  if (surface === 'drawer') {
    await expect(field).toHaveValue('Updated')
    await expect(field).not.toHaveAttribute('aria-invalid', 'true')
  }
  expect(await watch.successCount()).toBe(1)
  expect(watch.calls).toEqual({ started: 2, finished: 2, responses: 2, failed: 0, writes: 1 })
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
}

async function reloadAfterClose(
  page: Page,
  request: APIRequestContext,
  timing: CloseTiming,
): Promise<void> {
  const seeded = await seedEditingGrid(page, request)
  const { client, sheetId, a, text, cell } = seeded
  const field = drawerField(page, text)
  const close = page.getByRole('button', { name: 'Close record drawer' })
  const gridTitle = cell(a, text)
  const watch = await watchEditing(page, seeded)
  const before = await getRecord(client, sheetId, a)
  expect(before.data[text]).toBe('Alpha')
  await seeded.row(a).locator('[data-test="grid-open-record"]').click()
  await expect(field).toHaveValue('Alpha')
  if (timing === 'grid-closed') {
    await close.click()
    await expect(field).toBeHidden()
    await gridTitle.dblclick()
    await expect(gridTitle.locator('.meta-cell-editor__input')).toHaveValue('Alpha')
  }
  await patchRecord(client, sheetId, a, text, 'from elsewhere', before.version)
  if (timing === 'grid-closed') {
    await commitStaleDraft(page, gridTitle.locator('.meta-cell-editor__input'), 'grid', 'from grid')
  } else {
    await commitStaleDraft(page, field, 'drawer', 'from drawer')
  }
  const reload = reloadLatest(page)
  const drawer = page.locator('.meta-record-drawer')
  if (timing !== 'grid-closed') await expect(drawer).toBeVisible()
  let prompts = 0
  page.on('dialog', async (dialog) => {
    prompts += 1
    await dialog.accept()
  })
  if (timing === 'close-before') {
    await close.click()
    await expect(field).toBeHidden()
  }
  const reads = await trackRequests(page, VIEW_PATH, 'GET')
  const arrived = reads.holdNext()
  const finished = page.waitForResponse((response) => watch.isView(response.request()))
  try {
    await reload.click()
    await arrived
    if (timing === 'close-pending') await close.click()
    await expect(field).toBeHidden()
    await expect(drawer).toBeHidden()
    expect(reads.count()).toBe(1)
  } finally {
    reads.release()
  }
  const response = await finished
  expect(response.status()).toBe(200)
  await response.finished()
  await expect(gridTitle).toContainText('from elsewhere')
  await expect(successToast(page)).toBeVisible()
  expect(await getRecord(client, sheetId, a)).toMatchObject({
    version: before.version + 1,
    data: { [text]: 'from elsewhere' },
  })
  await expect(drawer).toBeHidden()
  await expect(close).toHaveCount(0)
  expect(prompts).toBe(0)
  expect(reads.count()).toBe(1)
  expect(watch.calls).toEqual({ started: 1, failed: 0, responses: 1, finished: 1, writes: 1 })
  expect(await watch.successCount()).toBe(1)
  await expect(reload).toHaveCount(0)
  await expect(field).toBeHidden()
}

test('grid stays on the conflict when the offline view read fails', async ({ page, request, context }) => {
  await retryOfflineView(page, request, context, 'grid')
})

test('drawer keeps the rejected draft when the offline view read fails', async ({ page, request, context }) => {
  await retryOfflineView(page, request, context, 'drawer')
})

test('close-pending: in-flight reload stays closed', async ({ page, request }) => {
  await reloadAfterClose(page, request, 'close-pending')
})

test('close-before: reload after close stays closed', async ({ page, request }) => {
  await reloadAfterClose(page, request, 'close-before')
})

test('grid-closed: grid edit reload stays closed', async ({ page, request }) => {
  await reloadAfterClose(page, request, 'grid-closed')
})

test('record moves outside search results during conflict reload', async ({ page, request }) => {
  const seeded = await seedEditingGrid(page, request)
  const { client, sheetId, a, b, text, row } = seeded
  await page.locator('.meta-toolbar__search-input').fill('Alpha')
  await expect(row(b)).toHaveCount(0)
  const watch = await watchEditing(page, seeded)
  const before = await getRecord(client, sheetId, a)
  expect(before.data[text]).toBe('Alpha')
  const { field } = await beginEditing(page, seeded, 'drawer')
  await patchRecord(client, sheetId, a, text, 'Updated', before.version)
  const expected = { version: before.version + 1, data: { [text]: 'Updated' } }
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  await commitStaleDraft(page, field, 'drawer', 'Rejected')
  const reload = reloadLatest(page)
  const success = successToast(page)
  const recordPath = `/api/multitable/records/${encodeURIComponent(a)}`
  const filteredView = (response: Response): boolean => {
    return watch.isView(response.request()) && new URL(response.url()).searchParams.get('search') === 'Alpha'
  }
  let injecting = true
  let recordReads = 0
  let failedGets = 0
  page.on('requestfailed', (attempt) => {
    if (watch.targets(attempt, recordPath)) failedGets += 1
  })
  await page.route((url) => url.pathname === recordPath, (route) => {
    if (!watch.targets(route.request(), recordPath)) return route.fallback()
    recordReads += 1
    if (injecting) {
      return route.abort('internetdisconnected')
    }
    return route.continue()
  })
  const read = page.waitForResponse(filteredView)
  await reload.click()
  const response = await read
  expect(response.status()).toBe(200)
  expect((await response.json()).data.rows).toEqual([])
  await expect(watch.loading).toBeVisible()
  await expect.poll(() => failedGets, { timeout: 14_000, intervals: [100, 250] }).toBe(3)
  await expect(watch.loading).toHaveCount(0, { timeout: 15_000 })
  expect(await watch.successCount()).toBe(0)
  expect(recordReads).toBe(3)
  await expect(row(a)).toBeVisible()
  await expect(field).toBeVisible()
  await expect(field).toHaveValue('Rejected')
  await expect(reload).toBeVisible()
  await expect(success).toHaveCount(0)
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  injecting = false
  const pageAgain = page.waitForResponse(filteredView)
  const copy = page.waitForResponse((attempt) => watch.targets(attempt.request(), recordPath))
  await reload.click()
  const [list, record] = await Promise.all([pageAgain, copy])
  expect(list.status()).toBe(200)
  expect((await list.json()).data.rows).toEqual([])
  expect(record.status()).toBe(200)
  expect(recordReads).toBe(4)
  expect((await record.json()).data.record).toMatchObject({ id: a, ...expected })
  await expect(row(a)).toHaveCount(0)
  await expect(success).toBeVisible()
  await expect(reload).toHaveCount(0)
  await expect(field).toHaveValue('Updated')
  await expect(field).not.toHaveAttribute('aria-invalid', 'true')
  expect(await getRecord(client, sheetId, a)).toMatchObject(expected)
  expect(watch.calls).toEqual({ started: 2, failed: 0, responses: 2, finished: 2, writes: 1 })
  expect(await watch.successCount()).toBe(1)
})

test('resolving a title conflict keeps the independent validation draft until corrected', async ({ page, request }) => {
  const seeded = await seedEditingGrid(page, request)
  const { sheetId, client, row, cell, a, b, text } = seeded
  const { id: code } = await createField(client, sheetId, 'Code', 'barcode')
  const original = await getRecord(client, sheetId, a)
  await patchRecord(client, sheetId, a, code, 'ok', original.version)
  await page.reload()
  await expect(cell(a, text)).toHaveText('Alpha')
  const version = original.version + 1
  const verify = async (storedVersion: number, title: string, value: string): Promise<void> => {
    expect(await getRecord(client, sheetId, a)).toMatchObject({
      version: storedVersion,
      data: { [text]: title, [code]: value },
    })
  }
  await verify(version, 'Alpha', 'ok')
  const watch = await watchEditing(page, seeded)
  await row(a).locator('[data-test="grid-open-record"]').click()
  const alert = (fieldId: string): Locator => page.locator(
    `[data-test="drawer-field-error"][data-field-id="${fieldId}"][role="alert"]`,
  )
  const title = drawerField(page, text)
  const barcode = drawerField(page, code)
  await expect(title).toHaveValue('Alpha')
  await expect(barcode).toHaveValue('ok')
  const edit = async (locator: Locator, value: string, status: number, error?: string): Promise<void> => {
    const received = page.waitForResponse(isPatchPost)
    await locator.fill(value)
    await locator.blur()
    const res = await received
    expect(res.status()).toBe(status)
    const body = await res.json()
    if (error) expect(body.error.code).toBe(error)
    else expect(body.ok).toBe(true)
  }
  const invalid = 'x'.repeat(257)
  const kept = async (): Promise<void> => {
    await expect(barcode).toHaveValue(invalid)
    await expect(barcode).toHaveAttribute('aria-invalid', 'true')
    await expect(alert(code)).toBeVisible()
    await expect(alert(code)).toContainText('256')
    expect((await barcode.getAttribute('aria-describedby'))?.split(' ')).toContain(await alert(code).getAttribute('id'))
  }
  await edit(barcode, invalid, 400, 'VALIDATION_ERROR')
  await kept()
  await verify(version, 'Alpha', 'ok')
  await patchRecord(client, sheetId, a, text, 'Updated', version)
  await verify(version + 1, 'Updated', 'ok')
  await edit(title, 'Rejected', 409, 'VERSION_CONFLICT')
  const reload = reloadLatest(page)
  await expect(reload).toBeVisible()
  await expect(alert(text)).toBeVisible()
  await expect(title).toHaveValue('Rejected')
  await kept()
  const read = page.waitForResponse((response) => watch.isView(response.request()))
  await reload.click()
  const result = await read
  expect(result.status()).toBe(200)
  expect(await viewRow(result, a)).toMatchObject({
    version: version + 1,
    data: { [text]: 'Updated', [code]: 'ok' },
  })
  await expect(title).toHaveValue('Updated')
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(alert(text)).toHaveCount(0)
  await expect(reload).toHaveCount(0)
  await expect(cell(a, text)).toHaveText('Updated')
  await expect(cell(b, text)).toHaveText('Beta')
  await kept()
  await verify(version + 1, 'Updated', 'ok')
  expect(watch.calls.writes).toBe(2)
  expect(await watch.successCount()).toBe(1)
  const corrected = 'y'.repeat(256)
  await edit(barcode, corrected, 200)
  await expect(alert(code)).toHaveCount(0)
  await expect(barcode).not.toHaveAttribute('aria-invalid', 'true')
  await expect(barcode).toHaveValue(corrected)
  await verify(version + 2, 'Updated', corrected)
  expect(watch.calls).toEqual({ writes: 3, failed: 0, responses: 1, started: 1, finished: 1 })
})

if (process.env.EDITING_BROWSER === 'firefox') {
  test('drawer offline reload uses the cached view then the persisted row', async ({ page, request, context }) => {
    await reloadCachedView(page, request, context, 'drawer')
  })

  test('grid offline reload uses the cached view then the persisted row', async ({ page, request, context }) => {
    await reloadCachedView(page, request, context, 'grid')
  })
}
