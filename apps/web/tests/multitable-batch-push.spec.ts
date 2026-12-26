import { createApp, defineComponent, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetResolvedDirectoryNamesForTests, resolvedUserNames } from '../src/approvals/directoryResolve'
import { useLocale } from '../src/composables/useLocale'
import type { MetaField } from '../src/multitable/types'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { BatchPushPage, BatchPushPlan, BatchPushSummary } from '../src/multitable/api/batch-push'
import { resetBusinessTimezone } from '../src/multitable/utils/business-timezone'
import { projectNoPrefill } from '../src/multitable/utils/project-no-prefill'

const dialogState = vi.hoisted(() => ({ props: null as Record<string, Function> | null, emit: null as ((event: 'close') => void) | null }))
vi.mock('../src/multitable/components/MetaRecordApprovalSubmitDialog.vue', () => ({ default: defineComponent({
  props: ['visible', 'submitBatch', 'previewBatch', 'loadTemplate', 'initialTemplateId', 'autoPreview', 'projectNo'], emits: ['batch-submitted', 'close'],
  setup(props, { emit }) { dialogState.props = props; dialogState.emit = emit; return () => props.visible ? h('button', { 'data-test-send-form': '', onClick: async () => { await props.loadTemplate('template'); await props.submitBatch({ templateId: 'template', formData: { note: 'Shared' } }); emit('batch-submitted') } }, 'Send form') : null },
}) }))
import MetaBatchPush from '../src/multitable/components/MetaBatchPush.vue'

