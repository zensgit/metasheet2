import { createApp, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { multitableClient } from '../src/multitable/api/client'
import { useLocale } from '../src/composables/useLocale'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import * as directory from '../src/approvals/api'
import type { BatchPushContext, BatchResultConfig } from '../src/multitable/api/batch-push'
import { batchRecordLabel } from '../src/multitable/utils/batch-record-label'
import { resetBusinessTimezone, setBusinessTimezone } from '../src/multitable/utils/business-timezone'
import BatchResultEditor from '../src/views/approval/BatchResultEditor.vue'
import MetaBatchResultConfig from '../src/multitable/components/MetaBatchResultConfig.vue'
import BatchPushContext from '../src/views/approval/BatchPushContext.vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ROUTE_PATHS } from '../src/router/types'

let app: ReturnType<typeof createApp> | undefined
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
function button(label: string) { const item = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label); if (!item) throw new Error('Missing button: ' + label); return item }
async function click(label: string) { button(label).click(); await flush() }
function context(): BatchPushContext {
  return { groupId: 'group', sheetId: 'sheet', fields: [{ id: 'name', name: 'Name', type: 'string' }], changedRecordIds: [],
    rows: ['a', 'b'].map(id => ({ id, version: 1, data: { name: id, result: 'Ready', count: 0, done: false } })),
    handling: { fields: [{ id: 'result', name: 'Result', type: 'longText' }, { id: 'count', name: 'Count', type: 'number' }, { id: 'done', name: 'Done', type: 'boolean' }], requiredFieldIds: ['result', 'count', 'done'], round: { nodeKey: 'handle', entryEpoch: 1 }, editableRecordIds: ['a', 'b'], savedRecordIds: [] },
  }
}
function independentContext(overrides: Partial<NonNullable<BatchPushContext['handling']>> = {}) {
  const data = context()
  data.fields.push({ id: 'result', name: 'Result', type: 'longText' })
  data.handling = { ...data.handling!, independent: true, ...overrides }
  return data
}
function mountEditor(data = context()) {
  const props = reactive({ instanceId: 'instance', context: data, isZh: false })
  const host = document.createElement('div'); document.body.append(host)
  app = createApp({ render: () => h(BatchResultEditor, props) }); app.mount(host)
  return props
}
function mountBatchContext() {
  const props = reactive({ instanceId: 'instance', isZh: false, version: 1 })
  const host = document.createElement('div'); document.body.append(host)
  app = createApp({ render: () => h(BatchPushContext, props) }); app.mount(host)
  return props
}
it('opens the source table through the real multitable route, and offers no link without a view', async () => {
  const get = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue({ ...context(), sheetId: 's/1', viewId: 'v 1', handling: null })
  const props = mountBatchContext()
  await flush()
  const href = document.querySelector('[data-testid="batch-open-source"]')!.getAttribute('href')!
  expect(href).toBe('/multitable/s%2F1/v%201?batchRows=instance')
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: ROUTE_PATHS.MULTITABLE, name: 'sheet', component: {} }] })
  expect(router.resolve(href)).toMatchObject({ name: 'sheet', params: { sheetId: 's/1', viewId: 'v 1' }, query: { batchRows: 'instance' } })
  get.mockResolvedValue({ ...context(), handling: null })
  props.version = 2
  await flush()
  expect(document.querySelector('[data-testid="batch-push-context"]')!.textContent).toContain('Batch records')
  expect(document.querySelector('[data-testid="batch-open-source"]')).toBeNull()
})
it('shows date-times in the business time zone and sends the reader to the table for what the batch does not carry', async () => {
  const utc = '2026-12-25T23:00:00.000Z'
  const data: BatchPushContext = { groupId: 'group', sheetId: 'sheet', changedRecordIds: [], handling: null,
    fields: [
      { id: 'price', name: 'Price', type: 'lookup' }, { id: 'need', name: 'Need by', type: 'dateTime' },
      { id: 'tokyo', name: 'Tokyo', type: 'dateTime', property: { timezone: 'Asia/Tokyo' } }, { id: 'total', name: 'Total', type: 'rollup' },
      { id: 'by', name: 'Created by', type: 'createdBy' }, { id: 'supplier', name: 'Supplier', type: 'link' },
      { id: 'files', name: 'Files', type: 'attachment' }, { id: 'blank', name: 'Blank', type: 'string' },
    ],
    rows: [{ id: 'r1', version: 1, data: { need: utc, tokyo: utc, supplier: ['rec_1', 'rec_2'], files: ['att_1'] } }],
    independentResults: [{ nodeKey: 'check', nodeName: 'Check', entryEpoch: 1, actorId: 'u1', rows: [{ id: 'r1', data: { need: utc } }] }] }
  vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(data)
  mountBatchContext()
  await flush()
  const page = document.querySelector('[data-testid="batch-push-context"]')!
  const cells = [...page.querySelectorAll('tbody td')].map(cell => cell.textContent)
  expect(cells.filter(cell => cell === '2026-12-26 07:00')).toHaveLength(2)
  expect(cells).toContain('2026-12-26 08:00')
  expect(page.querySelector('[data-testid="batch-see-in-table"]')!.textContent).toBe('See these fields in the table: Price, Total, Created by, Supplier, Files')
  expect(page.textContent).toContain('1 system or empty columns')
  await click('Show all columns')
  expect([...page.querySelector('table')!.querySelectorAll('th')].map(item => item.textContent)).toEqual(['#', 'Need by', 'Tokyo', 'Blank'])
  expect(page.textContent).not.toMatch(/T23:00|rec_1|att_1/)
})
it('collapses system and empty columns until asked, and never the title, grouping or result columns', async () => {
  const text = (id: string) => ({ id, name: id, type: 'string' })
  const data: BatchPushContext = { groupId: 'group', sheetId: 'sheet', changedRecordIds: [],
    fields: ['key', 'runId', 'name', 'group', 'result', 'empty', 'sometimes', 'braces', 'zero', 'mixed'].map(text),
    hiddenFieldIds: ['runId'], groupFieldIds: ['group'],
    rows: [1, 2].map(n => ({ id: `r${n}`, version: 1, data: {
      key: JSON.stringify({ part: n }), runId: `run-${n}`, name: '', group: '', empty: n === 1 ? ' ' : null,
      sometimes: n === 1 ? 'A' : '', braces: '{ not JSON', zero: 0, mixed: n === 1 ? '{"a":1}' : 'plain',
    } })),
    handling: { fields: [{ id: 'result', name: 'result', type: 'longText' }], requiredFieldIds: [], round: null, editableRecordIds: [], savedRecordIds: [] } }
  vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(data)
  mountBatchContext()
  await flush()
  const columns = () => [...document.querySelectorAll('.batch-context-scroll th')].slice(1).map(item => item.textContent)
  expect(columns()).toEqual(['name', 'group', 'result', 'sometimes', 'braces', 'zero', 'mixed'])
  await click('Show all columns')
  expect(columns()).toEqual(data.fields.map(field => field.id))
  await click('Collapse system and empty columns')
  expect(columns()).toHaveLength(7)
})
it('says that an approval step needs no input, and how to collect some only when nothing is configured', async () => {
  const note = () => document.querySelector('[data-testid="batch-approval-only"]')?.textContent ?? ''
  const get = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue({ ...context(), handling: null, approvalStep: true })
  const props = mountBatchContext()
  await flush()
  expect(note()).toContain('only needs approval')
  expect(note()).toContain('administrator adds a handler step')
  get.mockResolvedValue({ ...context(), handling: { ...context().handling!, round: null }, approvalStep: true })
  props.version = 2
  await flush()
  expect(note()).toContain('only needs approval')
  expect(note()).not.toContain('administrator')
  // At a handler step there may be work to do, even without result columns.
  get.mockResolvedValue({ ...context(), handling: null })
  props.version = 3
  await flush()
  expect(note()).toBe('')
})
function deferredContext() {
  let resolve!: (value: BatchPushContext | null) => void
  const promise = new Promise<BatchPushContext | null>(done => { resolve = done })
  return { promise, resolve }
}
function resultInput(id: string) {
  return document.querySelector<HTMLTextAreaElement>(`[data-result-row="${id}"] textarea`)!
}
async function editResult(id: string, value: string) {
  const input = resultInput(id)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
}
async function mountConfig(fields = context().handling!.fields) {
  const props = reactive({ sheetId: 'sheet', fields, selectedIds: ['a'] })
  const host = document.createElement('div'); document.body.append(host)
  app = createApp({ render: () => h(MetaBatchResultConfig, props) }); app.mount(host)
  const details = host.querySelector('details')!
  details.open = true
  details.dispatchEvent(new Event('toggle'))
  await flush()
  return props
}
const workflow = { templateId: 'flow', ownerFieldId: null, groupFieldIds: [] }
const definition = (definitionId: string, steps = ['first', 'second', 'third']) => ({
  supportsOwners: false,
  definitionId,
  template: { approvalGraph: { nodes: [...steps.map(key => ({ key, name: key + ' handler', type: 'handler' })),
    { key: 'approval', name: 'Approval only', type: 'approval' }] } },
})
function configApi(config: BatchResultConfig) {
  vi.spyOn(multitableClient, 'getBatchResultConfig').mockResolvedValue(config)
  vi.spyOn(multitableClient, 'listApprovalTemplates').mockResolvedValue({ data: [
    { id: 'flow', name: 'Workflow', status: 'published' }, { id: 'other', name: 'Other workflow', status: 'published' },
  ] })
  const template = vi.spyOn(multitableClient, 'getBatchWorkflowTemplate').mockResolvedValue(definition('published'))
  const save = vi.spyOn(multitableClient, 'saveBatchResultConfig')
  return { template, save }
}
async function select(selector: string, value: string) {
  const input = document.querySelector<HTMLSelectElement>(selector)!
  input.value = value
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await flush()
}
const mode = (step: number) => `.batch-result-config__step:nth-of-type(${step}) select`
function trial() { return document.querySelector<HTMLButtonElement>('[data-testid="batch-config-dry-run"]')! }

