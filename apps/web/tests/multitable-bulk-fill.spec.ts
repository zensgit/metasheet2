import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { planBulkFill, bulkFillChanges } from '../src/multitable/utils/bulk-fill-plan'
import MetaBulkFillDialog from '../src/multitable/components/MetaBulkFillDialog.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import { useMultitableGrid } from '../src/multitable/composables/useMultitableGrid'
import type { MetaField, MetaRecord, PatchResult } from '../src/multitable/types'

const fields: MetaField[] = [
  { id: 'title', name: 'Title', type: 'string' },
  { id: 'count', name: 'Count', type: 'number' },
  { id: 'done', name: 'Done', type: 'boolean' },
]
const rows = (): MetaRecord[] => [
  { id: 'a', version: 5, data: { title: '', count: 0, done: false } },
  { id: 'b', version: 8, data: { title: 'Original', count: null } },
]
const input = () => ({ rows: rows(), fields, recordIds: ['a', 'b'], values: [{ fieldId: 'title', value: 'Changed' }, { fieldId: 'count', value: 42 }], canEdit: true, onlyEmpty: false })

describe('bulk fill preview', () => {
  it('captures multiple columns and versions and does not mutate after edits elsewhere', () => {
    const source = input()
    const plan = planBulkFill(source)
    source.rows[0].version = 6
    source.rows[0].data.title = 'Another edit'
    source.values[0].value = 'New draft'
    expect(plan.cells).toHaveLength(4)
    expect(plan.cells[0]).toMatchObject({ before: '', value: 'Changed', expectedVersion: 5 })
    expect(bulkFillChanges(plan, ['b'])).toEqual([
      { recordId: 'b', fieldId: 'title', value: 'Changed', expectedVersion: 8 },
      { recordId: 'b', fieldId: 'count', value: 42, expectedVersion: 8 },
    ])
  })
  it('fills empty cells while preserving zero, false, and existing text', () => {
    const plan = planBulkFill({ ...input(), onlyEmpty: true, values: [...input().values, { fieldId: 'done', value: true }] })
    expect(plan.cells.map(cell => [cell.recordId, cell.fieldId])).toEqual([['a', 'title'], ['b', 'count'], ['b', 'done']])
  })
  it('skips blank required entries while preserving other columns and the fill-empty-only rule', () => {
    const source = input()
    source.values[0].value = '   '
    const optional = planBulkFill(source)
    expect(optional.cells[0].value).toBe('   ')
    for (const rule of [{ property: { validation: [{ type: 'required' }] } }, { property: { required: true } }, { required: true }]) {
      source.fields = [{ ...fields[0], ...rule }, fields[1]]
      const plan = planBulkFill(source)
      expect(bulkFillChanges(plan)).toEqual([
        { recordId: 'a', fieldId: 'count', value: 42, expectedVersion: 5 },
        { recordId: 'b', fieldId: 'count', value: 42, expectedVersion: 8 },
      ])
      expect(plan.skippedRequiredFields).toBe(true)
      expect(bulkFillChanges(planBulkFill({ ...source, onlyEmpty: true }))).toEqual([
        { recordId: 'b', fieldId: 'count', value: 42, expectedVersion: 8 },
      ])
    }
  })
  it('accounts for missing and locked rows; deduplicates the original selection', () => {
    const source = input()
    source.rows[1].locked = true
    source.recordIds = ['a', 'a', 'b', 'gone']
    expect(planBulkFill(source)).toMatchObject({ recordIds: ['a'], skipped: [{ recordId: 'b', reason: 'readonly' }, { recordId: 'gone', reason: 'missing' }] })
  })
  it('rejects mirrored, human-locked, hidden and permission-denied columns', () => {
    for (const property of [{ mirrorOf: 'other' }, { humanWriteLock: 'plm_system' }, { hidden: true }, { readonly: true }]) {
      expect(() => planBulkFill({ ...input(), fields: [{ ...fields[0], property }, fields[1]] })).toThrow('READONLY_FIELD')
    }
    expect(() => planBulkFill({ ...input(), fieldPermissions: { title: { readOnly: true } } })).toThrow('READONLY_FIELD')
    expect(() => planBulkFill({ ...input(), canEdit: false })).toThrow('READONLY_FIELD')
  })
})

