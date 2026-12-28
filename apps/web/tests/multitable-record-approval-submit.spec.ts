/**
 * 记录级送审 前端 / Record-level approval submit — 多维表 × 审批 阶段二 PR 2b (design
 * docs/development/takeover-beiliao-20260821/multitable-approval-phase2-record-submit-design-20260915.md
 * §5, verification matrix §6 "前端" row).
 *
 * What this file pins (and what a mutation to each would break):
 *  1. The kebab entry is gated by BOTH the server-derived capability and a usable client — no
 *     `canSubmitApproval` ⇒ hidden (drop the `canSubmitApproval &&` half of the v-if ⇒ red), no
 *     `apiClient` ⇒ hidden (drop the `apiClient &&` half ⇒ red), both ⇒ shown.
 *  2. The template picker asks the SERVER for published templates (`{ status: 'published' }`), so a
 *     draft/archived template can never reach it — asserted on the mock's ARGUMENTS, not on a
 *     client-side filter of what happened to come back.
 *  3. A template carrying a field type the generic form cannot render REFUSES to submit and says so.
 *  4. A 409 surfaces the in-flight request number (link only where a router exists) instead of a
 *     generic failure.
 *  5. A success emits `approval-submitted` upward with the server's submission (the workbench toasts
 *     the request number off exactly that payload).
 *  6. The FROZEN MetaRecordDrawer compat shell forwards the new prop + emit 1:1 (design §2 item 10:
 *     a shell that silently drops them loses coverage for seven frozen specs).
 *
 * The client tier is covered here too (URL/body/normalization/409 typing) because those four methods
 * exist only for this surface.
 *
 * Round 2 (adversarial review) adds:
 *  7. The 409 identifiers are read off the REAL wire envelope, where the route nests them under
 *     `error.details` (routes/multitable-record-approvals.ts `fail()`); the flat shape stays supported
 *     as the legacy/tolerance case. Drop the `details` merge in `recordApprovalConflictFields` ⇒ red.
 *  8. The picker asks for the route's page-size CEILING (its default of 20 truncates silently) and says
 *     so when the answer fills it.
 *  9. A coded refusal renders LOCALIZED copy, not the route's fixed English sentence.
 * 10. The FROZEN shell re-emits `approval-submitted` (the prop half was pinned, the emit half was not).
 * 11. `aria-modal="true"` is backed by real focus/Esc behaviour.
 * 12. The inspector NEVER unmounts (MultitableWorkbench mounts it unconditionally), so the local
 *     `showApprovalSubmit` flag outlives any single record: a record that disappears under an OPEN
 *     dialog must not leave the flag set and auto-open the dialog against the NEXT record's id.
 *     Drop the `showApprovalSubmit.value = false` reset in the `props.record` watcher ⇒ red.
 *
 * R-43 A (owner 2026-10-12) adds:
 * 13. 显示条件: the dialog shows/hides fields with the approval centre's OWN evaluator over the TYPED
 *     values; hidden fields are not required, lose their draft, and are pruned from the payload; an
 *     unsupported field still refuses the whole template even when hidden; a rule-less template is
 *     unchanged.
 * 14. 发起人自选: a 422 APPROVAL_REQUESTER_CHOICE_REQUIRED renders localized guidance to the approval
 *     centre (link only where a router exists, no query), and the dialog predicts it before submit only
 *     when the served version IS the active one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import MetaRecordInspector from '../src/multitable/components/MetaRecordInspector.vue'
import MetaRecordDrawer from '../src/multitable/components/MetaRecordDrawer.vue'
import MetaRecordApprovalSubmitDialog from '../src/multitable/components/MetaRecordApprovalSubmitDialog.vue'
import * as approvalApi from '../src/approvals/api'
import {
  MultitableApiClient,
  isRecordApprovalInFlightError,
} from '../src/multitable/api/client'
import type { MetaField, MetaRecord, MetaRecordApprovalSubmission } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'

async function flushUi(cycles = 4) {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const FIELDS = [{ id: 'fld_title', name: 'Title', type: 'string' }] as unknown as MetaField[]
const RECORD = { id: 'rec_1', version: 3, data: { fld_title: 'Alpha' } } as unknown as MetaRecord

const PUBLISHED_TEMPLATES = [
  { id: 'tpl_leave', name: '请假申请', status: 'published' },
  { id: 'tpl_purchase', name: '采购申请', status: 'published' },
]

const SIMPLE_FORM = {
  id: 'tpl_leave',
  name: '请假申请',
  status: 'published',
  formFields: [
    { id: 'reason', type: 'text', label: '事由', required: true },
    { id: 'days', type: 'number', label: '天数' },
    // FIXTURE-ONLY type: the server's form-field type list has no `checkbox`, so a real template never
    // carries one. It is kept to exercise the dialog's boolean branch (submit shape: unchecked ⇒ `false` is sent).
    { id: 'urgent', type: 'checkbox', label: '加急' },
  ],
}

const UNSUPPORTED_FORM = {
  id: 'tpl_purchase',
  name: '采购申请',
  status: 'published',
  formFields: [
    { id: 'reason', type: 'text', label: '事由' },
    { id: 'items', type: 'detail', label: '明细' },
  ],
}

const SUBMISSION: MetaRecordApprovalSubmission = {
  id: 'sub_1',
  templateId: 'tpl_leave',
  status: 'pending',
  approvalInstanceId: 'inst_1',
  requestNo: 'AP-2026-0001',
  drift: { changed: false, changedFieldIds: [] },
}

function fakeApiClient(overrides: Record<string, unknown> = {}) {
  return {
    getRecordSubscriptionStatus: vi.fn().mockResolvedValue({ subscribed: false, subscription: null }),
    subscribeRecord: vi.fn().mockResolvedValue({ subscribed: true, subscription: null }),
    unsubscribeRecord: vi.fn().mockResolvedValue({ subscribed: false, subscription: null }),
    listRecordHistory: vi.fn().mockResolvedValue([]),
    listApprovalTemplates: vi.fn().mockResolvedValue({ data: PUBLISHED_TEMPLATES, total: 2 }),
    getApprovalTemplate: vi.fn().mockResolvedValue(SIMPLE_FORM),
    submitRecordApproval: vi.fn().mockResolvedValue(SUBMISSION),
    listRecordApprovals: vi.fn().mockResolvedValue({ submissions: [], hasMore: false }),
    ...overrides,
  }
}

const mountedApps: App[] = []

interface HarnessOptions {
  canSubmitApproval?: boolean
  withClient?: boolean
  client?: ReturnType<typeof fakeApiClient>
  sheetId?: string | undefined
  withRouter?: boolean
  onApprovalSubmitted?: (submission: MetaRecordApprovalSubmission) => void
  component?: typeof MetaRecordInspector | typeof MetaRecordDrawer
}

function mountInspector(options: HarnessOptions = {}): {
  container: HTMLElement
  app: App
  client: ReturnType<typeof fakeApiClient>
  router: Router | null
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const client = options.client ?? fakeApiClient()
  const component = options.component ?? MetaRecordInspector
  const app = createApp({
    render() {
      return h(component as never, {
        visible: true,
        record: RECORD,
        fields: FIELDS,
        canEdit: true,
        canComment: false,
        canDelete: false,
        sheetId: 'sheetId' in options ? options.sheetId : 'sheet_1',
        ...(options.withClient === false ? {} : { apiClient: client }),
        ...(options.canSubmitApproval === undefined ? {} : { canSubmitApproval: options.canSubmitApproval }),
        ...(options.onApprovalSubmitted ? { onApprovalSubmitted: options.onApprovalSubmitted } : {}),
      })
    },
  })
  let router: Router | null = null
  if (options.withRouter) {
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'home', component: { template: '<div />' } },
        { path: '/approvals/:id', name: 'approval-detail', component: { template: '<div />' } },
        { path: '/approvals/new/:templateId', name: 'approval-create', component: { template: '<div />' } },
      ],
    })
    app.use(router)
  }
  app.mount(container)
  mountedApps.push(app)
  return { container, app, client, router }
}

async function openKebab(root: HTMLElement) {
  const trigger = root.querySelector<HTMLButtonElement>('[data-testid="record-inspector-menu"]')
  expect(trigger).not.toBeNull()
  trigger!.focus()
  // Same millisecond-stamp race the sibling drawer specs document (Vue's DOM event invoker drops a
  // click whose `_vts` equals the outer handler's `attached` stamp): let ≥1ms of real time elapse.
  const start = Date.now()
  for (let i = 0; i < 50 && Date.now() <= start; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 1))
  trigger!.click()
  await flushUi()
  for (let i = 0; i < 10 && !document.querySelector('.mt-menu'); i += 1) await flushUi()
  expect(document.querySelector('.mt-menu')).not.toBeNull()
}

const submitApprovalItem = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="record-inspector-submit-approval"]')
const dialog = () => document.querySelector<HTMLElement>('[data-testid="record-approval-dialog"]')
const submitBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')
const templateSelect = () => document.querySelector<HTMLSelectElement>('[data-testid="record-approval-template-select"]')

async function openDialog(container: HTMLElement) {
  await openKebab(container)
  const item = submitApprovalItem()
  expect(item).not.toBeNull()
  item!.click()
  await flushUi(6)
  expect(dialog()).not.toBeNull()
}

async function pickTemplate(templateId: string) {
  const select = templateSelect()
  expect(select).not.toBeNull()
  select!.value = templateId
  select!.dispatchEvent(new Event('change'))
  await flushUi(6)
}

function setFieldValue(fieldId: string, value: string) {
  const control = document.querySelector<HTMLInputElement>(`[data-testid="record-approval-field-${fieldId}"]`)
  expect(control).not.toBeNull()
  control!.value = value
  control!.dispatchEvent(new Event('input'))
}

afterEach(() => {
  while (mountedApps.length > 0) {
    try { mountedApps.pop()!.unmount() } catch { /* already unmounted */ }
  }
  document.body.innerHTML = ''
  useLocale().setLocale('en')
  vi.restoreAllMocks()
})