beforeEach(() => { useLocale().setLocale('en-US') })
afterEach(() => { app?.unmount(); app = undefined; document.body.innerHTML = ''; vi.restoreAllMocks() })

describe('batch record labels', () => {
  const fields = ['项目号', '技术键', '物料编码', '名称', '图号', 'Drawing number', 'Part number'].map(name => ({ id: name, name, type: 'string' }))
  it('keeps up to four distinct parts and skips blank values, objects and JSON keys', () => {
    const label = (data: Record<string, unknown>) => batchRecordLabel({ fields }, data, '记录 3', true)
    expect(label({ 项目号: ' P2 ', 技术键: 'key', 物料编码: 'P2', 名称: '轴', 图号: 0, 'Drawing number': 'D4', 'Part number': 'extra' }))
      .toBe('P2 · 轴 · 0 · D4')
    expect(label({ 项目号: '  {"key":1}', 物料编码: '  ', 名称: { id: 1 }, 图号: '{"id":2}' })).toBe('记录 3')
    expect(label({ 项目号: '{plain text}', 名称: '轴' })).toBe('{plain text} · 轴')
  })
  it('names a row by its date-time as the table shows it, never by an internal id', () => {
    const source = { fields: [{ id: 'at', name: 'At', type: 'dateTime' }, { id: 'name', name: '名称', type: 'link' }] }
    const data = { at: '2026-12-25T23:00:00.000Z', name: 'rec_1' }
    expect(batchRecordLabel(source, data, '记录 1', true)).toBe('2026-12-26 07:00')
    setBusinessTimezone('Etc/UTC')
    try { expect(batchRecordLabel(source, data, '记录 1', true)).toBe('2026-12-25 23:00') } finally { resetBusinessTimezone() }
  })
  it('distinguishes rows of one project and keeps post results out of ordinary handler labels', async () => {
    const data = context()
    data.fields = fields
    data.labelFieldIds = ['项目号', '技术键', '物料编码', '图号']
    for (const row of data.rows) Object.assign(row.data, { 项目号: 'P2', 技术键: '{"id":1}', 物料编码: 'M-' + row.id, 名称: 'Post result', 图号: 'D4' })
    mountEditor(data)
    await flush()
    expect([...document.querySelectorAll('[data-result-row] td:first-child label')].map(node => node.textContent))
      .toEqual(['P2 · M-a · D4', 'P2 · M-b · D4'])
  })
  it('excludes JSON identifiers and other positions’ notes from post labels and validation', async () => {
    const data = independentContext({ postLabel: '采购' })
    data.fields.unshift({ id: 'other', name: '备注', type: 'string' })
    data.fields.push({ id: 'drawing', name: '图号', type: 'string' })
    for (const row of data.rows) Object.assign(row.data, {
      other: 'Other position', name: row.id === 'a' ? '螺栓1' : '', drawing: '{"code":"X-1","n":1}', result: '',
    })
    const host = document.createElement('div'); document.body.append(host)
    app = createApp(BatchResultEditor, { instanceId: 'instance', context: data, isZh: true })
    const editor = app.mount(host) as InstanceType<typeof BatchResultEditor>
    expect(editor.validatePost()).toBe(false)
    await nextTick()
    expect({
      labels: [...host.querySelectorAll('[data-result-row] td:first-child label')].map(node => node.textContent),
      message: host.querySelector('[role="alert"]')?.textContent,
    }).toEqual({ labels: ['螺栓1', '记录 2'], message: '螺栓1 · 请填写“Result”后保存。' })
  })
  it('uses the source value even when a personal draft replaces it in the editor', async () => {
    const data = independentContext({ personalResults: { a: { result: 'Draft' } } })
    data.fields.reverse()
    mountEditor(data)
    await flush()
    expect(resultInput('a').value).toBe('Draft')
    expect(document.querySelector('[data-result-row="a"] td:first-child label')?.textContent).toBe('Ready · a')
  })
})

