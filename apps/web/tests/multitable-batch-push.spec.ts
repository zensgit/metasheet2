import { createApp, defineComponent, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import type { MultitableApiClient } from '../src/multitable/api/client'
import type { BatchPushPage, BatchPushPlan, BatchPushSummary } from '../src/multitable/api/batch-push'

const dialogState = vi.hoisted(() => ({ props: null as Record<string, Function> | null }))
vi.mock('../src/multitable/components/MetaRecordApprovalSubmitDialog.vue', () => ({ default: defineComponent({
  props: ['visible', 'submitBatch', 'previewBatch', 'loadTemplate'], emits: ['batch-submitted', 'close'],
  setup(props, { emit }) { dialogState.props = props; return () => props.visible ? h('button', { 'data-test-send-form': '', onClick: async () => { await props.loadTemplate('template'); await props.submitBatch({ templateId: 'template', formData: { note: 'Shared' } }); emit('batch-submitted') } }, 'Send form') : null },
}) }))
import MetaBatchPush from '../src/multitable/components/MetaBatchPush.vue'

const field = { id: 'project', name: 'Project', type: 'string' as const }
function plan(): BatchPushPlan { return { id: 'plan', sheetId: 'sheet', groupFieldIds: ['project'], fields: [field], groups: ['A', 'B'].map((value, position) => ({ id: value, position, values: [value], records: [{ id: 'row-' + value, label: value, data: { project: value }, changed: false }], instanceId: null, status: 'draft', errorCode: null, hasRequest: false })) } }
let app: ReturnType<typeof createApp> | undefined
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
function button(label: string) { const result = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === label); if (!result) throw new Error('Missing button ' + label); return result }
async function click(label: string) { button(label).click(); await flush() }
function summary(id: string): BatchPushSummary { return { id, createdAt: '2026-12-13T00:00:00Z', groupCount: 2, sentCount: 0 } }
function historyIds() { return [...document.querySelectorAll<HTMLElement>('.batch-push-history-item')].map(row => row.dataset.batchId) }
function deferredPage() {
  let resolve!: (page: BatchPushPage) => void
  let reject!: (error: Error) => void
  const promise = new Promise<BatchPushPage>((finish, fail) => { resolve = finish; reject = fail })
  return { promise, resolve, reject }
}
function setup() {
  let saved = plan()
  const client = {
    getBatchWorkflowSettings: vi.fn(async () => ({})),
    getBatchWorkflowForm: vi.fn(async () => ({ definitionId: 'published-definition', template: { id: 'template', activeVersionId: 'published', latestVersionId: 'draft', servedVersionId: 'published', formFields: [] } })),
    previewBatchRoute: vi.fn(async () => []),
    previewBatchPush: vi.fn(async () => saved), getBatchPush: vi.fn(async () => saved),
    listBatchPushes: vi.fn(async () => [{ id: 'plan', createdAt: '2026-12-13T00:00:00Z', groupCount: 2, sentCount: 0 }]),
    listBatchPushPage: vi.fn(async (_sheetId: string, _cursor?: string): Promise<BatchPushPage> => ({ items: [summary('plan')], nextCursor: null })),
    sendBatchPushGroup: vi.fn(async (_planId: string, groupId: string) => { saved = { ...saved, groups: saved.groups.map(group => group.id === groupId ? { ...group, hasRequest: true, instanceId: 'instance-' + groupId, status: 'pending' } : group) }; return saved }),
    refreshBatchPushGroup: vi.fn(async () => saved),
  }
  const props = reactive({ sheetId: 'sheet', fields: [field], selectedIds: ['row-A', 'row-B'], client: client as unknown as MultitableApiClient })
  app = createApp({ render: () => h(MetaBatchPush, { ...props, key: props.sheetId }) }); const host = document.createElement('div'); document.body.append(host); app.mount(host)
  return { client, props, setSaved: (value: BatchPushPlan) => { saved = value } }
}
describe('batch push selection and recovery', () => {
  beforeEach(() => useLocale().setLocale('en'))
  afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })
  it('loads saved grouping defaults and blocks preview when settings cannot be read', async () => {
    const { client } = setup()
    client.getBatchWorkflowSettings.mockResolvedValueOnce({ groupFieldIds: ['project'] })
    await click('Push selected records (2)')
    expect((document.querySelector('input[value="grouped"]') as HTMLInputElement).checked).toBe(true)
    expect((document.querySelector('.batch-push-fields input') as HTMLInputElement).checked).toBe(true)
    await click('Preview batches')
    expect(client.previewBatchPush).toHaveBeenCalledWith('sheet', expect.objectContaining({ groupFieldIds: ['project'] }))
  })
  it('does not silently use default routing after a settings read failure', async () => {
    const { client } = setup(); client.getBatchWorkflowSettings.mockRejectedValueOnce(new Error('Settings unavailable'))
    await click('Push selected records (2)')
    expect(button('Preview batches').disabled).toBe(true)
    expect(client.previewBatchPush).not.toHaveBeenCalled()
    await click('Reload push settings')
    expect(button('Preview batches').disabled).toBe(false)
  })
  it('uses the active form and pins its published definition through preview and submission', async () => {
    const { client } = setup()
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    const dialog = dialogState.props!
    const form = await dialog.loadTemplate('template')
    expect(form.servedVersionId).toBe('published')
    expect(form.latestVersionId).toBe('draft')
    const body = { templateId: 'template', formData: { note: 'Shared' } }
    await dialog.previewBatch(body)
    expect(client.previewBatchRoute).toHaveBeenCalledWith('plan', ['A', 'B'], { ...body, definitionId: 'published-definition' })
    await dialog.submitBatch(body)
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'A', { ...body, definitionId: 'published-definition' })
  })
  it('rejects an unloaded form and discards late form loads instead of changing the submitted definition', async () => {
    const { client } = setup()
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    const dialog = dialogState.props!
    await expect(dialog.submitBatch({ templateId: 'template', formData: {} })).rejects.toThrow('Select the workflow again')
    let finish!: (value: Awaited<ReturnType<typeof client.getBatchWorkflowForm>>) => void
    client.getBatchWorkflowForm.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const late = dialog.loadTemplate('old-template')
    await dialog.loadTemplate('template')
    finish({ definitionId: 'obsolete', template: { id: 'old-template', activeVersionId: 'old', latestVersionId: 'old', servedVersionId: 'old', formFields: [] } })
    await late
    await dialog.previewBatch({ templateId: 'template', formData: {} })
    expect(client.previewBatchRoute).toHaveBeenCalledWith('plan', ['A', 'B'], expect.objectContaining({ definitionId: 'published-definition' }))
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
  })
  it('labels independent handling in the preview for the selected publication only', async () => {
    const { client } = setup()
    const form = { definitionId: 'published-definition', independentNodeKeys: ['review'], template: { id: 'template', activeVersionId: 'published', latestVersionId: 'draft', servedVersionId: 'published', formFields: [] } }
    client.getBatchWorkflowForm.mockResolvedValueOnce(form)
    const previewBatchRoute = client.previewBatchRoute as unknown as ReturnType<typeof vi.fn>
    previewBatchRoute.mockResolvedValue([{ groupId: 'A', position: 0, preview: { truncated: false, route: [{ nodeKey: 'review', nodeLabel: 'Review' }] } }])
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    const dialog = dialogState.props!
    const body = { templateId: 'template', formData: {} }
    await dialog.loadTemplate('template')
    expect((await dialog.previewBatch(body)).route[0].nodeLabel).toBe('Group 1 · Review · Independent parallel')
    await dialog.loadTemplate('template')
    expect((await dialog.previewBatch(body)).route[0].nodeLabel).toBe('Group 1 · Review')
  })
  it('defaults to a single batch and snapshots the selection before a grid refresh', async () => {
    const { client, props } = setup()
    await click('Push selected records (2)')
    props.selectedIds = ['different']; await nextTick()
    await click('Preview batches')
    expect(client.previewBatchPush).toHaveBeenCalledWith('sheet', { operationId: expect.any(String), recordIds: ['row-A', 'row-B'], groupFieldIds: [] })
    await click('Choose workflow and push (2 groups)')
    await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['A', 'B'])
    expect(document.querySelector('[data-testid="batch-push-summary"]')?.textContent).toContain('2 sent')
  })
  it('supports grouping fields and sends only checked groups', async () => {
    const { client } = setup()
    await click('Push selected records (2)')
    const radio = document.querySelector<HTMLInputElement>('input[value="grouped"]')!; radio.click(); await nextTick()
    document.querySelector<HTMLInputElement>('.batch-push-fields input')!.click(); await nextTick()
    await click('Preview batches')
    expect(client.previewBatchPush.mock.calls[0]).toEqual(['sheet', expect.objectContaining({ groupFieldIds: ['project'] })])
    document.querySelector<HTMLInputElement>('[data-group-id="B"] input')!.click(); await nextTick()
    await click('Refresh status')
    expect((document.querySelector('[data-group-id="B"] input') as HTMLInputElement).checked).toBe(false)
    await click('Choose workflow and push (1 groups)'); await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['A'])
  })
  it('recovers prepared failures from history and never resends completed groups', async () => {
    const { client, setSaved } = setup()
    const saved = plan(); saved.groups[0].instanceId = 'already-created'; saved.groups[0].status = 'approved'; saved.groups[1].hasRequest = true; saved.groups[1].errorCode = 'BATCH_SUBMIT_FAILED'
    setSaved(saved)
    await click('Batch history')
    document.querySelector<HTMLButtonElement>('.batch-push-history-item')!.click(); await flush()
    expect((document.querySelector('[data-group-id="A"] input') as HTMLInputElement).disabled).toBe(true)
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    await click('Retry prepared groups (1)')
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'B', undefined)
    await click('Back to batch history')
    expect(document.querySelector('.batch-push-history-item')?.textContent).toContain('2/2 groups sent')
    expect(client.listBatchPushPage).toHaveBeenCalledTimes(1)
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
  })
  it('keeps the same operation id after a lost preview response', async () => {
    const { client } = setup()
    client.previewBatchPush.mockRejectedValueOnce(new Error('Network'))
    await click('Push selected records (2)'); await click('Preview batches'); await click('Preview batches')
    expect(client.previewBatchPush.mock.calls[0]).toEqual(client.previewBatchPush.mock.calls[1])
  })
  it('does not send changed groups until explicit refresh', async () => {
    const { client, setSaved } = setup(); const saved = plan(); saved.groups[0].records[0].changed = true; setSaved(saved)
    await click('Push selected records (2)'); await click('Preview batches')
    await click('Choose workflow and push (1 groups)'); await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['B'])
    expect(document.querySelector('[data-group-id="A"]')?.textContent).toContain('Reload this group')
  })
})

