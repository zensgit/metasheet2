import { createApp, h, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { MetaField, MetaRecord } from '../src/multitable/types'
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
// The recipients are computed without a click, a moment after the form is complete.
const previewed = () => vi.waitFor(() => expect(get('record-approval-submit').disabled).toBe(false), { timeout: 3000 })
const refused = () => vi.waitFor(() => get('record-approval-submit-error'), { timeout: 3000 })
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
    fields: [{ id: 'person', name: 'Owner', type: 'person' }, { id: 'title', name: 'Material name', type: 'string' }], groups: [{
    id: 'group', instanceId, revision: 'reviewed', records: input.recordIds.map(id => ({
      id, label: 'internal-person-id', data: { person: 'internal-person-id', title: 'Material ' + id }, changed: false,
    })),
  }] }
}
function start(ids = ['one', 'two'], sheet: { sheetId?: string; fields?: MetaField[]; rows?: MetaRecord[]; projectNoFieldId?: string } = {}) {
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
    refreshBatchPushGroup: vi.fn(async () => plan(client.previewBatchPush.mock.calls.at(-1)![1])),
  }
  mount(() => h(MetaLinkedWorkflowStart, { client: client as unknown as MultitableApiClient, sheetId: 's/1', selectedIds: ids, ...sheet }))
  return client
}

// Synthetic sessions. Each test has its own user, because saved drafts outlive the component.
let user = 0
const signIn = (sub: string, issued = 1) => localStorage.setItem('auth_token', ['e30', btoa(JSON.stringify({ sub, issued })), 'sig'].join('.'))
beforeEach(() => { useLocale().setLocale('en'); fetchApi.mockReset(); signIn('user-' + ++user) })
afterEach(() => { app?.unmount(); document.body.innerHTML = ''; vi.useRealTimers(); vi.restoreAllMocks(); localStorage.removeItem('auth_token') })