const field = { id: 'project', name: 'Project', type: 'string' as const }
function plan(): BatchPushPlan { return { id: 'plan', sheetId: 'sheet', groupFieldIds: ['project'], fields: [field], groups: ['A', 'B'].map((value, position) => ({ id: value, position, revision: 'seen-' + value, values: [value], records: [{ id: 'row-' + value, label: value, data: { project: value }, changed: false }], instanceId: null, status: 'draft', errorCode: null, hasRequest: false })) } }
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
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'A', { ...body, definitionId: 'published-definition' }, 'seen-A')
  })
  it('passes each pending overlap to the confirmation dialog and still sends both groups', async () => {
    const { client } = setup()
    const pendingOverlap = { count: 1, latestSentAt: '2026-12-25T13:39:00Z' }
    const preview = { truncated: false, route: [{ nodeKey: 'review', nodeLabel: 'Review' }] }
    const previewBatchRoute = client.previewBatchRoute as unknown as ReturnType<typeof vi.fn>
    previewBatchRoute.mockResolvedValue([{ groupId: 'A', position: 0, preview }, { groupId: 'B', position: 1, preview, pendingOverlap }])
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    const dialog = dialogState.props!
    const body = { templateId: 'template', formData: {} }
    await dialog.loadTemplate('template')
    expect((await dialog.previewBatch(body)).batchGroups).toMatchObject([{ position: 0 }, { position: 1, pendingOverlap }])
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    await dialog.submitBatch(body)
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['A', 'B'])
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
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'B', undefined, 'seen-B')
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
  it('refuses a preview of more than 500 records before calling the server', async () => {
    const { client, props } = setup()
    props.selectedIds = Array.from({ length: 501 }, (_, index) => `row-${index}`)
    await nextTick()
    await click('Push selected records (501)')
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('At most 500 records at a time. Close this window and tick fewer rows.')
    expect(button('Preview batches').disabled).toBe(true)
    button('Preview batches').click()
    await flush()
    expect(client.previewBatchPush).not.toHaveBeenCalled()
    useLocale().setLocale('zh')
    await nextTick()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('一次最多 500 条记录，请关闭窗口后减少勾选。')
    await click('关闭')
    props.selectedIds = Array.from({ length: 500 }, (_, index) => `row-${index}`)
    useLocale().setLocale('en')
    await nextTick()
    await click('Push selected records (500)')
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(button('Preview batches').disabled).toBe(false)
    await click('Preview batches')
    expect(client.previewBatchPush).toHaveBeenCalledTimes(1)
    expect(client.previewBatchPush.mock.calls[0]?.[1].recordIds).toHaveLength(500)
  })
  it('does not send changed groups until explicit refresh', async () => {
    const { client, setSaved } = setup(); const saved = plan(); saved.groups[0].records[0].changed = true; setSaved(saved)
    await click('Push selected records (2)'); await click('Preview batches')
    await click('Choose workflow and push (1 groups)'); await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['B'])
    expect(document.querySelector('[data-group-id="A"]')?.textContent).toContain('Reload this group')
  })
  it('sends the revision the user reviewed, not one that arrives while the groups are being sent', async () => {
    const { client, setSaved } = setup()
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    const refreshedElsewhere = plan(); refreshedElsewhere.groups[0].instanceId = 'instance-A'; refreshedElsewhere.groups[1].revision = 'newer-B'
    setSaved(refreshedElsewhere)
    client.sendBatchPushGroup.mockResolvedValueOnce(refreshedElsewhere)
    client.sendBatchPushGroup.mockRejectedValueOnce(new Error('Records changed. Reload this group.'))
    await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => [call[1], (call as unknown[])[3]])).toEqual([['A', 'seen-A'], ['B', 'seen-B']])
    // The refused group offers the reload its message asks for. Sending it again uses what is shown now.
    const group = document.querySelector('[data-group-id="B"]')!
    expect(group.textContent).toContain('Records changed. Reload this group.')
    await click('Reload and preview this group')
    expect(client.refreshBatchPushGroup).toHaveBeenCalledWith('plan', 'B')
    await click('Choose workflow and push (1 groups)'); await click('Send form')
    expect((client.sendBatchPushGroup.mock.calls.at(-1) as unknown[])[3]).toBe('newer-B')
  })
  it('puts the reviewed revision in the request and leaves it out when the server gave none', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true, data: plan() })))
    const client = new MultitableApiClient({ fetchFn: fetchFn as unknown as typeof fetch })
    const request = { templateId: 'template', definitionId: 'published', formData: {} }
    await client.sendBatchPushGroup('plan', 'A', request, 'seen-A')
    await client.sendBatchPushGroup('plan', 'A', undefined, 'seen-A')
    await client.sendBatchPushGroup('plan', 'A')
    expect(fetchFn.mock.calls.map(call => JSON.parse(String(call[1]?.body)))).toEqual([{ ...request, revision: 'seen-A' }, { revision: 'seen-A' }, {}])
  })
  it('opens a batch with a deleted record, marks only its group and still sends the others', async () => {
    const { client, setSaved } = setup()
    const saved = plan()
    saved.groups[0].instanceId = 'already-created'; saved.groups[0].status = 'pending'
    saved.groups.push({ ...plan().groups[1], id: 'C', position: 2, values: ['C'], revision: 'seen-C', errorCode: 'BATCH_SUBMIT_FAILED', hasRequest: true,
      records: [{ id: 'row-C', label: '3', data: {}, changed: true, missing: true }] })
    setSaved(saved)
    await click('Batch history')
    document.querySelector<HTMLButtonElement>('.batch-push-history-item')!.click(); await flush()
    const text = (id: string) => document.querySelector(`[data-group-id="${id}"]`)!.textContent!
    expect(document.querySelector('[data-group-id="A"] a')?.getAttribute('href')).toBe('/approvals/already-created')
    expect(text('C')).toContain('A record in this group was deleted, so the group cannot be sent.')
    expect(text('C')).not.toContain('Reload')
    expect(text('C')).not.toContain('Retry it')
    expect(text('B')).not.toContain('was deleted')
    expect(document.body.textContent).not.toContain('Retry prepared groups')
    useLocale().setLocale('zh-CN'); await nextTick()
    expect(text('C')).toContain('本组有记录已被删除，不能下推。')
    useLocale().setLocale('en'); await nextTick()
    await click('Choose workflow and push (1 groups)'); await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls.map(call => call[1])).toEqual(['B'])
  })
  it('drops the message about a deleted record once refreshed data shows the record again', async () => {
    const { client, setSaved } = setup()
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    // Row B is deleted between the preview and the confirmation. Group A fails for another reason.
    const deleted = plan(); deleted.groups[1].records = [{ id: 'row-B', label: '2', data: {}, changed: true, missing: true }]
    setSaved(deleted)
    client.sendBatchPushGroup.mockRejectedValueOnce(new Error('Workflow input is incomplete.'))
    client.sendBatchPushGroup.mockRejectedValueOnce(Object.assign(new Error('A record in this group was deleted, so the group cannot be sent.'), { status: 409, code: 'BATCH_RECORD_DELETED' }))
    await click('Send form')
    const text = (id: string) => document.querySelector(`[data-group-id="${id}"]`)!.textContent!
    expect(text('B')).toContain('A record in this group was deleted')
    // The record is restored elsewhere, one version higher.
    const restored = plan(); restored.groups[1].records[0].changed = true
    setSaved(restored)
    await click('Refresh status')
    expect(text('B')).not.toContain('deleted')
    expect(document.querySelector('[data-group-id="B"] [role="alert"]')).toBeNull()
    expect(text('B')).toContain('Some records changed. Reload this group')
    // Only that message goes. Another failure stays until its group is reloaded or sent.
    expect(document.querySelector('[data-group-id="A"] [role="alert"]')?.textContent).toBe('Workflow input is incomplete.')
  })
  it('gives the refusal of a changed or deleted group in the user\u2019s language, chosen by its code', async () => {
    // The server writes both sentences in Chinese only.
    const answers = [
      ['BATCH_SOURCE_CHANGED', '记录已变化，请重新读取本组并确认后重试', 'The records changed. Reload this group and check it before sending again.', '记录已变化，请重新读取本组并确认后重试。'],
      ['BATCH_RECORD_DELETED', '本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次',
        'A record in this group was deleted, so the group cannot be sent. Restore the record and refresh the status, or select records for a new batch.',
        '本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次。'],
    ]
    const request = { templateId: 'template', definitionId: 'published', formData: {} }
    for (const [code, message, en, zh] of answers) {
      for (const isZh of [false, true]) {
        const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status: 409 }))
        const client = new MultitableApiClient({ fetchFn: fetchFn as unknown as typeof fetch, isZh })
        for (const call of [() => client.sendBatchPushGroup('plan', 'A', request, 'seen-A'), () => client.previewBatchRoute('plan', ['A'], request), () => client.refreshBatchPushGroup('plan', 'A')]) {
          const error = await call().then(() => null, (reason: unknown) => reason as Error & { status?: number; code?: string })
          expect([error?.status, error?.code, error?.message]).toEqual([409, code, isZh ? zh : en])
        }
      }
    }
    // Another refusal of the same routes keeps the sentence the server sent.
    const other = new MultitableApiClient({ fetchFn: (async () => new Response(JSON.stringify({ ok: false, error: { code: 'BATCH_OWNER_CHANGED', message: '本组负责人已变化' } }), { status: 409 })) as unknown as typeof fetch })
    await expect(other.sendBatchPushGroup('plan', 'A')).rejects.toThrow('本组负责人已变化')
  })
})

