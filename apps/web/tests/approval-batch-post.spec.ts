import { createApp, h, nextTick, reactive, type FunctionalComponent, type VNode } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { UnifiedApprovalDTO } from '../src/types/approval'
import { multitableClient } from '../src/multitable/api/client'
import type { BatchPushContext } from '../src/multitable/api/batch-push'
import type { MetaRecordRevision } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'
import * as actions from '../src/approvals/api'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import BatchContextView from '../src/views/approval/BatchPushContext.vue'
import BatchRoleFillPanel from '../src/views/approval/BatchRoleFillPanel.vue'
import ApprovalMobileList from '../src/views/approval/ApprovalMobileList.vue'
import {
  batchFillTarget,
  isBatchPostComplete,
  showBatchSource,
  visibleHandlerResults,
} from '../src/views/approval/batchPost'

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUser: () => ({ id: 'buyer' }),
    getAccessSnapshot: () => ({ isAdmin: false, permissions: ['approvals:act'] }),
  }),
}))
vi.mock('../src/approvals/directoryResolve', () => ({
  ensureUserNamesResolved: vi.fn(),
  getResolvedUserName: (id: string) => ({ buyer: '辛采购', stock: '李仓管' })[id as 'buyer' | 'stock'],
}))
const pass: FunctionalComponent = (_, { slots }) => h('div', slots.default?.())
const input: FunctionalComponent = (props, { emit }) =>
  h('input', {
    value: props.modelValue,
    onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
  })
const renderApp = (render: () => VNode) => createApp({ render })
let app: ReturnType<typeof createApp> | undefined
const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}
const host = () => {
  const div = document.createElement('div')
  document.body.append(div)
  return div
}
const text = () => document.body.textContent ?? ''
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
async function click(label: string) {
  const button = buttons().find((b) => b.textContent?.trim() === label)
  expect(button, label).toBeDefined()
  button!.click()
  await flush()
}
async function change(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
}
const stamp = '2026-12-14T02:22:33.000Z'
function progress(buyer = false, stock = false) {
  return [
    { nodeKey: 'step', userId: 'buyer', label: '采购', submittedAt: buyer ? stamp : null },
    { nodeKey: 'step', userId: 'stock', label: '仓库', submittedAt: stock ? stamp : null },
  ]
}
function detail(patch: Partial<UnifiedApprovalDTO> = {}): UnifiedApprovalDTO {
  return {
    id: 'instance',
    currentNodeType: 'handler',
    canDecideCurrentNode: true,
    handlerWorkMode: 'independent',
    version: 5,
    sourceSystem: 'platform',
    currentNodeKey: 'step',
    status: 'pending',
    multitableBatchGroupId: 'group',
    createdAt: stamp,
    title: '合成批次',
    batchPost: { sheetId: 'sheet', postLabel: '采购', postProgress: progress() },
    ...patch,
  } as UnifiedApprovalDTO
}
function batch(missing = ['a']): BatchPushContext {
  return {
    sheetId: 'sheet',
    groupId: 'group',
    changedRecordIds: [],
    postProgress: progress(),
    fields: [
      { id: 'name', name: '物料', type: 'string' },
      { id: 'reply', name: '采购答复', type: 'longText' },
    ],
    rows: ['a', 'b'].map((id) => ({
      id,
      version: 1,
      data: { name: '物料' + id, reply: id === 'a' && missing.length ? '' : '答复' + id, done: false },
    })),
    handling: {
      round: { nodeKey: 'step', entryEpoch: 4 },
      independent: true,
      postLabel: '采购',
      fields: [
        { id: 'reply', name: '采购答复', type: 'longText' },
        { id: 'done', name: '业务完成', type: 'boolean' },
      ],
      requiredFieldIds: ['reply', 'done'],
      editableRecordIds: ['a', 'b'],
      savedRecordIds: ['a', 'b'],
      missingRecordIds: missing,
      personalOperationIds: { a: 'previous' },
      personalResults: { a: { reply: '旧的流程内答复' } },
    },
  }
}
const submit = () => document.querySelector<HTMLButtonElement>('[data-testid="submit-post"]')!
async function mount(data = batch(), approval = detail()) {
  const props = reactive({ sheetId: 'sheet', instanceId: 'instance', isZh: true })
  const read = vi.spyOn(actions, 'getApproval').mockResolvedValue(approval)
  const source = vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(data)
  const save = vi
    .spyOn(multitableClient, 'saveBatchResults')
    .mockResolvedValue({ updated: ['a'], failed: [] })
  const dispatch = vi.spyOn(actions, 'dispatchAction').mockResolvedValue(detail())
  app = renderApp(() => h(BatchRoleFillPanel, props))
  app.component('ElForm', pass)
  app.component('ElFormItem', pass)
  app.component('ElInput', input)
  for (const name of ['ElDatePicker', 'ElInputNumber', 'ElSelect', 'ElOption']) app.component(name, pass)
  app.mount(host())
  await flush()
  return { props, read, source, save, dispatch }
}

