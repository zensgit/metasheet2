import { createApp, h, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { TemplateLinkRef } from '../src/multitable/api/batch-workflow-links'
import MetaLinkedWorkflowStart from '../src/multitable/components/MetaLinkedWorkflowStart.vue'
import MetaWorkflowLinks from '../src/multitable/components/MetaWorkflowLinks.vue'

const fetchApi = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async importOriginal => ({ ...await importOriginal<typeof import('../src/utils/api')>(), apiFetch: fetchApi }))
vi.mock('../src/approvals/permissions', () => ({
  useApprovalPermissions: () => ({ canManageTemplates: { value: true }, permissions: { value: { permissions: [] } } }),
}))
vi.mock('../src/approvals/directoryResolve', async importOriginal => ({
  ...await importOriginal<typeof import('../src/approvals/directoryResolve')>(),
  ensureUserNamesResolved: vi.fn(),
  getResolvedUserName: (id: string) => id === 'buyer' ? 'Alice' : 'Bao',
}))

const templates = [{ templateId: 'a', name: 'Materials', definitionId: 'v1' }, { templateId: 'b', name: 'Order', definitionId: 'v2' }]
const pullBatches = [{ fieldId: 'pull', value: 'PLM batch #3', recordIds: ['p1', 'p2', 'p3'] }]
const ok = (data: unknown) => ({ ok: true, json: async () => ({ ok: true, data }) })
const get = <T extends HTMLElement = HTMLButtonElement>(id: string) => {
  const el = document.querySelector<T>('[data-testid="' + id + '"]')
  if (!el) throw new Error('Missing ' + id)
  return el
}
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
const click = async (id: string) => { get(id).click(); await flush() }
async function change(id: string, value: string, i = 0) {
  const input = document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-testid="' + id + '"]')[i]
  if (!input) throw new Error('Missing ' + id + ': ' + document.body.textContent)
  input.value = value
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  await flush()
}
let app: App | undefined
function mount(render: () => ReturnType<typeof h>) {
  const host = document.createElement('div')
  document.body.append(host)
  app = createApp({ render })
  app.mount(host)
}
function plan(input: { recordIds: string[]; templateLink: TemplateLinkRef }, instanceId: string | null = null) {
  return { id: 'plan', sheetId: 's/1', workflow: { templateLink: input.templateLink },
    fields: [{ id: 'person', type: 'person' }, { id: 'title', type: 'string' }], groups: [{
    id: 'group', instanceId, revision: 'reviewed', records: input.recordIds.map(id => ({
      id, label: 'internal-person-id', data: { person: 'internal-person-id', title: 'Material ' + id }, changed: false,
    })),
  }] }
}
function start(ids = ['one', 'two']) {
  const client = {
    listApprovalTemplates: vi.fn(),
    getBatchWorkflowForm: vi.fn(async (_sheet: string, id: string) => ({
      definitionId: templates.find(t => t.templateId === id)!.definitionId, independentNodeKeys: ['both'],
      template: { id, status: 'published', formFields: [{ id: 'memo', type: 'text', label: 'Memo', required: true }] },
    })),
    previewBatchPush: vi.fn(async (_sheet: string, input: Parameters<typeof plan>[0]) => plan(input)),
    previewBatchRoute: vi.fn(async () => [{
      groupId: 'group', preview: { truncated: false, route: [{ nodeKey: 'both', nodeLabel: 'Fill', assignees: [] }] },
    }]),
    sendBatchPushGroup: vi.fn(async () => plan(client.previewBatchPush.mock.calls.at(-1)![1], 'instance')),
    getBatchPush: vi.fn(),
  }
  mount(() => h(MetaLinkedWorkflowStart, { client: client as unknown as MultitableApiClient, sheetId: 's/1', selectedIds: ids }))
  return client
}

beforeEach(() => { useLocale().setLocale('en'); fetchApi.mockReset() })
afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks() })