type DialogProps = InstanceType<typeof MetaBulkFillDialog>['$props']
function mountDialog(props: DialogProps) {
  const state = reactive(props)
  const events: Record<string, unknown[][]> = {}
  const record = (name: string) => (...args: unknown[]) => { (events[name] ??= []).push(args) }
  const app = createApp({ render: () => h(MetaBulkFillDialog, { ...state, onApply: record('apply'), onCancel: record('cancel'), onRefreshFailed: record('refresh-failed') }) })
  const host = document.createElement('div'); document.body.append(host); app.mount(host)
  return { unmount: () => app.unmount(), emitted: (name: string) => events[name], setProps: async (props: Partial<DialogProps>) => { Object.assign(state, props); await nextTick() } }
}
let wrapper: ReturnType<typeof mountDialog> | undefined
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === label)
  if (!result) throw new Error(`Missing button: ${label}`)
  return result
}
async function click(label: string) { button(label).click(); await nextTick() }
async function choose(index: number, id: string, value: string) {
  const select = document.querySelectorAll<HTMLSelectElement>('.bulk-fill__entry select')[index]
  select.value = id; select.dispatchEvent(new Event('change', { bubbles: true })); await nextTick()
  const editor = document.querySelectorAll<HTMLInputElement>('.bulk-fill__editor input')[index]
  editor.value = value; editor.dispatchEvent(new Event('input', { bubbles: true })); editor.dispatchEvent(new Event('blur')); await nextTick()
}
describe('bulk fill interaction', () => {
  beforeEach(() => useLocale().setLocale('en'))
  afterEach(() => { wrapper?.unmount(); wrapper = undefined; document.body.innerHTML = '' })
  async function open() {
    wrapper = mountDialog({ visible: true, fields, rows: rows(), recordIds: ['a', 'b'], canEdit: true, labels: { a: 'First', b: 'Second' } })
    await nextTick()
    await choose(0, 'title', 'Changed')
    await click('+ Add another column')
    await choose(1, 'count', '42')
    await click('Preview changes')
    return wrapper
  }
  it('previews before writing and retries only failures with their original version', async () => {
    const dialog = await open()
    expect(document.querySelector('[data-testid="bulk-fill-summary"]')?.textContent).toContain('2 records and 4 cells')
    expect(dialog.emitted('apply')).toBeUndefined()
    await click('Apply changes')
    expect(dialog.emitted('apply')?.[0][0]).toHaveLength(4)
    await dialog.setProps({ result: { updated: ['a'], failed: [{ recordId: 'b', reason: 'VERSION_CONFLICT' }] } })
    await click('Retry failed only')
    expect(dialog.emitted('apply')?.[1][0]).toEqual(bulkFillChanges(planBulkFill(input()), ['b']))
    await click('Reload and preview failed records')
    expect(dialog.emitted('refresh-failed')).toEqual([[['b']]])
  })
  it('explains skipped required entries in the preview and sends only the other column', async () => {
    const required = { ...fields[0], property: { validation: [{ type: 'required' }] } }
    wrapper = mountDialog({ visible: true, fields: [required, fields[1]], rows: rows(), recordIds: ['a', 'b'], canEdit: true })
    await nextTick()
    await choose(0, 'title', '   ')
    await click('+ Add another column')
    await choose(1, 'count', '42')
    await click('Preview changes')
    expect(document.body.textContent).toContain('Skipped blank entries for required fields.')
    await click('Apply changes')
    expect(wrapper.emitted('apply')?.[0][0]).toEqual([
      { recordId: 'a', fieldId: 'count', value: 42, expectedVersion: 5 },
      { recordId: 'b', fieldId: 'count', value: 42, expectedVersion: 8 },
    ])
  })
  it('keeps the preview frozen until an explicit reload, then re-previews failures', async () => {
    const dialog = await open()
    const fresh = rows(); fresh[1].version = 9; fresh[1].data.title = 'New source'
    await dialog.setProps({ rows: fresh })
    await click('Apply changes')
    expect((dialog.emitted('apply')?.[0][0] as Array<{ expectedVersion: number }>)[2].expectedVersion).toBe(8)
    await dialog.setProps({ recordIds: ['b'], refreshToken: 1 })
    await click('Apply changes')
    expect(dialog.emitted('apply')?.[1][0]).toEqual([
      { recordId: 'b', fieldId: 'title', value: 'Changed', expectedVersion: 9 },
      { recordId: 'b', fieldId: 'count', value: 42, expectedVersion: 9 },
    ])
  })
  it('blocks duplicate submit and Escape while busy; restores focus when closed', async () => {
    const opener = document.createElement('button'); document.body.append(opener); opener.focus()
    const dialog = await open()
    await dialog.setProps({ busy: true })
    await click('Saving…')
    document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(dialog.emitted('apply')).toBeUndefined()
    expect(dialog.emitted('cancel')).toBeUndefined()
    await dialog.setProps({ busy: false })
    document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(dialog.emitted('cancel')).toHaveLength(1)
    await dialog.setProps({ visible: false })
    expect(document.activeElement).toBe(opener)
  })
})