describe('batch workflow recipient preview', () => {
  it('rehearses repeatedly without reaching any creation callback, and discards stale previews on form edits', async () => {
    const preview = vi.fn().mockResolvedValue({ route: [{ nodeKey: 'handle', nodeLabel: 'Rehearsal route', assignees: [] }], truncated: false })
    const submitBatch = vi.fn()
    const client = fakeApiClient()
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never,
      previewOnly: true, submitBatch, previewBatch: preview, initialTemplateId: 'tpl_leave' }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8); setFieldValue('reason', 'Sample'); await flushUi()
    const submit = document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!
    for (let index = 0; index < 2; index++) { submit.click(); await flushUi(6) }
    expect(preview).toHaveBeenCalledTimes(2)
    expect(submitBatch).not.toHaveBeenCalled(); expect(client.submitRecordApproval).not.toHaveBeenCalled()
    expect(submit.textContent).toContain('Run again')
    expect(document.querySelector('[data-testid="batch-route-preview"]')).not.toBeNull()
    setFieldValue('reason', 'Changed sample'); await flushUi()
    expect(document.querySelector('[data-testid="batch-route-preview"]')).toBeNull()
    expect(submit.textContent).toContain('Run rehearsal')
  })

  it('uses the explicit published form loader, hiding managed owners while a newer draft exists', async () => {
    const client = fakeApiClient()
    const loadTemplate = vi.fn().mockResolvedValue({ ...SIMPLE_FORM, activeVersionId: 'active', latestVersionId: 'unpublished', servedVersionId: 'active',
      formFields: [...SIMPLE_FORM.formFields, { id: 'batch_handler_users', type: 'user', label: 'Managed owners', required: true }] })
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never,
      previewOnly: true, previewBatch: vi.fn(), loadTemplate, initialTemplateId: 'tpl_leave', managedFieldIds: ['batch_handler_users'] }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8)
    expect(client.getApprovalTemplate).not.toHaveBeenCalled()
    expect(loadTemplate).toHaveBeenCalledWith('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-template-draft-notice"]')).toBeNull()
    expect(document.body.textContent).not.toContain('Managed owners')
    setFieldValue('reason', 'Sample'); await flushUi()
    expect(document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.disabled).toBe(false)
  })

  it('fails closed when rehearsal has no callback instead of falling through to submission', async () => {
    const client = fakeApiClient()
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never, previewOnly: true, initialTemplateId: 'tpl_leave' }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8); setFieldValue('reason', 'Sample'); await flushUi()
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(client.submitRecordApproval).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Unable to rehearse')
  })

  it('loads the exact configured template when it is outside the first list page', async () => {
    const client = fakeApiClient({ listApprovalTemplates: vi.fn().mockResolvedValue({ data: [], total: 300 }),
      getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, id: 'configured', name: 'Configured workflow', status: 'published' }) })
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never,
      submitBatch: vi.fn(), initialTemplateId: 'configured', lockTemplate: true }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8)
    const select = document.querySelector<HTMLSelectElement>('[data-testid="record-approval-template-select"]')!
    expect(select.value).toBe('configured'); expect(select.disabled).toBe(true)
    expect(client.getApprovalTemplate).toHaveBeenCalledWith('configured')
    expect(document.querySelector('[data-testid="record-approval-field-reason"]')).not.toBeNull()
  })
  it('preselects the configured workflow, hides managed owners and previews actual groups through the batch callback', async () => {
    const batchGroups = [{ position: 0 }, { position: 2, pendingOverlap: { count: 3, latestSentAt: '2026-12-25T13:39:00Z' } }]
    const preview = vi.fn().mockResolvedValue({ batchGroups, route: [{ nodeKey: 'a:handle', nodeLabel: 'Group A', assignees: [{ id: 'a', name: 'Alex', assignmentType: 'user' }] }, { nodeKey: 'b:handle', nodeLabel: 'Group B', assignees: [{ id: 'b', name: 'Blair', assignmentType: 'user' }] }], truncated: false })
    const submitBatch = vi.fn().mockResolvedValue(undefined)
    const generic = vi.spyOn(approvalApi, 'previewApprovalRoute')
    const client = fakeApiClient({ getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, formFields: [...SIMPLE_FORM.formFields, { id: 'batch_handler_users', type: 'user', label: 'Managed owners', required: true }] }) })
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never, submitBatch, previewBatch: preview, initialTemplateId: 'tpl_leave', lockTemplate: true, managedFieldIds: ['batch_handler_users'] }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8)
    const select = document.querySelector<HTMLSelectElement>('[data-testid="record-approval-template-select"]')!
    expect(select.value).toBe('tpl_leave'); expect(select.disabled).toBe(true)
    expect(document.body.textContent).not.toContain('Managed owners')
    setFieldValue('reason', 'Owner batch'); await flushUi()
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(generic).not.toHaveBeenCalled(); expect(preview).toHaveBeenCalledWith({ templateId: 'tpl_leave', formData: { reason: 'Owner batch', urgent: false } })
    expect(document.querySelector('[data-testid="batch-route-preview"]')?.textContent).toContain('Blair')
    const notices = document.querySelectorAll('[data-testid="batch-pending-overlap"]')
    expect(notices).toHaveLength(1)
    expect(notices[0].textContent).toContain('Group 3 · 3 records are already in a pending workflow')
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(submitBatch).toHaveBeenCalledWith({ templateId: 'tpl_leave', formData: { reason: 'Owner batch', urgent: false } })
  })
  it('previews recipients without submitting and invalidates that preview when form values change', async () => {
    const preview = vi.spyOn(approvalApi, 'previewApprovalRoute').mockResolvedValue({ route: [{ nodeKey: 'handle', nodeLabel: 'Handle batch', assignees: [{ id: 'handler', name: 'Alex', assignmentType: 'user' }] }], truncated: false })
    const submitBatch = vi.fn().mockResolvedValue(undefined)
    const client = fakeApiClient()
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { visible: true, sheetId: 'sheet', recordId: '', client: client as never, submitBatch }) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(6); await pickTemplate('tpl_leave'); setFieldValue('reason', 'Batch request'); await flushUi()
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(preview).toHaveBeenCalledTimes(1)
    expect(submitBatch).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="batch-route-preview"]')?.textContent).toContain('Alex')
    setFieldValue('reason', 'Changed request'); await flushUi()
    expect(document.querySelector('[data-testid="batch-route-preview"]')).toBeNull()
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(preview).toHaveBeenCalledTimes(2)
    expect(submitBatch).not.toHaveBeenCalled()
    document.querySelector<HTMLButtonElement>('[data-testid="record-approval-submit"]')!.click(); await flushUi(6)
    expect(submitBatch).toHaveBeenCalledWith({ templateId: 'tpl_leave', formData: { reason: 'Changed request', urgent: false } })
    expect(client.submitRecordApproval).not.toHaveBeenCalled()
  })
})

