/**
 * #7094 S1b 「发起流程」 — MetaApprovalLaunchDialog + the client's launch wire.
 *
 *   A. MultitableApiClient: GET …/approval-flows/launchable is normalized; POST …/approval-launches sends EXACTLY
 *      { templateId, rowIds, clientRequestId } (the server body is `.strict()`), 201 and 200 both resolve.
 *   B. The dialog: list rendering, the single-flow default (scope line still shown), the confirm body, ONE
 *      clientRequestId per dialog session reused on every retry (and a NEW one after reopening), the replay
 *      display, the readable error states (in-flight / key conflict / permission), and the load error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import MetaApprovalLaunchDialog from '../src/multitable/components/MetaApprovalLaunchDialog.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { LaunchableSheetApprovalFlow, SheetApprovalLaunchResult } from '../src/multitable/utils/sheet-approval-flows'
import { useLocale } from '../src/composables/useLocale'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flush(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function apiError(status: number, code: string): Error {
  return Object.assign(new Error('server sentence that must not be shown'), { name: 'MultitableApiError', status, code })
}

const FLOW_A: LaunchableSheetApprovalFlow = {
  flowId: 'saf_a',
  templateId: '11111111-1111-4111-8111-111111111111',
  templateName: '采购与仓库并行填写',
  sortOrder: 0,
  publishedVersionId: 'v-a',
  publishedDefinitionId: 'pd-a',
  positions: [
    { positionKey: 'purchase', seatLabel: '采购', requiredFieldCount: 2 },
    { positionKey: 'warehouse', seatLabel: '仓库', requiredFieldCount: 1 },
  ],
}
const FLOW_B: LaunchableSheetApprovalFlow = {
  flowId: 'saf_b',
  templateId: '22222222-2222-4222-8222-222222222222',
  templateName: null,
  sortOrder: 1,
  publishedVersionId: 'v-b',
  publishedDefinitionId: 'pd-b',
  positions: [],
}

function launched(replayed: boolean): SheetApprovalLaunchResult {
  return { launch: { id: 'sal_1', templateId: FLOW_A.templateId, approvalInstanceId: 'inst_1', rowIds: ['rec_1', 'rec_2'] }, replayed }
}

describe('MultitableApiClient — sheet approval launch wire (#7094 S1b)', () => {
  it('GET …/approval-flows/launchable normalizes the picker list', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, {
      ok: true,
      data: { flows: [{ ...FLOW_A, extra: 'ignored' }, { templateId: '' }, 'junk'] },
    }))
    const client = new MultitableApiClient({ fetchFn })
    const flows = await client.listLaunchableSheetApprovalFlows('sheet/1')
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/sheet%2F1/approval-flows/launchable')
    expect(flows).toEqual([FLOW_A])
  })

  it('POST …/approval-launches sends exactly { templateId, rowIds, clientRequestId }; 201 and 200 both resolve', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse(201, { ok: true, data: { launch: { id: 'sal_1', templateId: 't', approvalInstanceId: 'i', rowIds: ['r1'] }, replayed: false } }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, data: { launch: { id: 'sal_1', templateId: 't', approvalInstanceId: 'i', rowIds: ['r1'] }, replayed: true } }))
    const client = new MultitableApiClient({ fetchFn })
    const first = await client.launchSheetApproval('sheet_1', { templateId: 't', rowIds: ['r1'], clientRequestId: 'k1' })
    const second = await client.launchSheetApproval('sheet_1', { templateId: 't', rowIds: ['r1'], clientRequestId: 'k1' })
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('/api/multitable/sheets/sheet_1/approval-launches')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ templateId: 't', rowIds: ['r1'], clientRequestId: 'k1' })
    expect(first).toEqual({ launch: { id: 'sal_1', templateId: 't', approvalInstanceId: 'i', rowIds: ['r1'] }, replayed: false })
    expect(second.replayed).toBe(true)
  })

  it('a 409 keeps status + code on the thrown error', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(409, { ok: false, error: { code: 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT', message: 'x' } }))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.launchSheetApproval('s', { templateId: 't', rowIds: ['r'], clientRequestId: 'k' }))
      .rejects.toMatchObject({ status: 409, code: 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT' })
  })
})

type Mounted = { app: App; container: HTMLElement }

describe('MetaApprovalLaunchDialog', () => {
  let mounted: Mounted | null = null
  let client: { listLaunchableSheetApprovalFlows: ReturnType<typeof vi.fn>; launchSheetApproval: ReturnType<typeof vi.fn> }
  let onLaunched: ReturnType<typeof vi.fn>
  let onClose: ReturnType<typeof vi.fn>
  let state: { visible: boolean; sheetId: string; recordIds: string[] }
  let uuidSeq = 0

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    uuidSeq = 0
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      uuidSeq += 1
      return `00000000-0000-4000-8000-00000000000${uuidSeq}` as `${string}-${string}-${string}-${string}-${string}`
    })
    client = {
      listLaunchableSheetApprovalFlows: vi.fn().mockResolvedValue([FLOW_A, FLOW_B]),
      launchSheetApproval: vi.fn().mockResolvedValue(launched(false)),
    }
    onLaunched = vi.fn()
    onClose = vi.fn()
    state = reactive({ visible: true, sheetId: 'sheet_orders', recordIds: ['rec_1', 'rec_2', 'rec_1'] })
  })

  afterEach(() => {
    if (mounted) {
      mounted.app.unmount()
      mounted.container.remove()
    }
    mounted = null
    useLocale().setLocale('en')
    vi.restoreAllMocks()
  })

  async function mount(): Promise<void> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      setup: () => () => h(MetaApprovalLaunchDialog, { ...state, client, onLaunched, onClose }),
    })
    app.mount(container)
    mounted = { app, container }
    await flush()
  }

  const q = <T extends Element = HTMLElement>(id: string) => document.body.querySelector(`[data-testid="${id}"]`) as T | null
  const qa = (id: string) => Array.from(document.body.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[]
  const confirmButton = () => q<HTMLButtonElement>('approval-launch-confirm')!
  const radios = () => qa('approval-launch-flow').map((label) => label.querySelector('input') as HTMLInputElement)
  const bodyOf = (call: number) => client.launchSheetApproval.mock.calls[call]

  it('lists the launchable flows of THIS sheet with seat labels, shows the deduplicated row count, nothing preselected for two flows', async () => {
    await mount()
    expect(client.listLaunchableSheetApprovalFlows).toHaveBeenCalledWith('sheet_orders')
    const labels = qa('approval-launch-flow').map((label) => [
      label.querySelector('.meta-approval-launch__flow-name')?.textContent?.trim(),
      label.querySelector('.meta-approval-launch__flow-meta')?.textContent?.trim() ?? null,
    ])
    expect(labels).toEqual([['采购与仓库并行填写', '采购 / 仓库'], ['流程 22222222', null]])
    expect(q('approval-launch-scope')?.textContent).toContain('已选的 2 行')
    expect(radios().some((radio) => radio.checked)).toBe(false)
    expect(confirmButton().disabled).toBe(true)
  })

  it('a single launchable flow is preselected and the scope line is still shown', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    await mount()
    expect(radios().map((radio) => radio.checked)).toEqual([true])
    expect(q('approval-launch-scope')?.textContent).toContain('已选的 2 行')
    expect(confirmButton().disabled).toBe(false)
  })

  it('confirm POSTs { templateId, rowIds, clientRequestId } for the chosen flow and shows the launch', async () => {
    await mount()
    radios()[0]!.click()
    await flush()
    confirmButton().click()
    await flush()
    expect(client.launchSheetApproval).toHaveBeenCalledTimes(1)
    expect(bodyOf(0)).toEqual(['sheet_orders', { templateId: FLOW_A.templateId, rowIds: ['rec_1', 'rec_2'], clientRequestId: '00000000-0000-4000-8000-000000000001' }])
    expect(q('approval-launch-result')?.textContent).toContain('已发起。')
    expect(q('approval-launch-result')?.textContent).not.toContain('重复提交')
    expect(q('approval-launch-id')?.textContent).toBe('sal_1')
    expect(q('approval-launch-confirm')).toBeNull()
    expect(onLaunched).toHaveBeenCalledWith(launched(false))
  })

  it('a double click sends ONE request', async () => {
    let resolveLaunch!: (value: SheetApprovalLaunchResult) => void
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    client.launchSheetApproval.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve }))
    await mount()
    confirmButton().click()
    confirmButton().click()
    await flush()
    expect(client.launchSheetApproval).toHaveBeenCalledTimes(1)
    resolveLaunch(launched(false))
    await flush()
    expect(q('approval-launch-id')?.textContent).toBe('sal_1')
  })

  it('a retry after IN_FLIGHT reuses the SAME clientRequestId, locks the choice, and shows the replay', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A, FLOW_B])
    client.launchSheetApproval
      .mockRejectedValueOnce(apiError(409, 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT'))
      .mockResolvedValueOnce(launched(true))
    await mount()
    radios()[0]!.click()
    await flush()
    confirmButton().click()
    await flush()
    expect(q('approval-launch-error')?.textContent).toContain('该批次已有在途发起')
    expect(q('approval-launch-error')?.textContent).not.toContain('server sentence')
    expect(confirmButton().textContent).toContain('重试')
    expect(q<HTMLFieldSetElement>('approval-launch-flows')!.disabled).toBe(true)
    expect(q('approval-launch-locked')).not.toBeNull()

    confirmButton().click()
    await flush()
    expect(client.launchSheetApproval).toHaveBeenCalledTimes(2)
    expect(bodyOf(1)[1].clientRequestId).toBe(bodyOf(0)[1].clientRequestId)
    expect(bodyOf(1)[1]).toEqual(bodyOf(0)[1])
    expect(q('approval-launch-result')?.textContent).toContain('重复提交，返回的是同一次发起结果')
    expect(q('approval-launch-id')?.textContent).toBe('sal_1')
  })

  it('a 502 CREATE_UNVERIFIED and a network drop are retried with the SAME id too', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    client.launchSheetApproval
      .mockRejectedValueOnce(apiError(502, 'SHEET_APPROVAL_LAUNCH_CREATE_UNVERIFIED'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(launched(true))
    await mount()
    confirmButton().click()
    await flush()
    expect(q('approval-launch-error')?.textContent).toContain('请勿重新发起')
    confirmButton().click()
    await flush()
    expect(q('approval-launch-error')?.textContent).toContain('发起结果未知')
    confirmButton().click()
    await flush()
    const ids = client.launchSheetApproval.mock.calls.map((call) => call[1].clientRequestId)
    expect(new Set(ids).size).toBe(1)
    expect(ids).toHaveLength(3)
  })

  it('reopening the dialog mints a NEW clientRequestId', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    await mount()
    confirmButton().click()
    await flush()
    state.visible = false
    await flush()
    state.visible = true
    await flush()
    confirmButton().click()
    await flush()
    expect(client.launchSheetApproval).toHaveBeenCalledTimes(2)
    expect(bodyOf(1)[1].clientRequestId).not.toBe(bodyOf(0)[1].clientRequestId)
  })

  it('a sheet switch underneath the open dialog does not move the retry: sheet, rows and id stay the snapshot', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    client.launchSheetApproval
      .mockRejectedValueOnce(apiError(409, 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT'))
      .mockResolvedValueOnce(launched(true))
    await mount()
    confirmButton().click()
    await flush()
    state.sheetId = 'sheet_other'
    state.recordIds = ['rec_9']
    await flush()
    confirmButton().click()
    await flush()
    expect(client.listLaunchableSheetApprovalFlows).toHaveBeenCalledTimes(1)
    expect(bodyOf(1)).toEqual(bodyOf(0))
    expect(bodyOf(1)[0]).toBe('sheet_orders')
  })

  it('closing is ignored while a request is in flight (its answer is the only proof of what happened)', async () => {
    let resolveLaunch!: (value: SheetApprovalLaunchResult) => void
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    client.launchSheetApproval.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve }))
    await mount()
    confirmButton().click()
    await flush()
    ;(document.body.querySelector('.meta-approval-launch__overlay') as HTMLElement).click()
    ;(document.body.querySelector('.meta-approval-launch__close') as HTMLElement).click()
    await flush()
    expect(onClose).not.toHaveBeenCalled()
    resolveLaunch(launched(false))
    await flush()
    ;(document.body.querySelector('.meta-approval-launch__close') as HTMLElement).click()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('KEY_CONFLICT tells the user to reopen and disables confirm', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([FLOW_A])
    client.launchSheetApproval.mockRejectedValueOnce(apiError(409, 'SHEET_APPROVAL_LAUNCH_KEY_CONFLICT'))
    await mount()
    confirmButton().click()
    await flush()
    expect(q('approval-launch-error')?.textContent).toContain('请关闭后重新发起')
    expect(confirmButton().disabled).toBe(true)
  })

  it('a definite refusal (no approvals:write) is readable and leaves the choice open', async () => {
    client.launchSheetApproval.mockRejectedValueOnce(apiError(403, 'SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED'))
    await mount()
    radios()[0]!.click()
    await flush()
    confirmButton().click()
    await flush()
    expect(q('approval-launch-error')?.textContent).toContain('你没有发起审批的权限')
    expect(q<HTMLFieldSetElement>('approval-launch-flows')!.disabled).toBe(false)
  })

  it('an empty list says how to get a flow linked; a refused list read is readable', async () => {
    client.listLaunchableSheetApprovalFlows.mockResolvedValue([])
    await mount()
    expect(q('approval-launch-empty')?.textContent).toContain('关联流程')
    expect(confirmButton().disabled).toBe(true)
    mounted!.app.unmount()
    mounted!.container.remove()
    mounted = null

    client.listLaunchableSheetApprovalFlows.mockRejectedValue(apiError(403, 'FORBIDDEN'))
    await mount()
    expect(q('approval-launch-load-error')?.textContent).toContain('你无权读取本表')
    expect(confirmButton().disabled).toBe(true)
  })
})