describe('start a linked workflow', () => {
  it('only lists linked options, pins the chosen version, reviews the exact PLM batch and sends once', async () => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: templates, pullBatches }))
    const client = start()
    await click('linked-workflow-start')
    expect(fetchApi.mock.calls[0][0]).toBe('/api/multitable/sheets/s%2F1/batch-workflow-options')
    expect(client.listApprovalTemplates).not.toHaveBeenCalled()
    const select = get<HTMLSelectElement>('record-approval-template-select')
    expect([...select.options].map(item => item.value)).toEqual(['', 'a', 'b'])
    expect(select.value).toBe('')
    await change('record-approval-template-select', 'b')
    await change('record-approval-field-memo', 'review')
    await click('record-approval-submit')
    const manual = client.previewBatchPush.mock.calls[0][1]
    expect(manual.recordIds).toEqual(['one', 'two'])
    expect(get('linked-workflow-review').textContent).toContain('Material one')
    expect(get('linked-workflow-review').textContent).not.toContain('internal-person-id')
    await change('linked-workflow-source', '0')
    expect(document.querySelector('[data-testid=linked-workflow-review]')).toBeNull()
    expect(get('linked-workflow-count').textContent).toContain('3 rows')
    await click('record-approval-submit')
    expect(client.previewBatchPush).toHaveBeenLastCalledWith('s/1', expect.objectContaining({
      recordIds: ['p1', 'p2', 'p3'], groupFieldIds: [],
      templateLink: { version: 7, templateId: 'b', definitionId: 'v2', pullBatch: { fieldId: 'pull', value: 'PLM batch #3' } },
    }))
    expect(client.previewBatchPush.mock.calls[1][1].operationId).not.toBe(manual.operationId)
    expect(get('linked-workflow-review').textContent).toContain('Material p3')
    expect(get('record-approval-submit').textContent).toContain('Confirm start')
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    const confirm = get('record-approval-submit')
    confirm.click(); confirm.click()
    await flush()
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'group', { templateId: 'b', definitionId: 'v2', formData: { memo: 'review' } }, 'reviewed')
    expect(get('linked-workflow-detail').getAttribute('href')).toBe('/approvals/instance')
  })
  it('preselects one workflow but still requires human confirmation; retries reuse operation id and recover lost acknowledgements', async () => {
    fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]] }))
    const client = start()
    await click('linked-workflow-start')
    expect(get<HTMLSelectElement>('record-approval-template-select').value).toBe('a')
    expect(get('record-approval-submit').disabled).toBe(true)
    await change('record-approval-field-memo', 'check')
    client.previewBatchPush.mockRejectedValueOnce(new Error('connection'))
    await click('record-approval-submit')
    await click('record-approval-submit')
    expect(client.previewBatchPush.mock.calls[0][1].operationId).toBe(client.previewBatchPush.mock.calls[1][1].operationId)
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
    client.sendBatchPushGroup.mockRejectedValueOnce(new Error('lost response'))
    client.getBatchPush.mockResolvedValueOnce(plan(client.previewBatchPush.mock.calls[0][1], 'saved'))
    await click('record-approval-submit')
    expect(get('linked-workflow-detail').getAttribute('href')).toBe('/approvals/saved')
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
  })
  it('asks for a new review when another window refreshed the batch, then sends what was reviewed', async () => {
    fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]] }))
    const client = start()
    const refreshed = (input: Parameters<typeof plan>[0]) => { const next = plan(input); next.groups[0].revision = 'newer'; return next }
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'check')
    await click('record-approval-submit')
    const input = client.previewBatchPush.mock.calls[0][1]
    client.sendBatchPushGroup.mockRejectedValueOnce(new Error('Records changed'))
    client.getBatchPush.mockResolvedValueOnce(refreshed(input))
    await click('record-approval-submit')
    expect(get('record-approval-submit-error').textContent).toContain('Reopen and review')
    ;[...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Cancel')!.click(); await flush()
    client.previewBatchPush.mockImplementationOnce(async (_sheet, next) => refreshed(next))
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'check')
    await click('record-approval-submit')
    expect(client.previewBatchPush.mock.calls[1][1].operationId).toBe(input.operationId)
    await click('record-approval-submit')
    expect(client.sendBatchPushGroup.mock.calls.map(call => (call as unknown[])[3])).toEqual(['reviewed', 'newer'])
    expect(get('linked-workflow-detail').getAttribute('href')).toBe('/approvals/instance')
  })
  it('says that the records changed or that one was deleted, in the user\u2019s language, unless an approval exists', async () => {
    fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]] }))
    const client = start()
    const refreshed = (input: Parameters<typeof plan>[0]) => { const next = plan(input); next.groups[0].revision = 'newer'; return next }
    // The refusal as the real client gives it: its sentence is chosen by the code.
    const refuse = (code: string) => () => new MultitableApiClient({
      fetchFn: (async () => new Response(JSON.stringify({ ok: false, error: { code, message: '只有中文的服务端原文' } }), { status: 409 })) as unknown as typeof fetch,
      isZh: useLocale().isZh.value,
    }).sendBatchPushGroup('plan', 'group')
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'check')
    await click('record-approval-submit')
    const input = client.previewBatchPush.mock.calls[0][1]
    for (const [code, en, zh] of [
      ['BATCH_SOURCE_CHANGED', 'The records changed.', '记录已变化'],
      ['BATCH_RECORD_DELETED', 'A record in this group was deleted', '本组有记录已被删除'],
    ]) {
      for (const [locale, text] of [['en', en], ['zh-CN', zh]] as const) {
        useLocale().setLocale(locale); await flush()
        client.sendBatchPushGroup.mockImplementationOnce(refuse(code))
        // The refused group is shown with another revision than the reviewed one.
        client.getBatchPush.mockResolvedValueOnce(refreshed(input))
        await click('record-approval-submit')
        const shown = get('record-approval-submit-error').textContent
        expect(shown).toContain(text)
        expect(shown).not.toMatch(/permissions changed|权限已变化/)
      }
    }
    // The answer of a successful start was lost and the repeat is refused: the existing approval still wins.
    useLocale().setLocale('en'); await flush()
    client.sendBatchPushGroup.mockImplementationOnce(refuse('BATCH_SOURCE_CHANGED'))
    client.getBatchPush.mockResolvedValueOnce(plan(input, 'saved'))
    await click('record-approval-submit')
    expect(get('linked-workflow-detail').getAttribute('href')).toBe('/approvals/saved')
  })
  it('requires explicit batch selection without checked rows and never truncates an oversized batch', async () => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: [templates[0]], pullBatches: [
      { ...pullBatches[0], recordIds: Array.from({ length: 501 }, (_, i) => 'row-' + i) }, ...pullBatches,
    ] }))
    const client = start([])
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'verified')
    expect(get('record-approval-submit').disabled).toBe(true)
    await change('linked-workflow-source', '0')
    expect(document.body.textContent).toContain('up to 500 rows')
    expect(get('record-approval-submit').disabled).toBe(true)
    expect(client.previewBatchPush).not.toHaveBeenCalled()
    await change('linked-workflow-source', '1')
    await click('record-approval-submit')
    expect(client.previewBatchPush.mock.calls[0][1].recordIds).toEqual(['p1', 'p2', 'p3'])
  })
  it('never falls back to global templates or discloses hidden associations', async () => {
    fetchApi.mockResolvedValue(ok({ version: 2, links: [] }))
    const client = start([])
    await click('linked-workflow-start')
    expect(document.body.textContent).toContain('No linked workflow')
    expect(client.listApprovalTemplates).not.toHaveBeenCalled()
    expect(client.getBatchWorkflowForm).not.toHaveBeenCalled()
  })
  it('rejects a different published definition at form load', async () => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: [{ ...templates[0], definitionId: 'older' }] }))
    const client = start()
    await click('linked-workflow-start')
    expect(get('record-approval-submit').disabled).toBe(true)
    expect(client.previewBatchPush).not.toHaveBeenCalled()
  })
  it('refuses a partial batch instead of starting with fewer records', async () => {
    fetchApi.mockResolvedValue(ok({ version: 0, links: [templates[0]] }))
    const client = start()
    client.previewBatchPush.mockImplementationOnce(async (_sheet, input) => plan({ ...input, recordIds: ['one'] }))
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'review')
    await click('record-approval-submit')
    expect(get('record-approval-submit-error').textContent).toContain('Reopen')
    expect(client.previewBatchRoute).not.toHaveBeenCalled()
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
  })
})