describe('batch workflow auto preview', () => {
  const route = (name: string) => ({ route: [{ nodeKey: 'handle', nodeLabel: 'Handle', assignees: [{ id: 'handler', name, assignmentType: 'user' }] }], truncated: false })
  const pass = async (ms = 400) => { await vi.advanceTimersByTimeAsync(ms); await flushUi(6) }
  const text = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent
  const box = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="record-approval-field-${id}"]`)!
  async function open(extra: Record<string, unknown> = {}, client = fakeApiClient()) {
    vi.useFakeTimers()
    const props = reactive<Record<string, unknown>>({ visible: true, sheetId: 'sheet', recordId: '', client, initialTemplateId: 'tpl_leave',
      autoPreview: true, submitBatch: vi.fn().mockResolvedValue(undefined), previewBatch: vi.fn().mockResolvedValue(route('Alex')), ...extra })
    const app = createApp({ render: () => h(MetaRecordApprovalSubmitDialog, { ...props } as never) })
    const host = document.createElement('div'); document.body.append(host); app.mount(host); mountedApps.push(app)
    await flushUi(8)
    return { props, client, preview: props.previewBatch as ReturnType<typeof vi.fn>, submit: props.submitBatch as ReturnType<typeof vi.fn> }
  }
  afterEach(() => { vi.useRealTimers() })

  it('computes the recipients once the required fields are filled, and sends only on a click', async () => {
    const { preview, submit } = await open()
    expect(submitBtn()!.textContent).toContain('Confirm push')
    await pass()
    expect(submitBtn()!.disabled).toBe(true)
    expect(preview).not.toHaveBeenCalled()
    setFieldValue('reason', 'Ba'); await pass(200)
    setFieldValue('reason', 'Batch'); await pass(200)
    submitBtn()!.click(); await flushUi(6)
    expect(preview).not.toHaveBeenCalled()
    expect(submitBtn()!.textContent).toContain('Confirm push')
    expect(text('batch-route-pending')).toContain('Finding the recipients')
    await pass(200)
    expect(preview.mock.calls).toEqual([[{ templateId: 'tpl_leave', formData: { reason: 'Batch', urgent: false } }]])
    expect(text('batch-route-preview')).toContain('Alex')
    expect(submitBtn()!.disabled).toBe(false)
    await pass(5000)
    expect(submit).not.toHaveBeenCalled()
    submitBtn()!.click(); await flushUi(6)
    expect(submit.mock.calls).toEqual([[{ templateId: 'tpl_leave', formData: { reason: 'Batch', urgent: false } }]])
  })

  it('discards a preview of older content, then computes again, never two at a time', async () => {
    let finish!: (value: unknown) => void
    const { preview, submit } = await open()
    preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    setFieldValue('reason', 'Old'); await pass()
    expect(preview).toHaveBeenCalledTimes(1)
    setFieldValue('reason', 'New'); await pass(2000)
    expect(preview).toHaveBeenCalledTimes(1)
    finish(route('Old handler')); await flushUi(6)
    expect(text('batch-route-preview')).toBeUndefined()
    expect(submitBtn()!.disabled).toBe(true)
    await pass()
    expect(preview).toHaveBeenCalledTimes(2)
    expect(text('batch-route-preview')).toContain('Alex')
    setFieldValue('reason', 'Newer')
    // Before the page has even redrawn.
    submitBtn()!.click(); await flushUi(6)
    expect(submit).not.toHaveBeenCalled()
    expect(submitBtn()!.disabled).toBe(true)
  })

  it('keeps an accepted preview when an edit was undone while it was running', async () => {
    let finish!: (value: unknown) => void
    const { preview, submit } = await open()
    preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    preview.mockRejectedValue(new Error('A second calculation'))
    setFieldValue('reason', 'x'); await pass()
    setFieldValue('reason', 'xy'); await pass(100)
    setFieldValue('reason', 'x'); await pass(100)
    finish(route('Alex')); await flushUi(6)
    expect(submitBtn()!.disabled).toBe(false)
    await pass(2000)
    expect(preview).toHaveBeenCalledTimes(1)
    expect(text('record-approval-submit-error')).toBeUndefined()
    submitBtn()!.click(); await flushUi(6)
    expect(submit.mock.calls).toEqual([[{ templateId: 'tpl_leave', formData: { reason: 'x', urgent: false } }]])
  })

  it.each(['answers', 'fails'])('computes again when the workflow was switched and switched back before the first preview %s', async outcome => {
    let settle!: () => void
    const linkedTemplates = ['tpl_a', 'tpl_b'].map(id => ({ id, name: id, status: 'published' }))
    const { preview } = await open({ linkedTemplates, initialTemplateId: undefined },
      fakeApiClient({ getApprovalTemplate: vi.fn(async (id: string) => ({ ...SIMPLE_FORM, id, formFields: [] })) }))
    preview.mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'fails' ? reject(new Error('Reopen and review')) : resolve(route('Dropped by the caller'))
    }))
    const pick = async (id: string) => {
      const select = document.querySelector<HTMLSelectElement>('[data-testid="record-approval-template-select"]')!
      select.value = id; select.dispatchEvent(new Event('change')); await flushUi(6)
    }
    await pick('tpl_a'); await pass()
    expect(preview).toHaveBeenCalledTimes(1)
    await pick('tpl_b'); await pick('tpl_a'); await pass()
    settle(); await flushUi(6)
    expect(text('record-approval-submit-error')).toBeUndefined()
    expect(text('batch-route-preview')).toBeUndefined()
    expect(text('batch-route-pending')).toContain('Finding the recipients')
    expect(submitBtn()!.disabled).toBe(true)
    await pass()
    expect(preview.mock.calls.map(([body]) => body.templateId)).toEqual(['tpl_a', 'tpl_a'])
    expect(text('batch-route-preview')).toContain('Alex')
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('cannot be confirmed after a failure or without a human step, and says why', async () => {
    const { preview, submit } = await open()
    preview.mockRejectedValueOnce(new Error('Owner changed'))
    preview.mockResolvedValueOnce({ route: [], truncated: true })
    setFieldValue('reason', 'Batch'); await pass()
    expect(text('record-approval-submit-error')).toBe('Owner changed')
    expect(submitBtn()!.disabled).toBe(true)
    await pass(5000)
    expect(preview).toHaveBeenCalledTimes(1)
    document.querySelector<HTMLButtonElement>('[data-testid="batch-route-retry"]')!.click(); await flushUi(6)
    expect(preview).toHaveBeenCalledTimes(2)
    expect(text('record-approval-submit-error')).toBeUndefined()
    expect(text('batch-route-empty')).toContain('No human steps')
    expect(submitBtn()!.disabled).toBe(true)
    submitBtn()!.click(); await flushUi(6)
    expect(submit).not.toHaveBeenCalled()
  })

  it('stops computing when the dialog closes', async () => {
    const { props, preview } = await open()
    setFieldValue('reason', 'Batch'); await flushUi()
    props.visible = false; await pass(5000)
    expect(preview).not.toHaveBeenCalled()
  })

  it('leaves the two-click batch preview and the single-record submit alone', async () => {
    const batch = await open({ autoPreview: undefined })
    setFieldValue('reason', 'Batch'); await pass(5000)
    expect(batch.preview).not.toHaveBeenCalled()
    expect(submitBtn()!.textContent).toContain('Preview recipients')
    mountedApps.pop()!.unmount()
    const single = await open({ autoPreview: undefined, submitBatch: undefined, previewBatch: undefined, recordId: 'rec_1' })
    setFieldValue('reason', 'One'); await flushUi()
    submitBtn()!.click(); await flushUi(6)
    expect(single.client.submitRecordApproval).toHaveBeenCalledWith('sheet', 'rec_1', { templateId: 'tpl_leave', formData: { reason: 'One', urgent: false } })
  })

  const projectForm = (...fields: Array<Record<string, unknown>>) => fakeApiClient({ getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, formFields: fields }) })
  it('fills in the project number, follows the records until it is edited and sends what is in the box', async () => {
    const { props, submit } = await open({ projectNo: { value: 'P-1', mixed: false } }, projectForm({ id: 'number', type: 'text', label: '项目号', required: true }, { id: 'name', type: 'text', label: '项目名称' }))
    expect(box('number').value).toBe('P-1'); expect(box('name').value).toBe('')
    props.projectNo = { value: 'P-2', mixed: false }; await flushUi()
    expect(box('number').value).toBe('P-2')
    setFieldValue('number', 'typed'); await flushUi()
    props.projectNo = { value: 'P-3', mixed: false }; await flushUi()
    expect(box('number').value).toBe('typed')
    await pass(); submitBtn()!.click(); await flushUi(6)
    expect(submit).toHaveBeenCalledWith({ templateId: 'tpl_leave', formData: { number: 'typed' } })
  })

  it('leaves the project number empty for several projects, a second field of that name or a field that is not text', async () => {
    await open({ projectNo: { value: '', mixed: true } }, projectForm({ id: 'number', type: 'text', label: '项目号' }))
    expect(box('number').value).toBe('')
    expect(text('record-approval-project-mixed')).toContain('several projects')
    mountedApps.pop()!.unmount()
    for (const fields of [[{ id: 'number', type: 'text', label: '项目号' }, { id: 'again', type: 'text', label: '项目号' }], [{ id: 'number', type: 'number', label: '项目号' }]]) {
      await open({ projectNo: { value: '1', mixed: false } }, projectForm(...fields))
      expect(box('number').value).toBe('')
      mountedApps.pop()!.unmount()
    }
  })
})

describe('记录抽屉 送审 entry (kebab gating)', () => {
  it('hides the 送审 item when canSubmitApproval is absent (fail-closed default)', async () => {
    const { container } = mountInspector()
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
  })

  it('hides the 送审 item when canSubmitApproval is explicitly false', async () => {
    const { container } = mountInspector({ canSubmitApproval: false })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
  })

  it('hides the 送审 item when the capability is granted but no apiClient is mounted', async () => {
    // The router-less / client-less harness shape several FROZEN drawer specs use (design §2 item 10).
    const { container } = mountInspector({ canSubmitApproval: true, withClient: false })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
  })

  it('hides the 送审 item when the capability is granted but there is no sheetId', async () => {
    const { container } = mountInspector({ canSubmitApproval: true, sheetId: undefined })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
  })

  it('shows the 送审 item with capability + client + sheetId + record', async () => {
    const { container } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).not.toBeNull()
    expect(submitApprovalItem()!.textContent).toContain('Submit for approval')
  })

  it('renders no submit dialog until the kebab item is selected', async () => {
    const { container } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    expect(dialog()).toBeNull()
    await openDialog(container)
    expect(dialog()!.getAttribute('role')).toBe('dialog')
    expect(dialog()!.getAttribute('aria-label')).toBe('Submit for approval')
  })

  it('the FROZEN MetaRecordDrawer shell forwards canSubmitApproval 1:1 (design §2 item 10)', async () => {
    const { container } = mountInspector({ canSubmitApproval: true, component: MetaRecordDrawer })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).not.toBeNull()
  })

  it('the FROZEN shell keeps the entry hidden when the capability is absent', async () => {
    const { container } = mountInspector({ component: MetaRecordDrawer })
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
  })

  it('the FROZEN shell RE-EMITS approval-submitted 1:1 (delete the forwarding line ⇒ red)', async () => {
    // The prop half was already pinned above; without this case the shell could drop the emit and every
    // suite would stay green (design §2 item 10 asks for BOTH halves).
    const onApprovalSubmitted = vi.fn()
    const { container } = mountInspector({
      canSubmitApproval: true,
      component: MetaRecordDrawer,
      onApprovalSubmitted,
    })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    expect(onApprovalSubmitted).toHaveBeenCalledWith(SUBMISSION)
  })
})

describe('送审对话框 / MetaRecordApprovalSubmitDialog', () => {
  it('asks the SERVER for published templates only and lists exactly what came back', async () => {
    const { container, client } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    await openDialog(container)
    expect(client.listApprovalTemplates).toHaveBeenCalledTimes(1)
    // pageSize is the route's ceiling (MAX_APPROVAL_PAGE_SIZE): its DEFAULT of 20 would truncate the
    // picker silently, and this dialog has no paging and (by design) no free-text id fallback.
    expect(client.listApprovalTemplates).toHaveBeenCalledWith({ status: 'published', pageSize: 200 })
    const options = Array.from(templateSelect()!.querySelectorAll('option')).map((o) => o.value)
    // option[0] is the placeholder; the rest are exactly the roster the server returned.
    expect(options).toEqual(['', 'tpl_leave', 'tpl_purchase'])
  })

  it('shows the no-template / no-permission notice and NO free-text id input when the roster is empty', async () => {
    const client = fakeApiClient({ listApprovalTemplates: vi.fn().mockResolvedValue({ data: [], total: 0 }) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    expect(document.querySelector('[data-testid="record-approval-templates-unavailable"]')).not.toBeNull()
    expect(templateSelect()).toBeNull()
    // The design forbids degrading to a hand-typed template id: no text input anywhere in the dialog.
    expect(dialog()!.querySelectorAll('input[type="text"], input:not([type])')).toHaveLength(0)
  })

  it('shows the same notice when the roster read is refused (403)', async () => {
    const forbidden = Object.assign(new Error('forbidden'), { status: 403 })
    const client = fakeApiClient({ listApprovalTemplates: vi.fn().mockRejectedValue(forbidden) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    expect(document.querySelector('[data-testid="record-approval-templates-unavailable"]')).not.toBeNull()
    expect(submitBtn()!.disabled).toBe(true)
  })

  it('loads the picked template form and enables submit once every required field is filled', async () => {
    const { container, client } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    await openDialog(container)
    expect(client.getApprovalTemplate).not.toHaveBeenCalled()
    await pickTemplate('tpl_leave')
    expect(client.getApprovalTemplate).toHaveBeenCalledWith('tpl_leave')
    expect(submitBtn()!.disabled).toBe(true)
    expect(document.querySelector('[data-testid="record-approval-required-notice"]')).not.toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('a template with an unsupported field type disables submit and says why', async () => {
    const client = fakeApiClient({ getApprovalTemplate: vi.fn().mockResolvedValue(UNSUPPORTED_FORM) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_purchase')
    expect(document.querySelector('[data-testid="record-approval-unsupported-notice"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="record-approval-field-unsupported-items"]')).not.toBeNull()
    // The row still has a real label target: an unsupported field renders no control, so the <label for>
    // pointed at nothing at all until the notice span took the control id.
    const unsupportedRow = document.querySelector('[data-testid="record-approval-field-unsupported-items"]')!
    const label = Array.from(dialog()!.querySelectorAll('label')).find((node) => node.textContent?.includes('明细'))!
    expect(label.getAttribute('for')).toBe(unsupportedRow.id)
    expect(unsupportedRow.id).not.toBe('')
    expect(submitBtn()!.disabled).toBe(true)
    // Even filling the supported field does not unlock it.
    setFieldValue('reason', '采购')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(true)
  })

  it('submits { templateId, formData } and emits approval-submitted with the server submission', async () => {
    const onApprovalSubmitted = vi.fn()
    const { container, client } = mountInspector({ canSubmitApproval: true, onApprovalSubmitted })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    setFieldValue('days', '2')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    expect(client.submitRecordApproval).toHaveBeenCalledWith('sheet_1', 'rec_1', {
      templateId: 'tpl_leave',
      formData: { reason: '年假', days: 2, urgent: false },
    })
    expect(onApprovalSubmitted).toHaveBeenCalledWith(SUBMISSION)
    // Success closes the dialog (the inspector owns the open state).
    await flushUi()
    expect(dialog()).toBeNull()
  })

  it('409 shows the in-flight notice with the request number (no router ⇒ no link, no crash)', async () => {
    const conflict = Object.assign(new Error('in flight'), { status: 409 })
    conflict.name = 'MultitableRecordApprovalInFlightError'
    Object.assign(conflict, { code: 'RECORD_APPROVAL_IN_FLIGHT', approvalInstanceId: 'inst_9', requestNo: 'AP-2026-0009' })
    const onApprovalSubmitted = vi.fn()
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(conflict) })
    const { container } = mountInspector({ canSubmitApproval: true, client, onApprovalSubmitted })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const notice = document.querySelector('[data-testid="record-approval-in-flight-notice"]')
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('already in approval')
    expect(document.querySelector('[data-testid="record-approval-in-flight-request-no"]')!.textContent).toBe('AP-2026-0009')
    // Router-less mount: the instance link is suppressed by the hasRouter guard, the notice still shows.
    expect(document.querySelector('[data-testid="record-approval-in-flight-link"]')).toBeNull()
    expect(onApprovalSubmitted).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()
  })

  it('409 renders the instance link when a router IS present', async () => {
    const conflict = Object.assign(new Error('in flight'), { status: 409 })
    conflict.name = 'MultitableRecordApprovalInFlightError'
    Object.assign(conflict, { approvalInstanceId: 'inst_9', requestNo: 'AP-2026-0009' })
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(conflict) })
    const { container } = mountInspector({ canSubmitApproval: true, client, withRouter: true })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const link = document.querySelector<HTMLAnchorElement>('[data-testid="record-approval-in-flight-link"]')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe('/approvals/inst_9')
  })

  it('a CODED refusal renders localized copy, not the route\'s English sentence', async () => {
    // The route's refusals are fixed English strings ('Insufficient permissions'), which the shared
    // client surfaces as `error.message`; a zh operator must not read that.
    useLocale().setLocale('zh-CN')
    const denied = Object.assign(new Error('Insufficient permissions'), {
      status: 403,
      code: 'RECORD_APPROVAL_PERMISSION_DENIED',
    })
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(denied) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const notice = document.querySelector('[data-testid="record-approval-submit-error"]')!
    expect(notice.textContent).toContain('没有送审权限')
    expect(notice.textContent).not.toContain('Insufficient permissions')
  })

  // B1 (2026-09-15): APPROVAL_ORG_UNRESOLVED (approval-instance-org-derivation.ts, surfaced through
  // ApprovalProductService.createApproval → mapCreateApprovalFailure, passed through verbatim) had NO
  // entry in RECORD_APPROVAL_ERROR_LABELS, so the dialog fell back to the route's fixed English sentence
  // ("Approval creation was rejected") even in a zh UI. Before the fix this test's `.toContain('请联系
  // 管理员')` assertion fails and the English fallback assertion below fails to fail.
  it('a CODED APPROVAL_ORG_UNRESOLVED refusal renders actionable localized copy, not the route\'s English sentence', async () => {
    useLocale().setLocale('zh-CN')
    const orgUnresolved = Object.assign(new Error('Approval creation was rejected'), {
      status: 422,
      code: 'APPROVAL_ORG_UNRESOLVED',
    })
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(orgUnresolved) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const notice = document.querySelector('[data-testid="record-approval-submit-error"]')!
    expect(notice.textContent).toContain('请联系管理员')
    expect(notice.textContent).not.toContain('Approval creation was rejected')
  })

  it('a VALIDATION_ERROR (form does not match the template) is localized too', async () => {
    useLocale().setLocale('zh-CN')
    const invalid = Object.assign(new Error('Approval creation was rejected'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    })
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(invalid) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    expect(document.querySelector('[data-testid="record-approval-submit-error"]')!.textContent)
      .toContain('表单内容不符合模板要求')
  })

  it('warns when the template has an unpublished draft (the form shown is not the form validated)', async () => {
    const client = fakeApiClient({
      getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, activeVersionId: 'v1', latestVersionId: 'v2' }),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    expect(document.querySelector('[data-testid="record-approval-template-draft-notice"]')).toBeNull()
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-template-draft-notice"]')).not.toBeNull()
    // It is a WARNING, not a block: the server still owns the verdict.
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('says so when the published roster fills the page-size ceiling (no paging, no id fallback)', async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: `tpl_${i}`, name: `T${i}`, status: 'published' }))
    const client = fakeApiClient({ listApprovalTemplates: vi.fn().mockResolvedValue({ data: many, total: 200 }) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    expect(document.querySelector('[data-testid="record-approval-templates-truncated"]')).not.toBeNull()
  })

  it('does NOT cry truncation when the roster fits', async () => {
    const { container } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    await openDialog(container)
    expect(document.querySelector('[data-testid="record-approval-templates-truncated"]')).toBeNull()
  })

  it('backs its aria-modal promise: focus lands inside, Esc closes only the dialog', async () => {
    const { container } = mountInspector({ canSubmitApproval: true })
    await flushUi()
    await openDialog(container)
    const modal = dialog()!
    expect(modal.contains(document.activeElement)).toBe(true)
    modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushUi(6)
    expect(dialog()).toBeNull()
    // The drawer itself is still open: Esc in the modal closed the modal only.
    expect(container.querySelector('[data-testid="record-inspector-menu"]')).not.toBeNull()
  })

  it('a non-409 failure shows the plain submit error, never the in-flight notice', async () => {
    const client = fakeApiClient({
      submitRecordApproval: vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { status: 500 })),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    expect(document.querySelector('[data-testid="record-approval-in-flight-notice"]')).toBeNull()
    expect(document.querySelector('[data-testid="record-approval-submit-error"]')!.textContent).toContain('boom')
  })
})

