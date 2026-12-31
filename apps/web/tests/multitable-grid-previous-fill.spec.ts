// Included by the required web lane's multitable-grid filter. Exercise the actual
// workbench, row menu, dialog, HTTP client and grid history together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'
import { useMultitableSheetRealtime } from '../src/multitable/composables/useMultitableSheetRealtime'
import type { StockPrepFillHistoryRow } from '../src/multitable/api/client'
import type { MetaField, MetaRecord, MetaScopedPermissions, PatchRecordsInput } from '../src/multitable/types'
import { flushBehindFlow } from './helpers/mount-behind-flow'

vi.mock('socket.io-client', () => ({
  io: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), disconnect: vi.fn() }),
}))
vi.mock('../src/multitable/composables/useMultitableSheetRealtime', () => ({ useMultitableSheetRealtime: vi.fn() }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId: async () => 'fixture-user', getToken: () => null, hasPermission: () => false,
    getAccessSnapshot: () => ({ userId: 'fixture-user', isAdmin: false, permissions: [], roles: [] }),
  }),
}))
vi.mock('vue-router', async importOriginal => ({
  ...await importOriginal<typeof import('vue-router')>(),
  useRouter: () => ({ push: vi.fn() }),
}))

const fields: MetaField[] = [
  { id: 'drawing', name: '图号', type: 'string' },
  { id: 'days', name: '周期', type: 'number' },
  { id: 'note', name: '备注', type: 'string' },
  { id: 'kind', name: '类别', type: 'select', property: { options: [{ value: '型材' }] } },
]
const fieldIds = ['days', 'note', 'kind']
const latest = {
  projectNo: 'P-101', updatedAt: '2026-10-15T09:30:00Z', sameProject: true, specDiffers: true,
  componentName: '定位销', componentSpec: 'Φ8 × 30',
  values: { days: 8, note: '最新备注' }, missingOptionFieldIds: ['kind'],
}
const previous = {
  projectNo: 'P-102', updatedAt: '2026-10-14T09:30:00Z', sameProject: false, specDiffers: false,
  values: { days: 0, note: '此前备注' }, missingOptionFieldIds: [],
}
const results: StockPrepFillHistoryRow[] = [
  { recordId: 'a', version: 7, blankFieldIds: ['note', 'kind'], candidates: [latest, previous] },
  { recordId: 'b', version: 3, blankFieldIds: ['days', 'kind'], candidates: [previous] },
  { recordId: 'c', version: 4, blankFieldIds: fieldIds, candidates: [], reason: 'missing_code' },
]
const ok = (data: unknown) => Response.json({ ok: true, data })
const history = vi.fn(async (init: RequestInit) => {
  const { recordIds } = JSON.parse(String(init.body)) as { recordIds: string[] }
  return ok({ rows: results.filter(row => recordIds.includes(row.recordId)) })
})
const patch = vi.fn(async ({ changes }: PatchRecordsInput) => {
  const versions = new Map(changes.map(cell => [cell.recordId, cell.expectedVersion! + 1]))
  return ok({ updated: Array.from(versions, ([recordId, version]) => ({ recordId, version })) })
})
const sheetId = ref('sheet-a')
const dialog = () => document.querySelector<HTMLElement>('[data-testid="fill-history-dialog"]')
const cards = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="fill-history-candidate"]')]
const selectAll = () => dialog()!.querySelector<HTMLInputElement>('[data-testid="fill-history-select-all"]')!
const previewChecks = () => [...dialog()!.querySelectorAll<HTMLInputElement>('[data-testid="fill-history-select-row"]:enabled')]
const excludeDifferent = () => dialog()!.querySelector<HTMLButtonElement>('[data-testid="fill-history-exclude-different"]')
const applyFill = () => dialog()!.querySelector<HTMLButtonElement>('[data-testid="fill-history-apply"]')!
const summary = () => dialog()!.querySelector('[data-testid="fill-history-summary"]')?.textContent
const rows = () => [...document.querySelectorAll<HTMLElement>('.meta-grid__row')]
const settle = () => flushBehindFlow(1)
let app: App
let host: HTMLElement

