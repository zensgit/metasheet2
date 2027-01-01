import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadBatchWorkflows } from '../src/multitable/automationBatchWorkflows'
import type { BatchWorkflowConfig } from '../src/multitable/api/batch-push'
import * as workflows from '../src/multitable/api/batch-workflow-links'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { FormSchema } from '../src/types/approval'
import { effectScope, nextTick, ref } from 'vue'
import { useBatchWorkflowList } from '../src/multitable/automationMergeApproval'

const current = () => true
const link = (templateId: string) => ({ templateId, name: `Workflow ${templateId}`, definitionId: 'published' })
const published = (formSchema: FormSchema = { fields: [] }) => ({
  definitionId: 'published',
  supportsOwners: false,
  template: { name: 'Materials', formSchema, approvalGraph: { nodes: [] } },
})
function setup(settings: BatchWorkflowConfig = { templateId: 'default' }) {
  const client = new MultitableApiClient()
  vi.spyOn(client, 'getBatchWorkflowSettings').mockResolvedValue(settings)
  vi.spyOn(client, 'getBatchResultConfig').mockResolvedValue({ version: 1, fields: [] })
  const read = vi.spyOn(client, 'getBatchWorkflowTemplate').mockResolvedValue(published())
  const options = vi.spyOn(workflows, 'getWorkflowOptions').mockResolvedValue({ version: 1, links: [] })
  const managed = vi.spyOn(workflows, 'getWorkflowLinks').mockResolvedValue({ version: 1, links: [] })
  return { client, read, options, managed }
}

afterEach(() => { vi.restoreAllMocks() })

describe('batch approval workflow choices', () => {
  it('uses the published default and applies required fields only when visible on an empty form', async () => {
    const { client, read, options } = setup()
    const conditional = { id: 'note', type: 'text', label: 'Note', required: true } as const
    read.mockResolvedValueOnce(published({ fields: [
      { id: 'kind', type: 'text', label: 'Type' },
      { ...conditional, visibilityRule: { fieldId: 'kind', operator: 'notEmpty' } },
    ] })).mockResolvedValueOnce(published({ fields: [conditional] }))
    expect(await loadBatchWorkflows(client, 'sheet', true, current)).toEqual([{ templateId: 'default', label: 'Materials' }])
    expect(read).toHaveBeenCalledWith('sheet', 'default')
    expect(options).not.toHaveBeenCalled()
    expect((await loadBatchWorkflows(client, 'sheet', true, current))[0].disabledReason).toContain('填写表单')
  })

  it('explains requester choice and amount checks without exposing the form or graph', async () => {
    const { client, read } = setup()
    read.mockResolvedValueOnce({
      ...published(),
      template: { formSchema: { fields: [] }, approvalGraph: { nodes: [{
        type: 'handler', key: 'handle', name: 'Handle',
        config: { assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }] },
      }] } },
    }).mockResolvedValueOnce(published({
      fields: [],
      amountConsistencyCheck: { totalFieldId: 'total', detailFieldId: 'rows', amountColumnId: 'price' },
    }))
    expect((await loadBatchWorkflows(client, 'sheet', false, current))[0].disabledReason).toContain('choose an approver')
    expect(await loadBatchWorkflows(client, 'sheet', false, current)).toEqual([
      { templateId: 'default', label: 'Materials', disabledReason: expect.stringContaining('form input') },
    ])
  })

  it('does not offer an owner-assigned default or look for unrelated templates without a default', async () => {
    const { client, read, options } = setup({ templateId: 'default', ownerFieldId: 'owner' })
    expect((await loadBatchWorkflows(client, 'sheet', true, current))[0].disabledReason).toContain('负责人列')
    vi.mocked(client.getBatchWorkflowSettings).mockResolvedValue({})
    expect(await loadBatchWorkflows(client, 'sheet', true, current)).toEqual([])
    expect(options).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('explains outdated result columns without using a global fallback', async () => {
    const { client } = setup()
    vi.mocked(client.getBatchResultConfig).mockResolvedValueOnce({
      version: 2, fields: [], handlerResults: { definitionId: 'older', byNode: {} },
    })
    expect((await loadBatchWorkflows(client, 'sheet', false, current))[0].disabledReason).toContain('result columns')
  })

  it('uses only the launcher roster and labels, excluding unavailable links and identifying post entry', async () => {
    const { client, options, managed, read } = setup({ requiresTemplateLink: true, templateId: 'ignored' })
    options.mockResolvedValue({ version: 3, links: [link('a'), link('b'), { ...link('hidden'), unavailable: true }] })
    managed.mockResolvedValue({ version: 3, links: [
      { ...link('a'), posts: [] },
      { ...link('b'), posts: [{ nodeKey: 'review', userId: 'user', label: 'Review', fields: [] }] },
      { ...link('private'), posts: [] },
    ] })
    expect(await loadBatchWorkflows(client, 'sheet', true, current)).toEqual([
      { templateId: 'a', label: 'Workflow a' },
      { templateId: 'b', label: 'Workflow b', disabledReason: expect.stringContaining('岗位填写') },
    ])
    expect(options).toHaveBeenCalledWith('sheet', current)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('sheet', 'a')
    options.mockResolvedValue({ version: 4, links: [] })
    expect(await loadBatchWorkflows(client, 'sheet', true, current)).toEqual([])
  })

  it('never mixes revisions and explains an unavailable or republished form without raw server codes', async () => {
    const { client, options, managed, read } = setup({ requiresTemplateLink: true })
    options.mockResolvedValue({ version: 2, links: [link('a'), link('b')] })
    await expect(loadBatchWorkflows(client, 'sheet', false, current)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    managed.mockRejectedValue(new Error('FORBIDDEN'))
    read.mockResolvedValueOnce({ ...published(), definitionId: 'new' }).mockRejectedValueOnce(new Error('BATCH_TEMPLATE_UNAVAILABLE'))
    const result = await loadBatchWorkflows(client, 'sheet', false, current)
    expect(result[0].disabledReason).toContain('published version has changed')
    expect(result[1].disabledReason).toContain('Failed to load')
  })

  it('stops requesting workflows if the editor switches sheets while loading settings', async () => {
    const { client, options } = setup({ requiresTemplateLink: true })
    let active = true
    const pending = loadBatchWorkflows(client, 'sheet', true, () => active)
    active = false
    expect(await pending).toEqual([])
    expect(options).not.toHaveBeenCalled()
  })

  it.each(['resolves', 'rejects'])('keeps the newer sheet when the earlier request %s last', async outcome => {
    const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
    const client = {
      getBatchWorkflowSettings: vi.fn((sheetId: string) => new Promise((resolve, reject) => pending.set(sheetId, { resolve, reject }))),
      getBatchWorkflowForm: vi.fn(),
    } as unknown as MultitableApiClient
    const sheet = ref('sheet-a')
    const scope = effectScope()
    const { list } = scope.run(() => useBatchWorkflowList(sheet, () => client, () => true))!
    sheet.value = 'sheet-b'
    await nextTick()
    pending.get('sheet-b')!.resolve({ requiresTemplateLink: false, templateId: 'tpl-b', ownerFieldId: 'owner' })
    await vi.waitFor(() => expect(list.value.status).toBe('ready'))
    const old = pending.get('sheet-a')!
    if (outcome === 'resolves') old.resolve({ requiresTemplateLink: false, templateId: 'tpl-a', ownerFieldId: 'owner' })
    else old.reject(new Error('late'))
    await new Promise(resolve => setTimeout(resolve))
    expect(list.value).toMatchObject({ status: 'ready', choices: [{ templateId: 'tpl-b' }] })
    scope.stop()
  })
})