describe('batch result handling', () => {
  it('saves explicit per-row values including zero and false; retries only failures with the same operation', async () => {
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValueOnce({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] }).mockResolvedValueOnce({ updated: ['b'], failed: [] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(context())
    mountEditor(); await flush()
    await click('Save results to table')
    const first = save.mock.calls[0][1]
    expect(first.rows.map(row => row.data)).toEqual([{ result: 'Ready', count: 0, done: false }, { result: 'Ready', count: 0, done: false }])
    expect(button('Save results to table').disabled).toBe(true)
    await click('Retry unsuccessful records only')
    expect(save.mock.calls[1][1]).toEqual({ ...first, rows: [first.rows[1]] })
    expect(document.body.textContent).toContain('Saved 2; failed 0.')
  })

  it('recovers a missing response with exactly the captured request and locks editing until resolved', async () => {
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce({ updated: ['a', 'b'], failed: [] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(context())
    mountEditor(); await flush(); await click('Save results to table')
    expect((document.querySelector('[data-result-row="a"] fieldset') as HTMLFieldSetElement).disabled).toBe(true)
    await click('Retry unsuccessful records only')
    expect(save.mock.calls[1][1]).toEqual(save.mock.calls[0][1])
  })

  it('reloads failed source versions only and requires another explicit save', async () => {
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] })
    const fresh = context(); fresh.rows[1].version = 8; fresh.rows[1].data.result = 'New value'
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(fresh)
    mountEditor(); await flush(); await click('Save results to table'); await click('Reload unsuccessful records to edit')
    expect(save).toHaveBeenCalledTimes(1)
    await click('Save results to table')
    expect(save.mock.calls[1][1].rows).toEqual([{ id: 'b', version: 8, data: { result: 'New value', count: 0, done: false } }])
    expect(save.mock.calls[1][1].operationId).not.toBe(save.mock.calls[0][1].operationId)
  })

  it('bulk-fills the draft without a network write and excludes records without edit permission', async () => {
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: ['a'], failed: [] })
    const data = context(); data.handling!.editableRecordIds = ['a']
    mountEditor(data); await flush()
    expect((document.querySelector('[data-result-row="b"] input') as HTMLInputElement).disabled).toBe(true)
    await click('Bulk fill results')
    expect(document.body.textContent).toContain('1 records selected')
    expect(save).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('does not apply a late save response to a different workflow', async () => {
    let resolve!: (value: { updated: string[]; failed: [] }) => void
    vi.spyOn(multitableClient, 'saveBatchResults').mockImplementation(() => new Promise(done => { resolve = done }))
    const load = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(context())
    const props = mountEditor(); await flush(); button('Save results to table').click(); await nextTick()
    props.instanceId = 'another'; props.context = context(); await flush()
    resolve({ updated: ['a', 'b'], failed: [] }); await flush()
    expect(load).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('0 / 2 records saved')
  })

  it.each([
    { nodeKey: 'inspection', entryEpoch: 1 },
    { nodeKey: 'handle', entryEpoch: 2 },
  ])('starts a clean round and ignores old save work when the round becomes %j', async round => {
    let resolve!: (value: { updated: string[]; failed: [] }) => void
    const save = vi.spyOn(multitableClient, 'saveBatchResults')
      .mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockResolvedValueOnce({ updated: ['a'], failed: [] })
    const fresh = context()
    fresh.handling!.round = round
    fresh.handling!.editableRecordIds = ['a']
    fresh.handling!.savedRecordIds = ['b']
    fresh.rows[0].data.result = 'Next round'
    const load = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(fresh)
    const props = mountEditor()
    await editResult('a', 'Old draft')
    button('Save results to table').click()
    await flush()

    props.context = fresh
    await flush()
    expect(resultInput('a').value).toBe('Next round')
    expect(document.body.textContent).toContain('1 / 2 records saved')
    expect(button('Save results to table').disabled).toBe(false)

    resolve({ updated: ['a', 'b'], failed: [] })
    await flush()
    expect(load).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('1 / 2 records saved')
    await click('Save results to table')
    expect(save.mock.calls[1][1]).toMatchObject({ ...round, rows: [{ id: 'a', data: { result: 'Next round' } }] })
    expect(save.mock.calls[1][1].operationId).not.toBe(save.mock.calls[0][1].operationId)
  })

  it('resets pending failures when the refresh after a save returns a new round', async () => {
    vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] })
    const fresh = context()
    fresh.handling!.round!.entryEpoch = 2
    fresh.rows[1].data.result = 'New round value'
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(fresh)
    mountEditor()
    await editResult('b', 'Previous round draft')
    await click('Save results to table')
    expect(document.body.textContent).toContain('0 / 2 records saved')
    expect(document.body.textContent).not.toContain('Retry unsuccessful records only')
    expect(document.body.textContent).not.toContain('Saved 1; failed 1.')
    expect(resultInput('b').value).toBe('New round value')
    expect(button('Save results to table').disabled).toBe(false)
  })

  it('reconciles another owner’s saved rows while keeping a local draft and its original version', async () => {
    const fresh = context()
    fresh.handling!.savedRecordIds = ['a', 'b']
    fresh.rows[0].data.result = 'Other owner A'
    fresh.rows[1].data.result = 'Other owner B'
    fresh.rows[1].version = 2
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: [], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(fresh)
    const props = mountEditor()
    await editResult('b', 'My draft B')
    props.context = fresh
    await flush()
    expect(document.body.textContent).toContain('1 / 2 records saved')
    expect(resultInput('a').value).toBe('Other owner A')
    expect(resultInput('b').value).toBe('My draft B')
    await click('Save results to table')
    expect(save.mock.calls[0][1].rows).toEqual([{ id: 'b', version: 1, data: { result: 'My draft B', count: 0, done: false } }])
  })

  it('keeps a failed draft through remote saves, retry and explicit reload for editing', async () => {
    const failure = { recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }
    const fresh = context()
    fresh.handling!.savedRecordIds = ['a', 'b']
    fresh.rows[1].version = 6
    fresh.rows[1].data = { name: 'b', result: 'Other owner', count: 7, done: false }
    const save = vi.spyOn(multitableClient, 'saveBatchResults')
      .mockResolvedValueOnce({ updated: ['a'], failed: [failure] })
      .mockResolvedValueOnce({ updated: [], failed: [failure] })
      .mockResolvedValueOnce({ updated: ['b'], failed: [] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValueOnce(context()).mockResolvedValue(fresh)
    const props = mountEditor()
    await editResult('b', 'Keep this draft')
    await click('Save results to table')
    props.context = fresh
    await flush()
    expect(document.body.textContent).toContain('1 / 2 records saved')
    expect(resultInput('b').value).toBe('Keep this draft')
    await click('Retry unsuccessful records only')
    const first = save.mock.calls[0][1]
    expect(save.mock.calls[1][1]).toEqual({ ...first, rows: [first.rows[1]] })
    await click('Reload unsuccessful records to edit')
    expect(resultInput('b').value).toBe('Keep this draft')
    expect(document.body.textContent).toContain('1 / 2 records saved')
    expect(save).toHaveBeenCalledTimes(2)
    await click('Save results to table')
    expect(save.mock.calls[2][1].operationId).not.toBe(first.operationId)
    expect(save.mock.calls[2][1].rows).toEqual([{ id: 'b', version: 6, data: { result: 'Keep this draft', count: 7, done: false } }])
  })

  it.each([
    ['result_fields_unavailable', 'Ask the table administrator to check the result columns'],
    ['source_write_denied', 'Ask the table administrator to check your edit access'],
  ] as const)('explains the read-only result restriction %s', async (blockedReason, message) => {
    const data = context()
    data.handling!.blockedReason = blockedReason
    mountEditor(data)
    await flush()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(message)
    expect(document.querySelector<HTMLFieldSetElement>('[data-result-row="a"] fieldset')!.disabled).toBe(true)
    expect(document.body.textContent).not.toContain('Save results to table')
  })

  it('reads saved table configuration and saves selected fields with its version', async () => {
    vi.spyOn(multitableClient, 'listApprovalTemplates').mockResolvedValue({ data: [] })
    vi.spyOn(multitableClient, 'getBatchResultConfig').mockResolvedValue({ version: 3, fields: [{ id: 'result', type: 'longText', required: true }] })
    const save = vi.spyOn(multitableClient, 'saveBatchResultConfig').mockResolvedValue({ version: 4, fields: [] })
    const host = document.createElement('div'); document.body.append(host)
    app = createApp({ render: () => h(MetaBatchResultConfig, { sheetId: 'sheet', fields: context().handling!.fields }) }); app.mount(host)
    const details = document.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    const input = document.querySelector<HTMLInputElement>('.batch-result-config__field input')!
    expect(input.checked).toBe(true); input.click(); await flush()
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 3, fields: [], workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] } })
  })

  it('updates the source preview after saving without discarding pending failures', async () => {
    const initial = context(); initial.fields.push({ id: 'result', name: 'Result', type: 'longText' })
    const fresh = structuredClone(initial); fresh.rows[0].data.result = 'Saved value'; fresh.rows[0].version = 2
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValueOnce(initial).mockResolvedValue(fresh)
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValueOnce({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] }).mockResolvedValueOnce({ updated: ['b'], failed: [] })
    const host = document.createElement('div'); document.body.append(host)
    app = createApp({ render: () => h(BatchPushContext, { instanceId: 'instance', isZh: false }) }); app.mount(host)
    await flush(); await click('Save results to table')
    expect(document.querySelector('.batch-context-scroll')?.textContent).toContain('Saved value')
    await click('Retry unsuccessful records only')
    expect(save.mock.calls[1][1].rows.map(row => row.id)).toEqual(['b'])
  })
  it('roundtrips the workflow, owner grouping and result fields as one versioned configuration', async () => {
    const workflow = { templateId: 'owners', ownerFieldId: 'owner', groupFieldIds: ['owner'] }
    vi.spyOn(multitableClient, 'getBatchResultConfig').mockResolvedValue({ version: 8, fields: [{ id: 'result', type: 'longText', required: true }], workflow })
    vi.spyOn(multitableClient, 'listApprovalTemplates').mockResolvedValue({ data: [{ id: 'owners', name: 'Owner workflow', status: 'published' }] })
    vi.spyOn(multitableClient, 'getBatchWorkflowTemplate').mockResolvedValue({
      supportsOwners: true,
      definitionId: 'owners-published',
      template: { approvalGraph: { nodes: [{ key: 'handle', name: 'Handle', type: 'handler' }] } },
    } as ReturnType<typeof definition>)
    const save = vi.spyOn(multitableClient, 'saveBatchResultConfig').mockResolvedValue({ version: 9, fields: [], workflow })
    const host = document.createElement('div'); document.body.append(host)
    app = createApp({ render: () => h(MetaBatchResultConfig, { sheetId: 'sheet', fields: [...context().handling!.fields, { id: 'owner', name: 'Owner', type: 'person' }] }) }); app.mount(host)
    const details = document.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    expect((document.querySelector('[data-testid="batch-config-template"]') as HTMLSelectElement).value).toBe('owners')
    expect((document.querySelector('[data-testid="batch-config-owner"]') as HTMLSelectElement).value).toBe('owner')
    expect((document.querySelector('.batch-result-config__groups input[value="owner"]') as HTMLInputElement).checked).toBe(true)
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 8, fields: [{ id: 'result', required: true }], workflow, definitionId: 'owners-published' })
  })
  it('refuses result columns on a workflow without a handler before any request, and never traps an existing bad setting', async () => {
    const fields = [{ id: 'result', type: 'longText', required: true }]
    const { template, save } = configApi({ version: 6, fields, workflow })
    template.mockResolvedValue(definition('approval-only', []))
    save.mockResolvedValue({ version: 7, fields: [], workflow })
    const note = () => document.querySelector('[data-testid="batch-config-handler-required"]')
    await mountConfig()
    expect(document.querySelector('.batch-result-config__advanced')).toBeNull()
    expect(note()?.textContent).toContain('no handler step')
    expect(note()?.getAttribute('role')).toBe('alert')
    expect(trial().disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    await click('Save configuration')
    expect(save).not.toHaveBeenCalled()
    // Without a default workflow only the sender's choice decides, so saving stays open with a reminder.
    await select('[data-testid="batch-config-template"]', '')
    expect(note()).toBeNull()
    expect(document.querySelector('[data-testid="batch-config-handler-hint"]')).not.toBeNull()
    expect(button('Save configuration').disabled).toBe(false)
    // Clearing the columns also gets an existing bad setting out, and an approval-only workflow is fine by itself.
    await select('[data-testid="batch-config-template"]', 'flow')
    expect(button('Save configuration').disabled).toBe(true)
    document.querySelector<HTMLInputElement>('.batch-result-config__field input')!.click()
    await flush()
    expect(note()).toBeNull()
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 6, fields: [], workflow, definitionId: 'approval-only' })
  })
})