describe('batch history pagination', () => {
  beforeEach(() => useLocale().setLocale('en'))
  afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })

  it('loads older batches beyond the first 20 and returns from plan inspection with the page and cursor intact', async () => {
    const { client } = setup()
    const recent = Array.from({ length: 20 }, (_, index) => summary(`recent-${index}`))
    const older = [...Array.from({ length: 19 }, (_, index) => summary(`older-${index}`)), summary('plan')]
    const oldest = [summary('oldest')]
    client.listBatchPushPage
      .mockResolvedValueOnce({ items: recent, nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: older, nextCursor: 'page-3' })
      .mockResolvedValueOnce({ items: oldest, nextCursor: null })

    await click('Batch history')
    expect(historyIds()).toEqual(recent.map(item => item.id))
    expect(document.querySelector('[role="status"]')?.textContent).toContain('20 batches loaded, newest first')
    await click('Load older batches')
    expect(historyIds()).toEqual([...recent, ...older].map(item => item.id))
    document.querySelector<HTMLButtonElement>('[data-batch-id="plan"]')!.click(); await flush()
    expect(client.getBatchPush).toHaveBeenCalledWith('plan')
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'))
    expect(document.querySelector('[data-testid="batch-push-summary"]')?.textContent).toContain('2 groups; 0 sent')
    expect(client.previewBatchPush).not.toHaveBeenCalled()
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()

    await click('Back to batch history')
    expect(client.listBatchPushPage).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(document.querySelector('[data-batch-id="plan"]'))
    expect(historyIds()).toHaveLength(40)
    await click('Load older batches')
    expect(historyIds()).toEqual([...recent, ...older, ...oldest].map(item => item.id))
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Load older batches')
    expect(client.listBatchPushPage.mock.calls).toEqual([['sheet', undefined], ['sheet', 'page-2'], ['sheet', 'page-3']])
    expect(client.listBatchPushes).not.toHaveBeenCalled()
  })

  it('keeps visible batches on a failed older page and retries the same cursor', async () => {
    const { client } = setup()
    const pending = deferredPage()
    client.listBatchPushPage
      .mockResolvedValueOnce({ items: [summary('recent')], nextCursor: 'older' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ items: [summary('older')], nextCursor: null })
    await click('Batch history')
    const loadOlder = button('Load older batches')
    loadOlder.click(); loadOlder.click(); await flush()
    expect(loadOlder.disabled).toBe(true)
    expect(client.listBatchPushPage).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Loading older batches')
    expect(historyIds()).toEqual(['recent'])

    pending.reject(new Error('Connection lost')); await flush()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not load older batches')
    expect(historyIds()).toEqual(['recent'])
    await click('Retry loading batches')
    expect(client.listBatchPushPage.mock.calls).toEqual([['sheet', undefined], ['sheet', 'older'], ['sheet', 'older']])
    expect(historyIds()).toEqual(['recent', 'older'])
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('distinguishes a first-page error from an empty history', async () => {
    const { client } = setup()
    client.listBatchPushPage.mockRejectedValueOnce(new Error('Network')).mockResolvedValueOnce({ items: [], nextCursor: null })
    await click('Batch history')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not load batch history')
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).not.toContain('No batches yet')
    await click('Retry loading batches')
    expect(client.listBatchPushPage.mock.calls).toEqual([['sheet', undefined], ['sheet', undefined]])
    expect(dialog.textContent).toContain('No batches yet')
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
  })

  it('deduplicates batch IDs within and across pages while retaining their order', async () => {
    const { client } = setup()
    client.listBatchPushPage
      .mockResolvedValueOnce({ items: [summary('first'), summary('first'), summary('second')], nextCursor: 'older' })
      .mockResolvedValueOnce({ items: [summary('second'), summary('third'), summary('third')], nextCursor: null })
    await click('Batch history')
    expect(historyIds()).toEqual(['first', 'second'])
    await click('Load older batches')
    expect(historyIds()).toEqual(['first', 'second', 'third'])
  })

  it('reopens at the recent page and ignores an older page that arrives during the new load', async () => {
    const { client } = setup()
    const late = deferredPage()
    const reopened = deferredPage()
    client.listBatchPushPage
      .mockResolvedValueOnce({ items: [summary('first-open')], nextCursor: 'older' })
      .mockReturnValueOnce(late.promise)
      .mockReturnValueOnce(reopened.promise)
    await click('Batch history'); await click('Load older batches')
    await click('Close'); await click('Batch history')
    expect(historyIds()).toEqual([])
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Loading recent batches')
    late.resolve({ items: [summary('stale')], nextCursor: 'stale-cursor' }); await flush()
    expect(historyIds()).toEqual([])
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Loading recent batches')
    reopened.resolve({ items: [summary('second-open')], nextCursor: null }); await flush()
    expect(historyIds()).toEqual(['second-open'])
    expect(client.listBatchPushPage.mock.calls).toEqual([['sheet', undefined], ['sheet', 'older'], ['sheet', undefined]])
  })

  it('starts fresh when the sheet unmounts and ignores the old sheet’s late failure', async () => {
    const { client, props } = setup()
    const late = deferredPage()
    client.listBatchPushPage.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ items: [summary('other-batch')], nextCursor: null })
    await click('Batch history')
    props.sheetId = 'other-sheet'; await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await click('Batch history')
    late.reject(new Error('Old sheet request failed')); await flush()
    expect(historyIds()).toEqual(['other-batch'])
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(client.listBatchPushPage.mock.calls).toEqual([['sheet', undefined], ['other-sheet', undefined]])
  })
})