describe('start a linked workflow', () => {
  it.each([[403, '不能从这里发起流程：可能没有审批权限，也可能不能再查看这张表'], [500, '无法读取本表可发起的流程，请重试']])('says whether trying again can help (%i)', async (status, says) => {
    useLocale().setLocale('zh-CN')
    fetchApi.mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { code: 'BATCH_SUBMIT_FAILED' } }), { status }))
    start()
    await click('linked-workflow-start')
    expect(document.body.textContent).toContain(says)
    if (status === 403) expect(document.body.textContent).not.toContain('请重试')
  })
  it('reviews project and material labels without showing a technical key or a post answer', async () => {
    fetchApi.mockResolvedValue(ok({ version: 1, links: [templates[0]] }))
    const client = start()
    client.previewBatchPush.mockImplementationOnce(async (_sheet, input) => {
      const next = plan(input)
      next.fields = ['项目号', '技术键', '物料编码', '名称', '图号'].map(name => ({ id: name, name, type: 'string' }))
      const [first, second] = next.groups[0].records
      Object.assign(first.data, { 项目号: 'P2', 技术键: '{"key":1}', 物料编码: 'M1', 名称: 'Post result', 图号: 'D4' })
      Object.assign(second.data, { 项目号: '{"key":2}', 名称: 'Post result' })
      return next
    })
    const route = { groupId: 'group', position: 0, labelFieldIds: ['项目号', '技术键', '物料编码', '图号'],
      preview: { truncated: false, route: [{ nodeKey: 'both', nodeLabel: 'Fill', assignees: [] }] } }
    client.previewBatchRoute.mockResolvedValueOnce([route])
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'review')
    await previewed()
    expect([...get('linked-workflow-review').querySelectorAll('li')].map(item => item.textContent)).toEqual(['P2 · M1 · D4', 'Row 2'])
  })
  it('warns about a pending workflow without blocking confirmation and clears the notice on a new preview', async () => {
    fetchApi.mockResolvedValue(ok({ version: 1, links: [templates[0]], pullBatches }))
    const client = start()
    const route = { groupId: 'group', position: 0, pendingOverlap: { count: 1, latestSentAt: '2026-12-25T13:39:00Z' },
      preview: { truncated: false, route: [{ nodeKey: 'both', nodeLabel: 'Fill', assignees: [] }] } }
    client.previewBatchRoute.mockResolvedValueOnce([route])
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'review')
    await previewed()
    expect(get('batch-pending-overlap').textContent).toContain('1 record is already in a pending workflow (last sent 12-25 21:39)')
    useLocale().setLocale('zh-CN'); await flush()
    expect(get('batch-pending-overlap').textContent).toContain('其中有 1 条记录已在进行中的流程里（最近一次 12-25 21:39 发起）')
    expect(get('record-approval-submit').disabled).toBe(false)
    await change('linked-workflow-source', '0')
    expect(document.querySelector('[data-testid=batch-pending-overlap]')).toBeNull()
    await previewed()
    expect(document.querySelector('[data-testid=batch-pending-overlap]')).toBeNull()
  })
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
    expect(get('record-approval-submit').textContent).toContain('Confirm start')
    expect(get('record-approval-submit').disabled).toBe(true)
    await previewed()
    const manual = client.previewBatchPush.mock.calls[0][1]
    expect(manual.recordIds).toEqual(['one', 'two'])
    expect(get('linked-workflow-review').textContent).toContain('Material one')
    expect(get('linked-workflow-review').textContent).not.toContain('internal-person-id')
    await change('linked-workflow-source', '0')
    expect(document.querySelector('[data-testid=linked-workflow-review]')).toBeNull()
    expect(get('linked-workflow-count').textContent).toContain('3 rows')
    expect(get('record-approval-submit').disabled).toBe(true)
    await previewed()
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
    await refused()
    expect(get('record-approval-submit').disabled).toBe(true)
    await click('batch-route-retry')
    await previewed()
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
    await previewed()
    const input = client.previewBatchPush.mock.calls[0][1]
    client.sendBatchPushGroup.mockRejectedValueOnce(new Error('Records changed'))
    client.getBatchPush.mockResolvedValueOnce(refreshed(input))
    await click('record-approval-submit')
    expect(get('record-approval-submit-error').textContent).toContain('Reopen and review')
    ;[...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Cancel')!.click(); await flush()
    client.previewBatchPush.mockImplementationOnce(async (_sheet, next) => refreshed(next))
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'check')
    await previewed()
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
    await previewed()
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
    await previewed()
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
    await refused()
    expect(get('record-approval-submit-error').textContent).toContain('Reopen')
    expect(get('record-approval-submit').disabled).toBe(true)
    expect(client.previewBatchRoute).not.toHaveBeenCalled()
    expect(client.sendBatchPushGroup).not.toHaveBeenCalled()
  })
  describe('the draft saved by looking at the recipients', () => {
    beforeEach(() => { fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]] })) })
    // As switching view, sheet or page does: a new component, opened and looked at.
    async function look(ids?: string[], prepare?: (client: ReturnType<typeof start>) => void, sheetId = 's/1') {
      app?.unmount(); document.body.innerHTML = ''
      const client = start(ids, { sheetId })
      prepare?.(client)
      await click('linked-workflow-start')
      await change('record-approval-field-memo', 'check')
      await previewed()
      return { client, input: client.previewBatchPush.mock.calls[0][1] as Parameters<typeof plan>[0] & { operationId: string } }
    }
    it('is used again after the component was replaced, and released by a successful start', async () => {
      const first = await look()
      const again = await look(['two', 'one'])
      // The server compares the records in their saved order.
      expect(again.input).toEqual(first.input)
      expect((await look(['one'])).input.operationId).not.toBe(first.input.operationId)
      const elsewhere = await look(undefined, client => {
        client.previewBatchPush.mockImplementation(async (sheetId, input) => ({ ...plan(input), sheetId }))
      }, 'another')
      expect(elsewhere.input.operationId).not.toBe(first.input.operationId)
      const last = await look()
      expect(last.input).toEqual(first.input)
      await click('record-approval-submit')
      expect(last.client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
      expect((await look()).input.operationId).not.toBe(first.input.operationId)
    })
    it('survives a renewed token, but never reaches another user or a later session', async () => {
      const first = await look()
      signIn('user-' + user, 2); notifyAuthPrincipalChange(); await flush()
      expect((await look()).input.operationId).toBe(first.input.operationId)
      // Another tab changed the session: nothing is announced here.
      signIn('other-' + user)
      const other = await look()
      expect(other.input.operationId).not.toBe(first.input.operationId)
      signIn('user-' + user)
      const back = await look()
      expect([first.input.operationId, other.input.operationId]).not.toContain(back.input.operationId)
      // Signed out and in again on this page, with nothing opened in between.
      localStorage.removeItem('auth_token'); notifyAuthPrincipalChange(); await flush()
      signIn('user-' + user); notifyAuthPrincipalChange(); await flush()
      expect((await look()).input.operationId).not.toBe(back.input.operationId)
    })
    it('is brought up to date when its rows were edited since, instead of refusing or saving another one', async () => {
      const first = await look()
      const stale = (input: Parameters<typeof plan>[0]) => {
        const next = plan(input); next.groups[0].revision = 'older'; next.groups[0].records[0].changed = true; return next
      }
      const { client, input } = await look(undefined, c => { c.previewBatchPush.mockImplementationOnce(async (_sheet, body) => stale(body)) })
      expect(input.operationId).toBe(first.input.operationId)
      expect(client.refreshBatchPushGroup.mock.calls).toEqual([['plan', 'group']])
      expect(client.previewBatchPush).toHaveBeenCalledTimes(1)
      await click('record-approval-submit')
      expect((client.sendBatchPushGroup.mock.calls[0] as unknown[])[3]).toBe('reviewed')
    })
    it('is given up when one of its rows was deleted', async () => {
      const first = await look()
      app?.unmount(); document.body.innerHTML = ''
      const client = start()
      client.previewBatchPush.mockImplementationOnce(async (_sheet, input) => {
        const next = plan(input); Object.assign(next.groups[0].records[0], { changed: true, missing: true }); return next
      })
      await click('linked-workflow-start')
      await change('record-approval-field-memo', 'check')
      await refused()
      expect(get('record-approval-submit').disabled).toBe(true)
      expect(client.refreshBatchPushGroup).not.toHaveBeenCalled()
      await click('batch-route-retry')
      await previewed()
      const used = client.previewBatchPush.mock.calls.map(call => (call[1] as unknown as { operationId: string }).operationId)
      expect(used[0]).toBe(first.input.operationId)
      expect(used[1]).not.toBe(used[0])
    })
    it('is kept for the 100 most recently used scopes', async () => {
      vi.useFakeTimers()
      const pulls = Array.from({ length: 101 }, (_, i) => ({ fieldId: 'pull', value: 'Batch ' + i, recordIds: ['row-' + i] }))
      fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]], pullBatches: pulls }))
      const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms)
      const set = async (id: string, value: string) => {
        const input = get<HTMLSelectElement>(id)
        input.value = value; input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input')); await settle(500)
      }
      const client = start([])
      get('linked-workflow-start').click(); await settle(10)
      await set('record-approval-field-memo', 'check')
      for (let i = 0; i < 100; i++) await set('linked-workflow-source', String(i))
      const ids = () => client.previewBatchPush.mock.calls.map(call => (call[1] as unknown as { operationId: string }).operationId)
      expect(new Set(ids()).size).toBe(100)
      await set('linked-workflow-source', '0')
      expect(ids()[100]).toBe(ids()[0])
      await set('linked-workflow-source', '100')
      await set('linked-workflow-source', '0')
      expect(ids()[102]).toBe(ids()[0])
      await set('linked-workflow-source', '1')
      expect(ids()).toHaveLength(104)
      expect(ids()[103]).not.toBe(ids()[1])
    })
  })
  it('sends once when an edit was undone while the recipients were being computed', async () => {
    fetchApi.mockResolvedValue(ok({ version: 5, links: [templates[0]] }))
    const client = start()
    let answer!: () => void
    client.previewBatchPush.mockImplementationOnce((_sheet, input) => new Promise(resolve => { answer = () => resolve(plan(input)) }))
    await click('linked-workflow-start')
    await change('record-approval-field-memo', 'x')
    await vi.waitFor(() => expect(client.previewBatchPush).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await change('record-approval-field-memo', 'xy')
    await change('record-approval-field-memo', 'x')
    answer()
    await previewed()
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(client.previewBatchPush).toHaveBeenCalledTimes(1)
    await click('record-approval-submit')
    expect(document.querySelector('[data-testid=record-approval-submit-error]')).toBeNull()
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
  })
  it('shows no false change notice when another workflow was looked at during a slow preview', async () => {
    fetchApi.mockResolvedValue(ok({ version: 5, links: templates }))
    const client = start()
    client.getBatchWorkflowForm.mockImplementation(async (_sheet, id) => ({ definitionId: id === 'a' ? 'v1' : 'v2', independentNodeKeys: [],
      template: { id, status: 'published', formFields: [] } }))
    let answer!: () => void
    client.previewBatchPush.mockImplementationOnce((_sheet, input) => new Promise(resolve => { answer = () => resolve(plan(input)) }))
    await click('linked-workflow-start')
    await change('record-approval-template-select', 'a')
    await vi.waitFor(() => expect(client.previewBatchPush).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await change('record-approval-template-select', 'b')
    await change('record-approval-template-select', 'a')
    answer()
    await flush()
    expect(document.querySelector('[data-testid=record-approval-submit-error]')).toBeNull()
    await previewed()
    const [first, second] = client.previewBatchPush.mock.calls
    expect(second[1]).toEqual(first[1])
    await click('record-approval-submit')
    expect(client.sendBatchPushGroup).toHaveBeenCalledTimes(1)
  })
  it('fills the project number from the loaded rows, and leaves it empty for a batch with rows that are not loaded', async () => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: [templates[0]], pullBatches }))
    const row = (id: string, project: string) => ({ id, version: 1, data: { project } })
    const client = start(['one', 'two'], {
      fields: [{ id: 'project', name: '项目号', type: 'string' }],
      rows: [row('one', 'P-1'), row('two', 'P-1'), row('p1', 'P-2'), row('p2', 'P-2')],
    })
    client.getBatchWorkflowForm.mockResolvedValue({ definitionId: 'v1', independentNodeKeys: [],
      template: { id: 'a', status: 'published', formFields: [{ id: 'number', type: 'text', label: '项目号', required: false }] } })
    await click('linked-workflow-start')
    await flush()
    const box = () => get<HTMLInputElement>('record-approval-field-number')
    expect(box().value).toBe('P-1')
    // Row p3 of the pull batch is not loaded. The value of the previous selection must not stay either.
    await change('linked-workflow-source', '0')
    expect(box().value).toBe('')
    await change('record-approval-field-number', 'typed')
    await change('linked-workflow-source', 'selection')
    expect(box().value).toBe('typed')
    await previewed()
    await click('record-approval-submit')
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'group', { templateId: 'a', definitionId: 'v1', formData: { number: 'typed' } }, 'reviewed')
  })
  it.each([
    { change: 'corrected', sent: 'P-2' },
    { change: 'corrected', typed: 'typed', sent: 'typed' },
    { change: 'removed', sent: '' },
    { change: 'removed', typed: 'typed', sent: 'typed' },
    { change: 'renamed', sent: '' },
    { change: 'renamed', projectNoFieldId: 'project', sent: 'P-2' },
    { change: 'retyped', sent: '' },
  ])('uses the reviewed project column ($change, typed=$typed, bound=$projectNoFieldId)', async ({ change: edit, typed, sent, projectNoFieldId }) => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: [templates[0]], pullBatches }))
    const client = start(['one'], {
      projectNoFieldId, fields: [{ id: 'project', name: '项目号', type: 'string' }], rows: [{ id: 'one', version: 1, data: { project: 'P-1' } }],
    })
    client.getBatchWorkflowForm.mockResolvedValue({ definitionId: 'v1', independentNodeKeys: [],
      template: { id: 'a', status: 'published', formFields: [{ id: 'number', type: 'text', label: '项目号', required: false }] } })
    // The grid predates the latest row and field permissions. A different column outside
    // the visible grid must not become the project number when the original disappears.
    client.previewBatchPush.mockImplementation(async (_sheet, input) => {
      const now = plan(input)
      if (edit === 'removed') {
        now.fields.push({ id: 'other', name: '项目号', type: 'string' })
        Object.assign(now.groups[0].records[0].data, { other: 'hidden' })
      } else {
        now.fields.push({ id: 'project', name: edit === 'renamed' ? '订单号' : '项目号', type: edit === 'retyped' ? 'number' : 'string' })
        Object.assign(now.groups[0].records[0].data, { project: 'P-2' })
      }
      return now
    })
    await click('linked-workflow-start')
    await flush()
    expect(get<HTMLInputElement>('record-approval-field-number').value).toBe('P-1')
    if (typed) await change('record-approval-field-number', typed)
    await vi.waitFor(() => {
      expect(get<HTMLInputElement>('record-approval-field-number').value).toBe(sent)
      expect(get('record-approval-submit').disabled).toBe(false)
    }, { timeout: 3000 })
    await click('record-approval-submit')
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'group', { templateId: 'a', definitionId: 'v1', formData: sent ? { number: sent } : {} }, 'reviewed')
    expect(client.previewBatchPush).toHaveBeenCalledTimes(typed ? 1 : 2)
  })
  it('keeps the other loaded rows when switching between a reviewed selection and a pull batch', async () => {
    fetchApi.mockResolvedValue(ok({ version: 7, links: [templates[0]], pullBatches }))
    const client = start(['one'], {
      fields: [{ id: 'project', name: '项目号', type: 'string' }],
      rows: ['one', ...pullBatches[0].recordIds].map(id => ({ id, version: 1, data: { project: id === 'one' ? 'P-1' : 'P-3' } })),
    })
    client.getBatchWorkflowForm.mockResolvedValue({ definitionId: 'v1', independentNodeKeys: [],
      template: { id: 'a', status: 'published', formFields: [{ id: 'number', type: 'text', label: '项目号', required: false }] } })
    client.previewBatchPush.mockImplementation(async (_sheet, input) => {
      const now = plan(input)
      now.fields.push({ id: 'project', name: '项目号', type: 'string' })
      for (const row of now.groups[0].records) Object.assign(row.data, { project: row.id === 'one' ? 'P-2' : 'P-4' })
      return now
    })
    await click('linked-workflow-start')
    const value = () => get<HTMLInputElement>('record-approval-field-number').value
    await previewed()
    expect(value()).toBe('P-2')
    await change('linked-workflow-source', '0')
    expect(value()).toBe('P-3')
    await previewed()
    expect(value()).toBe('P-4')
    await change('linked-workflow-source', 'selection')
    expect(value()).toBe('P-2')
    await previewed()
    await click('record-approval-submit')
    expect(client.sendBatchPushGroup).toHaveBeenCalledWith('plan', 'group', { templateId: 'a', definitionId: 'v1', formData: { number: 'P-2' } }, 'reviewed')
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