describe('batch context and result editor integration', () => {
  const editor = () => document.querySelector('[data-testid="batch-result-editor"]')
  const sourcePreview = () => document.querySelector('.batch-context-scroll')

  function sourceContext(result: string, nodeKey = 'handle') {
    const data = context()
    data.fields.push({ id: 'result', name: 'Result', type: 'longText' })
    data.rows[0].data.result = result
    data.handling!.round!.nodeKey = nodeKey
    return data
  }

  it('keeps a dirty draft mounted through approval refresh, resets it on a new step, and clears a failed read', async () => {
    const sameRound = deferredContext()
    const nextRound = sourceContext('Next step', 'review')
    nextRound.rows[1].data.result = 'Fresh next-step value'
    const read = vi.spyOn(multitableClient, 'getBatchPushContext')
      .mockResolvedValueOnce(sourceContext('Initial value'))
      .mockReturnValueOnce(sameRound.promise)
      .mockResolvedValueOnce(nextRound)
      .mockRejectedValueOnce(new Error('Read access denied'))
    const save = vi.spyOn(multitableClient, 'saveBatchResults')
    const props = mountBatchContext()
    await flush()
    const originalEditor = editor()
    await editResult('b', 'Local draft')

    props.version = 2
    await flush()
    expect(editor()).toBe(originalEditor)
    expect(resultInput('b').value).toBe('Local draft')
    expect(resultInput('b').matches(':disabled')).toBe(true)
    expect(button('Bulk fill results').disabled).toBe(true)
    expect(button('Save results to table').disabled).toBe(true)
    await click('Save results to table')
    expect(save).not.toHaveBeenCalled()

    const refreshed = sourceContext('Source after owner save')
    refreshed.rows[1].data.result = 'Other owner’s saved value'
    refreshed.handling!.savedRecordIds = ['a', 'b']
    sameRound.resolve(refreshed)
    await flush()
    expect(editor()).toBe(originalEditor)
    expect(sourcePreview()?.textContent).toContain('Source after owner save')
    expect(resultInput('b').value).toBe('Local draft')
    expect(resultInput('b').matches(':disabled')).toBe(false)
    expect(editor()?.textContent).toContain('1 / 2 records saved')
    expect(button('Save results to table').disabled).toBe(false)

    props.version = 3
    await flush()
    expect(editor()).toBe(originalEditor)
    expect(resultInput('b').value).toBe('Fresh next-step value')
    expect(editor()?.textContent).toContain('0 / 2 records saved')

    props.version = 4
    await flush()
    expect(read).toHaveBeenCalledTimes(4)
    expect(editor()).toBeNull()
    expect(sourcePreview()).toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Check table access')
  })

  it('ignores superseded approval loads and immediately clears the old instance during navigation', async () => {
    const older = deferredContext()
    const oldInstance = deferredContext()
    const newInstance = deferredContext()
    vi.spyOn(multitableClient, 'getBatchPushContext')
      .mockResolvedValueOnce(sourceContext('Initial value'))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(sourceContext('Latest value'))
      .mockReturnValueOnce(oldInstance.promise)
      .mockReturnValueOnce(newInstance.promise)
    const props = mountBatchContext()
    await flush()
    props.version = 2
    await flush()
    props.version = 3
    await flush()
    older.resolve(sourceContext('Superseded version'))
    await flush()
    expect(sourcePreview()?.textContent).toContain('Latest value')
    expect(resultInput('a').value).toBe('Latest value')

    props.version = 4
    await flush()
    props.instanceId = 'another'
    await flush()
    expect(editor()).toBeNull()
    expect(sourcePreview()).toBeNull()
    oldInstance.resolve(sourceContext('Old instance'))
    await flush()
    expect(editor()).toBeNull()
    expect(sourcePreview()).toBeNull()
    newInstance.resolve(sourceContext('New instance'))
    await flush()
    expect(resultInput('a').value).toBe('New instance')
    expect(sourcePreview()?.textContent).toContain('New instance')
  })

  it('rejects an older post-save source read after a newer approval refresh in the same round', async () => {
    const afterSave = deferredContext()
    const latest = sourceContext('Latest approval refresh')
    latest.handling!.savedRecordIds = ['a']
    vi.spyOn(multitableClient, 'getBatchPushContext')
      .mockResolvedValueOnce(sourceContext('Initial value'))
      .mockReturnValueOnce(afterSave.promise)
      .mockResolvedValueOnce(latest)
    vi.spyOn(multitableClient, 'saveBatchResults')
      .mockResolvedValueOnce({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Changed', code: 'VERSION_CONFLICT' }] })
    const props = mountBatchContext()
    await flush()
    await editResult('b', 'Failed draft')
    await click('Save results to table')
    props.version = 2
    await flush()
    expect(sourcePreview()?.textContent).toContain('Latest approval refresh')
    afterSave.resolve(sourceContext('Older operation refresh'))
    await flush()
    expect(sourcePreview()?.textContent).toContain('Latest approval refresh')
    expect(resultInput('a').value).toBe('Latest approval refresh')
    expect(resultInput('b').value).toBe('Failed draft')
    expect(button('Retry unsuccessful records only').disabled).toBe(false)
  })

  it('rereads the source after an in-flight save finishes during an approval refresh', async () => {
    const approvalRead = deferredContext()
    const afterSave = sourceContext('Saved during approval refresh')
    afterSave.handling!.savedRecordIds = ['a', 'b']
    const read = vi.spyOn(multitableClient, 'getBatchPushContext')
      .mockResolvedValueOnce(sourceContext('Initial value'))
      .mockReturnValueOnce(approvalRead.promise)
      .mockResolvedValueOnce(afterSave)
    let finishSave!: (value: { updated: string[]; failed: [] }) => void
    vi.spyOn(multitableClient, 'saveBatchResults').mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve }))
    const props = mountBatchContext()
    await flush()
    await click('Save results to table')
    props.version = 2
    await flush()
    finishSave({ updated: ['a', 'b'], failed: [] })
    await flush()
    expect(read).toHaveBeenCalledTimes(2)

    approvalRead.resolve(sourceContext('Approval snapshot before save'))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    expect(sourcePreview()?.textContent).toContain('Saved during approval refresh')
    expect(resultInput('a').value).toBe('Saved during approval refresh')
    expect(editor()?.textContent).toContain('2 / 2 records saved')
  })

  it('clears the context when an editor source read loses access', async () => {
    vi.spyOn(multitableClient, 'getBatchPushContext')
      .mockResolvedValueOnce(sourceContext('Initial value'))
      .mockRejectedValueOnce(new Error('Read access denied'))
    vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValueOnce({ updated: ['a', 'b'], failed: [] })
    mountBatchContext()
    await flush()
    await click('Save results to table')
    expect(sourcePreview()).toBeNull()
    expect(editor()).toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Check table access')
  })
})