describe('bulk fill writer', () => {
  const json = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 })
  async function setup() {
    const patch = vi.fn(async (): Promise<Response> => json({ updated: [{ recordId: 'a', version: 6 }], failed: [{ recordId: 'b', code: 'VERSION_CONFLICT', message: 'Changed elsewhere' }] }))
    const client = new MultitableApiClient({ fetchFn: vi.fn(async (url: string) => url === '/api/multitable/patch' ? patch() : json({ fields, rows: rows() })) })
    const send = vi.spyOn(client, 'patchRecords')
    const sheetId = ref('s1'); const viewId = ref('v1')
    const grid = useMultitableGrid({ sheetId, viewId, client })
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    return { grid, patch, send, sheetId, viewId, client }
  }
  it('sends one request with all cells, keeps failures untouched, and retries only failed rows', async () => {
    const { grid, send } = await setup()
    const plan = planBulkFill(input())
    const result = await grid.patchBulkChanges(bulkFillChanges(plan))
    expect(send).toHaveBeenCalledWith({ sheetId: 's1', viewId: 'v1', partialSuccess: true, changes: bulkFillChanges(plan) })
    expect(result).toEqual({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed elsewhere' }] })
    expect(grid.rows.value).toEqual([{ id: 'a', version: 6, data: { title: 'Changed', count: 42, done: false } }, rows()[1]])
    send.mockResolvedValueOnce({ updated: [{ recordId: 'b', version: 9 }] })
    await grid.patchBulkChanges(bulkFillChanges(plan, result.failed.map(item => item.recordId)))
    expect(send.mock.calls[1][0].changes.every(cell => cell.recordId === 'b' && cell.expectedVersion === 8)).toBe(true)
  })
  it('does not apply an old response after a view switch and blocks overlapping batch writes', async () => {
    const { grid, patch, viewId } = await setup()
    let resolve!: (value: Response) => void
    patch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
    const changes = bulkFillChanges(planBulkFill(input()))
    const pending = grid.patchBulkChanges(changes)
    await expect(grid.patchBulkChanges(changes)).rejects.toThrow('RANGE_BUSY')
    viewId.value = 'v2'; await nextTick()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    resolve(json({ updated: [{ recordId: 'a', version: 6 }] }))
    const result = await pending
    expect(grid.rows.value).toEqual(rows())
    expect(result.failed.map(item => item.recordId)).toEqual(['b'])
  })
  it('never overwrites a newer realtime version', async () => {
    const { grid, patch } = await setup()
    let resolve!: (value: Response) => void
    patch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
    const pending = grid.patchBulkChanges(bulkFillChanges(planBulkFill(input())))
    grid.rows.value[0] = { id: 'a', version: 7, data: { title: 'Realtime' } }
    resolve(json({ updated: [{ recordId: 'a', version: 6 }] }))
    await pending
    expect(grid.rows.value[0]).toEqual({ id: 'a', version: 7, data: { title: 'Realtime' } })
  })
  it('refreshes person names after a successful batch assignment', async () => {
    const { grid, patch, client } = await setup()
    grid.fields.value = [...grid.fields.value, { id: 'owner', name: 'Owner', type: 'person' }]
    patch.mockResolvedValueOnce(json({ updated: [{ recordId: 'a', version: 6 }] }))
    vi.spyOn(client, 'getRecord').mockResolvedValueOnce({
      record: { id: 'a', version: 6, data: { title: '', count: 0, owner: ['member'] } },
      fields: grid.fields.value, personSummaries: { owner: [{ id: 'member', display: 'Assignee' }] },
    } as Awaited<ReturnType<typeof client.getRecord>>)
    const result = await grid.patchBulkChanges([{ recordId: 'a', fieldId: 'owner', value: ['member'], expectedVersion: 5 }])
    expect(result).toEqual({ updated: ['a'], failed: [] })
    expect(grid.personSummaries.value.a.owner).toEqual([{ id: 'member', display: 'Assignee' }])
  })
  it('keeps committed successes when refreshing person names fails', async () => {
    const { grid, patch, client } = await setup()
    grid.fields.value = [...grid.fields.value, { id: 'owner', name: 'Owner', type: 'person' }]
    patch.mockResolvedValueOnce(json({ updated: [{ recordId: 'a', version: 6 }] }))
    vi.spyOn(client, 'getRecord').mockRejectedValueOnce(new Error('Offline'))
    expect(await grid.patchBulkChanges([{ recordId: 'a', fieldId: 'owner', value: ['member'], expectedVersion: 5 }])).toEqual({ updated: ['a'], failed: [], refreshRequired: true })
  })
  it.each<PatchResult>([
    { updated: [{ recordId: 'unknown', version: 6 }] },
    { updated: [{ recordId: 'a', version: 5 }] },
    { updated: [{ recordId: 'a', version: 6 }], failed: [{ recordId: 'a', code: 'FAIL', message: 'Failure' }] },
  ])('rejects malformed or ambiguous row outcomes', async result => {
    const { grid, patch } = await setup()
    patch.mockResolvedValueOnce(json(result))
    await expect(grid.patchBulkChanges(bulkFillChanges(planBulkFill(input())))).rejects.toThrow('BULK_INVALID_RESPONSE')
    expect(grid.rows.value).toEqual(rows())
  })
})