describe('workflow links and fixed handler bindings', () => {
  function setup() {
    const client = {
      listApprovalTemplates: vi.fn(async () => ({ data: templates.map(entry => ({ id: entry.templateId, name: entry.name, status: 'published' })) })),
      getBatchWorkflowTemplate: vi.fn(async (_sheet, id) => ({
        definitionId: id === 'a' ? 'v1' : 'v2', template: { approvalGraph: { nodes: [{
          key: 'both', name: 'Fill', type: 'handler',
          config: { handlerMode: 'all', handlerWorkMode: id === 'a' ? 'independent' : undefined,
            assigneeSources: [{ kind: 'static_user', userIds: ['buyer', 'store'] }] },
        }] } },
      })),
    }
    const fields = [
      { id: 'eta', name: 'ETA', type: 'date' as const },
      { id: 'stock', name: 'In stock', type: 'number' as const },
      { id: 'locked', name: 'Locked by PLM', type: 'string' as const, property: { humanWriteLock: 'plm_system' } },
    ]
    const saved = vi.fn()
    mount(() => h(MetaWorkflowLinks, { client: client as unknown as MultitableApiClient, sheetId: 's/1', sheetName: 'Materials', fields, onSaved: saved }))
    return { client, saved }
  }

  it('links two published templates and maps exactly one set of original columns per fixed person', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 4, links: [] })).mockResolvedValueOnce(ok({ version: 5, links: [] }))
    const { client, saved } = setup()
    await flush()
    expect(client.listApprovalTemplates).toHaveBeenCalledWith({ status: 'published', pageSize: 200 })
    for (const id of ['a', 'b']) {
      await change('workflow-link-template', id)
      await click('workflow-link-add')
    }
    expect(document.querySelectorAll('[data-testid=workflow-link]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-testid=workflow-link-bind]')).toHaveLength(1)
    expect(document.querySelector('a[href="/approval-templates/a/edit"]')).not.toBeNull()
    await click('workflow-link-bind')
    expect(get('workflow-links-save').disabled).toBe(true)
    await change('workflow-post-name', 'Procurement')
    await change('workflow-post-name', 'Warehouse', 1)
    expect(get('workflow-post-field').textContent).not.toContain('Locked by PLM')
    await change('workflow-post-field', 'eta')
    expect(get('workflow-post-field').textContent).not.toContain('ETA')
    await change('workflow-post-field', 'stock', 1)
    await click('workflow-post-required')
    await click('workflow-links-save')
    expect(saved).toHaveBeenCalledTimes(1)
    const [url, init] = fetchApi.mock.calls[1]
    expect(url).toBe('/api/multitable/sheets/s%2F1/batch-workflow-links')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ version: 4, links: [
      { templateId: 'a', definitionId: 'v1', posts: [
        { nodeKey: 'both', userId: 'buyer', label: 'Procurement', fields: [{ id: 'eta', required: false, type: 'date' }] },
        { nodeKey: 'both', userId: 'store', label: 'Warehouse', fields: [{ id: 'stock', required: true, type: 'number' }] },
      ] },
      { templateId: 'b', definitionId: 'v2', posts: [] },
    ] })
  })
  it('adds a selected plain workflow and saves it in one click, reporting how many are linked', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 1, links: [] })).mockResolvedValueOnce(ok({ version: 2, links: [] }))
    const { saved } = setup()
    await flush()
    expect(get('workflow-links-save').disabled).toBe(true)
    await change('workflow-link-template', 'b')
    await click('workflow-links-save')
    expect(JSON.parse(fetchApi.mock.calls[1][1].body)).toEqual({ version: 1, links: [{ templateId: 'b', definitionId: 'v2', posts: [] }] })
    expect(saved).toHaveBeenCalledTimes(1)
    expect(saved).toHaveBeenCalledWith(1)
  })
  it('stops after adding a workflow that can fill by role, then saves on the second click', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 1, links: [] })).mockResolvedValueOnce(ok({ version: 2, links: [] }))
    const { saved } = setup()
    await flush()
    await change('workflow-link-template', 'a')
    await click('workflow-links-save')
    expect(fetchApi).toHaveBeenCalledTimes(1)
    expect(saved).not.toHaveBeenCalled()
    expect(document.querySelectorAll('[data-testid=workflow-link]')).toHaveLength(1)
    expect(get('workflow-links-notice').textContent).toContain('not saved yet')
    await click('workflow-links-save')
    expect(saved).toHaveBeenCalledWith(1)
  })
  it('never saves the old list when the selected workflow cannot be added', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 1, links: [] }))
    const { saved, client } = setup()
    await flush()
    await change('workflow-link-template', 'b')
    client.getBatchWorkflowTemplate.mockRejectedValueOnce(new Error('gone'))
    await click('workflow-links-save')
    expect(fetchApi).toHaveBeenCalledTimes(1)
    expect(saved).not.toHaveBeenCalled()
    expect(document.querySelector('[role=alert]')?.textContent).toContain('Workflow unavailable')
  })
  it('keeps an unchanged list unsavable, but still saves a version published while the dialog is open and the removal of the last link', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 5, links: [{ templateId: 'b', definitionId: 'v2', name: 'Order', posts: [] }] }))
      .mockResolvedValueOnce(ok({ version: 6, links: [] }))
    const { saved } = setup()
    await flush()
    expect(get('workflow-links-save').disabled).toBe(true)
    await click('workflow-link-remove')
    await click('workflow-links-save')
    expect(saved).toHaveBeenCalledWith(0)
    app?.unmount(); document.body.innerHTML = ''
    fetchApi.mockResolvedValueOnce(ok({ version: 7, links: [{ templateId: 'b', definitionId: 'v1-old', name: 'Order', posts: [] }] }))
    setup()
    await flush()
    expect(get('workflow-links-save').disabled).toBe(false)
  })
  it('repairs a broken link by unlinking it and adding the same version again', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 5, links: [{ templateId: 'b', definitionId: 'v2', name: '', posts: [], unavailable: true }] }))
      .mockResolvedValueOnce(ok({ version: 6, links: [] }))
    const { saved } = setup()
    await flush()
    expect(get('workflow-links-save').disabled).toBe(true)
    await click('workflow-link-remove')
    await change('workflow-link-template', 'b')
    await click('workflow-link-add')
    expect(get('workflow-links-save').disabled).toBe(false)
    await click('workflow-links-save')
    expect(saved).toHaveBeenCalledWith(1)
    expect(JSON.parse(fetchApi.mock.calls[1][1].body)).toEqual({ version: 5, links: [{ templateId: 'b', definitionId: 'v2', posts: [] }] })
  })
  it('drops the save-again notice when the added workflow is unlinked', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 1, links: [] }))
    setup()
    await flush()
    await change('workflow-link-template', 'a')
    await click('workflow-links-save')
    expect(get('workflow-links-notice').textContent).toContain('not saved yet')
    await click('workflow-link-remove')
    expect(document.querySelector('[data-testid="workflow-links-notice"]')?.textContent ?? '').not.toContain('not saved yet')
    expect(get('workflow-links-save').disabled).toBe(true)
  })
  it('refuses a twenty-first workflow with a message', async () => {
    const links = Array.from({ length: 20 }, (_, i) => ({ templateId: 'x' + i, definitionId: 'v2', name: 'W' + i, posts: [] }))
    fetchApi.mockResolvedValueOnce(ok({ version: 1, links }))
    setup()
    await flush()
    await change('workflow-link-template', 'b')
    await click('workflow-links-save')
    expect(fetchApi).toHaveBeenCalledTimes(1)
    expect(get('workflow-links-notice').textContent).toContain('up to 20')
  })
  it('lets a manager remove an inaccessible template and surfaces stale configuration on conflict', async () => {
    fetchApi.mockResolvedValueOnce(ok({ version: 3, links: [{ ...templates[0], name: '', posts: [], unavailable: true }] }))
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ ok: false }) })
    const { saved, client } = setup()
    await flush()
    expect(client.getBatchWorkflowTemplate).not.toHaveBeenCalled()
    expect(get('workflow-links-save').disabled).toBe(true)
    await click('workflow-link-remove')
    await click('workflow-links-save')
    expect(saved).not.toHaveBeenCalled()
    expect(JSON.parse(fetchApi.mock.calls[1][1].body)).toEqual({ version: 3, links: [] })
    expect(document.body.textContent).toContain('Reload and review')
  })
})
