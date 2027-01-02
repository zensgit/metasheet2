import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import {
  AUTH_STORAGE_KEYS,
  captureEditingCells,
  createView,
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

async function startCalendarDrag(page: Page, target: Locator) {
  const viewport = { width: 1920, height: 1200 }
  await page.setViewportSize(viewport)
  const source = page.locator('.meta-calendar__event').filter({ hasText: 'Alpha' })
  const sourceText = source.locator('.meta-calendar__event-copy')
  await expect(source).toHaveAttribute('draggable', 'true')
  await expect(sourceText).toBeVisible()
  await expect(target).toBeVisible()
  await sourceText.scrollIntoViewIfNeeded()
  await target.scrollIntoViewIfNeeded()

  const readBoxes = async () => {
    const [sourceBox, targetBox] = await Promise.all([sourceText.boundingBox(), target.boundingBox()])
    return sourceBox && targetBox ? { sourceBox, targetBox } : null
  }
  const nextLayoutFrame = () => page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await expect.poll(async () => {
    const before = await readBoxes()
    if (!before) return false
    await nextLayoutFrame()
    const after = await readBoxes()
    return after !== null && JSON.stringify(before) === JSON.stringify(after)
  }).toBe(true)

  const boxes = await readBoxes()
  if (!boxes) throw new Error('Calendar drag endpoints must be visible')
  const { sourceBox, targetBox } = boxes
  for (const box of [sourceBox, targetBox]) {
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
  }

  const from = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 }
  const targetX = targetBox.x + targetBox.width / 2
  const targetY = targetBox.y + targetBox.height / 2
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 8, from.y + 8, { steps: 4 })
  await page.mouse.move(targetX - 4, targetY, { steps: 10 })
  await page.mouse.move(targetX + 4, targetY, { steps: 2 })
  await expect(target).toHaveClass(/meta-calendar__cell--drag-over/)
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

test('Calendar drag started before an account switch cannot write on the new calendar', async ({ page, request }) => {
  await page.clock.setFixedTime(new Date('2026-01-15T12:00:00.000Z'))
  const grid = await seedEditingGrid(page, request)
  const calendar = await createView(grid.client, grid.sheetId, 'Calendar', 'calendar', {
    dateFieldId: grid.date,
    titleFieldId: grid.text,
  })
  await page.goto(`/multitable/${grid.sheetId}/${calendar.id}`)
  const calendarGrid = page.locator('.meta-calendar__grid')
  await expect(calendarGrid).toBeVisible()
  await expect(page.locator('.meta-calendar__event').filter({ hasText: 'Alpha' })).toBeVisible()
  const previousCalendar = await calendarGrid.elementHandle()
  expect(previousCalendar).not.toBeNull()

  const initial = await getRecord(grid.client, grid.sheetId, grid.a)
  const other = await secondAccount(request, grid.client)
  const secondClient = makeAuthClient(request, other)
  expect(await getRecord(secondClient, grid.sheetId, grid.a)).toMatchObject({
    id: grid.a,
    version: initial.version,
    data: { [grid.date]: '2026-01-01' },
  })

  type PatchBody = {
    sheetId?: string
    viewId?: string
    changes?: Array<{ recordId?: string, fieldId?: string, value?: unknown, expectedVersion?: number }>
  }
  const mutations: PatchBody[] = []
  let rejectMutations = true
  let sentAsSecondAccount = false
  await page.route(url => url.pathname === '/api/multitable/patch' || url.pathname === '/api/multitable/patch/', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue()
      return
    }
    sentAsSecondAccount = route.request().headers().authorization === `Bearer ${other}`
    mutations.push(route.request().postDataJSON() as PatchBody)
    if (rejectMutations) {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Synthetic stale-drag rejection' } }),
      })
      return
    }
    await route.continue()
  })

  const target = page.locator('.meta-calendar__cell:not(.meta-calendar__cell--outside)').filter({
    has: page.locator('.meta-calendar__day-num', { hasText: /^20$/ }),
  })
  await startCalendarDrag(page, target)
  await switchAccount(page, other)

  const refreshed = page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === 'GET' && url.pathname === '/api/multitable/view'
      && url.searchParams.get('viewId') === calendar.id && url.searchParams.get('search') === 'Alpha'
      && response.request().headers().authorization === `Bearer ${other}`
  })
  await page.evaluate(() => {
    const search = document.querySelector<HTMLInputElement>('.meta-toolbar__search-input')
    if (!search) throw new Error('Calendar search input is required')
    search.value = 'Alpha'
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect((await refreshed).ok()).toBe(true)
  await expect(page.locator('.meta-calendar__event').filter({ hasText: 'Alpha' })).toBeVisible()
  expect(await getRecord(secondClient, grid.sheetId, grid.a)).toMatchObject({
    id: grid.a,
    version: initial.version,
    data: { [grid.date]: '2026-01-01' },
  })

  await target.dispatchEvent('drop')
  await page.mouse.up()
  expect(await getRecord(secondClient, grid.sheetId, grid.a)).toMatchObject({
    id: grid.a,
    version: initial.version,
    data: { [grid.date]: '2026-01-01' },
  })
  expect(mutations).toEqual([])
  expect(await previousCalendar!.evaluate(element => element.isConnected)).toBe(false)

  rejectMutations = false
  await startCalendarDrag(page, target)
  await page.mouse.up()
  await expect.poll(() => mutations.length).toBe(1)
  await expect.poll(() => getRecord(secondClient, grid.sheetId, grid.a)).toMatchObject({
    id: grid.a,
    version: initial.version + 1,
    data: { [grid.date]: '2026-01-20' },
  })
  expect(mutations).toHaveLength(1)
  expect(sentAsSecondAccount).toBe(true)
  expect(mutations[0]).toEqual({
    sheetId: grid.sheetId,
    viewId: calendar.id,
    changes: [{
      recordId: grid.a,
      fieldId: grid.date,
      value: '2026-01-20',
      expectedVersion: initial.version,
    }],
  })
})