describe('direct push', () => {
  beforeEach(() => useLocale().setLocale('en'))
  afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })
  const configured = (): BatchPushPlan => ({ ...plan(), workflow: { templateId: 'template' } })
  function setupDirect(saved = configured()) {
    const result = setup()
    ;(result.client.getBatchWorkflowSettings as ReturnType<typeof vi.fn>).mockResolvedValue({ templateId: 'template' })
    result.setSaved(saved)
    return result
  }
  const form = () => document.querySelector('[data-test-send-form]')
  const alert = () => document.querySelector('.batch-push [role="alert"]')?.textContent ?? ''

  it('saves the batch, opens the default workflow without the grouping page and leaves the sending to the user', async () => {
    const { client } = setupDirect({ ...configured(), workflow: { templateId: 'changed-since' } })
    await click('Push selected records (2)')
    expect(document.querySelector('[data-testid="batch-push-direct-hint"]')).toBeNull()
    await click('Push directly')
    expect(client.previewBatchPush).toHaveBeenCalledTimes(1)
    expect(client.previewBatchPush).toHaveBeenCalledWith('sheet', { operationId: expect.any(String), recordIds: ['row-A', 'row-B'], groupFieldIds: [] })
    expect(form()).not.toBeNull()
    expect(document.querySelector('.batch-push')).toBeNull()
    // The saved batch names the workflow, not the settings read when the window opened.
    expect(dialogState.props!.initialTemplateId).toBe('changed-since')
    expect(dialogState.props!.autoPreview).toBe(true)
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    await click('Send form')
    expect(client.sendBatchPushGroup.mock.calls).toEqual(['A', 'B'].map(id => ['plan', id, { templateId: 'template', formData: { note: 'Shared' }, definitionId: 'published-definition' }, 'seen-' + id]))
    expect(document.querySelector('[data-testid="batch-push-summary"]')?.textContent).toContain('2 sent')
  })
  it('is off with a reason when the sheet has no default workflow, and off when settings cannot be read', async () => {
    const { client } = setup()
    client.getBatchWorkflowSettings.mockRejectedValueOnce(new Error('Settings unavailable'))
    await click('Push selected records (2)')
    expect(button('Push directly').disabled).toBe(true)
    await click('Reload push settings')
    expect(button('Push directly').disabled).toBe(true)
    expect(button('Preview batches').disabled).toBe(false)
    useLocale().setLocale('zh-CN'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-direct-hint"]')?.textContent).toContain('自动化 → 批次下推与办理设置')
    expect(button('直接下推').disabled).toBe(true)
    expect(client.previewBatchPush).not.toHaveBeenCalled()
  })
  it('refuses more than 500 records', async () => {
    const { client, props } = setupDirect()
    props.selectedIds = Array.from({ length: 501 }, (_, index) => `row-${index}`); await nextTick()
    await click('Push selected records (501)')
    expect(button('Push directly').disabled).toBe(true)
    expect(client.previewBatchPush).not.toHaveBeenCalled()
  })
  it.each<[string, (saved: BatchPushPlan) => void, string]>([
    ['a changed record', saved => { saved.groups[1].records[0].changed = true }, 'changed or were deleted'],
    ['a deleted record', saved => { Object.assign(saved.groups[1].records[0], { changed: true, missing: true }) }, 'changed or were deleted'],
    ['a group without owners', saved => { saved.workflow!.ownerFieldId = 'owner'; saved.groups[0].ownerIds = ['u']; saved.groups[1].ownerIds = null }, 'no owner'],
    ['no default workflow any more', saved => { saved.workflow!.templateId = null }, 'no longer has a default workflow'],
    ['a group that was already sent', saved => { saved.groups[0].instanceId = 'instance-A' }, 'already handled'],
    ['a group with a prepared request', saved => { saved.groups[0].hasRequest = true }, 'already handled'],
  ])('stops on the grouping page for %s and neither refreshes nor sends', async (_name, change, reason) => {
    const saved = configured(); change(saved)
    const { client } = setupDirect(saved)
    await click('Push selected records (2)'); await click('Push directly')
    expect(form()).toBeNull()
    expect(document.querySelector('[data-testid="batch-push-summary"]')).not.toBeNull()
    expect(alert()).toContain(reason)
    expect(client.refreshBatchPushGroup).not.toHaveBeenCalled()
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
  })
  it('shows a refusal of the preview itself and opens nothing', async () => {
    const { client } = setupDirect()
    client.previewBatchPush.mockRejectedValueOnce(new Error('Workflow stopped'))
    await click('Push selected records (2)'); await click('Push directly')
    expect(form()).toBeNull()
    expect(alert()).toBe('Workflow stopped')
  })
  it('does not accept a group without human steps, and returns to the manual form after closing', async () => {
    const { client } = setupDirect()
    const previewBatchRoute = client.previewBatchRoute as unknown as ReturnType<typeof vi.fn>
    previewBatchRoute.mockResolvedValue([
      { groupId: 'A', position: 0, preview: { truncated: false, route: [{ nodeKey: 'review', nodeLabel: 'Review' }] } },
      { groupId: 'B', position: 1, preview: { truncated: false, route: [] } },
    ])
    await click('Push selected records (2)'); await click('Push directly')
    const dialog = dialogState.props!
    await dialog.loadTemplate('template')
    await expect(dialog.previewBatch({ templateId: 'template', formData: {} })).rejects.toThrow('Group 2 has no human steps')
    dialogState.emit!('close'); await flush()
    await click('Choose workflow and push (2 groups)')
    expect(dialogState.props!.autoPreview).toBe(false)
    await dialog.loadTemplate('template')
    expect((await dialog.previewBatch({ templateId: 'template', formData: {} })).route).toHaveLength(1)
  })
  it('takes the project number from the saved batch, only for the groups that will be sent', async () => {
    const saved = configured()
    saved.fields = [{ id: 'number', name: '项目号', type: 'string' }]
    saved.groups[0].records[0].data = { number: 'P-1' }; saved.groups[1].records[0].data = { number: 'P-2' }
    setupDirect(saved)
    await click('Push selected records (2)'); await click('Preview batches'); await click('Choose workflow and push (2 groups)')
    expect(dialogState.props!.projectNo).toEqual({ value: '', mixed: true })
    dialogState.emit!('close'); await flush()
    document.querySelector<HTMLInputElement>('[data-group-id="B"] input')!.click(); await nextTick()
    await click('Choose workflow and push (1 groups)')
    expect(dialogState.props!.projectNo).toEqual({ value: 'P-1', mixed: false })
  })
  it('fills in a project number only from one text column with one value on every record', () => {
    const column = { id: 'number', name: '项目号', type: 'string' }
    const rows = [{ number: 'P-1' }, { number: 'P-1' }]
    const none = { value: '', mixed: false }
    expect(projectNoPrefill([column, { id: 'x', name: '其他', type: 'string' }], rows)).toEqual({ value: 'P-1', mixed: false })
    expect(projectNoPrefill([column], [...rows, { number: 'P-2' }])).toEqual({ value: '', mixed: true })
    expect(projectNoPrefill([column], [...rows, { number: ' ' }])).toEqual(none)
    expect(projectNoPrefill([column], [...rows, undefined])).toEqual(none)
    expect(projectNoPrefill([column, { ...column, id: 'second' }], rows)).toEqual(none)
    expect(projectNoPrefill([{ ...column, type: 'number' }], rows)).toEqual(none)
    expect(projectNoPrefill([{ ...column, name: '项目号 ' }], rows)).toEqual(none)
    expect(projectNoPrefill([column], [])).toEqual(none)
    const english = { ...column, name: 'Project No' }
    const second = { ...column, id: 'second' }
    expect(projectNoPrefill([english], rows).value).toBe('P-1')
    expect(projectNoPrefill([english, second], rows)).toEqual(none)
    expect(projectNoPrefill([{ ...column, name: 'Other' }, second], rows, column.id).value).toBe('P-1')
    expect(projectNoPrefill([english, column], rows, column.id)).toEqual(none)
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

function personPlan(): BatchPushPlan {
  const field = (id: string, name: string, type: string) => ({ id, name, type })
  const record = (id: string, owner: string, city: string) => ({ id, label: id, data: { owner, city }, changed: false })
  return {
    id: 'plan', sheetId: 'sheet', groupFieldIds: [],
    fields: [field('owner', 'Owner', 'person'), field('city', 'City', 'string')],
    groups: [
      { id: 'A', position: 0, values: [], records: [record('r1', 'user-wang', 'North'), record('r2', 'user-li', 'South')], instanceId: null, status: 'draft', errorCode: null, hasRequest: false },
      { id: 'B', position: 1, values: [], records: [record('r3', 'user-wang', 'North')], instanceId: null, status: 'draft', errorCode: null, hasRequest: false },
    ],
  }
}
function maximizeButton() {
  const button = document.querySelector<HTMLButtonElement>('[data-testid="batch-push-maximize"]')
  if (!button) throw new Error('Missing maximize button')
  return button
}
async function openDetails(groupId = 'A') {
  document.querySelector(`[data-group-id="${groupId}"] summary`)!.click()
  await flush()
}
function setValue(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
function deferredPlan() {
  let resolve!: (value: BatchPushPlan) => void
  const promise = new Promise<BatchPushPlan>(finish => { resolve = finish })
  return { promise, resolve }
}
describe('batch push record review', () => {
  beforeEach(() => { useLocale().setLocale('en'); __resetResolvedDirectoryNamesForTests() })
  afterEach(() => { app?.unmount(); document.body.innerHTML = ''; __resetResolvedDirectoryNamesForTests(); vi.restoreAllMocks() })

  it('toggles maximize while busy and returns to the normal size the next time the dialog opens', async () => {
    const { client } = setup()
    const pending = deferredPlan()
    client.previewBatchPush.mockReturnValueOnce(pending.promise)
    await click('Push selected records (2)')
    const maximize = maximizeButton()
    expect(maximize.getAttribute('aria-pressed')).toBe('false')
    expect(maximize.getAttribute('aria-label')).toBe('Maximize')
    expect(maximize.disabled).toBe(false)
    button('Preview batches').click()
    await nextTick()
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Processing')
    expect(maximize.disabled).toBe(false)
    expect(button('Close').disabled).toBe(true)
    maximize.click(); await nextTick()
    expect(maximize.getAttribute('aria-pressed')).toBe('true')
    expect(maximize.getAttribute('aria-label')).toBe('Restore')
    expect(document.querySelector('.batch-push')?.classList.contains('is-maximized')).toBe(true)
    expect(document.querySelector('.batch-push-overlay')?.classList.contains('is-maximized')).toBe(true)
    pending.resolve(plan()); await flush()
    await openDetails()
    const scroll = document.querySelector('.batch-push-scroll')
    expect(scroll?.classList.contains('is-fill')).toBe(true)
    maximize.click(); await nextTick()
    expect(maximize.getAttribute('aria-pressed')).toBe('false')
    expect(scroll?.classList.contains('is-fill')).toBe(false)
    await click('Close')
    await click('Push selected records (2)')
    expect(maximizeButton().getAttribute('aria-pressed')).toBe('false')
    expect(maximizeButton().getAttribute('aria-label')).toBe('Maximize')
    expect(document.querySelector('.batch-push')?.classList.contains('is-maximized')).toBe(false)
  })

  it('keeps the column select in the tab cycle', async () => {
    setup()
    const rect = { width: 8, height: 8, top: 0, left: 0, bottom: 8, right: 8, x: 0, y: 0, toJSON() { return {} } }
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
      const visible = this.tagName === 'SELECT' || this.getAttribute('data-testid') === 'batch-push-maximize'
      if (!visible) return { length: 0, item: () => null } as unknown as DOMRectList
      return { length: 1, 0: rect, item: () => rect } as unknown as DOMRectList
    })
    await click('Push selected records (2)'); await click('Preview batches'); await openDetails()
    const select = document.querySelector('select')!
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    select.focus()
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(maximizeButton())
  })

  it('clears the record search on Escape before it closes the dialog', async () => {
    const { setSaved } = setup()
    setSaved(personPlan())
    resolvedUserNames['user-wang'] = '王芳'
    resolvedUserNames['user-li'] = '李娜'
    await click('Push selected records (2)'); await click('Preview batches'); await openDetails()
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, 'North'); await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(input.value).toBe('')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('ignores Escape while an input method is composing', async () => {
    const { setSaved } = setup()
    setSaved(personPlan())
    await click('Push selected records (2)'); await click('Preview batches'); await openDetails()
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, '王'); await nextTick()
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(input.value).toBe('王')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }))
    await nextTick()
    expect(input.value).toBe('王')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', bubbles: true, cancelable: true }))
    await nextTick()
    expect(input.value).toBe('王')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('searches the formatted person name and still submits the same groups and request', async () => {
    const { client, setSaved } = setup()
    setSaved(personPlan())
    resolvedUserNames['user-wang'] = '王芳'
    resolvedUserNames['user-li'] = '李娜'
    await click('Push selected records (2)'); await click('Preview batches'); await openDetails()
    const group = document.querySelector('[data-group-id="A"]')!
    expect(group.textContent).toContain('王芳')
    expect(group.textContent).not.toContain('user-wang')
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, '王芳'); await nextTick()
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('Matched 1 / 2')
    expect(document.querySelector('[data-testid="batch-push-review-note"]')?.textContent).toContain('does not change what gets pushed')
    expect(group.textContent).toContain('2 records')
    expect((document.querySelector('[data-group-id="A"] input[type="checkbox"]') as HTMLInputElement).checked).toBe(true)
    expect((document.querySelector('[data-group-id="B"] input[type="checkbox"]') as HTMLInputElement).checked).toBe(true)
    expect(client.previewBatchPush).toHaveBeenCalledTimes(1)
    expect(client.previewBatchPush).toHaveBeenCalledWith('sheet', expect.objectContaining({ recordIds: ['row-A', 'row-B'], groupFieldIds: [] }))
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    await click('Choose workflow and push (2 groups)'); await click('Send form')
    const request = { templateId: 'template', formData: { note: 'Shared' }, definitionId: 'published-definition' }
    expect(client.sendBatchPushGroup.mock.calls.map(call => [call[1], call[2]])).toEqual([['A', request], ['B', request]])
  })

  const WHEN = { city: { id: 'city', name: 'City', type: 'string' }, when: { id: 'when', name: 'When' } }
  const EARLY = '2026-12-24T00:00:30.000Z'
  const LATE = '2026-12-24T00:00:45.000Z'
  function timedPlan(groups: string[][], groupFieldIds: string[], type = 'dateTime'): BatchPushPlan {
    return { id: 'plan', sheetId: 'sheet', groupFieldIds, fields: [WHEN.city, { ...WHEN.when, type }, { id: 'by', name: 'By', type: 'created_by' }], groups: groups.map((times, position) => ({
      id: 'G' + position, position, values: groupFieldIds.length ? [times[0]] : [],
      records: times.map((when, index) => ({ id: `r${position}${index}`, label: '', data: { city: 'North', when }, changed: false })),
      instanceId: null, status: 'draft', errorCode: null, hasRequest: false,
    })) }
  }
  function sheetFields(property?: Record<string, unknown>) {
    return [{ ...WHEN.city }, { ...WHEN.when, type: 'dateTime', property }, { id: 'by', name: 'By', type: 'createdBy' }] as MetaField[]
  }

  it('shows a date-time as the grid does in the cells and the search, also for an older type name', async () => {
    resetBusinessTimezone()
    const { props, setSaved } = setup()
    Object.assign(props, { sheetFields: sheetFields() })
    setSaved(timedPlan([[EARLY, LATE]], [], 'date_time'))
    await click('Push selected records (2)')
    await click('Preview batches')
    await openDetails('G0')
    const cells = (id: string) => [...document.querySelectorAll(`[data-record-id="${id}"] td`)].map(node => node.textContent)
    expect(cells('r00')).toEqual(['North', '2026-12-24 08:00'])
    expect(cells('r01')).toEqual(['North', '2026-12-24 08:00'])
    expect(document.querySelector('[data-testid="batch-push-unavailable-fields"]')?.textContent).toBe('See these fields in the table: By')
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, '2026-12-24 08:00')
    await nextTick()
    expect(document.querySelector('[data-testid="batch-push-match-count"]')?.textContent).toContain('Matched 2 / 2')
    setValue(input, '00:00:30')
    await nextTick()
    expect(document.querySelector('[data-testid="batch-push-no-match"]')).not.toBeNull()
    setValue(input, '')
    await nextTick()
    const select = document.querySelector<HTMLSelectElement>('[data-testid="batch-push-column-mode"]')!
    select.value = 'different'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    const head = [...document.querySelectorAll('thead th')].map(node => node.textContent?.replace(/\s+/g, ' ').trim())
    expect(head).toEqual(['#', 'City', 'When'])
  })

  it('titles tell apart two groups in the same minute and use the time zone of the field', async () => {
    resetBusinessTimezone()
    const { props, setSaved } = setup()
    Object.assign(props, { sheetFields: sheetFields({ timezone: 'Asia/Tokyo' }) })
    setSaved(timedPlan([[EARLY], [LATE], ['2026-12-24T00:01:00.000Z']], ['when']))
    await click('Push selected records (2)')
    await click('Preview batches')
    const titles = [...document.querySelectorAll('[data-group-id] strong')].map(node => node.textContent)
    expect(titles).toEqual(['When：2026-12-24 09:00:30', 'When：2026-12-24 09:00:45', 'When：2026-12-24 09:01'])
    await openDetails('G0')
    expect(document.querySelector('[data-record-id="r00"]')?.textContent).toContain('2026-12-24 09:00')
  })

  it('puts focus back on the record search after Clear so Escape still closes the window', async () => {
    setup()
    await click('Push selected records (2)')
    await click('Preview batches')
    await openDetails()
    const input = document.querySelector<HTMLInputElement>('[data-testid="batch-push-record-search"]')!
    setValue(input, 'A')
    await nextTick()
    const clear = document.querySelector<HTMLButtonElement>('[data-testid="batch-push-clear-search"]')!
    clear.focus()
    clear.click()
    await flush()
    expect(input.value).toBe('')
    expect(document.querySelector('[data-testid="batch-push-clear-search"]')).toBeNull()
    expect(document.activeElement).toBe(input)
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('uses the Chinese maximize label', async () => {
    useLocale().setLocale('zh')
    setup()
    await click('下推选中记录 (2)')
    expect(maximizeButton().getAttribute('aria-label')).toBe('最大化')
    maximizeButton().click(); await nextTick()
    expect(maximizeButton().getAttribute('aria-label')).toBe('还原')
    expect(maximizeButton().getAttribute('aria-pressed')).toBe('true')
  })
})