beforeEach(() => {
  useLocale().setLocale('zh-CN')
  sheetId.value = 'sheet-a'
  host = document.body.appendChild(document.createElement('div'))
})
afterEach(() => {
  app?.unmount()
  host.remove()
  localStorage.removeItem('auth_token')
  useLocale().setLocale('en')
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const restrictions = ['ordinary', 'no-write', 'view-denied', 'view-readonly', 'view-locked', 'fields', 'row', 'locked'] as const
type Restriction = typeof restrictions[number] | 'hide-note'
type ViewFixture = { unavailable?: boolean; rows?: MetaRecord[]; hiddenFieldIds?: string[]; permissions: MetaScopedPermissions }
async function mount(restriction?: Restriction, count = 3): Promise<ViewFixture> {
  const canEdit = restriction !== 'no-write'
  const capabilities = {
    canRead: true, canEditRecord: canEdit, canCreateRecord: false, canDeleteRecord: false,
    canManageViews: restriction === 'view-locked',
    stockPreparationFillHistory: restriction === 'ordinary' ? undefined : {
      fieldIds, readOnlyViewIds: restriction === 'view-readonly' ? ['grid'] : ['other-view'],
    },
  }
  const fieldPermissions = Object.fromEntries(fields.map(({ id }) => [
    id, { visible: restriction !== 'hide-note' || id !== 'note', readOnly: restriction === 'fields' || !fieldIds.includes(id) },
  ]))
  const viewPermissions = { grid: { canAccess: restriction !== 'view-denied', canConfigure: false, canDelete: false } }
  const rowActions = { canEdit, canDelete: false, canComment: false }
  const page: ViewFixture = {
    permissions: {
      fieldPermissions, viewPermissions, rowActions,
      rowActionOverrides: restriction === 'row' ? { a: { ...rowActions, canEdit: false } } : {},
    },
  }
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const { pathname, searchParams } = new URL(input, window.location.href)
    const id = searchParams.get('sheetId') ?? 'sheet-a'
    const sheet = { id, baseId: 'base', name: id }
    const view = { id: 'grid', sheetId: id, name: 'Grid', type: 'grid' }
    if (pathname === '/api/multitable/bases') return ok({ bases: [{ id: 'base', name: 'Base' }] })
    if (pathname === '/api/multitable/fields') return ok({ fields })
    if (pathname === '/api/multitable/context') {
      return ok({ sheet, sheets: [sheet], views: [view], capabilities, fieldPermissions, viewPermissions })
    }
    if (pathname === '/api/multitable/view') {
      if (page.unavailable) return Response.json({ ok: false, error: { code: 'UNAVAILABLE' } }, { status: 503 })
      return ok({
        fields, view: { ...view, hiddenFieldIds: page.hiddenFieldIds }, rows: page.rows ?? [
          { id: 'a', version: 7, data: { drawing: id + '-A', days: 0, note: null }, locked: restriction === 'locked' },
          { id: 'b', version: 3, data: { drawing: 'B', days: null, note: '保留' } },
          { id: 'c', version: 4, data: { drawing: '' } },
          ...Array.from({ length: count - 3 }, (_, index) => ({ id: 'extra-' + index, version: 1, data: {} })),
        ],
        page: { offset: 0, limit: count > 50 ? 500 : 50, total: count, hasMore: false },
        meta: { permissions: page.permissions },
      })
    }
    if (pathname === '/api/multitable/sheets/sheet-a/stock-prep-fill-history') return history(init)
    if (pathname === '/api/multitable/patch' && init.method === 'POST') return patch(JSON.parse(String(init.body)))
    return ok({})
  })
  app = createApp(() => h(MultitableWorkbench, { sheetId: sheetId.value, viewId: 'grid' }))
  app.mount(host)
  await settle()
  expect(rows()[0]?.textContent).toContain('sheet-a-A')
  return page
}

