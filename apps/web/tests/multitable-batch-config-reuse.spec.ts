/**
 * Generic batch-configuration reuse: payload shape, proposal review, stale reads,
 * permission copy, and install navigation. Native createApp only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, type App } from 'vue'
import { ApprovalDirectoryResolveError } from '../src/approvals/api'
import { multitableClient } from '../src/multitable/api/client'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { useTemplateInstall } from '../src/multitable/composables/useTemplateInstall'
import MetaBatchResultConfig from '../src/multitable/components/MetaBatchResultConfig.vue'
import { AppRouteNames } from '../src/router/types'
import { BATCH_OWNER_FIELD } from '../src/approvals/simpleWorkflow'
import type { MetaTemplate } from '../src/multitable/types'
import {
  batchBindingFieldIds,
  classifyMissingBatchBindings,
  decideImportedBatchSetup,
  installNavigationQuery,
  missingBatchBindingLabels,
  missingProposalHandlerCount,
  bindingFieldProblems,
  parseBatchProposal,
  proposalFieldProblems,
  readBatchSetupFlag,
  reviewWorkflowRecipients,
  withIncludeBatchWorkflow,
} from '../src/multitable/utils/batch-config-reuse'
import { saveTplBatchFields } from '../src/multitable/utils/workbench-labels'

const directory = vi.hoisted(() => ({
  names: new Map<string, string>(),
  resolve: vi.fn(async (ids: readonly string[]) => ids.flatMap((id) => {
    const name = directory.names.get(id)?.trim() ?? ''
    return name ? [{ id, name }] : []
  })),
}))

vi.mock('../src/approvals/api', async () => {
  const actual = await vi.importActual<typeof import('../src/approvals/api')>('../src/approvals/api')
  return {
    ...actual,
    resolveApprovalDirectoryUsers: (ids: readonly string[]) => directory.resolve(ids),
  }
})

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRouter: () => ({ push: routerPush }) }
})

const fields = [
  { id: 'title', name: 'Title', type: 'string' },
  { id: 'owner', name: 'Owner', type: 'person' },
  { id: 'count', name: 'Count', type: 'number' },
]
// These proposals carry result columns and a batch owner, so their workflows have a step that handles them.
const handlerNode = (userId = 'user-ada') => ({ key: 'handle', name: 'Handle', type: 'handler', config: { assigneeSources: [{ kind: 'static_user', userIds: [userId] }] } })
const publishedNodes = [{
  key: 'approve',
  name: 'Approve',
  type: 'approval',
  config: {
    assigneeSources: [
      { kind: 'static_user', userIds: ['user-ada'] },
      { kind: 'static_role', roleIds: ['role-secret'] },
      { kind: 'direct_manager' },
    ],
  },
}, { key: 'start', name: 'Start', type: 'start' }]
const proposal = {
  version: 1 as const,
  definitionId: 'old-def',
  fields: [{ id: 'count', type: 'number', required: true }],
  workflow: { templateId: 'flow', ownerFieldId: 'owner', groupFieldIds: [] as string[] },
  handlerResults: null,
}
const stored = {
  version: 4,
  fields: [] as Array<{ id: string; type: string; required: boolean }>,
  workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] as string[] },
  proposal,
}

let app: App | undefined
async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}
function button(label: string) {
  const found = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found as HTMLButtonElement
}
function ackBox() {
  return document.querySelector<HTMLInputElement>('[data-testid="batch-config-proposal-ack"]')
}
function approvalNode(name: string, userId: string) {
  return {
    key: 'approve',
    name,
    type: 'approval',
    config: { assigneeSources: [{ kind: 'static_user', userIds: [userId] }] },
  }
}
function publishedTemplate(definitionId: string, nodeName: string, userId: string) {
  return {
    supportsOwners: true,
    definitionId,
    template: { name: nodeName, approvalGraph: { nodes: [approvalNode(nodeName, userId), handlerNode(userId)] } },
  }
}
async function chooseTemplate(value: string) {
  const input = document.querySelector<HTMLSelectElement>('[data-testid="batch-config-template"]')!
  input.value = value
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await nextTick()
}
function apiError(message: string) {
  return Object.assign(new Error(message), { name: 'MultitableApiError' })
}
type DeferredDirectory = {
  ids: string[]
  settle: (rows: Array<{ id: string; name: string }>) => void
  fail: (error: unknown) => void
}
function deferDirectory() {
  const pending: DeferredDirectory[] = []
  directory.resolve.mockImplementation((ids: readonly string[]) => new Promise((settle, fail) => {
    pending.push({ ids: [...ids], settle, fail })
  }))
  return pending
}
async function mountConfig(props: { sheetId: string; fields: typeof fields; selectedIds?: string[] }) {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  const state = reactive(props)
  const host = document.createElement('div')
  document.body.append(host)
  app = createApp({ render: () => h(MetaBatchResultConfig, state) })
  app.mount(host)
  const details = host.querySelector('details')!
  details.open = true
  details.dispatchEvent(new Event('toggle'))
  await flush()
  return state
}
function installApis() {
  vi.spyOn(multitableClient, 'getBatchResultConfig')
  vi.spyOn(multitableClient, 'saveBatchResultConfig')
  vi.spyOn(multitableClient, 'listApprovalTemplates').mockResolvedValue({ data: [{ id: 'flow', name: 'Workflow', status: 'published' }] } as never)
  vi.spyOn(multitableClient, 'getBatchWorkflowTemplate').mockResolvedValue({
    supportsOwners: true,
    definitionId: 'current-def',
    template: { name: 'Current workflow', approvalGraph: { nodes: [...publishedNodes, handlerNode()] } },
  } as never)
}

function sessionToken(subject: string) {
  const payload = btoa(JSON.stringify({ sub: subject })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  return `e30.${payload}.sig`
}
function rememberSession(subject: string) {
  localStorage.setItem('auth_token', sessionToken(subject))
}
function clearSessionStorage() {
  for (const key of ['auth_token', 'jwt', 'devToken']) localStorage.removeItem(key)
}
beforeEach(() => {
  useLocale().setLocale('en-US')
  clearSessionStorage()
  directory.names.clear()
  directory.resolve.mockReset()
  directory.resolve.mockImplementation(async (ids: readonly string[]) => ids.flatMap((id) => {
    const name = directory.names.get(id)?.trim() ?? ''
    return name ? [{ id, name }] : []
  }))
  routerPush.mockReset()
})
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  clearSessionStorage()
  vi.restoreAllMocks()
})

describe('batch configuration reuse helpers', () => {
  it('omits a false include flag and keeps a true one beside the existing body', () => {
    const body = { baseId: 'base', visibility: 'private' as const, fieldIds: ['title'] }
    expect(withIncludeBatchWorkflow(body, false)).toBe(body)
    expect(withIncludeBatchWorkflow(body, false)).not.toHaveProperty('includeBatchWorkflow')
    expect(withIncludeBatchWorkflow(body, true)).toEqual({ ...body, includeBatchWorkflow: true })
  })

  it('collects bound field ids once and names only the selected gaps', () => {
    expect(batchBindingFieldIds({
      fields: [{ id: 'title' }, { id: 'title' }, { id: ' ' }],
      workflow: { groupFieldIds: ['owner', 'title'], ownerFieldId: 'count' },
      handlerResults: { byNode: { step: [{ id: 'extra' }, { id: 'owner' }] } },
    })).toEqual(['title', 'owner', 'count', 'extra'])
    expect(missingBatchBindingLabels(['title', 'missing'], ['title'], fields)).toEqual([])
    expect(missingBatchBindingLabels(['owner', 'count'], ['title'], fields)).toEqual(['Owner', 'Count'])
    expect(classifyMissingBatchBindings(['owner', 'fld_removed', ' '], ['title'], fields)).toEqual({
      labels: ['Owner'],
      unavailableCount: 2,
    })
    const unavailable = saveTplBatchFields([], false, 2)
    expect(unavailable).toContain('2')
    expect(unavailable).toContain('unavailable')
    expect(unavailable).not.toContain('fld_removed')
    expect(saveTplBatchFields(['Status', 'Owner'], false, 1)).toBe(
      'Batch settings use these fields. Select them before saving: Status, Owner 1 bound column is unavailable. It is not on this table; resolve it before saving.',
    )
    expect(saveTplBatchFields(['状态'], true)).toBe('批次办理设置引用了这些字段，请勾选后再保存：状态')
  })

  it('adds batchSetup only for the sheet that is actually opened', () => {
    expect(installNavigationQuery('base', { batchWorkflowPending: true })).toEqual({ baseId: 'base', batchSetup: '1' })
    expect(installNavigationQuery('base', { batchWorkflowPending: false })).toEqual({ baseId: 'base' })
    expect(installNavigationQuery('base', {})).toEqual({ baseId: 'base' })
    expect(readBatchSetupFlag('1')).toBe(true)
    expect(readBatchSetupFlag(['1'])).toBe(true)
    expect(readBatchSetupFlag(['0', '1'])).toBe(false)
    expect(readBatchSetupFlag('true')).toBe(false)
    expect(readBatchSetupFlag(1)).toBe(false)
  })

  it('waits for the requested sheet, then opens, denies, or drops a late arrival', () => {
    const base = { requestedSheetId: 'sheet', activeSheetId: 'sheet', capabilitiesSheetId: null as string | null, canManageAutomation: true, arrived: false }
    expect(decideImportedBatchSetup(base)).toBe('wait')
    expect(decideImportedBatchSetup({ ...base, activeSheetId: 'other' })).toBe('wait')
    expect(decideImportedBatchSetup({ ...base, capabilitiesSheetId: 'other' })).toBe('wait')
    expect(decideImportedBatchSetup({ ...base, capabilitiesSheetId: 'sheet', canManageAutomation: true })).toBe('open')
    expect(decideImportedBatchSetup({ ...base, capabilitiesSheetId: 'sheet', canManageAutomation: false })).toBe('denied')
    expect(decideImportedBatchSetup({ ...base, activeSheetId: 'other', arrived: true })).toBe('drop')
    expect(decideImportedBatchSetup({ ...base, requestedSheetId: null })).toBe('wait')
  })

  it('rejects a malformed proposal and reports field and handler gaps without dropping them', () => {
    expect(parseBatchProposal(null)).toEqual({ state: 'absent' })
    expect(parseBatchProposal({ ...proposal, version: 2 }).state).toBe('invalid')
    expect(parseBatchProposal({ ...proposal, fields: Array.from({ length: 21 }, (_, index) => ({ id: `f${index}`, type: 'string', required: false })) }).state).toBe('invalid')
    expect(parseBatchProposal({ ...proposal, workflow: { ...proposal.workflow, groupFieldIds: ['a', 'b', 'c', 'd'] } }).state).toBe('invalid')
    const tooManyHandlers = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`step-${index}`, []]))
    expect(parseBatchProposal({ ...proposal, handlerResults: { definitionId: 'old-def', byNode: tooManyHandlers } }).state).toBe('invalid')
    expect(parseBatchProposal(proposal)).toMatchObject({ state: 'ready' })
    expect(proposalFieldProblems({ ...proposal, fields: [{ id: 'gone', type: 'string', required: false }, { id: 'count', type: 'string', required: false }] }, fields))
      .toEqual([{ id: 'gone', problem: 'missing' }, { id: 'count', problem: 'type' }])
    expect(proposalFieldProblems({ ...proposal, workflow: { ...proposal.workflow, ownerFieldId: 'title' } }, fields))
      .toEqual(expect.arrayContaining([{ id: 'title', problem: 'type' }]))
    expect(missingProposalHandlerCount({ ...proposal, handlerResults: { definitionId: 'old-def', byNode: { approve: [], ghost: [] } } }, ['approve'])).toBe(1)
  })

  it('keeps a corrected draft clean while the original proposal still reports every bad binding', () => {
    const broken = {
      ...proposal,
      fields: [
        { id: 'gone', type: 'string', required: false },
        { id: 'count', type: 'number', required: true },
        { id: 'title', type: 'string', required: false },
      ],
      workflow: { ...proposal.workflow, ownerFieldId: 'title', groupFieldIds: ['ghost', 'title'] },
      handlerResults: {
        definitionId: 'old-def',
        byNode: { step: [{ id: 'gone-h', type: 'number', required: false }, { id: 'count', type: 'string', required: false }] },
      },
    }
    expect(proposalFieldProblems(broken, fields)).toEqual([
      { id: 'gone', problem: 'missing' },
      { id: 'ghost', problem: 'missing' },
      { id: 'title', problem: 'type' },
      { id: 'gone-h', problem: 'missing' },
      { id: 'count', problem: 'type' },
    ])
    expect(bindingFieldProblems({
      fields: [{ id: 'count', type: 'number', required: true }],
      groupFieldIds: ['owner'],
      ownerFieldId: 'owner',
      handlerFields: [{ id: 'count', type: 'number', required: false }],
    }, fields)).toEqual([])
  })

  it('names static people by id for the directory and explains roles and dynamic assignees', () => {
    const lines = reviewWorkflowRecipients(publishedNodes, false)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.staticUserIds).toEqual(['user-ada'])
    const text = lines[0]?.explanations.join(' ')
    expect(text).toContain('Specified roles (1)')
    expect(text).toContain('Direct manager')
    expect(text).toContain('rehearsal confirms the exact recipients')
    expect(text).not.toContain('user-ada')
    expect(text).not.toContain('role-secret')
    expect(reviewWorkflowRecipients([{ type: 'cc', name: 'Copy', config: { assigneeType: 'user', assigneeIds: ['user-ada'] } }], false)).toEqual([])
  })

  it('reads native completion-notice targetType and targetIds without printing those ids', () => {
    const lines = reviewWorkflowRecipients([
      {
        key: 'handle',
        type: 'handler',
        name: 'Handle',
        config: { assigneeSources: [{ kind: 'static_user', userIds: ['user-ada'] }] },
      },
      {
        key: 'completion_notice',
        type: 'cc',
        name: '完成通知',
        config: { targetType: 'user', targetIds: ['user-cc', ' user-cc ', ''] },
      },
      { key: 'cc-role', type: 'cc', name: 'Role notice', config: { targetType: 'role', targetIds: ['role-secret'] } },
      { key: 'cc-group', type: 'cc', name: 'Group notice', config: { targetType: 'group', targetIds: ['group-secret', 'group-2'] } },
    ], false)
    expect(lines.map((line) => line.nodeKey)).toEqual(['handle', 'completion_notice', 'cc-role', 'cc-group'])
    expect(lines[0]?.staticUserIds).toEqual(['user-ada'])
    expect(lines[1]?.nodeName).toBe('完成通知')
    expect(lines[1]?.staticUserIds).toEqual(['user-cc'])
    expect(lines[1]?.explanations).toEqual([])
    expect(lines[2]?.staticUserIds).toEqual([])
    expect(lines[2]?.explanations.join(' ')).toContain('specified roles (1)')
    expect(lines[2]?.explanations.join(' ')).toContain('workflow configuration')
    expect(lines[2]?.explanations.join(' ')).not.toContain('rehearsal')
    expect(lines[3]?.staticUserIds).toEqual([])
    expect(lines[3]?.explanations.join(' ')).toContain('specified groups (2)')
    expect(lines[3]?.explanations.join(' ')).not.toContain('rehearsal')
    const rendered = JSON.stringify(lines)
    expect(rendered).not.toContain('role-secret')
    expect(rendered).not.toContain('group-secret')
    expect(rendered).not.toContain('group-2')
    const zh = reviewWorkflowRecipients([
      { type: 'cc', name: '完成通知', config: { targetType: 'role', targetIds: ['role-secret'] } },
      { type: 'cc', name: '完成通知', config: { targetType: 'group', targetIds: ['group-secret'] } },
    ], true)
    expect(zh[0]?.explanations.join(' ')).toContain('完成通知按指定角色的成员发送（1 个）；请在流程配置中核对接收范围。')
    expect(zh[1]?.explanations.join(' ')).toContain('完成通知按指定用户组的成员发送（1 个）；请在流程配置中核对接收范围。')
    expect(zh[0]?.explanations.join(' ')).not.toContain('试跑')
    expect(JSON.stringify(zh)).not.toContain('role-secret')
    expect(JSON.stringify(zh)).not.toContain('group-secret')
  })

  it('names the native batch-owner field without its internal key and keeps other form fields', () => {
    const node = {
      type: 'handler',
      name: 'Handle',
      config: {
        assigneeSources: [
          { kind: 'form_field_user' as const, fieldId: BATCH_OWNER_FIELD },
          { kind: 'form_field_user' as const, fieldId: 'reviewer' },
        ],
      },
    }
    const en = reviewWorkflowRecipients([node], false)[0]?.explanations.join(' ') ?? ''
    expect(en).toContain('From batch owners')
    expect(en).toContain('rehearsal confirms the exact recipients')
    expect(en).toContain('Form user field: reviewer')
    expect(en).not.toContain(BATCH_OWNER_FIELD)
    const zh = reviewWorkflowRecipients([node], true)[0]?.explanations.join(' ') ?? ''
    expect(zh).toContain('来自批次负责人列')
    expect(zh).toContain('请用试跑确认')
    expect(zh).toContain('表单用户字段：reviewer')
    expect(zh).not.toContain(BATCH_OWNER_FIELD)
  })
})

describe('pending batch proposal review', () => {
  beforeEach(() => { directory.names.set('user-ada', 'Ada Lovelace') })

  it('does not fill the form until load, keeps a dirty draft, and requires an explicit acknowledgement', async () => {
    installApis()
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(document.querySelector('[data-testid="batch-config-proposal"]')).toBeTruthy()
    expect(document.querySelector('[data-testid="batch-config-proposal-load"]')?.classList.contains('mt-button')).toBe(true)
    expect(document.querySelector('[data-testid="batch-config-proposal-structure"]')?.classList.contains('mt-button')).toBe(true)
    expect(document.body.textContent).toContain('The proposal is not active yet.')
    expect(document.body.textContent).toContain('check the people and result columns, then save the configuration.')
    expect((document.querySelector('[data-testid="batch-config-template"]') as HTMLSelectElement).value).toBe('')
    expect(document.querySelector('[data-testid="batch-config-proposal-ack"]')).toBeNull()
    expect(document.querySelector('[data-testid="batch-config-proposal-unloaded"]')?.textContent).toContain('Saving stays off')
    expect(button('Save configuration').disabled).toBe(true)
    expect(document.querySelector('[data-testid="batch-config-proposal-definition"]')?.textContent).toContain('does not silently rebind')
    expect(document.querySelector('[data-testid="batch-config-proposal-people"]')?.textContent).toContain('Ada Lovelace')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    expect(document.body.textContent).not.toContain('user-ada')
    expect(document.body.textContent).not.toContain('role-secret')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')?.textContent).toContain('Rehearse selected records')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')?.textContent).toContain('after records are filled in')
    expect(directory.resolve).toHaveBeenCalledWith(['user-ada'])

    document.querySelector<HTMLInputElement>('.batch-result-config__field input')!.click()
    await flush()
    button('Load proposed settings').click()
    await flush()
    expect(document.querySelector('[data-testid="batch-config-proposal-dirty"]')?.textContent).toContain('Unsaved edits')
    expect(document.querySelector<HTMLInputElement>('.batch-result-config__field input')!.checked).toBe(true)
    expect((document.querySelector('[data-testid="batch-config-template"]') as HTMLSelectElement).value).toBe('')
    expect(multitableClient.saveBatchResultConfig).not.toHaveBeenCalled()
  })

  it('loads destination fields, sends the current publication, and blocks a missing column', async () => {
    installApis()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    expect(button('Loaded into this form')).toBeTruthy()
    expect((document.querySelector('[data-testid="batch-config-template"]') as HTMLSelectElement).value).toBe('flow')
    expect((document.querySelector('[data-testid="batch-config-owner"]') as HTMLSelectElement).value).toBe('owner')
    const count = [...document.querySelectorAll<HTMLInputElement>('.batch-result-config__field input')].find((input) => input.parentElement?.textContent?.includes('Count'))
    expect(count?.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    ;(document.querySelector('[data-testid="batch-config-proposal-ack"]') as HTMLInputElement).click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'flow', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'current-def',
    })
    expect(save.mock.calls[0]?.[1]).not.toMatchObject({ definitionId: 'old-def' })

    save.mockClear()
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue({
      ...stored,
      proposal: { ...proposal, fields: [{ id: 'gone', type: 'string', required: true }] },
    })
    const reloaded = await mountConfig({ sheetId: 'sheet-2', fields })
    void reloaded
    button('Load proposed settings').click()
    await flush()
    expect(document.querySelector('[data-testid="batch-config-proposal-fields"]')?.textContent).toContain('Column not on this table')
    ;(document.querySelector('[data-testid="batch-config-proposal-ack"]') as HTMLInputElement).click()
    await flush()
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    await flush()
    expect(save).not.toHaveBeenCalled()
  })

  it('asks before a structure-only save discards a draft, and writes an empty config without a definition', async () => {
    installApis()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: [] })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    document.querySelector<HTMLInputElement>('.batch-result-config__field input')!.click()
    await flush()
    button('Keep table structure only').click()
    await flush()
    expect(save).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="batch-config-proposal-structure-warn"]')).toBeTruthy()
    expect(document.querySelector<HTMLInputElement>('.batch-result-config__field input')!.checked).toBe(true)
    button('Confirm structure only').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [],
      workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] },
      handlerResults: null,
    })
    expect(save.mock.calls[0]?.[1]).not.toHaveProperty('definitionId')

    save.mockClear()
    save.mockRejectedValueOnce(apiError('The configuration changed. Reload it.'))
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue({ ...stored, version: 8 })
    await mountConfig({ sheetId: 'clean', fields })
    button('Keep table structure only').click()
    await flush()
    expect(save).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('The configuration changed. Reload it.')
    expect(document.querySelector('[data-testid="batch-config-proposal"]')).toBeTruthy()
  })

  it('ignores a stale configuration and a stale workflow review after the sheet changes', async () => {
    installApis()
    let resolveFirst: ((value: unknown) => void) | null = null
    let resolveReview: ((value: unknown) => void) | null = null
    vi.mocked(multitableClient.getBatchResultConfig).mockImplementation(((sheetId: string) => {
      if (sheetId === 'sheet-b') return Promise.resolve({ version: 9, fields: [{ id: 'title', type: 'string', required: true }] })
      return new Promise((resolve) => { resolveFirst = resolve })
    }) as never)
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockImplementation((() => new Promise((resolve) => { resolveReview = resolve })) as never)
    const props = await mountConfig({ sheetId: 'sheet-a', fields })
    resolveFirst?.(stored)
    await flush()
    expect(document.querySelector('[data-testid="batch-config-proposal"]')).toBeTruthy()
    props.sheetId = 'sheet-b'
    await flush()
    resolveReview?.({
      supportsOwners: true,
      definitionId: 'stale-def',
      template: { approvalGraph: { nodes: [{ key: 'approve', name: 'Stale Approver', type: 'approval', config: { assigneeType: 'user', assigneeIds: ['user-ada'] } }] } },
    })
    await flush()
    expect(document.body.textContent).not.toContain('Stale Approver')
    expect(document.querySelector('[data-testid="batch-config-proposal"]')).toBeNull()
    const title = [...document.querySelectorAll<HTMLInputElement>('.batch-result-config__field input')].find((input) => input.parentElement?.textContent?.includes('Title'))
    expect(title?.checked).toBe(true)
  })

  it('shows the server permission message and blocks an unreadable proposal', async () => {
    installApis()
    vi.mocked(multitableClient.getBatchResultConfig).mockRejectedValue(apiError('Automation management is required.'))
    await mountConfig({ sheetId: 'sheet', fields })
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Automation management is required.')
    expect(document.body.textContent).not.toContain('Save configuration')

    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue({ ...stored, proposal: { version: 9 } } as never)
    await mountConfig({ sheetId: 'invalid', fields })
    expect(document.querySelector('[data-testid="batch-config-proposal-invalid"]')?.textContent).toContain('could not be read')
    expect(document.querySelector('[data-testid="batch-config-proposal-load"]')).toBeNull()
    expect(button('Save configuration').disabled).toBe(true)
    expect(document.querySelector('[data-testid="batch-config-proposal-structure"]')).toBeTruthy()
  })

  it('drops acknowledgement and the previous recipients when a reviewed flow is changed', async () => {
    installApis()
    directory.names.set('user-grace', 'Grace Hopper')
    vi.mocked(multitableClient.listApprovalTemplates).mockResolvedValue({ data: [
      { id: 'flow', name: 'Workflow', status: 'published' },
      { id: 'other', name: 'Other workflow', status: 'published' },
    ] } as never)
    let resolveOther: ((value: unknown) => void) | null = null
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockImplementation((async (_sheetId: string, templateId: string) => {
      if (templateId === 'other') return new Promise((resolve) => { resolveOther = resolve })
      return publishedTemplate('def-a', 'Approve', 'user-ada')
    }) as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: { ...proposal.workflow, templateId: 'other' } })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    expect(document.body.textContent).toContain('Ada Lovelace')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')).toBeNull()
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(false)

    await chooseTemplate('other')
    await flush()
    expect(resolveOther).toEqual(expect.any(Function))
    expect(vi.mocked(multitableClient.getBatchWorkflowTemplate).mock.calls.some((call) => call[0] === 'sheet' && call[1] === 'other')).toBe(true)
    expect((document.querySelector('[data-testid="batch-config-template"]') as HTMLSelectElement).value).toBe('other')
    expect(ackBox()!.checked).toBe(false)
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.body.textContent).toContain('Reading the current published workflow')
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    resolveOther?.(publishedTemplate('def-b', 'Other step', 'user-grace'))
    await flush()
    expect(document.body.textContent).toContain('Grace Hopper')
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.body.textContent).not.toContain('user-grace')
    expect(ackBox()!.checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'other', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'def-b',
    })
    expect(save.mock.calls.some((call) => call[1]?.definitionId === 'def-a')).toBe(false)
  })

  it('clears acknowledgement on refresh and shows the publication that refresh actually returns', async () => {
    installApis()
    directory.names.set('user-grace', 'Grace Hopper')
    const publication = { definitionId: 'def-a', nodeName: 'Approve', userId: 'user-ada' }
    let deferred: ((value: unknown) => void) | null = null
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockImplementation((() => {
      if (publication.definitionId === 'def-republished' && !deferred) {
        return new Promise((resolve) => { deferred = resolve })
      }
      return Promise.resolve(publishedTemplate(publication.definitionId, publication.nodeName, publication.userId))
    }) as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)

    button('Refresh workflows').click()
    await flush()
    expect(vi.mocked(multitableClient.getBatchWorkflowTemplate).mock.calls.every((call) => call[1] === 'flow')).toBe(true)
    expect(ackBox()!.checked).toBe(false)
    expect(document.body.textContent).toContain('Ada Lovelace')
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)

    publication.definitionId = 'def-republished'
    publication.nodeName = 'Republished'
    publication.userId = 'user-grace'
    button('Refresh workflows').click()
    await flush()
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.body.textContent).toContain('Reading the current published workflow')
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    deferred?.(publishedTemplate('def-republished', 'Republished', 'user-grace'))
    await flush()
    expect(ackBox()!.checked).toBe(false)
    expect(document.body.textContent).toContain('Grace Hopper')
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(button('Save configuration').disabled).toBe(true)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'flow', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'def-republished',
    })
    expect(save.mock.calls.some((call) => call[1]?.definitionId === 'def-a')).toBe(false)
  })

  it('ignores a stale review of the acknowledged flow after a newer workflow is selected', async () => {
    installApis()
    directory.names.set('user-grace', 'Grace Hopper')
    vi.mocked(multitableClient.listApprovalTemplates).mockResolvedValue({ data: [
      { id: 'flow', name: 'Workflow', status: 'published' },
      { id: 'other', name: 'Other workflow', status: 'published' },
    ] } as never)
    let defer = false
    const pending: Array<{ id: string; resolve: (value: unknown) => void }> = []
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockImplementation((( _sheetId: string, templateId: string) => {
      if (!defer) {
        return Promise.resolve(templateId === 'other'
          ? publishedTemplate('def-b', 'Other step', 'user-grace')
          : publishedTemplate('def-a', 'Approve', 'user-ada'))
      }
      return new Promise((resolve) => { pending.push({ id: templateId, resolve }) })
    }) as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: { ...proposal.workflow, templateId: 'other' } })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)
    expect(document.body.textContent).toContain('Ada Lovelace')

    defer = true
    button('Refresh workflows').click()
    await nextTick()
    await chooseTemplate('other')
    await flush()
    expect(pending.map((item) => item.id)).toEqual(['flow', 'other'])
    expect(ackBox()!.checked).toBe(false)
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(button('Save configuration').disabled).toBe(true)

    pending.find((item) => item.id === 'flow')?.resolve(publishedTemplate('def-stale', 'Stale Approver', 'user-ada'))
    await flush()
    expect(document.body.textContent).not.toContain('Stale Approver')
    expect(ackBox()!.checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    pending.find((item) => item.id === 'other')?.resolve(publishedTemplate('def-b', 'Other step', 'user-grace'))
    await flush()
    expect(document.body.textContent).toContain('Grace Hopper')
    expect(document.body.textContent).not.toContain('Stale Approver')
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(ackBox()!.checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'other', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'def-b',
    })
    expect(vi.mocked(multitableClient.getBatchWorkflowTemplate).mock.calls.some((call) => call[0] === 'sheet' && call[1] === 'other')).toBe(true)
  })

  it('drops a failed review of the selected workflow and does not save the previous publication', async () => {
    installApis()
    const template = vi.mocked(multitableClient.getBatchWorkflowTemplate)
    template.mockImplementation((async (_sheetId: string, templateId: string) => {
      if (templateId === 'other') throw apiError('Workflow publication is unavailable.')
      return publishedTemplate('def-a', 'Approve', 'user-ada')
    }) as never)
    vi.mocked(multitableClient.listApprovalTemplates).mockResolvedValue({ data: [
      { id: 'flow', name: 'Workflow', status: 'published' },
      { id: 'other', name: 'Other workflow', status: 'published' },
    ] } as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(false)

    await chooseTemplate('other')
    await flush()
    expect(template.mock.calls.some((call) => call[0] === 'sheet' && call[1] === 'other')).toBe(true)
    expect(ackBox()!.checked).toBe(false)
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.querySelector('[data-testid="batch-config-proposal-publication"]')).toBeTruthy()
    expect(document.body.textContent).toContain('Workflow publication is unavailable.')
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    await flush()
    expect(save).not.toHaveBeenCalled()
  })

  it('saves a configuration with no proposal without asking for a review', async () => {
    installApis()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: [] })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue({
      version: 4,
      fields: [],
      workflow: null,
    })
    await mountConfig({ sheetId: 'sheet', fields })
    expect(document.querySelector('[data-testid="batch-config-proposal"]')).toBeNull()
    expect(document.querySelector('[data-testid="batch-config-proposal-ack"]')).toBeNull()
    expect(vi.mocked(multitableClient.getBatchWorkflowTemplate)).not.toHaveBeenCalled()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [],
      workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] },
    })
    expect(save.mock.calls[0]?.[1]).not.toHaveProperty('definitionId')
  })

  it('saves the edited draft after bad bindings are replaced and keeps the original proposal advisory', async () => {
    installApis()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: [{ id: 'count', type: 'number', required: true }], workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue({
      ...stored,
      proposal: {
        ...proposal,
        fields: [
          { id: 'gone', type: 'string', required: true },
          { id: 'count', type: 'number', required: true },
        ],
        workflow: { templateId: 'flow', ownerFieldId: 'title', groupFieldIds: ['ghost'] },
        handlerResults: {
          definitionId: 'old-def',
          byNode: { ghostStep: [{ id: 'gone-h', type: 'number', required: false }] },
        },
      },
    })
    await mountConfig({ sheetId: 'sheet', fields })
    expect(document.querySelector('[data-testid="batch-config-proposal-fields"]')?.textContent).toContain('Column not on this table')
    expect(document.body.textContent).not.toContain('gone')
    expect(document.body.textContent).not.toContain('ghost')
    button('Load proposed settings').click()
    await flush()
    const unavailable = [...document.querySelectorAll<HTMLInputElement>('.batch-result-config__field input')]
      .find((input) => input.parentElement?.textContent?.includes('Unavailable column'))
    expect(unavailable?.checked).toBe(true)
    expect(document.querySelector('[data-testid="batch-config-proposal-fields"]')?.textContent).toContain('not dropped automatically')
    expect(document.querySelector('[data-testid="batch-config-proposal-fields-advisory"]')?.textContent).toContain('advisory')
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    await flush()
    expect(save).not.toHaveBeenCalled()

    unavailable!.click()
    const owner = document.querySelector<HTMLSelectElement>('[data-testid="batch-config-owner"]')!
    owner.value = 'owner'
    owner.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    const staleGroups = [...document.querySelectorAll('label')].filter((label) => label.textContent?.includes('Unavailable grouping column'))
    expect(staleGroups).toHaveLength(1)
    staleGroups[0]!.querySelector('input')!.click()
    button('Remove this handler override').click()
    await flush()
    expect(document.querySelector('[data-testid="batch-config-proposal-fields"]')).toBeNull()
    const advisory = document.querySelector('[data-testid="batch-config-proposal-fields-advisory"]')?.textContent ?? ''
    expect(advisory).toContain('advisory')
    expect(advisory).toContain('Title')
    expect(advisory).toContain('Column not on this table')
    expect(document.body.textContent).not.toContain('gone-h')
    expect(ackBox()!.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(false)
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'flow', ownerFieldId: 'owner', groupFieldIds: ['owner'] },
      handlerResults: null,
      definitionId: 'current-def',
    })
    const sent = JSON.stringify(save.mock.calls[0]?.[1])
    expect(sent).not.toContain('gone')
    expect(sent).not.toContain('ghost')
    expect(sent).not.toContain('title')
  })

  it('blocks acknowledgement until every static name resolves, and asks the directory again after a delayed 401 and 403, and ignores a blank name', async () => {
    installApis()
    const pending = deferDirectory()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(pending.map((call) => call.ids)).toContainEqual(['user-ada'])
    expect(document.querySelector('[data-testid="batch-config-proposal-people"]')?.textContent).toContain('Name unavailable')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')?.textContent).toContain('retry')
    pending[0]!.fail(new ApprovalDirectoryResolveError('directory denied', 401))
    await flush()
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(button('Save configuration').disabled).toBe(true)

    button('Load proposed settings').click()
    await flush()
    const denied = pending.at(-1)!
    expect(denied.ids).toEqual(['user-ada'])
    denied.fail(new ApprovalDirectoryResolveError('directory forbidden', 403))
    await flush()
    expect(ackBox()!.disabled).toBe(true)
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    const callsBeforeRetry = pending.length
    button('Retry name lookup').click()
    expect(pending.length).toBe(callsBeforeRetry + 1)
    expect(pending.at(-1)?.ids).toEqual(['user-ada'])
    pending.at(-1)!.settle([{ id: 'user-ada', name: '   ' }])
    await flush()
    expect(document.querySelector('[data-testid="batch-config-proposal-people"]')?.textContent).toContain('Name unavailable')
    expect(ackBox()!.disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)

    button('Retry name lookup').click()
    pending.at(-1)!.settle([{ id: 'user-ada', name: 'Ada Lovelace' }])
    await flush()
    expect(document.body.textContent).toContain('Ada Lovelace')
    expect(document.body.textContent).not.toContain('user-ada')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    expect(ackBox()!.disabled).toBe(false)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'flow', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'current-def',
    })
  })

  it('ignores a directory reply for the previous flow', async () => {
    installApis()
    const pending = deferDirectory()
    vi.mocked(multitableClient.listApprovalTemplates).mockResolvedValue({ data: [
      { id: 'flow', name: 'Workflow', status: 'published' },
      { id: 'other', name: 'Other workflow', status: 'published' },
    ] } as never)
    let resolveOther: ((value: unknown) => void) | null = null
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockImplementation((async (_sheetId: string, templateId: string) => {
      if (templateId === 'other') return new Promise((resolve) => { resolveOther = resolve })
      return publishedTemplate('def-a', 'Approve', 'user-ada')
    }) as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: { ...proposal.workflow, templateId: 'other' } })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    const adaCalls = pending.filter((call) => call.ids.includes('user-ada'))
    expect(adaCalls.length).toBeGreaterThan(0)
    expect(ackBox()!.disabled).toBe(true)

    await chooseTemplate('other')
    await flush()
    expect(resolveOther).toEqual(expect.any(Function))
    for (const call of adaCalls) call.settle([{ id: 'user-ada', name: 'Ada Lovelace' }])
    await flush()
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    resolveOther?.(publishedTemplate('def-b', 'Other step', 'user-grace'))
    await flush()
    const grace = [...pending].reverse().find((call) => call.ids.includes('user-grace'))
    expect(grace?.ids).toEqual(['user-grace'])
    expect(document.querySelector('[data-testid="batch-config-proposal-people"]')?.textContent).toContain('Name unavailable')
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    grace!.settle([{ id: 'user-grace', name: 'Grace Hopper' }])
    await flush()
    expect(document.body.textContent).toContain('Grace Hopper')
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.body.textContent).not.toContain('user-grace')
    expect(ackBox()!.disabled).toBe(false)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', {
      version: 4,
      fields: [{ id: 'count', required: true }],
      workflow: { templateId: 'other', ownerFieldId: 'owner', groupFieldIds: [] },
      definitionId: 'def-b',
    })
    expect(save.mock.calls.some((call) => call[1]?.definitionId === 'def-a')).toBe(false)
  })

  it('drops an in-flight directory reply when the session changes, including a storage switch', async () => {
    installApis()
    rememberSession('reviewer-a')
    const pending = deferDirectory()
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    button('Load proposed settings').click()
    await flush()
    const stale = pending.filter((call) => call.ids.includes('user-ada'))
    expect(stale.length).toBeGreaterThan(0)
    expect(ackBox()!.disabled).toBe(true)

    rememberSession('reviewer-b')
    notifyAuthPrincipalChange()
    for (const call of stale) call.settle([{ id: 'user-ada', name: 'Ada Lovelace' }])
    await flush()
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(ackBox()!.disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    const callsBeforeRetry = pending.length
    button('Retry name lookup').click()
    expect(pending.length).toBe(callsBeforeRetry + 1)
    expect(pending.at(-1)?.ids).toEqual(['user-ada'])
    pending.at(-1)!.settle([{ id: 'user-ada', name: 'Ada Lovelace' }])
    await flush()
    expect(document.body.textContent).toContain('Ada Lovelace')
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(true)
    expect(button('Save configuration').disabled).toBe(false)

    rememberSession('reviewer-c')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flush()
    expect(document.body.textContent).not.toContain('Ada Lovelace')
    expect(document.querySelector('[data-testid="batch-config-proposal-people"]')?.textContent).toContain('Name unavailable')
    expect(ackBox()!.checked).toBe(false)
    expect(ackBox()!.disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()
  })

  it('ignores a directory reply after the review unmounts', async () => {
    installApis()
    const pending = deferDirectory()
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(pending.length).toBeGreaterThan(0)
    app?.unmount()
    app = undefined
    document.body.innerHTML = ''
    pending[0]!.settle([{ id: 'user-ada', name: 'Ada Lovelace' }])
    await flush()
    expect(document.body.textContent ?? '').not.toContain('Ada Lovelace')
  })

  it('loads static names in directory chunks of 50', async () => {
    installApis()
    const ids = Array.from({ length: 51 }, (_, index) => `person-${index}`)
    const label = (id: string) => `Named ${id.slice('person-'.length)}`
    const seen: string[][] = []
    let releaseFirst: (rows: Array<{ id: string; name: string }>) => void = () => {}
    directory.resolve.mockImplementation((raw: readonly string[]) => {
      const chunk = [...raw]
      seen.push(chunk)
      if (seen.length === 1) return new Promise((resolve) => { releaseFirst = resolve })
      return Promise.resolve(chunk.map((id) => ({ id, name: label(id) })))
    })
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockResolvedValue({
      supportsOwners: true,
      definitionId: 'current-def',
      template: {
        name: 'Wide',
        approvalGraph: {
          nodes: [{
            key: 'approve',
            name: 'Approve',
            type: 'approval',
            config: { assigneeSources: [{ kind: 'static_user', userIds: ids }] },
          }],
        },
      },
    } as never)
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(seen).toEqual([ids.slice(0, 50)])
    expect(document.body.textContent).not.toContain('Named 0')
    releaseFirst(seen[0]!.map((id) => ({ id, name: label(id) })))
    await flush()
    expect(seen).toEqual([ids.slice(0, 50), ids.slice(50)])
    expect(document.body.textContent).toContain('Named 0')
    expect(document.body.textContent).toContain('Named 50')
    expect(document.body.textContent).not.toContain('person-0')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
  })

  it('does not treat dynamic assignee rules as unresolved static people', async () => {
    installApis()
    directory.names.clear()
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockResolvedValue({
      supportsOwners: true,
      definitionId: 'current-def',
      template: {
        name: 'Current workflow',
        approvalGraph: {
          nodes: [{
            key: 'approve',
            name: 'Approve',
            type: 'approval',
            config: {
              assigneeSources: [
                { kind: 'static_role', roleIds: ['role-secret'] },
                { kind: 'direct_manager' },
                { kind: 'form_field_user', fieldId: BATCH_OWNER_FIELD },
              ],
            },
          }, { ...handlerNode(), config: { assigneeSources: [{ kind: 'direct_manager' }] } }],
        },
      },
    } as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    expect(document.body.textContent).toContain('From batch owners')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')?.textContent).toContain('Rehearse selected records')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')?.textContent).not.toContain('verified')
    expect(document.body.textContent).not.toContain(BATCH_OWNER_FIELD)
    expect(document.body.textContent).not.toContain('role-secret')
    expect(directory.resolve).not.toHaveBeenCalled()
    button('Load proposed settings').click()
    await flush()
    expect(ackBox()!.disabled).toBe(false)
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    ackBox()!.click()
    await flush()
    expect(button('Save configuration').disabled).toBe(false)
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', expect.objectContaining({ definitionId: 'current-def' }))
  })

  it('shows the rehearsal note for a condition branch and keeps fixed people unnamed in that note', async () => {
    installApis()
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockResolvedValue({
      supportsOwners: true,
      definitionId: 'current-def',
      template: {
        name: 'Branched',
        approvalGraph: {
          nodes: [
            approvalNode('Approve', 'user-ada'),
            { key: 'gate', name: 'Amount', type: 'condition' },
          ],
        },
      },
    } as never)
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    const note = document.querySelector('[data-testid="batch-config-proposal-dynamic"]')?.textContent ?? ''
    expect(note).toContain('Rehearse selected records')
    expect(note).toContain('after records are filled in')
    expect(note).not.toContain('user-ada')
    expect(note).not.toContain('Ada Lovelace')
  })

  it('blocks activation while a named completion notice is unresolved, then allows it after the fresh lookup', async () => {
    installApis()
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockResolvedValue({
      supportsOwners: true,
      definitionId: 'current-def',
      template: {
        name: 'Current workflow',
        approvalGraph: {
          nodes: [
            {
              key: 'handle',
              name: 'Handle',
              type: 'handler',
              config: { assigneeSources: [{ kind: 'static_user', userIds: ['user-ada'] }] },
            },
            {
              key: 'completion_notice',
              name: '完成通知',
              type: 'cc',
              config: { targetType: 'user', targetIds: ['user-cc'] },
            },
          ],
        },
      },
    } as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(directory.resolve).toHaveBeenCalledWith(['user-ada', 'user-cc'])
    const people = [...document.querySelectorAll('[data-testid="batch-config-proposal-people"]')].map((item) => item.textContent ?? '')
    expect(people.some((text) => text.includes('Ada Lovelace'))).toBe(true)
    expect(people.some((text) => text.includes('Name unavailable'))).toBe(true)
    expect(document.body.textContent).toContain('完成通知')
    expect(document.body.textContent).not.toContain('user-ada')
    expect(document.body.textContent).not.toContain('user-cc')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeTruthy()

    button('Load proposed settings').click()
    await flush()
    expect(ackBox()!.disabled).toBe(true)
    ackBox()!.click()
    await flush()
    expect(ackBox()!.checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
    button('Save configuration').click()
    expect(save).not.toHaveBeenCalled()

    directory.names.set('user-cc', 'Grace Hopper')
    button('Retry name lookup').click()
    await flush()
    expect(directory.resolve).toHaveBeenLastCalledWith(['user-ada', 'user-cc'])
    expect(document.body.textContent).toContain('Ada Lovelace')
    expect(document.body.textContent).toContain('Grace Hopper')
    expect(document.body.textContent).not.toContain('user-cc')
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    expect(ackBox()!.disabled).toBe(false)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', expect.objectContaining({ definitionId: 'current-def' }))
    expect(JSON.stringify(save.mock.calls[0]?.[1])).not.toContain('user-cc')
  })

  it('does not tell a role completion notice to use rehearsal for its recipients', async () => {
    installApis()
    vi.mocked(multitableClient.getBatchWorkflowTemplate).mockResolvedValue({
      supportsOwners: true,
      definitionId: 'current-def',
      template: {
        name: 'Current workflow',
        approvalGraph: {
          nodes: [
            {
              key: 'handle',
              name: 'Handle',
              type: 'handler',
              config: { assigneeSources: [{ kind: 'static_user', userIds: ['user-ada'] }] },
            },
            {
              key: 'completion_notice',
              name: '完成通知',
              type: 'cc',
              config: { targetType: 'role', targetIds: ['role-secret'] },
            },
          ],
        },
      },
    } as never)
    const save = vi.mocked(multitableClient.saveBatchResultConfig)
    save.mockResolvedValue({ version: 5, fields: proposal.fields, workflow: proposal.workflow })
    vi.mocked(multitableClient.getBatchResultConfig).mockResolvedValue(stored)
    await mountConfig({ sheetId: 'sheet', fields })
    expect(directory.resolve).toHaveBeenCalledWith(['user-ada'])
    expect(document.body.textContent).toContain('Ada Lovelace')
    expect(document.body.textContent).toContain('specified roles (1)')
    expect(document.body.textContent).toContain('workflow configuration')
    expect(document.body.textContent).not.toContain('role-secret')
    expect(document.querySelector('[data-testid="batch-config-proposal"]')?.textContent).not.toContain('Rehearse selected records')
    expect(document.querySelector('[data-testid="batch-config-proposal-dynamic"]')).toBeNull()
    expect(document.querySelector('[data-testid="batch-config-proposal-names"]')).toBeNull()
    button('Load proposed settings').click()
    await flush()
    expect(ackBox()!.disabled).toBe(false)
    ackBox()!.click()
    await flush()
    button('Save configuration').click()
    await flush()
    expect(save).toHaveBeenCalledWith('sheet', expect.objectContaining({ definitionId: 'current-def' }))
    expect(JSON.stringify(save.mock.calls[0]?.[1])).not.toContain('role-secret')
  })
})

describe('template install navigation', () => {
  function mountInstall() {
    let api!: ReturnType<typeof useTemplateInstall>
    const host = document.createElement('div')
    document.body.append(host)
    app = createApp(defineComponent({
      setup() {
        api = useTemplateInstall()
        return () => h('div')
      },
    }))
    app.mount(host)
    return api
  }
  const template = {
    id: 'tpl', name: 'Ops', description: '', category: 'Ops', icon: 'T', color: '#000', sheets: [],
  } as MetaTemplate
  function installed(sheets: Array<Record<string, unknown>>) {
    return {
      template: { id: 'tpl', name: 'Ops' },
      base: { id: 'base_new', name: 'Ops Base' },
      sheets,
      fields: [],
      views: [{ id: 'view_new', sheetId: sheets[0]?.id, name: 'Grid', type: 'grid' }],
    }
  }

  it('routes only the opened sheet to batch setup and skips a superseded install', async () => {
    const api = mountInstall()
    const install = vi.spyOn(multitableClient, 'installTemplate')
    install.mockResolvedValueOnce(installed([
      { id: 'sheet_open', baseId: 'base_new', name: 'Open', batchWorkflowPending: true },
      { id: 'sheet_other', baseId: 'base_new', name: 'Other' },
    ]) as never)
    await api.installAndOpen(template)
    expect(routerPush).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: 'sheet_open', viewId: 'view_new' },
      query: { baseId: 'base_new', batchSetup: '1' },
    })

    routerPush.mockClear()
    install.mockResolvedValueOnce(installed([
      { id: 'sheet_plain', baseId: 'base_new', name: 'Plain' },
      { id: 'sheet_later', baseId: 'base_new', name: 'Later', batchWorkflowPending: true },
    ]) as never)
    await api.installAndOpen(template)
    expect(routerPush.mock.calls[0]?.[0]).toMatchObject({ query: { baseId: 'base_new' } })
    expect(routerPush.mock.calls[0]?.[0].query).not.toHaveProperty('batchSetup')

    routerPush.mockClear()
    install.mockResolvedValueOnce(installed([{ id: 'sheet_open', baseId: 'base_new', name: 'Open', batchWorkflowPending: true }]) as never)
    await api.installAndOpen(template, { isCurrent: () => false })
    expect(routerPush).not.toHaveBeenCalled()
  })
})