describe('client tier — the four record-approval methods', () => {
  function clientWith(fetchFn: ReturnType<typeof vi.fn>) {
    return new MultitableApiClient({ fetchFn: fetchFn as never })
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  it('listApprovalTemplates() with no argument keeps the pre-existing unfiltered URL (#5747 re-wrap intact)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({ data: PUBLISHED_TEMPLATES, total: 2 }))
    const result = await clientWith(fetchFn).listApprovalTemplates()
    expect(fetchFn).toHaveBeenCalledWith('/api/approval-templates')
    expect(result).toEqual({ data: PUBLISHED_TEMPLATES, total: 2 })
  })

  it('listApprovalTemplates({ status }) sends the status as a SERVER query parameter', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({ data: PUBLISHED_TEMPLATES, total: 2 }))
    await clientWith(fetchFn).listApprovalTemplates({ status: 'published' })
    expect(fetchFn).toHaveBeenCalledWith('/api/approval-templates?status=published')
  })

  it('getApprovalTemplate normalizes the active version form schema and drops values (no defaultValue)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      data: {
        id: 'tpl_leave',
        name: '请假申请',
        status: 'published',
        formSchema: {
          fields: [
            { id: 'reason', type: 'text', label: '事由', required: true, defaultValue: '上次填的' },
            { id: 'kind', type: 'select', label: '类型', options: [{ label: '年假', value: 'annual' }] },
            { type: 'text', label: 'no id — dropped' },
          ],
        },
      },
    }))
    const detail = await clientWith(fetchFn).getApprovalTemplate('tpl_leave')
    expect(fetchFn).toHaveBeenCalledWith('/api/approval-templates/tpl_leave')
    expect(detail.id).toBe('tpl_leave')
    expect(detail.formFields).toEqual([
      { id: 'reason', type: 'text', label: '事由', required: true },
      { id: 'kind', type: 'select', label: '类型', options: [{ label: '年假', value: 'annual' }] },
    ])
    expect(JSON.stringify(detail)).not.toContain('上次填的')
  })

  it('submitRecordApproval POSTs to the record-scoped route and normalizes the submission', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      data: { submission: { id: 'sub_1', templateId: 'tpl_leave', status: 'pending', approvalInstanceId: 'inst_1', requestNo: 'AP-1', recordVersionAtSubmit: 3 } },
    }))
    const submission = await clientWith(fetchFn).submitRecordApproval('sheet_1', 'rec_1', {
      templateId: 'tpl_leave',
      formData: { reason: 'x' },
    })
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('/api/multitable/sheets/sheet_1/records/rec_1/approvals')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ templateId: 'tpl_leave', formData: { reason: 'x' } })
    expect(submission).toEqual({
      id: 'sub_1',
      templateId: 'tpl_leave',
      status: 'pending',
      approvalInstanceId: 'inst_1',
      requestNo: 'AP-1',
      recordVersionAtSubmit: 3,
      drift: { changed: false, changedFieldIds: [] },
    })
  })

  it('reads the 409 identifiers out of the REAL envelope (error.details), not just a flat body', async () => {
    // routes/multitable-record-approvals.ts `fail()` nests them: { ok, error: { code, message, details } },
    // with details = { submissionId, approvalInstanceId, requestNo, status } (pinned by the backend's own
    // unit test). Reading only the flat keys made the dialog's request number + link dead in production.
    const fetchFn = vi.fn().mockResolvedValue(json({
      ok: false,
      error: {
        code: 'RECORD_APPROVAL_IN_FLIGHT',
        message: 'This record already has an in-flight approval for this template',
        details: { submissionId: 'sub_x', approvalInstanceId: 'inst_9', requestNo: 'AP-9', status: 'pending' },
      },
    }, 409))
    await expect(clientWith(fetchFn).submitRecordApproval('sheet_1', 'rec_1', { templateId: 't', formData: {} }))
      .rejects.toSatisfy((error: unknown) => {
        if (!isRecordApprovalInFlightError(error)) return false
        return error.status === 409
          && error.code === 'RECORD_APPROVAL_IN_FLIGHT'
          && error.approvalInstanceId === 'inst_9'
          && error.requestNo === 'AP-9'
      })
  })

  it('getApprovalTemplate keeps the two version ids (draft-vs-active divergence is detectable)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      data: { id: 'tpl_leave', status: 'published', activeVersionId: 'v1', latestVersionId: 'v2', formSchema: { fields: [] } },
    }))
    const detail = await clientWith(fetchFn).getApprovalTemplate('tpl_leave')
    expect(detail.activeVersionId).toBe('v1')
    expect(detail.latestVersionId).toBe('v2')
  })

  it('listApprovalTemplates({ status, pageSize }) sends the page size the picker asked for', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({ data: PUBLISHED_TEMPLATES, total: 2 }))
    await clientWith(fetchFn).listApprovalTemplates({ status: 'published', pageSize: 200 })
    expect(fetchFn).toHaveBeenCalledWith('/api/approval-templates?status=published&pageSize=200')
  })

  it('maps 409 to the typed in-flight error carrying approvalInstanceId/requestNo (flat legacy body)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      error: { code: 'RECORD_APPROVAL_IN_FLIGHT', message: '已在审批中', approvalInstanceId: 'inst_9', requestNo: 'AP-9' },
    }, 409))
    await expect(clientWith(fetchFn).submitRecordApproval('sheet_1', 'rec_1', { templateId: 't', formData: {} }))
      .rejects.toSatisfy((error: unknown) => {
        if (!isRecordApprovalInFlightError(error)) return false
        return error.status === 409
          && error.code === 'RECORD_APPROVAL_IN_FLIGHT'
          && error.approvalInstanceId === 'inst_9'
          && error.requestNo === 'AP-9'
      })
  })

  it('a non-409 submit failure stays a plain MultitableApiError (not the in-flight type)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({ error: { code: 'RECORD_APPROVAL_PERMISSION_DENIED' } }, 403))
    await expect(clientWith(fetchFn).submitRecordApproval('sheet_1', 'rec_1', { templateId: 't', formData: {} }))
      .rejects.toSatisfy((error: unknown) => !isRecordApprovalInFlightError(error) && (error as { status?: number }).status === 403)
  })

  it('listRecordApprovals GETs the same route and normalizes drift (ids only, never values)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      data: {
        submissions: [
          { id: 'sub_1', templateId: 'tpl_leave', templateName: '请假申请', status: 'pending', requestNo: 'AP-1', submittedBy: 'u1', createdAt: '2026-09-15T02:00:00.000Z', drift: { changed: true, changedFieldIds: ['fld_a', 'fld_b'] } },
          { id: 'sub_0', templateId: 'tpl_leave', status: 'approved', drift: { changed: false, changedFieldIds: [] } },
          { notASubmission: true },
        ],
      },
    }))
    const page = await clientWith(fetchFn).listRecordApprovals('sheet_1', 'rec_1')
    // No `?limit=` when the caller asked for none: an empty/garbage one is "said nothing" on the server
    // (clampRecordApprovalListLimit) and must not be sent as a page size the UI did not choose.
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet_1/records/rec_1/approvals')
    expect(page.submissions).toHaveLength(2)
    expect(page.submissions[0].drift).toEqual({ changed: true, changedFieldIds: ['fld_a', 'fld_b'] })
    expect(page.submissions[1].drift).toEqual({ changed: false, changedFieldIds: [] })
    // hasMore ABSENT => false: an old server must not make the panel claim a truncation it cannot prove.
    expect(page.hasMore).toBe(false)
  })

  it('listRecordApprovals forwards ?limit= and returns the server hasMore (backend #5763)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      data: {
        submissions: [{ id: 'sub_1', templateId: 'tpl_leave', status: 'approved', error: 'RECORD_APPROVAL_NOTIFICATION_FAILED', drift: { changed: false, changedFieldIds: [] } }],
        hasMore: true,
      },
    }))
    const page = await clientWith(fetchFn).listRecordApprovals('sheet_1', 'rec_1', { limit: 20 })
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet_1/records/rec_1/approvals?limit=20')
    expect(page.hasMore).toBe(true)
    // The ROW error code survives normalisation - the panel renders its marker from this, by CODE.
    expect(page.submissions[0].error).toBe('RECORD_APPROVAL_NOTIFICATION_FAILED')
  })

  it('a non-positive / non-finite limit is NOT sent, and a non-boolean hasMore is not believed', async () => {
    // A fresh Response per call: a Response body can only be read once.
    const fetchFn = vi.fn().mockImplementation(async () => json({ data: { submissions: [], hasMore: 'yes' } }))
    const page = await clientWith(fetchFn).listRecordApprovals('sheet_1', 'rec_1', { limit: 0 })
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet_1/records/rec_1/approvals')
    expect(page.hasMore).toBe(false)
    await clientWith(fetchFn).listRecordApprovals('sheet_1', 'rec_1', { limit: Number.NaN })
    expect(fetchFn).toHaveBeenLastCalledWith('/api/multitable/sheets/sheet_1/records/rec_1/approvals')
  })
})

