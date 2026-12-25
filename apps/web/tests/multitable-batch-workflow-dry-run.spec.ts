import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, type App } from 'vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import { useLocale } from '../src/composables/useLocale'
const state = vi.hoisted(() => ({ dialogProps: null as Record<string, unknown> | null }))
vi.mock('../src/multitable/components/MetaRecordApprovalSubmitDialog.vue', () => ({ default: defineComponent({
  props: ['previewOnly', 'previewBatch', 'loadTemplate', 'initialTemplateId', 'managedFieldIds', 'lockTemplate'],
  setup(props, { slots }) { state.dialogProps = props; return () => h('div', { 'data-testid': 'test-dialog' }, slots['preview-summary']?.()) },
}) }))
vi.mock('../src/approvals/directoryResolve', () => ({ ensureUserNamesResolved: vi.fn(), getResolvedUserName: (id: string) => id === 'owner' ? 'Owner name' : null }))
import DryRun from '../src/multitable/components/MetaBatchWorkflowDryRun.vue'
import Config from '../src/multitable/components/MetaBatchResultConfig.vue'
let app: App | undefined
let host: HTMLDivElement
async function flush() { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
const config = () => ({ version: 7, fields: [{ id: 'result', type: 'longText', required: true }], workflow: { templateId: 'flow', ownerFieldId: 'person', groupFieldIds: ['person'] } })
const outcome = () => ({ configVersion: 7, definitionId: 'definition', recordCount: 2, groupFields: [{ id: 'person', name: 'Owners', type: 'person' }],
  resultFields: [{ id: 'result', name: 'Result', type: 'longText', required: true }], groups: [
    { position: 0, values: [['owner']], recordIds: ['a'], ownerIds: ['owner'], error: null, preview: { route: [{ nodeKey: 'handle', nodeLabel: 'Handle', assignees: [], nodeType: 'handler' as const }], truncated: true } },
    { position: 1, values: [null], recordIds: ['b'], ownerIds: [], preview: null, error: { code: 'BATCH_OWNER_REQUIRED', message: 'Missing owner' } },
  ] })
function client() {
  return { getBatchWorkflowForm: vi.fn().mockResolvedValue({ definitionId: 'definition', template: { id: 'flow', formFields: [] } }), dryRunBatchWorkflow: vi.fn().mockResolvedValue(outcome()) } as unknown as MultitableApiClient
}
function mount(component: typeof DryRun | typeof Config, props: Record<string, unknown>) {
  host = document.createElement('div'); document.body.append(host)
  app = createApp({ render: () => h(component as never, props) }); app.mount(host)
}
beforeEach(() => { useLocale().setLocale('en-US'); state.dialogProps = null })
afterEach(() => { app?.unmount(); app = undefined; host?.remove(); vi.restoreAllMocks() })

describe('table configuration rehearsal', () => {
  it('carries the exact configuration, sample and published definition, and displays groups and writeback columns', async () => {
    const api = client()
    mount(DryRun, { sheetId: 'sheet', recordIds: ['a', 'b'], config: config(), client: api })
    expect(state.dialogProps).toMatchObject({ previewOnly: true, initialTemplateId: 'flow', lockTemplate: true, managedFieldIds: ['batch_handler_users'] })
    await (state.dialogProps!.loadTemplate as Function)('flow')
    const preview = await (state.dialogProps!.previewBatch as Function)({ templateId: 'flow', formData: { title: 'Sample' } }); await flush()
    expect(api.dryRunBatchWorkflow).toHaveBeenCalledWith('sheet', { templateId: 'flow', formData: { title: 'Sample' }, recordIds: ['a', 'b'], configVersion: 7, definitionId: 'definition' })
    expect(preview.truncated).toBe(true); expect(preview.route[0].nodeLabel).toBe('Group 1 · Handle')
    expect(host.textContent).toContain('2 records in 2 groups')
    expect(host.textContent).toContain('Result (required per record)')
    expect(host.textContent).toContain('Owner name')
    expect(host.textContent).toContain('Missing owner')
  })

  it('displays effective inherited, custom and empty writeback lists by named handler', async () => {
    const api = client()
    vi.mocked(api.dryRunBatchWorkflow).mockResolvedValue({
      ...outcome(),
      handlerResultSteps: [
        { nodeKey: 'internal-first-key', nodeName: 'Fulfillment', fields: outcome().resultFields },
        { nodeKey: 'internal-second-key', nodeName: 'Inspection', fields: [{ id: 'count', name: 'Count checked', type: 'number', required: false }] },
        { nodeKey: 'internal-third-key', nodeName: 'Confirmation', fields: [] },
        { nodeKey: 'individual', nodeName: 'Review', independent: true, fields: outcome().resultFields },
        { nodeKey: 'confirm-only', nodeName: 'Check', independent: true, fields: [] },
      ],
    })
    mount(DryRun, { sheetId: 'sheet', recordIds: ['a', 'b'], config: config(), client: api })
    await (state.dialogProps!.loadTemplate as Function)('flow')
    await (state.dialogProps!.previewBatch as Function)({ templateId: 'flow', formData: {} })
    await flush()
    expect([...host.querySelectorAll('[data-testid="batch-dry-run-handlers"] li')].map(item => item.textContent?.trim())).toEqual([
      'Fulfillment · Result (required per record)', 'Inspection · Count checked', 'Confirmation · No per-record writeback configured',
      'Review · Independent parallel · Individual results stay in the workflow · Result (required per record)',
      'Check · Independent parallel · Individual results stay in the workflow · Confirm or skip each record',
    ])
    expect(host.textContent).not.toContain('internal-first-key')
  })

  it('uses the latest form response and drops late work after closing', async () => {
    const api = client(); const close = vi.fn()
    const props = reactive({ sheetId: 'sheet', recordIds: ['a'], config: config(), client: api, onClose: close })
    mount(DryRun, props)
    let resolve!: (value: unknown) => void
    vi.mocked(api.getBatchWorkflowForm).mockImplementationOnce(() => new Promise(done => { resolve = done as typeof resolve }))
    const first = (state.dialogProps!.loadTemplate as Function)('old-flow')
    await (state.dialogProps!.loadTemplate as Function)('flow')
    resolve({ definitionId: 'old-definition', template: { id: 'old-flow', formFields: [] } }); await first
    await expect((state.dialogProps!.previewBatch as Function)({ templateId: 'old-flow', formData: {} })).rejects.toThrow('Select the workflow again')
    props.recordIds = ['b']; await flush(); expect(close).toHaveBeenCalled()
    app!.unmount(); app = undefined
    await expect((state.dialogProps!.previewBatch as Function)({ templateId: 'flow', formData: {} })).rejects.toThrow('Configuration changed')
  })

  it('requires 1–20 samples and saved settings before opening rehearsal', async () => {
    const api = client()
    Object.assign(api, { getBatchResultConfig: vi.fn().mockResolvedValue(config()), listApprovalTemplates: vi.fn().mockResolvedValue({ data: [{ id: 'flow', name: 'Flow' }] }), getBatchWorkflowTemplate: vi.fn().mockResolvedValue({ supportsOwners: true, definitionId: 'definition', template: { approvalGraph: { nodes: [{ key: 'handle', name: 'Handle', type: 'handler' }] } } }) })
    const props = reactive({ sheetId: 'sheet', selectedIds: [] as string[], fields: [{ id: 'person', name: 'Owners', type: 'person' }, { id: 'result', name: 'Result', type: 'longText' }], client: api })
    mount(Config, props)
    const details = host.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    const button = host.querySelector<HTMLButtonElement>('[data-testid="batch-config-dry-run"]')!
    expect(button.disabled).toBe(true)
    props.selectedIds = Array.from({ length: 21 }, (_, i) => String(i)); await flush(); expect(button.disabled).toBe(true)
    props.selectedIds = ['a']; await flush(); expect(button.disabled).toBe(false)
    host.querySelector<HTMLInputElement>('.batch-result-config__field input')!.click(); await flush()
    expect(button.disabled).toBe(true); expect(host.textContent).toContain('Save your configuration changes')
  })

  it('refreshes newly published workflows without replacing unsaved table settings or rebinding handler overrides', async () => {
    const api = client()
    Object.assign(api, {
      getBatchResultConfig: vi.fn().mockResolvedValue({ ...config(), handlerResults: { definitionId: 'definition-1', byNode: { handle: [] } } }),
      listApprovalTemplates: vi.fn().mockResolvedValue({ data: [{ id: 'flow', name: 'Flow' }] }),
      getBatchWorkflowTemplate: vi.fn().mockResolvedValue({ supportsOwners: true, definitionId: 'definition-1', template: { approvalGraph: { nodes: [{ key: 'handle', name: 'Handle', type: 'handler' }] } } }),
    })
    mount(Config, { sheetId: 'sheet', selectedIds: ['a'], fields: [{ id: 'person', name: 'Owners', type: 'person' }, { id: 'result', name: 'Result', type: 'longText' }], client: api })
    const details = host.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    const result = host.querySelector<HTMLInputElement>('.batch-result-config__field input')!
    result.click(); await flush()
    vi.mocked(api.listApprovalTemplates).mockResolvedValue({ data: [{ id: 'flow', name: 'Flow' }, { id: 'new-flow', name: 'Newly published' }] } as never)
    vi.mocked(api.getBatchWorkflowTemplate).mockResolvedValue({ supportsOwners: true, definitionId: 'definition-2', template: { approvalGraph: { nodes: [{ key: 'handle', name: 'Handle', type: 'handler' }] } } } as never)
    host.querySelector<HTMLButtonElement>('[data-testid="batch-config-refresh-templates"]')!.click(); await flush()
    expect(host.querySelector<HTMLSelectElement>('[data-testid="batch-config-template"]')!.textContent).toContain('Newly published')
    expect(host.querySelector<HTMLSelectElement>('[data-testid="batch-config-template"]')!.value).toBe('flow')
    expect(host.querySelector<HTMLSelectElement>('[data-testid="batch-config-owner"]')!.value).toBe('person')
    expect(host.querySelector<HTMLInputElement>('.batch-result-config__groups input')!.checked).toBe(true)
    expect(result.checked).toBe(false)
    expect(api.getBatchResultConfig).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('bound to a different published version')
    expect(host.textContent).toContain('Save your configuration changes')
    expect(host.querySelector<HTMLButtonElement>('[data-testid="batch-config-dry-run"]')!.disabled).toBe(true)
    expect([...host.querySelectorAll('button')].find(button => button.textContent === 'Save configuration')!.disabled).toBe(true)
  })

  it('retries a failed workflow refresh while keeping the selected workflow and unsaved results', async () => {
    const api = client()
    Object.assign(api, { getBatchResultConfig: vi.fn().mockResolvedValue(config()), listApprovalTemplates: vi.fn().mockResolvedValue({ data: [{ id: 'flow', name: 'Flow' }] }), getBatchWorkflowTemplate: vi.fn().mockResolvedValue({ supportsOwners: true, definitionId: 'definition', template: { approvalGraph: { nodes: [] } } }) })
    mount(Config, { sheetId: 'sheet', fields: [{ id: 'person', name: 'Owners', type: 'person' }, { id: 'result', name: 'Result', type: 'longText' }], client: api })
    const details = host.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    host.querySelector<HTMLInputElement>('.batch-result-config__field input')!.click(); await flush()
    const refresh = host.querySelector<HTMLButtonElement>('[data-testid="batch-config-refresh-templates"]')!
    vi.mocked(api.listApprovalTemplates).mockRejectedValueOnce(new Error('offline'))
    refresh.click(); await flush()
    expect(host.textContent).toContain('Refresh workflows to retry')
    expect(refresh.disabled).toBe(false)
    refresh.click(); await flush()
    expect(host.textContent).not.toContain('Refresh workflows to retry')
    expect(host.querySelector<HTMLSelectElement>('[data-testid="batch-config-template"]')!.value).toBe('flow')
    expect(host.querySelector<HTMLInputElement>('.batch-result-config__field input')!.checked).toBe(false)
    expect(api.getBatchResultConfig).toHaveBeenCalledTimes(1)
  })

  it('reads the explicit active form and carries rehearsal requests through the client without a send call', async () => {
    const api = new MultitableApiClient()
    const fetch = vi.spyOn(api as unknown as { fetch: (path: string, init?: RequestInit) => Promise<Response> }, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { definitionId: 'definition', template: { id: 'flow', activeVersionId: 'active', latestVersionId: 'draft', servedVersionId: 'active', formSchema: { fields: [{ id: 'old', type: 'text', label: 'Published field' }] } } } }))).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: outcome() })))
    expect((await api.getBatchWorkflowForm('sheet', 'flow')).template).toMatchObject({ servedVersionId: 'active', latestVersionId: 'draft', formFields: [{ id: 'old' }] })
    const body = { templateId: 'flow', formData: {}, recordIds: ['a'], configVersion: 7, definitionId: 'definition' }
    await api.dryRunBatchWorkflow('sheet', body)
    expect(fetch.mock.calls[1][0]).toBe('/api/multitable/sheets/sheet/batch-workflow-dry-run')
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual(body)
  })

  it('extracts independent handler keys alongside the published form without forwarding the graph to the form', async () => {
    const api = new MultitableApiClient()
    const approvalGraph = { nodes: [
      { type: 'handler', key: 'shared' },
      { type: 'handler', key: 'personal', config: { handlerWorkMode: 'independent' } },
      { type: 'approval', key: 'approval', config: { handlerWorkMode: 'independent' } },
    ] }
    vi.spyOn(api, 'getBatchWorkflowTemplate').mockResolvedValue({
      supportsOwners: true, definitionId: 'current', template: { approvalGraph: { nodes: approvalGraph.nodes.map(node => ({ ...node, name: node.key, config: { assigneeIds: [], ...node.config } })) } },
    })
    const result = await api.getBatchWorkflowForm('sheet', 'flow')
    expect(result.independentNodeKeys).toEqual(['personal'])
    expect(result.template).not.toHaveProperty('approvalGraph')
  })
})