test('calendar drawer reuses the authorized range and drops date badges after a denied read', async ({ page, request }) => {
  await page.clock.setFixedTime(new Date('2026-01-15T12:00:00.000Z'))
  await page.setViewportSize({ width: 1440, height: 900 })
  const grid = await seedEditingGrid(page, request)
  const calendar = await createView(grid.client, grid.sheetId, 'Calendar', 'calendar', {
    dateFieldId: grid.date, titleFieldId: grid.text,
  })
  const me = await grid.client.get<{ user: { id: string } }>('/api/auth/me')
  const userId = me.data?.user?.id
  expect(Boolean(userId)).toBe(true)
  const before = await getRecord(grid.client, grid.sheetId, grid.a)
  const patches = await trackRequests(page, '/api/multitable/patch', 'POST')

  // This editing lane starts without plugins. Only the existing attendance GET is synthetic.
  const endpoint = '/api/attendance/effective-calendar'
  const reads: boolean[] = []
  const readRanges: Array<[string, string]> = []
  let denied = false
  let fresh = false
  let holdFreshRead = false
  let releaseFreshRead!: () => void
  const freshReadReleased = new Promise<void>(resolve => { releaseFreshRead = resolve })
  let unexpected = 0
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    if (path.startsWith('/api/') && /calendar|holiday/i.test(path) && path !== endpoint) unexpected++
  })
  await page.route(url => url.pathname === endpoint, async route => {
    const req = route.request()
    const query = new URL(req.url()).searchParams
    const from = query.get('from') ?? ''
    const to = query.get('to') ?? ''
    reads.push(req.method() === 'GET' && query.get('userId') === userId &&
      req.headers().authorization === `Bearer ${grid.token}` && Boolean(from && to))
    readRanges.push([from, to])
    if (denied) {
      await route.fulfill({ status: 403, json: { ok: false, error: { code: 'FORBIDDEN' } } })
      return
    }
    const base = { source: 'manual', isWorkingDay: false, name: fresh ? 'Fresh synthetic holiday' : 'Synthetic holiday' }
    const holiday = { kind: 'holiday', source: 'manual', isWorkingDay: false, label: base.name }
    const working = { source: 'user', isWorkingDay: true, label: fresh ? 'Fresh synthetic override' : 'Synthetic override' }
    const rule = { source: 'rule', isWorkingDay: false }
    const items = [
      { date: '2026-01-01', base, effective: { source: 'manual', isWorkingDay: false, label: base.name }, layers: [holiday], overlays: [] },
      { date: '2026-01-03', base, effective: working, layers: [holiday, { kind: 'calendar_policy', ...working }], overlays: [] },
      { date: '2026-01-04', base: rule, effective: rule, layers: [{ kind: 'base_rule', ...rule }], overlays: [] },
    ].filter(item => item.date >= from && item.date <= to)
    if (holdFreshRead) {
      holdFreshRead = false
      await freshReadReleased
    }
    await route.fulfill({ json: { ok: true, data: { mode: 'userId', from, to, timezone: 'UTC', items } } })
  })

  // Plain event selection only moves the cursor. Use the supported record deep link to open the inspector.
  await page.goto(`/multitable/${grid.sheetId}/${calendar.id}?recordId=${encodeURIComponent(grid.a)}`)
  await expect(page.locator('.meta-calendar__holiday--rest')).toHaveCount(1)
  await expect(page.locator('.meta-calendar__holiday--working.meta-calendar__holiday--overridden')).toHaveCount(1)
  const input = page.locator(`input[id="drawer_field_${grid.date}"]`)
  const panel = page.locator('[data-ms-date-popup]')
  const day = (iso: string) => panel.locator(`[data-date="${iso}"]`)
  const rest = day('2026-01-01')
  const work = day('2026-01-03')
  await input.click()
  await expect(rest).toHaveAccessibleName(/January 1, 2026.*\brest\b/i)
  await expect(work).toHaveAccessibleName(/January 3, 2026.*\bwork(ing)?\b/i)
  await expect(day('2026-01-04')).toHaveAccessibleName('January 4, 2026')
  await captureEditingCells(panel)
  await panel.getByRole('button', { name: 'Next month' }).click()
  await expect(day('2026-02-14')).toHaveAccessibleName('February 14, 2026')
  await panel.getByRole('button', { name: 'Previous month' }).click()
  await expect(work).toHaveAccessibleName(/\bwork(ing)?\b/i)
  await rest.click()
  await expect(input).toBeFocused()
  await expect(panel).toBeHidden()
  await expect(input).toHaveValue('2026-01-01')
  expect(reads).toEqual([true])

  // A same-range permission refresh drops the old badges immediately and shares one fresh read with the open drawer.
  fresh = true
  holdFreshRead = true
  const urlBeforeRefresh = page.url()
  await page.evaluate(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions', storageArea: window.localStorage }))
  })
  try {
    await expect.poll(() => reads.length).toBe(2)
    expect(reads).toEqual([true, true])
    expect(readRanges[1]).toEqual(readRanges[0])
    await expect(page.locator('.meta-calendar__holiday')).toHaveCount(0)
    await input.click()
    await expect(rest).toHaveAccessibleName('January 1, 2026')
    await expect(work).toHaveAccessibleName('January 3, 2026')
  } finally {
    releaseFreshRead()
  }
  await expect(page.locator('.meta-calendar__holiday--rest .meta-calendar__holiday-title')).toHaveText('Fresh synthetic holiday')
  await expect(page.locator('.meta-calendar__holiday--working.meta-calendar__holiday--overridden .meta-calendar__holiday-title'))
    .toHaveText('Fresh synthetic override')
  await expect(rest).toHaveAccessibleName(/January 1, 2026.*\brest\b/i)
  await expect(work).toHaveAccessibleName(/January 3, 2026.*\bwork(ing)?\b/i)
  expect(page.url()).toBe(urlBeforeRefresh)
  expect(reads).toEqual([true, true])
  await rest.click()
  await expect(panel).toBeHidden()

  // Host navigation still reads each visible range once. A refused range cannot reuse the earlier chips.
  denied = true
  const nav = page.locator('.meta-calendar__nav-btn')
  for (const button of [nav.last(), nav.first()]) {
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === endpoint),
      button.click(),
    ])
    expect(response.status()).toBe(403)
  }
  await expect(page.locator('.meta-calendar__event').filter({ hasText: 'Alpha' })).toBeVisible()
  await expect(page.locator('.meta-calendar__holiday')).toHaveCount(0)
  await input.click()
  await expect(rest).toHaveAccessibleName('January 1, 2026')
  await expect(work).toHaveAccessibleName('January 3, 2026')
  await expect(input).toHaveValue('2026-01-01')
  expect(reads).toEqual([true, true, true, true])
  expect(unexpected).toBe(0)
  expect(patches.count()).toBe(0)
  expect(await getRecord(grid.client, grid.sheetId, grid.a)).toMatchObject({
    version: before.version, data: { [grid.date]: '2026-01-01' },
  })
})