describe('independent batch results', () => {
  it('starts with blank personal answers, skips a single row and keeps the other draft and its selection', async () => {
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValueOnce({ updated: ['a'], failed: [] })
      .mockResolvedValueOnce({ updated: ['b'], failed: [] })
    const afterSkip = independentContext({ skippedRecordIds: ['a'], personalOperationIds: { a: 'first' } })
    const afterSave = independentContext({
      skippedRecordIds: ['a'], savedRecordIds: ['b'], personalResults: { b: { result: 'Mine', count: 0, done: false } },
    })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValueOnce(afterSkip).mockResolvedValueOnce(afterSave)
    mountEditor(independentContext())
    await flush()
    expect(resultInput('a').value).toBe('')
    expect(document.querySelector<HTMLSelectElement>('[data-result-row="b"] select')!.value).toBe('')
    expect(document.body.textContent).not.toContain('Save results to table')
    await editResult('b', 'Mine')
    await select('[data-result-row="b"] select', 'false')
    const count = document.querySelector<HTMLInputElement>('[data-result-row="b"] input[type="number"]')!
    count.value = '0'
    count.dispatchEvent(new Event('input', { bubbles: true }))
    await click('Skip')
    expect(save.mock.calls[0][1].rows).toEqual([{ id: 'a', version: 1, skip: true, data: {} }])
    expect(resultInput('b').value).toBe('Mine')
    expect(document.body.textContent).toContain('Saved 0, skipped 1.')
    await click('Save my results')
    expect(save.mock.calls[1][1].rows).toEqual([{ id: 'b', version: 1, data: { result: 'Mine', count: 0, done: false } }])
    expect(document.body.textContent).toContain('My progress 2 / 2')
    expect(button('Save my results').disabled).toBe(true)
  })

  it('restores only my receipts, replaces a skip with a new answer and clears prior answers on a new round', async () => {
    const initial = independentContext({
      savedRecordIds: ['a'], skippedRecordIds: ['b'],
      personalResults: { a: { result: 'My saved result' } }, personalOperationIds: { a: 'saved', b: 'skipped' },
    })
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: ['b'], failed: [] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(independentContext({
      savedRecordIds: ['a', 'b'], personalResults: { a: { result: 'My saved result' }, b: { result: 'Correction' } },
    }))
    const props = mountEditor(initial)
    await flush()
    expect(button('Save my results').disabled).toBe(true)
    expect(resultInput('a').value).toBe('My saved result')
    expect(resultInput('b').value).toBe('')
    await editResult('b', 'Correction')
    expect(document.body.textContent).toContain('My progress 1 / 2')
    await click('Save my results')
    expect(save.mock.calls[0][1].rows).toEqual([{ id: 'b', previousOperationId: 'skipped', version: 1, data: { result: 'Correction', count: null, done: null } }])
    expect(document.body.textContent).toContain('Saved 2, skipped 0.')
    props.context = independentContext({ round: { nodeKey: 'handle', entryEpoch: 2 } })
    await flush()
    expect(resultInput('b').value).toBe('')
    expect(document.body.textContent).toContain('My progress 0 / 2')
  })

  it('keeps a draft bound to its original personal receipt until explicit conflict reload', async () => {
    const original = independentContext({ personalOperationIds: { a: 'older' }, savedRecordIds: ['a', 'b'] })
    const newer = independentContext({
      personalOperationIds: { a: 'newer' }, savedRecordIds: ['a', 'b'],
      personalResults: { a: { result: 'Other tab', count: 2, done: true } },
    })
    newer.rows[0].version = 4
    const save = vi.spyOn(multitableClient, 'saveBatchResults').mockResolvedValue({ updated: [], failed: [{ recordId: 'a', reason: 'Reload', code: 'VERSION_CONFLICT' }] })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(newer)
    const props = mountEditor(original)
    await editResult('a', 'Draft')
    props.context = newer
    await flush()
    await click('Save my results')
    expect(save.mock.calls[0][1].rows).toEqual([{ id: 'a', version: 1, previousOperationId: 'older', data: { result: 'Draft', count: null, done: null } }])
    await click('Reload unsuccessful records to edit')
    await click('Save my results')
    expect(save.mock.calls[1][1].rows).toEqual([{ id: 'a', version: 4, previousOperationId: 'newer', data: { result: 'Draft', count: 2, done: true } }])
  })

  it('can confirm or bulk skip with no fields and retry only failed skips while permission is still available', async () => {
    const empty = { fields: [], requiredFieldIds: [] }
    const save = vi.spyOn(multitableClient, 'saveBatchResults')
      .mockResolvedValueOnce({ updated: ['a'], failed: [{ recordId: 'b', reason: 'Reload', code: 'VERSION_CONFLICT' }] })
      .mockResolvedValueOnce({ updated: ['b'], failed: [] })
      .mockResolvedValueOnce({ updated: ['a', 'b'], failed: [] })
    const partial = independentContext({ ...empty, skippedRecordIds: ['a'] })
    const skipped = independentContext({ ...empty, skippedRecordIds: ['a', 'b'], personalOperationIds: { a: 'one', b: 'two' } })
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValueOnce(partial).mockResolvedValueOnce(skipped)
      .mockResolvedValueOnce(independentContext({ ...empty, savedRecordIds: ['a', 'b'] }))
    const props = mountEditor(independentContext(empty))
    await flush()
    expect(document.body.textContent).not.toContain('Bulk fill results')
    await click('Skip selected')
    const request = save.mock.calls[0][1]
    expect(request.rows).toEqual(['a', 'b'].map(id => ({ id, version: 1, skip: true, data: {} })))
    props.context = independentContext({ ...empty, editableRecordIds: ['a'], skippedRecordIds: ['a'] })
    await flush()
    expect(button('Retry unsuccessful records only').disabled).toBe(true)
    props.context = partial
    await flush()
    await click('Retry unsuccessful records only')
    expect(save.mock.calls[1][1]).toEqual({ ...request, rows: [request.rows[1]] })
    expect(document.body.textContent).toContain('Saved 0, skipped 2.')
    document.querySelector<HTMLInputElement>('.batch-results__actions input')!.click()
    await flush()
    await click('Confirm selected')
    expect(save.mock.calls[2][1].rows).toEqual([
      { id: 'a', version: 1, data: {}, previousOperationId: 'one' },
      { id: 'b', version: 1, data: {}, previousOperationId: 'two' },
    ])
  })

  it('drops personal drafts on a session switch even if the instance and step stay the same', async () => {
    const prior = localStorage.getItem('auth_token')
    const load = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(independentContext())
    try {
      mountBatchContext()
      await flush()
      await editResult('a', 'Private draft')
      localStorage.setItem('auth_token', 'another-session')
      notifyAuthPrincipalChange()
      await flush()
      expect(load).toHaveBeenCalledTimes(2)
      expect(resultInput('a').value).toBe('')
    } finally {
      if (prior === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', prior)
    }
  })

  it('shows completed responses by person and round alongside the unmodified source, without raw identifiers', async () => {
    vi.spyOn(directory, 'resolveApprovalDirectoryUsers').mockResolvedValue([{ id: 'private-user', name: 'Alex' }])
    const data = independentContext({ round: null })
    data.independentResults = [1, 2].map(entryEpoch => ({
      nodeKey: 'private-node', nodeName: 'Review', entryEpoch, actorId: entryEpoch === 1 ? 'private-user' : 'other-user',
      rows: [{ id: 'b', skip: true, data: {} }, { id: 'a', data: { result: 'Individual answer', hidden: 'Redacted text' } }],
    }))
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(data)
    mountBatchContext()
    await flush()
    expect(document.querySelector('[data-testid="batch-result-editor"]')).toBeNull()
    const reports = document.querySelectorAll('[data-testid="batch-independent-results"] details')
    expect(reports).toHaveLength(2)
    expect(reports[0].textContent).toContain('Review · Round 1 · Alex')
    expect(reports[1].textContent).toContain('Review · Round 2 · Handler 2')
    expect(reports[0].textContent).toContain('Saved 1, skipped 1')
    expect(reports[0].querySelector('tbody td')!.textContent).toBe('2')
    expect(reports[0].textContent).toContain('Individual answer')
    expect(document.body.textContent).toContain('Ready')
    expect(document.body.textContent).not.toMatch(/private-node|private-user|other-user|Redacted text/)
  })
})

describe('published workflow result column overrides', () => {
  it('marks independent steps and explains how empty personal results work', async () => {
    const { template } = configApi({ version: 4, fields: [], workflow })
    const published = definition('published')
    Object.assign(published.template.approvalGraph.nodes[0], { config: { handlerWorkMode: 'independent' } })
    template.mockResolvedValueOnce(published)
    await mountConfig()
    expect(document.body.textContent).toContain('first handler · Independent parallel handling')
    expect(document.querySelector(mode(1))!.textContent).toContain('Confirm or skip only')
    expect(document.querySelector(mode(2))!.textContent).toContain('No results')
  })

  const fields = [{ id: 'result', type: 'longText', required: true }]
  it('roundtrips inherited, custom and no-result steps and dirties rehearsal when an override changes', async () => {
    const { save } = configApi({ version: 3, fields, workflow })
    const handlerResults = { definitionId: 'published', byNode: { second: [{ id: 'count', type: 'number', required: true }], third: [] } }
    save.mockResolvedValue({ version: 4, fields, workflow, handlerResults })
    await mountConfig()
    expect(document.querySelectorAll('.batch-result-config__step select')).toHaveLength(3)
    expect(trial().disabled).toBe(false)
    await select(mode(2), 'custom')
    expect(trial().disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    const count = document.querySelectorAll<HTMLInputElement>('.batch-result-config__step:nth-of-type(2) input')[1]
    count.click()
    await flush()
    document.querySelector<HTMLInputElement>('.batch-result-config__step:nth-of-type(2) .batch-result-config__field:nth-of-type(2) label:nth-child(2) input')!.click()
    await select(mode(3), 'none')
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 3, fields: [{ id: 'result', required: true }], workflow,
      handlerResults: { definitionId: 'published', byNode: { second: [{ id: 'count', required: true }], third: [] } },
      definitionId: 'published' })
    expect([...document.querySelectorAll<HTMLSelectElement>('.batch-result-config__step select')].map(input => input.value)).toEqual(['inherit', 'custom', 'none'])
    expect(trial().disabled).toBe(false)
  })

  it('blocks an old binding until review and confirmation, and keeps unavailable overrides for explicit removal', async () => {
    const handlerResults = { definitionId: 'old', byNode: { second: fields, removed: [] } }
    const { save } = configApi({ version: 4, fields, workflow, handlerResults })
    save.mockResolvedValue({ version: 5, fields, workflow, handlerResults: { definitionId: 'published', byNode: { second: fields } } })
    await mountConfig()
    expect(document.body.textContent).toContain('bound to a different published version')
    expect(document.body.textContent).toContain('Unavailable handler 1')
    expect(button('Save configuration').disabled).toBe(true)
    expect(button('Bind reviewed overrides to the published version').disabled).toBe(true)
    expect(trial().disabled).toBe(true)
    await click('Remove this handler override')
    expect(button('Save configuration').disabled).toBe(true)
    await click('Bind reviewed overrides to the published version')
    expect(trial().disabled).toBe(true)
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 4, fields: [{ id: 'result', required: true }], workflow,
      handlerResults: { definitionId: 'published', byNode: { second: [{ id: 'result', required: true }] } },
      definitionId: 'published' })
    expect(trial().disabled).toBe(false)
  })

  it('keeps overrides on template changes and sends explicit null when the user clears them', async () => {
    const handlerResults = { definitionId: 'published', byNode: { second: fields } }
    const { template, save } = configApi({ version: 4, fields, workflow, handlerResults })
    template.mockImplementation(async (_sheetId, templateId) => definition(templateId === 'flow' ? 'published' : 'other-version'))
    const otherWorkflow = { ...workflow, templateId: 'other' }
    save.mockResolvedValue({ version: 5, fields, workflow: otherWorkflow, handlerResults: null })
    await mountConfig()
    await select('[data-testid="batch-config-template"]', 'other')
    expect(document.querySelector<HTMLSelectElement>(mode(2))!.value).toBe('custom')
    expect(button('Save configuration').disabled).toBe(true)
    expect(save).not.toHaveBeenCalled()
    await select('[data-testid="batch-config-template"]', 'flow')
    expect(trial().disabled).toBe(false)
    await select('[data-testid="batch-config-template"]', 'other')
    await click('Clear all handler overrides')
    await click('Save configuration')
    expect(save).toHaveBeenCalledWith('sheet', { version: 4, fields: [{ id: 'result', required: true }], workflow: otherWorkflow, handlerResults: null, definitionId: 'other-version' })
  })

  it('keeps an unavailable configured result field visible until explicitly removed', async () => {
    const handlerResults = { definitionId: 'published', byNode: { second: fields } }
    configApi({ version: 4, fields: [], workflow, handlerResults })
    const props = await mountConfig()
    props.fields = props.fields.filter(field => field.id !== 'result')
    await flush()
    expect(document.body.textContent).toContain('Unavailable column')
    expect(button('Save configuration').disabled).toBe(true)
    expect(trial().disabled).toBe(true)
    props.fields = context().handling!.fields
    await flush()
    expect(document.querySelector<HTMLSelectElement>(mode(2))!.value).toBe('custom')
    expect(trial().disabled).toBe(false)
  })

  it('enforces the limits of 20 columns per list and 50 handler overrides', async () => {
    const columns = Array.from({ length: 21 }, (_, index) => ({ id: `field-${index}`, type: 'string', name: `Column ${index + 1}` }))
    const chosen = columns.slice(0, 20).map(({ id, type }) => ({ id, type, required: false }))
    const nodes = Array.from({ length: 51 }, (_, index) => `handler-${index}`)
    const byNode = Object.fromEntries(nodes.slice(0, 50).map((key, index) => [key, index ? [] : chosen]))
    const { template } = configApi({ version: 2, fields: chosen, workflow, handlerResults: { definitionId: 'published', byNode } })
    template.mockResolvedValue(definition('published', nodes))
    await mountConfig(columns)

    const flat = [...document.querySelectorAll<HTMLInputElement>('fieldset > .batch-result-config__field input[type="checkbox"]:first-child')]
      .filter(input => input.parentElement?.textContent?.startsWith('Column'))
    const custom = [...document.querySelectorAll<HTMLInputElement>('.batch-result-config__step:first-of-type .batch-result-config__field label:first-child input')]
    expect(flat).toHaveLength(21)
    expect(custom).toHaveLength(21)
    expect(flat[20].disabled).toBe(true)
    expect(custom[20].disabled).toBe(true)
    const last = document.querySelector<HTMLSelectElement>(mode(51))!
    expect(last.options[1].disabled).toBe(true)
    expect(last.options[2].disabled).toBe(true)
    await select(mode(50), 'inherit')
    expect(last.options[1].disabled).toBe(false)
  })

  it('refreshes the definition after a concurrent publication and keeps unsaved overrides for review', async () => {
    const { template, save } = configApi({ version: 7, fields, workflow })
    template.mockResolvedValueOnce(definition('published')).mockResolvedValueOnce(definition('new-version'))
    save.mockRejectedValueOnce(Object.assign(new Error('The workflow changed. Review your handler columns.'), {
      name: 'MultitableApiError', code: 'BATCH_HANDLER_CONFIG_CHANGED',
    }))
    save.mockResolvedValueOnce({ version: 8, fields, workflow, handlerResults: { definitionId: 'new-version', byNode: { first: [] } } })
    await mountConfig()
    await select(mode(1), 'none')
    await click('Save configuration')
    expect(document.body.textContent).toContain('The workflow changed. Review your handler columns.')
    expect(document.querySelector<HTMLSelectElement>(mode(1))!.value).toBe('none')
    expect(button('Save configuration').disabled).toBe(true)
    expect(save).toHaveBeenCalledTimes(1)
    await click('Bind reviewed overrides to the published version')
    await click('Save configuration')
    expect(save.mock.calls[1][1].handlerResults).toEqual({ definitionId: 'new-version', byNode: { first: [] } })
    expect(trial().disabled).toBe(false)
  })

  it('shows server permission and version errors and leaves changes pending after a rejected save', async () => {
    const { save } = configApi({ version: 7, fields, workflow })
    const apiError = (message: string) => Object.assign(new Error(message), { name: 'MultitableApiError' })
    save.mockRejectedValueOnce(apiError('You cannot edit these columns.'))
      .mockRejectedValueOnce(apiError('The configuration changed. Reload it.'))
    await mountConfig()
    await select(mode(1), 'none')
    await click('Save configuration')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('You cannot edit these columns.')
    expect(trial().disabled).toBe(true)
    await click('Save configuration')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The configuration changed. Reload it.')
    expect(document.body.textContent).not.toContain('Saved for future batches.')
    expect(document.querySelector<HTMLSelectElement>(mode(1))!.value).toBe('none')
  })
})