describe('reactivity of the capability prop', () => {
  it('flipping canSubmitApproval false → true reveals the entry without a remount', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const canSubmitApproval = ref(false)
    const client = fakeApiClient()
    const app = createApp({
      render() {
        return h(MetaRecordInspector, {
          visible: true,
          record: RECORD,
          fields: FIELDS,
          canEdit: true,
          canComment: false,
          canDelete: false,
          sheetId: 'sheet_1',
          apiClient: client as never,
          canSubmitApproval: canSubmitApproval.value,
        })
      },
    })
    app.mount(container)
    mountedApps.push(app)
    await flushUi()
    await openKebab(container)
    expect(submitApprovalItem()).toBeNull()
    canSubmitApproval.value = true
    await flushUi()
    expect(submitApprovalItem()).not.toBeNull()
  })
})

describe('选中记录消失时的对话框状态 / dialog state across a record switch', () => {
  it('a record that vanishes while the 送审 dialog is OPEN does not re-open it against the NEXT record', async () => {
    // Why this is not theoretical: MultitableWorkbench.vue mounts this shell with NO `v-if` at the call
    // site (only the shell's own root carries `v-if="visible"`), so the instance — and the local
    // `showApprovalSubmit` ref — lives for the whole workbench session. The dialog itself IS `v-if`-gated
    // on `record`, so a realtime delete (or the workbench clearing the selection) sets `record` to null
    // and DESTROYS the dialog without its `@close` ever running. The flag stays `true`; the next record
    // re-satisfies the `v-if` and the dialog reappears unasked, now carrying `:record-id="record.id"` of a
    // record the user never chose — one confirm away from 送审 on the wrong row.
    const container = document.createElement('div')
    document.body.appendChild(container)
    const record = ref<MetaRecord | null>(RECORD)
    const client = fakeApiClient()
    const app = createApp({
      render() {
        return h(MetaRecordInspector, {
          visible: true,
          record: record.value,
          fields: FIELDS,
          canEdit: true,
          canComment: false,
          canDelete: false,
          sheetId: 'sheet_1',
          apiClient: client as never,
          canSubmitApproval: true,
        })
      },
    })
    app.mount(container)
    mountedApps.push(app)
    await flushUi()

    await openDialog(container)
    expect(dialog()).not.toBeNull()

    // The record disappears underneath the open dialog.
    record.value = null
    await flushUi(6)
    expect(dialog()).toBeNull()

    // The next record arrives. Without the reset in the `props.record` watcher the dialog is back.
    record.value = { id: 'rec_2', version: 1, data: { fld_title: 'Beta' } } as unknown as MetaRecord
    await flushUi(6)
    expect(dialog()).toBeNull()
    expect(templateSelect()).toBeNull()

    // The entry is not broken by the reset — opening it deliberately for rec_2 still works.
    await openDialog(container)
    expect(dialog()).not.toBeNull()
  })

  it('an id-EQUAL record replacement (a background re-read) leaves an open dialog alone', async () => {
    // The other half of the line: the grid hands the shell a fresh `record` object for the SAME row
    // after any patch/re-read. Resetting on every replacement (rather than on an id change) would slam
    // a half-filled 送审 form shut on an unrelated background refresh.
    const container = document.createElement('div')
    document.body.appendChild(container)
    const record = ref<MetaRecord | null>(RECORD)
    const client = fakeApiClient()
    const app = createApp({
      render() {
        return h(MetaRecordInspector, {
          visible: true,
          record: record.value,
          fields: FIELDS,
          canEdit: true,
          canComment: false,
          canDelete: false,
          sheetId: 'sheet_1',
          apiClient: client as never,
          canSubmitApproval: true,
        })
      },
    })
    app.mount(container)
    mountedApps.push(app)
    await flushUi()

    await openDialog(container)
    expect(dialog()).not.toBeNull()

    record.value = { id: 'rec_1', version: 4, data: { fld_title: 'Alpha 2' } } as unknown as MetaRecord
    await flushUi(6)
    expect(dialog()).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------
// R-43 A — 显示条件 / visibility rules in the record submit dialog.
// ---------------------------------------------------------------------------------------------------

const VISIBILITY_FORM = {
  id: 'tpl_leave',
  name: '请假申请',
  status: 'published',
  formFields: [
    {
      id: 'kind', type: 'select', label: '类型', required: true,
      options: [{ label: '年假', value: 'annual' }, { label: '病假', value: 'sick' }, { label: '事假', value: 'personal' }],
    },
    { id: 'cert', type: 'text', label: '病假证明', required: true, visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'sick' } },
    { id: 'certMissing', type: 'text', label: '无证明说明', required: true, visibilityRule: { fieldId: 'cert', operator: 'isEmpty' } },
    { id: 'scope', type: 'text', label: '假期范围', visibilityRule: { fieldId: 'kind', operator: 'in', values: ['annual', 'personal'] } },
    { id: 'days', type: 'number', label: '天数' },
    { id: 'longNote', type: 'text', label: '长假说明', required: true, visibilityRule: { fieldId: 'days', operator: 'eq', value: 5 } },
    // A legacy rule authored with the STRING '5' against a number field: the server compares with ===
    // against the number it receives, so it never matches — the dialog must agree (no silent loosening).
    { id: 'legacyNote', type: 'text', label: '旧规则说明', visibilityRule: { fieldId: 'days', operator: 'eq', value: '5' } },
    { id: 'reasonText', type: 'text', label: '事由' },
    { id: 'otherNote', type: 'text', label: '其他说明', visibilityRule: { fieldId: 'reasonText', operator: 'eq', value: '其他' } },
    // FIXTURE-ONLY type (the server never serves `checkbox`, see SIMPLE_FORM): it pins the
    // submit-time prune layer, which for real types sits behind the hide-clears-draft watcher.
    { id: 'proof', type: 'checkbox', label: '已附证明', visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'sick' } },
  ],
}

const fieldControl = (fieldId: string) =>
  document.querySelector<HTMLInputElement>(`[data-testid="record-approval-field-${fieldId}"]`)

function setSelectValue(fieldId: string, value: string) {
  const control = document.querySelector<HTMLSelectElement>(`[data-testid="record-approval-field-${fieldId}"]`)
  expect(control).not.toBeNull()
  control!.value = value
  control!.dispatchEvent(new Event('change'))
}

async function openVisibilityForm(form: unknown = VISIBILITY_FORM) {
  const client = fakeApiClient({ getApprovalTemplate: vi.fn().mockResolvedValue(form) })
  const { container } = mountInspector({ canSubmitApproval: true, client })
  await flushUi()
  await openDialog(container)
  await pickTemplate('tpl_leave')
  return client
}

async function submitAndCapture(client: ReturnType<typeof fakeApiClient>) {
  submitBtn()!.click()
  await flushUi(8)
  const lastCall = client.submitRecordApproval.mock.calls.at(-1) as unknown[] | undefined
  return lastCall?.[2] as { templateId: string; formData: Record<string, unknown> } | undefined
}

describe('显示条件 / visibility rules in the record submit dialog (R-43 A)', () => {
  it('single-select eq: the dependent field appears only for the matching option (rule-less fields always shown)', async () => {
    await openVisibilityForm()
    expect(fieldControl('cert')).toBeNull()
    for (const always of ['kind', 'days', 'reasonText']) expect(fieldControl(always)).not.toBeNull()
    setSelectValue('kind', 'sick')
    await flushUi()
    expect(fieldControl('cert')).not.toBeNull()
    const certLabel = Array.from(dialog()!.querySelectorAll('label')).find((node) => node.textContent?.includes('病假证明'))!
    expect(certLabel.textContent).toContain('*')
    setSelectValue('kind', 'annual')
    await flushUi()
    expect(fieldControl('cert')).toBeNull()
    for (const always of ['kind', 'days', 'reasonText']) expect(fieldControl(always)).not.toBeNull()
  })

  it('single-select in: shown for any listed option, hidden otherwise and when empty', async () => {
    await openVisibilityForm()
    expect(fieldControl('scope')).toBeNull()
    setSelectValue('kind', 'annual')
    await flushUi()
    expect(fieldControl('scope')).not.toBeNull()
    setSelectValue('kind', 'personal')
    await flushUi()
    expect(fieldControl('scope')).not.toBeNull()
    setSelectValue('kind', 'sick')
    await flushUi()
    expect(fieldControl('scope')).toBeNull()
    setSelectValue('kind', '')
    await flushUi()
    expect(fieldControl('scope')).toBeNull()
  })

  it('number rules compare the TYPED value (5), not the string draft (\'5\') — same as the server', async () => {
    await openVisibilityForm()
    setFieldValue('days', '5')
    await flushUi()
    expect(fieldControl('longNote')).not.toBeNull()
    // Negative control: a legacy string-valued rule does NOT match the number 5 (server agrees).
    expect(fieldControl('legacyNote')).toBeNull()
    setFieldValue('days', '4')
    await flushUi()
    expect(fieldControl('longNote')).toBeNull()
    expect(fieldControl('legacyNote')).toBeNull()
  })

  it('text eq: exact match shows, any other text hides', async () => {
    await openVisibilityForm()
    expect(fieldControl('otherNote')).toBeNull()
    setFieldValue('reasonText', '其他')
    await flushUi()
    expect(fieldControl('otherNote')).not.toBeNull()
    setFieldValue('reasonText', '其它')
    await flushUi()
    expect(fieldControl('otherNote')).toBeNull()
  })

  it('dependency chain: a field whose dependency is hidden is hidden too, even if its own rule would hold', async () => {
    await openVisibilityForm()
    setSelectValue('kind', 'sick')
    await flushUi()
    // cert visible and empty ⇒ certMissing (isEmpty) visible
    expect(fieldControl('cert')).not.toBeNull()
    expect(fieldControl('certMissing')).not.toBeNull()
    setFieldValue('cert', '诊断书')
    await flushUi()
    expect(fieldControl('certMissing')).toBeNull()
    setSelectValue('kind', 'annual')
    await flushUi()
    // cert is hidden (and its value is empty, so isEmpty WOULD hold) — certMissing must still be hidden.
    expect(fieldControl('cert')).toBeNull()
    expect(fieldControl('certMissing')).toBeNull()
  })

  it('hidden required fields are not required: submit unlocks once the VISIBLE required ones are filled', async () => {
    await openVisibilityForm()
    // kind (required, visible) is empty ⇒ blocked
    expect(submitBtn()!.disabled).toBe(true)
    expect(document.querySelector('[data-testid="record-approval-required-notice"]')).not.toBeNull()
    setSelectValue('kind', 'annual')
    await flushUi()
    // cert / certMissing / longNote are required but hidden
    expect(submitBtn()!.disabled).toBe(false)
    expect(document.querySelector('[data-testid="record-approval-required-notice"]')).toBeNull()
    // a visible required field still blocks
    setSelectValue('kind', 'sick')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(true)
  })

  it('a hidden field loses its value: hide → re-show comes back empty, and hidden values are never sent', async () => {
    const client = await openVisibilityForm()
    setSelectValue('kind', 'sick')
    await flushUi()
    setFieldValue('cert', '诊断书')
    await flushUi()
    setSelectValue('kind', 'annual')
    await flushUi()
    setSelectValue('kind', 'sick')
    await flushUi()
    expect(fieldControl('cert')!.value).toBe('')
    // cert is required again and empty
    expect(submitBtn()!.disabled).toBe(true)
    setSelectValue('kind', 'annual')
    await flushUi()
    const body = await submitAndCapture(client)
    expect(body).toEqual({ templateId: 'tpl_leave', formData: { kind: 'annual' } })
  })

  it('a hidden checkbox is pruned — no `false` is sent for a field the actor never saw', async () => {
    const client = await openVisibilityForm()
    setSelectValue('kind', 'annual')
    await flushUi()
    const body = await submitAndCapture(client)
    expect(body!.formData).not.toHaveProperty('proof')
  })

  it('a VISIBLE unchecked checkbox still sends false (pre-existing behaviour kept)', async () => {
    const client = await openVisibilityForm()
    setSelectValue('kind', 'sick')
    await flushUi()
    setFieldValue('cert', '诊断书')
    await flushUi()
    const body = await submitAndCapture(client)
    expect(body!.formData).toEqual({ kind: 'sick', cert: '诊断书', proof: false })
  })

  it('a rule-less template is unchanged: every field rendered, same payload as before', async () => {
    const client = await openVisibilityForm(SIMPLE_FORM)
    for (const id of ['reason', 'days', 'urgent']) expect(fieldControl(id)).not.toBeNull()
    setFieldValue('reason', '年假')
    setFieldValue('days', '2')
    await flushUi()
    const body = await submitAndCapture(client)
    expect(body).toEqual({ templateId: 'tpl_leave', formData: { reason: '年假', days: 2, urgent: false } })
  })

  it('an unsupported field still refuses the whole template even while its rule hides it', async () => {
    await openVisibilityForm({
      id: 'tpl_leave',
      formFields: [
        { id: 'kind', type: 'select', label: '类型', options: [{ label: '年假', value: 'annual' }, { label: '病假', value: 'sick' }] },
        { id: 'items', type: 'detail', label: '明细', visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'sick' } },
      ],
    })
    setSelectValue('kind', 'annual')
    await flushUi()
    expect(document.querySelector('[data-testid="record-approval-unsupported-notice"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="record-approval-field-unsupported-items"]')).not.toBeNull()
    expect(submitBtn()!.disabled).toBe(true)
  })
})

describe('发起人自选 / requester choice in the record submit dialog (R-43 A)', () => {
  const requesterChoiceRefusal = () => Object.assign(new Error('Approval creation was rejected'), {
    status: 422,
    code: 'APPROVAL_REQUESTER_CHOICE_REQUIRED',
  })

  it('422 APPROVAL_REQUESTER_CHOICE_REQUIRED renders Chinese guidance, not the English sentence (no router ⇒ no link)', async () => {
    useLocale().setLocale('zh-CN')
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(requesterChoiceRefusal()) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const notice = document.querySelector('[data-testid="record-approval-requester-choice-notice"]')
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('发起人自选')
    expect(notice!.textContent).toContain('审批中心')
    expect(notice!.textContent).toContain('不会关联到本记录')
    expect(dialog()!.textContent).not.toContain('Approval creation was rejected')
    expect(document.querySelector('[data-testid="record-approval-submit-error"]')).toBeNull()
    expect(document.querySelector('[data-testid="record-approval-requester-choice-link"]')).toBeNull()
    // Resubmitting from here can never succeed.
    expect(submitBtn()!.disabled).toBe(true)
  })

  it('English locale + router: the guidance is English and links to the approval-centre start page with NO query', async () => {
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(requesterChoiceRefusal()) })
    const { container } = mountInspector({ canSubmitApproval: true, client, withRouter: true })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', 'leave')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    const notice = document.querySelector('[data-testid="record-approval-requester-choice-notice"]')!
    expect(notice.textContent).toContain('approval centre')
    expect(notice.textContent).toContain('not linked to this record')
    expect(notice.textContent).not.toContain('Approval creation was rejected')
    const link = document.querySelector<HTMLAnchorElement>('[data-testid="record-approval-requester-choice-link"]')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe('/approvals/new/tpl_leave')
    expect(link!.textContent).toContain('Start in the approval centre')
  })

  it('predicts it BEFORE submit when the served version is the active one (equal ids)', async () => {
    const client = fakeApiClient({
      getApprovalTemplate: vi.fn().mockResolvedValue({
        ...SIMPLE_FORM, activeVersionId: 'v1', latestVersionId: 'v1', servedGraphRequiresRequesterChoice: true,
      }),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).not.toBeNull()
    // `reason` is required and still empty, yet no "fill the required fields" hint: filling them would
    // not make this template submittable, and the hint would suggest it does.
    expect(document.querySelector('[data-testid="record-approval-required-notice"]')).toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(true)
    submitBtn()!.click()
    await flushUi(4)
    expect(client.submitRecordApproval).not.toHaveBeenCalled()
  })

  it('does NOT predict when the served version is an unpublished draft (ids differ) — the server decides', async () => {
    const client = fakeApiClient({
      getApprovalTemplate: vi.fn().mockResolvedValue({
        ...SIMPLE_FORM, activeVersionId: 'v1', latestVersionId: 'v2', servedGraphRequiresRequesterChoice: true,
      }),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).toBeNull()
    expect(document.querySelector('[data-testid="record-approval-template-draft-notice"]')).not.toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('does NOT predict for an active served version WITHOUT a requester-choice node', async () => {
    const client = fakeApiClient({
      getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, activeVersionId: 'v1', latestVersionId: 'v1' }),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('does NOT predict when the version ids are missing', async () => {
    const client = fakeApiClient({
      getApprovalTemplate: vi.fn().mockResolvedValue({ ...SIMPLE_FORM, servedGraphRequiresRequesterChoice: true }),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('switching template clears a previous refusal', async () => {
    const client = fakeApiClient({ submitRecordApproval: vi.fn().mockRejectedValue(requesterChoiceRefusal()) })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(8)
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).not.toBeNull()
    // A refusal must not lock the picker: switching template is the actor's way out.
    expect(templateSelect()!.disabled).toBe(false)
    await pickTemplate('tpl_purchase')
    await pickTemplate('tpl_leave')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).toBeNull()
    setFieldValue('reason', '年假')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('locks the template picker while a submit is in flight, so its failure stays visible on its own template', async () => {
    useLocale().setLocale('zh-CN')
    let rejectSubmit: (reason: unknown) => void = () => {}
    const client = fakeApiClient({
      submitRecordApproval: vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {
        rejectSubmit = reject
      })),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    // Nothing is in flight yet, so the picker must be usable before any template is chosen.
    expect(templateSelect()!.disabled).toBe(false)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    expect(templateSelect()!.disabled).toBe(false)
    submitBtn()!.click()
    await flushUi(4)
    expect(client.submitRecordApproval).toHaveBeenCalledTimes(1)
    // Asserted DIRECTLY: jsdom still dispatches a synthetic `change` on a disabled <select>, so a blocked
    // pickTemplate() would prove nothing — the attribute itself is what stops a real actor switching.
    expect(templateSelect()!.disabled).toBe(true)
    rejectSubmit(Object.assign(new Error('Approval template is not published'), {
      status: 400,
      code: 'RECORD_APPROVAL_TEMPLATE_NOT_PUBLISHED',
    }))
    await flushUi(8)
    expect(templateSelect()!.value).toBe('tpl_leave')
    const error = document.querySelector<HTMLElement>('[data-testid="record-approval-submit-error"]')
    expect(error).not.toBeNull()
    expect(error!.textContent).toContain('该审批模板未发布。')
    expect(templateSelect()!.disabled).toBe(false)
  })

  it('a LATE 422 for the previous template does not block the template picked while it was in flight', async () => {
    let rejectSubmit: (reason: unknown) => void = () => {}
    const client = fakeApiClient({
      submitRecordApproval: vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {
        rejectSubmit = reject
      })),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    await pickTemplate('tpl_leave')
    setFieldValue('reason', '年假')
    await flushUi()
    submitBtn()!.click()
    await flushUi(4)
    expect(client.submitRecordApproval).toHaveBeenCalledTimes(1)
    // Switch while tpl_leave's request is still in flight, THEN let its refusal arrive. The picker is
    // disabled in flight (pinned above); jsdom's synthetic `change` bypasses that and stands in for the
    // path the guard really covers — close/reopen, then pick another template.
    await pickTemplate('tpl_purchase')
    rejectSubmit(requesterChoiceRefusal())
    await flushUi(8)
    expect(templateSelect()!.value).toBe('tpl_purchase')
    expect(document.querySelector('[data-testid="record-approval-requester-choice-notice"]')).toBeNull()
    expect(document.querySelector('[data-testid="record-approval-submit-error"]')).toBeNull()
    expect(document.querySelector('[data-testid="record-approval-in-flight-notice"]')).toBeNull()
    setFieldValue('reason', '采购')
    await flushUi()
    expect(submitBtn()!.disabled).toBe(false)
  })

  it('a LATE coded failure / 409 for the previous template is dropped the same way', async () => {
    const rejects: Array<(reason: unknown) => void> = []
    const client = fakeApiClient({
      submitRecordApproval: vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {
        rejects.push(reject)
      })),
    })
    const { container } = mountInspector({ canSubmitApproval: true, client })
    await flushUi()
    await openDialog(container)
    for (const late of [
      Object.assign(new Error('Approval template is not published'), { status: 400, code: 'RECORD_APPROVAL_TEMPLATE_NOT_PUBLISHED' }),
      Object.assign(new Error('in flight'), {
        status: 409,
        name: 'MultitableRecordApprovalInFlightError',
        code: 'RECORD_APPROVAL_IN_FLIGHT',
        approvalInstanceId: 'inst_9',
        requestNo: 'AP-2026-0009',
      }),
    ]) {
      await pickTemplate('tpl_leave')
      setFieldValue('reason', '年假')
      await flushUi()
      submitBtn()!.click()
      await flushUi(4)
      await pickTemplate('tpl_purchase')
      rejects.at(-1)!(late)
      await flushUi(8)
      expect(document.querySelector('[data-testid="record-approval-submit-error"]')).toBeNull()
      expect(document.querySelector('[data-testid="record-approval-in-flight-notice"]')).toBeNull()
    }
  })
})

describe('client tier — 显示条件 + requester-choice flag normalization (R-43 A)', () => {
  function clientWith(fetchFn: ReturnType<typeof vi.fn>) {
    return new MultitableApiClient({ fetchFn: fetchFn as never })
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  it('carries visibilityRule VERBATIM (no value coercion) and adds no key to a rule-less field', async () => {
    const values = ['annual', 'personal']
    const fetchFn = vi.fn().mockResolvedValue(json({
      id: 'tpl_leave',
      formSchema: {
        fields: [
          { id: 'kind', type: 'select', label: '类型', options: [{ label: '年假', value: 'annual' }] },
          { id: 'a', type: 'text', label: 'A', visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'sick' } },
          { id: 'b', type: 'text', label: 'B', visibilityRule: { fieldId: 'days', operator: 'eq', value: 5 } },
          { id: 'c', type: 'text', label: 'C', visibilityRule: { fieldId: 'kind', operator: 'in', values } },
          { id: 'd', type: 'text', label: 'D', visibilityRule: { fieldId: ' kind ', operator: 'isEmpty' } },
        ],
      },
    }))
    const detail = await clientWith(fetchFn).getApprovalTemplate('tpl_leave')
    expect(detail.formFields).toEqual([
      { id: 'kind', type: 'select', label: '类型', options: [{ label: '年假', value: 'annual' }] },
      { id: 'a', type: 'text', label: 'A', visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'sick' } },
      { id: 'b', type: 'text', label: 'B', visibilityRule: { fieldId: 'days', operator: 'eq', value: 5 } },
      { id: 'c', type: 'text', label: 'C', visibilityRule: { fieldId: 'kind', operator: 'in', values: ['annual', 'personal'] } },
      { id: 'd', type: 'text', label: 'D', visibilityRule: { fieldId: 'kind', operator: 'isEmpty' } },
    ])
    expect(detail.formFields[0]).not.toHaveProperty('visibilityRule')
    // the number stays a number (a String() coercion here would make the dialog disagree with the server)
    expect(detail.formFields[2].visibilityRule!.value).toBe(5)
    expect(detail.formFields[4].visibilityRule).not.toHaveProperty('value')
  })

  it('drops a malformed rule rather than inventing one', async () => {
    const fetchFn = vi.fn().mockResolvedValue(json({
      id: 'tpl_leave',
      formSchema: {
        fields: [
          { id: 'a', type: 'text', label: 'A', visibilityRule: 'x' },
          { id: 'b', type: 'text', label: 'B', visibilityRule: { operator: 'eq', value: 1 } },
          { id: 'c', type: 'text', label: 'C', visibilityRule: { fieldId: 'a', operator: 'gt', value: 1 } },
        ],
      },
    }))
    const detail = await clientWith(fetchFn).getApprovalTemplate('tpl_leave')
    for (const field of detail.formFields) expect(field).not.toHaveProperty('visibilityRule')
  })

  it('flags a requester-choice approval/handler node as a boolean only, never carrying the graph', async () => {
    const graphWith = (nodes: unknown[]) => json({ id: 'tpl_leave', formSchema: { fields: [] }, approvalGraph: { nodes, edges: [] } })
    const choice = { kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }
    const approvalDetail = await clientWith(vi.fn().mockResolvedValue(graphWith([
      { key: 'start_node_k', type: 'start' },
      { key: 'approval_node_k', type: 'approval', config: { assigneeSources: [choice] } },
    ]))).getApprovalTemplate('tpl_leave')
    expect(approvalDetail.servedGraphRequiresRequesterChoice).toBe(true)
    expect(JSON.stringify(approvalDetail)).not.toContain('approval_node_k')

    const handlerDetail = await clientWith(vi.fn().mockResolvedValue(graphWith([
      { key: 'handler_node_k', type: 'handler', config: { assigneeSources: [choice] } },
    ]))).getApprovalTemplate('tpl_leave')
    expect(handlerDetail.servedGraphRequiresRequesterChoice).toBe(true)

    // Only approval / handler nodes count (same scan as the server).
    const ccOnly = await clientWith(vi.fn().mockResolvedValue(graphWith([
      { key: 'cc_node_k', type: 'cc', config: { assigneeSources: [choice] } },
      { key: 'start_node_k', type: 'start', config: { assigneeSources: [choice] } },
    ]))).getApprovalTemplate('tpl_leave')
    expect(ccOnly).not.toHaveProperty('servedGraphRequiresRequesterChoice')

    const noGraph = await clientWith(vi.fn().mockResolvedValue(json({ id: 'tpl_leave', formSchema: { fields: [] } })))
      .getApprovalTemplate('tpl_leave')
    expect(noGraph).not.toHaveProperty('servedGraphRequiresRequesterChoice')
  })
})