async function menu(index = 0) {
  rows()[index].querySelector('.meta-grid__row-num')!.dispatchEvent(
    new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }),
  )
  await nextTick()
  const items = [...document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]')]
  return items.find(item => item.querySelector('.context-menu-label')?.textContent?.trim() === '参考上次填写')
}
async function open(index = 0) {
  const item = await menu(index)
  expect(item?.disabled).toBe(false)
  item!.click()
  await settle()
  expect(dialog()?.getAttribute('role')).toBe('dialog')
}
async function openSelection() {
  for (const row of rows()) row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  await nextTick()
  await open(1)
}
async function key(target: Element, key: string, ctrlKey = false) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }))
  await settle()
}
async function toggleNote() {
  host.querySelector<HTMLButtonElement>('.meta-toolbar button[aria-label="字段"]')!.click()
  await settle()
  const label = [...document.querySelectorAll('.meta-toolbar__field-toggle')].find(item => item.textContent?.trim() === '备注')
  label!.querySelector('input')!.click()
  await key(document.body, 'Escape')
}
function switchAccount() {
  localStorage.setItem('auth_token', 'fixture-other-account')
  window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
}

describe('stock preparation previous entries', () => {
  it.each(restrictions)('hides the row command for %s', async restriction => {
    await mount(restriction)
    expect(await menu()).toBeUndefined()
    expect(history).not.toHaveBeenCalled()
  })

  it('explains the 200-row limit before making any request', async () => {
    await mount(undefined, 201)
    host.querySelector<HTMLInputElement>('.meta-grid thead input[type="checkbox"]')!.click()
    await nextTick()
    const item = await menu()
    expect(item?.disabled).toBe(true)
    expect(item?.textContent).toContain('200')
    item!.click()
    expect(history).not.toHaveBeenCalled()
  })

  it('shows source, date, warnings and writes just the chosen card to the empty cell', async () => {
    await mount()
    expect(history).not.toHaveBeenCalled()
    await open()
    const request = history.mock.calls[0][0]
    expect(request.method).toBe('POST')
    expect(request.cache).toBe('no-store')
    expect(JSON.parse(String(request.body))).toEqual({ recordIds: ['a'], viewId: 'grid' })
    expect(cards()).toHaveLength(2)
    expect(dialog()?.querySelector('input[type="checkbox"]')).toBeNull()
    expect(excludeDifferent()).toBeNull()
    expect(cards()[0].textContent).toMatch(/物料名称.*定位销.*规格型号.*Φ8 × 30/s)
    expect(cards()[1].textContent).not.toMatch(/物料名称|规格型号/)
    expect(document.activeElement).toBe(dialog())
    await key(dialog()!, 'Tab')
    expect(document.activeElement).toBe(dialog()!.querySelector('[data-testid="fill-history-close"]'))
    for (const text of ['P-101', 'P-102', '本项目', '最近更新', '2026', '规格与本行不同', '类别', '选项']) {
      expect(dialog()?.textContent).toContain(text)
    }
    expect(patch).not.toHaveBeenCalled()
    useLocale().setLocale('en')
    await nextTick()
    expect(dialog()?.textContent).toContain('Last updated')
    expect(dialog()?.textContent).toContain('This project')
    expect(cards()[0].textContent).toMatch(/Material name.*定位销.*Specification.*Φ8 × 30/s)
    const choice = cards()[1]
    choice.click()
    choice.click()
    await settle()
    expect(patch.mock.calls).toEqual([[{
      sheetId: 'sheet-a', viewId: 'grid', partialSuccess: false,
      changes: [{ recordId: 'a', fieldId: 'note', value: '此前备注', expectedVersion: 7 }],
    }]])
    expect(rows()[0].textContent).toContain('此前备注')
  })

  it('explains an empty result and a failed lookup without suggesting a write', async () => {
    await mount()
    history.mockResolvedValueOnce(ok({ rows: [{ ...results[0], reason: 'no_history', candidates: [] }] }))
    await open()
    expect(dialog()?.textContent).toContain('未找到同一物料的历史填写')
    expect(cards()).toHaveLength(0)
    await key(dialog()!, 'Escape')
    history.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'FORBIDDEN', message: 'fixture-detail' } }, { status: 403 }))
    await open()
    await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('读取历史填写失败'))
    expect(dialog()?.textContent).not.toContain('fixture-detail')
    expect(patch).not.toHaveBeenCalled()
  })

  it.each([
    {
      status: 429, code: 'HISTORY_BUSY', zh: '正在读取历史填写，请稍后重试',
      en: 'A history lookup is in progress. Please try again shortly.',
    },
    {
      status: 503, code: 'HISTORY_TIMEOUT', zh: '读取历史填写超时，请稍后重试',
      en: 'Loading previous entries timed out. Please try again later.',
    },
    {
      status: 503, code: 'HISTORY_UNAVAILABLE', zh: '读取历史填写失败，请重新读取表格后再试。',
      en: 'Could not load previous entries. Reload the table and try again.',
    },
  ])('shows localized guidance for $code without exposing the server message', async ({ status, code, zh, en }) => {
    await mount()
    const refuse = async () => Response.json({ ok: false, error: { code, message: 'fixture-detail' } }, { status })
    const reads = code === 'HISTORY_BUSY' ? 2 : 1 // Busy is asked once more before it is shown.
    for (let i = 0; i < reads; i++) history.mockImplementationOnce(refuse)
    await open()
    const alertText = () => dialog()?.querySelector('[role="alert"]')?.textContent
    await vi.waitFor(() => expect(alertText()).toBe(zh), { timeout: 4000 })
    useLocale().setLocale('en')
    await nextTick()
    expect(alertText()).toBe(en)
    expect(dialog()?.textContent).not.toContain('fixture-detail')
    expect(cards()).toHaveLength(0)
    expect(history).toHaveBeenCalledTimes(reads)
    expect(patch).not.toHaveBeenCalled()
  })

  it('shows the entries when the second read finds the server free again', async () => {
    await mount()
    history.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'HISTORY_BUSY', message: 'busy' } }, { status: 429 }))
    await open()
    await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0), { timeout: 4000 })
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull()
    expect(history).toHaveBeenCalledTimes(2)
  })

  it('does not reveal or fill a hidden note even if included in the response', async () => {
    await mount('hide-note')
    await open()
    expect(cards()).toHaveLength(2)
    expect(dialog()?.textContent).not.toMatch(/最新备注|此前备注/)
    expect(cards()[0].disabled).toBe(true)
    cards()[0].click()
    expect(patch).not.toHaveBeenCalled()
  })

  it('skips a cell the server reports as occupied even when the grid shows a blank', async () => {
    await mount()
    history.mockResolvedValueOnce(ok({ rows: [{ ...results[0], blankFieldIds: ['kind'] }] }))
    await open()
    expect(cards()).toHaveLength(2)
    expect(cards().every(card => card.disabled)).toBe(true)
    expect(patch).not.toHaveBeenCalled()
  })

  it('fills, undoes and redoes only the rows kept after reviewing specification differences', async () => {
    await mount()
    await openSelection()
    expect(previewChecks().map(box => box.checked)).toEqual([true, true])
    expect(selectAll().checked).toBe(true)
    expect(selectAll().indeterminate).toBe(false)
    expect(excludeDifferent()?.textContent).toContain('排除规格不同')
    excludeDifferent()!.focus()
    excludeDifferent()!.click()
    await nextTick()
    expect(document.activeElement).toBe(selectAll())
    expect(previewChecks().map(box => box.checked)).toEqual([false, true])
    expect(selectAll().indeterminate).toBe(true)
    expect(summary()).toBe('将填写 1 行、1 格')
    expect(dialog()?.textContent).toContain('规格与本行不同')
    expect(patch).not.toHaveBeenCalled()
    applyFill().click()
    await settle()
    expect(dialog()).toBeNull()
    const grid = host.querySelector('.meta-grid')!
    await key(grid, 'z', true)
    await key(grid, 'y', true)
    expect(patch.mock.calls.map(([request]) => request.changes)).toEqual([
      [{ recordId: 'b', fieldId: 'days', value: 0, expectedVersion: 3 }],
      [{ recordId: 'b', fieldId: 'days', value: null, expectedVersion: 4 }],
      [{ recordId: 'b', fieldId: 'days', value: 0, expectedVersion: 5 }],
    ])
    expect(rows()[0].textContent).not.toContain('最新备注')
    expect(rows()[1].textContent).toContain('保留')
  })

  it('keeps the preview selection local, counts cells, and restores all eligible rows on reopen', async () => {
    await mount()
    const withTwoCells = { ...results[2], blankFieldIds: ['days', 'note'], candidates: [previous], reason: undefined }
    history.mockResolvedValueOnce(ok({ rows: [withTwoCells, results[1], results[0]] }))
    await openSelection()
    expect(summary()).toBe('将填写 3 行、4 格')
    previewChecks()[1].click()
    await nextTick()
    expect(summary()).toBe('将填写 2 行、3 格')
    excludeDifferent()!.click()
    await nextTick()
    expect(previewChecks().map(box => box.checked)).toEqual([false, false, true])
    expect(summary()).toBe('将填写 1 行、2 格')
    selectAll().click()
    await nextTick()
    expect(previewChecks().map(box => box.checked)).toEqual([true, true, true])
    selectAll().click()
    await nextTick()
    expect(selectAll().indeterminate).toBe(false)
    expect(applyFill().disabled).toBe(true)
    applyFill().click()
    await key(dialog()!, 'Escape')
    expect(dialog()).toBeNull()
    expect(rows().every(row => row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked)).toBe(true)
    expect(history).toHaveBeenCalledOnce()
    await open(1)
    expect(previewChecks().map(box => box.checked)).toEqual([true, true])
    expect(summary()).toBe('将填写 2 行、2 格')
    expect(patch).not.toHaveBeenCalled()
  })

  it('preserves target order on reselection, ignoring ineligible rows and repeated submits', async () => {
    await mount()
    history.mockResolvedValueOnce(ok({ rows: [
      { ...results[2], blankFieldIds: ['days'], candidates: [previous], reason: undefined },
      { ...results[1], blankFieldIds: [] }, results[0],
    ] }))
    await openSelection()
    expect(previewChecks()).toHaveLength(2)
    expect(dialog()?.textContent).toContain('没有可补的空白格')
    previewChecks()[0].click()
    await nextTick()
    expect(selectAll().indeterminate).toBe(true)
    previewChecks()[0].click()
    await nextTick()
    expect(selectAll().checked).toBe(true)
    useLocale().setLocale('en')
    await nextTick()
    expect(summary()).toBe('Fill 2 cells in 2 rows')
    expect(selectAll().getAttribute('aria-label')).toMatch(/select all/i)
    expect(previewChecks()[0].getAttribute('aria-label')).toMatch(/1.*specification differs/i)
    expect(previewChecks()[1].getAttribute('aria-label')).not.toMatch(/specification differs/i)
    expect(excludeDifferent()?.textContent).toMatch(/specification/i)
    let release!: (value: Response) => void
    patch.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const button = applyFill()
    button.click()
    button.click()
    await settle()
    expect(selectAll().disabled).toBe(true)
    expect(previewChecks()).toHaveLength(0)
    expect(button.disabled).toBe(true)
    expect(patch.mock.calls).toEqual([[{
      sheetId: 'sheet-a', viewId: 'grid', partialSuccess: false,
      changes: [
        { recordId: 'a', fieldId: 'note', value: '最新备注', expectedVersion: 7 },
        { recordId: 'c', fieldId: 'days', value: 0, expectedVersion: 4 },
      ],
    }]])
    release(ok({ updated: [{ recordId: 'a', version: 8 }, { recordId: 'c', version: 5 }] }))
    await settle()
    expect(dialog()).toBeNull()
  })

  it('offers no bulk action when every candidate is unavailable or has no changes', async () => {
    await mount()
    history.mockResolvedValueOnce(ok({ rows: [
      { ...results[0], blankFieldIds: [] }, { ...results[1], version: null }, results[2],
    ] }))
    await openSelection()
    expect(selectAll()?.disabled).toBe(true)
    expect(selectAll().checked).toBe(false)
    expect(selectAll().indeterminate).toBe(false)
    expect(previewChecks()).toHaveLength(0)
    expect(excludeDifferent()).toBeNull()
    expect(applyFill().disabled).toBe(true)
    expect(dialog()?.textContent).toContain('没有编码或图号')
    expect(patch).not.toHaveBeenCalled()
  })

  it('previews only the newest entries for checked rows and undoes and redoes them in one batch', async () => {
    await mount()
    await openSelection()
    expect(history).toHaveBeenCalledOnce()
    expect(JSON.parse(String(history.mock.calls[0][0].body))).toEqual({ recordIds: ['a', 'b', 'c'], viewId: 'grid' })
    expect(dialog()?.querySelector('[data-testid="fill-history-summary"]')?.textContent).toMatch(/2.*行.*2.*格/)
    expect(dialog()?.querySelector('table')?.textContent).toMatch(/P-101[\s\S]*P-102/)
    expect(dialog()?.querySelector('table')?.textContent).toMatch(/物料名称.*定位销.*规格型号.*Φ8 × 30/s)
    expect(dialog()?.textContent).toContain('没有编码或图号，无法参考历史')
    expect(patch).not.toHaveBeenCalled()
    dialog()!.querySelector<HTMLButtonElement>('[data-testid="fill-history-apply"]')!.click()
    await settle()
    expect(patch).toHaveBeenCalledOnce()
    expect(patch.mock.calls[0][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: '最新备注', expectedVersion: 7 },
      { recordId: 'b', fieldId: 'days', value: 0, expectedVersion: 3 },
    ])
    expect(rows()[1].textContent).toContain('保留')
    expect(dialog()).toBeNull()
    const grid = host.querySelector('.meta-grid')!
    await key(grid, 'z', true)
    expect(patch.mock.calls[1][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: null, expectedVersion: 8 },
      { recordId: 'b', fieldId: 'days', value: null, expectedVersion: 4 },
    ])
    expect(rows()[0].textContent).not.toContain('最新备注')
    await key(grid, 'y', true)
    expect(patch.mock.calls[2][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: '最新备注', expectedVersion: 9 },
      { recordId: 'b', fieldId: 'days', value: 0, expectedVersion: 5 },
    ])
    expect(rows()[0].textContent).toContain('最新备注')
  })

  it.each(['dashboard', 'failed page reload', 'hidden column'] as const)('keeps the whole batch when undo is temporarily unavailable (%s)', async reason => {
    const page = await mount()
    for (const row of rows().slice(0, 2)) row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    await nextTick()
    await open()
    dialog()!.querySelector<HTMLButtonElement>('[data-testid="fill-history-apply"]')!.click()
    await settle()
    expect(patch).toHaveBeenCalledOnce()

    if (reason === 'hidden column') {
      await toggleNote()
      expect(rows()[0].textContent).not.toContain('最新备注')
    } else if (reason === 'dashboard') {
      host.querySelector<HTMLButtonElement>('[data-action="toggle-dashboard"]')!.click()
      await settle()
      expect(host.querySelector('.meta-dashboard')).not.toBeNull()
    } else {
      page.unavailable = true
      await vi.mocked(useMultitableSheetRealtime).mock.calls[0][0].reloadCurrentSheetPage()
      await settle()
      expect(host.querySelector('[data-testid="workbench-view-load-error"]')?.getAttribute('data-load-error-kind')).toBe('failed')
    }
    const undo = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('.meta-toolbar button[aria-label="撤销"]')!
    expect(undo().disabled).toBe(false)
    undo().click()
    await settle()
    expect(patch).toHaveBeenCalledOnce()

    if (reason === 'hidden column') {
      await toggleNote()
    } else if (reason === 'dashboard') {
      host.querySelector<HTMLButtonElement>('[data-action="back-to-table"]')!.click()
    } else {
      page.unavailable = false
      page.rows = [
        { id: 'a', version: 8, data: { drawing: 'sheet-a-A', days: 0, note: '最新备注' } },
        { id: 'b', version: 4, data: { drawing: 'B', days: 0, note: '保留' } },
        { id: 'c', version: 4, data: { drawing: '' } },
      ]
      host.querySelector<HTMLButtonElement>('[data-testid="workbench-view-load-error-retry"]')!.click()
    }
    await settle()
    expect(rows()[0].textContent).toContain('最新备注')
    expect(undo().disabled).toBe(false)
    undo().click()
    await settle()
    expect(patch).toHaveBeenCalledTimes(2)
    expect(patch.mock.calls[1][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: null, expectedVersion: 8 },
      { recordId: 'b', fieldId: 'days', value: null, expectedVersion: 4 },
    ])
  })

  it.each([false, true])('rechecks visibility after reloading a view with a hidden column (read-only %s)', async readOnly => {
    const page = await mount()
    await open()
    cards()[0].click()
    await settle()
    const reload = vi.mocked(useMultitableSheetRealtime).mock.calls[0][0].reloadCurrentSheetPage
    const permissions = page.permissions
    page.rows = [{ id: 'a', version: 8, data: { drawing: 'sheet-a-A', days: 0, note: '最新备注' } }]
    page.hiddenFieldIds = ['note']
    page.permissions = { ...permissions, fieldPermissions: {
      ...permissions.fieldPermissions, note: { visible: false, readOnly },
    } }
    await reload()
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch).toHaveBeenCalledOnce()
    const undo = () => host.querySelector<HTMLButtonElement>('.meta-toolbar button[aria-label="撤销"]')!
    expect(undo().disabled).toBe(readOnly)
    if (readOnly) return
    // Showing the column locally does not yet establish that the user can see it.
    await toggleNote()
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch).toHaveBeenCalledOnce()
    expect(undo().disabled).toBe(false)
    page.hiddenFieldIds = []
    page.permissions = permissions
    await reload()
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch.mock.calls[1][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: null, expectedVersion: 8 },
    ])
  })

  it.each(['fieldPermissions', 'rowActions'] as const)('waits for missing %s before replaying a fill', async missing => {
    const page = await mount()
    await open()
    cards()[0].click()
    await settle()
    const reload = vi.mocked(useMultitableSheetRealtime).mock.calls[0][0].reloadCurrentSheetPage
    const permissions = page.permissions
    page.rows = [{ id: 'a', version: 8, data: { drawing: 'sheet-a-A', days: 0, note: '最新备注' } }]
    page.permissions = { ...permissions, [missing]: undefined }
    await reload()
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch).toHaveBeenCalledOnce()
    page.permissions = permissions
    await reload()
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(patch.mock.calls[1][0].changes).toEqual([
      { recordId: 'a', fieldId: 'note', value: null, expectedVersion: 8 },
    ])
  })

  it('rechecks the live cell even when a realtime update has not advanced the displayed version', async () => {
    await mount()
    await open()
    const card = cards()[0]
    const realtime = vi.mocked(useMultitableSheetRealtime).mock.calls[0][0]
    await realtime.applyRemoteRecordPatch!({ recordId: 'a', fieldIds: ['note'], patch: { note: '另一次修改' } })
    card.click()
    await settle()
    expect(patch).not.toHaveBeenCalled()
    expect(rows()[0].textContent).toContain('另一次修改')
  })

  it('asks to reload after a version conflict, without replaying the stale write', async () => {
    await mount()
    await open()
    patch.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'fixture-detail' } }, { status: 409 }))
    cards()[0].click()
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('重新读取'))
    expect(dialog()?.textContent).not.toContain('fixture-detail')
    expect(patch).toHaveBeenCalledOnce()
    expect(rows()[0].textContent).not.toContain('最新备注')
  })

  it.each(['Escape', 'sheet', 'account'])('discards a delayed read after %s', async reason => {
    await mount()
    let release!: (value: Response) => void
    history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    await open()
    expect(history).toHaveBeenCalledOnce()
    expect(cards()).toHaveLength(0)
    expect(dialog()?.textContent).toContain('正在查找历史填写')
    if (reason === 'Escape') {
      await key(dialog()!, 'Escape')
      expect(dialog()).toBeNull()
      expect(history.mock.calls[0][0].signal?.aborted).toBe(true)
      await open(2)
    } else if (reason === 'sheet') {
      sheetId.value = 'sheet-b'
      await settle()
      expect(rows()[0].textContent).toContain('sheet-b-A')
    } else {
      switchAccount()
    }
    release(ok({ rows: [results[0]] }))
    await settle()
    expect(document.body.textContent).not.toContain('最新备注')
    expect(cards()).toHaveLength(0)
    if (reason === 'Escape') expect(dialog()?.textContent).toContain('没有编码或图号，无法参考历史')
    else expect(dialog()).toBeNull()
    expect(patch).not.toHaveBeenCalled()
  })

  it('discards a late write acknowledgement and its undo entry on an account switch', async () => {
    await mount()
    await open()
    let release!: (value: Response) => void
    patch.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    cards()[0].click()
    await nextTick()
    expect(patch).toHaveBeenCalledOnce()
    switchAccount()
    release(ok({ updated: [{ recordId: 'a', version: 8 }] }))
    await settle()
    expect(dialog()).toBeNull()
    expect(document.body.textContent).not.toMatch(/最新备注|已补齐空白格/)
    await key(host.querySelector('.meta-grid')!, 'z', true)
    expect(patch).toHaveBeenCalledOnce()
  })
})