beforeEach(() => useLocale().setLocale('zh-CN'))
afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.innerHTML = ''
  localStorage.removeItem('auth_token')
  vi.restoreAllMocks()
})
describe('on-sheet batch handling by position', () => {
  it('shows the deletion count and keeps the remaining ordinary row editable', async () => {
    const data = batch()
    data.rows = data.rows.slice(0, 1)
    data.deletedCount = 1
    data.postProgress = undefined
    data.handling = {
      round: { nodeKey: 'step', entryEpoch: 4 },
      fields: [data.handling!.fields[0]],
      requiredFieldIds: ['reply'],
      editableRecordIds: ['a'],
      savedRecordIds: [],
    }
    vi.spyOn(multitableClient, 'getBatchPushContext').mockResolvedValue(data)
    const props = reactive({ instanceId: 'instance', isZh: true })
    app = renderApp(() => h(BatchContextView, props))
    app.mount(host())
    await flush()
    expect(text()).toContain('本批共 2 条记录。')
    expect(text()).toContain('本批有 1 条记录已从表中删除，不用办理。')
    expect(document.querySelector('[data-result-row="a"] textarea:enabled')).toBeTruthy()
    props.isZh = false
    await flush()
    expect(text()).toContain('1 record in this batch was deleted from the table. No action is needed.')
  })

  it('allows submission when all rows were deleted and still requires the handling comment', async () => {
    const data = batch([])
    data.rows = []
    data.deletedCount = 2
    data.handling = { ...data.handling!, editableRecordIds: [], savedRecordIds: [], personalResults: {}, personalOperationIds: {} }
    const { props, dispatch, save } = await mount(data, detail({ handlerOpinionRequired: true }))
    expect(text()).toContain('本批有 2 条记录已从表中删除，不用办理。')
    expect(document.querySelector('[data-testid="batch-result-editor"]')).toBeNull()
    submit().click()
    await flush()
    expect(text()).toContain('请补全流程必填项和必填办理意见。')
    expect(dispatch).not.toHaveBeenCalled()
    props.isZh = false
    await flush()
    expect(text()).toContain('2 records in this batch were deleted from the table. No action is needed.')
    await change(document.querySelector<HTMLInputElement>('.post-panel input')!, 'Checked')
    submit().click()
    await flush()
    expect(dispatch).toHaveBeenCalledWith('instance', { action: 'handle', expectedVersion: 5, comment: 'Checked' })
    expect(save).not.toHaveBeenCalled()
  })

  it('keeps the refusal when a post has hidden rows as well as deleted rows', async () => {
    const data = batch([])
    data.rows = []
    data.deletedCount = 1
    data.handling = { ...data.handling!, editableRecordIds: [], savedRecordIds: [], blockedReason: 'source_write_denied' }
    await mount(data)
    expect(text()).toContain('本批有 1 条记录已从表中删除，不用办理。')
    expect(text()).toContain('没有来源表写入权限')
    expect(submit()).toBeNull()
  })

  it('does not expose the source or other positions’ form answers after submitting', () => {
    const row = detail({
      requester: { id: 'owner' },
      batchPost: { sheetId: 'sheet', postProgress: progress(true, true) },
      status: 'approved',
      independentHandlerResults: ['buyer', 'stock'].map((actorId) => ({
        actorId,
        actorName: actorId,
        nodeKey: 'step',
        entryEpoch: 4,
        values: { note: actorId },
      })),
    })
    expect(showBatchSource(row, 'owner')).toBe(true)
    expect(visibleHandlerResults(row, 'owner')).toHaveLength(2)
    expect(showBatchSource(row, 'buyer')).toBe(false)
    expect(visibleHandlerResults(row, 'buyer').map((item) => item.values.note)).toEqual(['buyer'])
    expect(showBatchSource(row, null)).toBe(false)
    expect(visibleHandlerResults(row, null)).toEqual([])
    expect(showBatchSource(detail({ batchPost: undefined }), 'buyer')).toBe(true)
  })

  it('uses saved source values, allows partial saves and locates missing fields without submitting', async () => {
    const { dispatch, save } = await mount()
    expect(text()).toContain('负责 2 行，已填 1 行，待填 1 行')
    expect(text()).not.toContain('物料b')
    expect(text()).not.toContain('跳过')
    const area = document.querySelector('textarea')!
    expect(area.value).toBe('')
    submit().click()
    await flush()
    expect(document.activeElement).toBe(area)
    expect(text()).toContain('请填写“采购答复”后保存')
    expect(dispatch).not.toHaveBeenCalled()
    await click('查看整批')
    expect(document.querySelector<HTMLTextAreaElement>('[data-result-row="b"] textarea')!.value).toBe('答复b')
    await click('我的待填')
    const flag = document.querySelector('select')!
    flag.value = 'true'
    flag.dispatchEvent(new Event('change'))
    await flush()
    await click('保存本岗填写')
    expect(save).toHaveBeenCalledWith(
      'instance',
      expect.objectContaining({
        nodeKey: 'step',
        entryEpoch: 4,
        rows: [{ id: 'a', version: 1, previousOperationId: 'previous', data: { reply: '', done: true } }],
      }),
    )
    expect(text()).toContain('已暂存，待补填')
    expect(text()).toContain('(0/2)')
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('saves only edited rows, accepts false, submits once and refreshes the progress from the workflow', async () => {
    const { read, source, save, dispatch } = await mount()
    source.mockResolvedValueOnce(batch([]))
    await change(document.querySelector('textarea')!, '答复a')
    submit().click()
    await flush()
    expect(dispatch).not.toHaveBeenCalled()
    await click('保存本岗填写')
    expect(save.mock.calls[0][1].rows).toEqual([
      { id: 'a', version: 1, previousOperationId: 'previous', data: { reply: '答复a', done: false } },
    ])
    expect(text()).toContain('待填 0 行')
    expect(submit().disabled).toBe(false)
    expect(text()).toContain('(0/2)')
    read.mockResolvedValueOnce(detail({ batchPost: { sheetId: 'sheet', postProgress: progress(true) } }))
    submit().click()
    submit().click()
    await flush()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith('instance', { action: 'handle', expectedVersion: 5 })
    expect(text()).toContain('本岗位已提交')
    expect(text()).toContain('采购已提交')
    expect(text()).toContain('仓库待提交')
    expect(text()).toContain('(1/2)')
    expect(submit()).toBeNull()
  })

  it('requires handler fields and opinion and reopens the server-reported incomplete row', async () => {
    const approval = detail({
      handlerOpinionRequired: true,
      fieldAccess: { remark: 'required' },
      formSchema: {
        fields: [{ id: 'remark', label: '备注', type: 'text' }],
      } as UnifiedApprovalDTO['formSchema'],
    })
    const { source, dispatch } = await mount(batch([]), approval)
    submit().click()
    await flush()
    expect(dispatch).not.toHaveBeenCalled()
    const formInputs = document.querySelectorAll<HTMLInputElement>('.post-panel input')
    expect(formInputs).toHaveLength(2)
    await change(formInputs[0], '检查完成')
    await change(formInputs[1], '请查收')
    dispatch.mockRejectedValueOnce({ code: 'BATCH_RESULTS_INCOMPLETE' })
    source.mockResolvedValueOnce(batch())
    submit().click()
    await flush()
    await flush()
    expect(dispatch).toHaveBeenCalledWith('instance', {
      action: 'handle',
      expectedVersion: 5,
      fieldWrites: { remark: '检查完成' },
      comment: '请查收',
    })
    expect(text()).toContain('本岗仍有待填记录')
    expect(text()).toContain('(0/2)')
    expect(document.activeElement).toBe(document.querySelector('textarea'))
  })

  it('fails closed on a different sheet and on a stale session', async () => {
    const { source, read } = await mount({ ...batch(), sheetId: 'other' })
    expect(submit()).toBeNull()
    expect(text()).not.toContain('物料a')
    source.mockResolvedValue(batch())
    await click('重新读取')
    expect(text()).toContain('物料a')
    read.mockResolvedValueOnce(
      detail({ batchPost: { sheetId: 'sheet', postProgress: progress(false, true) } }),
    )
    localStorage.setItem('auth_token', 'different')
    notifyAuthPrincipalChange()
    await flush()
    expect(text()).not.toContain('物料a')
    expect(text()).toContain('仓库已提交')
    expect(submit()).toBeNull()
  })

  it('limits the existing history panel to the permitted row and position fields without restoring', async () => {
    const history = vi.spyOn(multitableClient, 'listRecordHistory').mockResolvedValue([
      {
        id: 'ev',
        action: 'update',
        sheetId: 'sheet',
        recordId: 'a',
        version: 1,
        createdAt: stamp,
        changedFieldIds: ['reply', 'warehouse'],
        patch: { reply: '可核对', warehouse: '其他岗位' },
        snapshot: null,
      } as MetaRecordRevision,
    ])
    await mount()
    await click('记录历史')
    expect(history).toHaveBeenCalledWith('sheet', 'a', { limit: 50 })
    expect(text()).toContain('可核对')
    expect(text()).not.toContain('其他岗位')
    expect(document.querySelector('[data-test="record-history-restore"]')).toBeNull()
  })

  it('routes from the mobile pending list, ties the timestamp to the submitting person and labels completion', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { name: 'multitable', path: '/multitable/:sheetId/:viewId', component: { render: () => null } },
        { path: '/', component: { render: () => null } },
      ],
    })
    const row = detail({
      batchPost: { sheetId: 'sheet', postProgress: progress(false, true), postLabel: '采购' },
    })
    const complete = detail({
      id: 'completed',
      status: 'approved',
      batchPost: { sheetId: 'sheet', postProgress: progress(true, true) },
    })
    app = renderApp(() => h(ApprovalMobileList, { approvals: [row, complete] }))
    app.use(router)
    app.mount(host())
    await router.isReady()
    await flush()
    expect(document.querySelector('[data-testid=batch-fill-link]')?.getAttribute('href')).toBe(
      '/multitable/sheet/batch?batchInstance=instance',
    )
    expect(document.querySelectorAll('[data-testid=batch-fill-link]')).toHaveLength(1)
    const card = document.querySelector('[data-testid=approval-mobile-card]')!
    expect(card.textContent).toContain('采购待提交辛采购')
    expect(card.textContent).toContain('仓库已提交李仓管')
    expect(card.querySelector('time')?.dateTime).toBe(stamp)
    expect(text()).toContain('填写完成')
    expect(text()).toContain('(2/2)')
    expect(isBatchPostComplete(row)).toBe(false)
    expect(batchFillTarget(complete)).toBeNull()
    expect(batchFillTarget(detail({ currentNodeType: 'approval' }))).toBeNull()
  })
})
