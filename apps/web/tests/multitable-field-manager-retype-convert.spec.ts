import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import MetaFieldManager from '../src/multitable/components/MetaFieldManager.vue'
import type { MetaField } from '../src/multitable/types'
import { losslessRetypeTargets } from '../src/multitable/utils/field-retype'

const { request, flags } = vi.hoisted(() => ({ request: vi.fn(), flags: { enabled: true, zh: false } }))
vi.mock('../src/utils/api', () => ({ apiFetch: request }))
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: (key: string) => key === 'fieldRetypeConvert' && flags.enabled }),
}))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: ref(flags.zh) }) }))

const plan = {
  verdict: 'ok', sourceType: 'string', targetType: 'select', previewToken: 'preview', confirm: 'convert-field-type',
  cells: { converted: 8, empty: 2, rejected: 0 }, options: { new: 3, droppedValidationRuleCount: 1 }, rejections: [],
}
const receipt = { convertRevisionId: 'revision', cells: { rewritten: 8 }, undo: { confirm: 'undo-field-type-convert' } }
const success = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, data }) })
const refuse = (status: number, code: string, reason?: string) => ({
  ok: false, status, json: async () => ({ ok: false, error: { code, details: { reason } } }),
})
const root = document.createElement('div')
const button = (name: string) => root.querySelector<HTMLButtonElement>('[data-test="' + name + '"]')
const panel = () => root.querySelector('dialog')!
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))
async function click(name: string) {
  button(name)!.click()
  await flush()
}
async function typeConfirm(text: string) {
  const input = panel().querySelector('input')!
  input.value = text
  input.dispatchEvent(new Event('input'))
  await nextTick()
}
let unmount: () => void
function mount(enabled = true, manage = true) {
  flags.enabled = enabled
  const fields = ref<MetaField[]>([
    { id: 'text', name: 'Text', type: 'string' },
    { id: 'long', name: 'Long', type: 'longText' },
    { id: 'choice', name: 'Choice', type: 'select' },
  ])
  const refresh = vi.fn()
  const app = createApp({
    render: () => h(MetaFieldManager, {
      visible: true, fields: fields.value, sheets: [], sheetId: 'sheet', canManageFields: manage, onRefresh: refresh,
    }),
  })
  document.body.appendChild(root)
  app.mount(root)
  unmount = () => app.unmount()
  return { fields, refresh }
}
afterEach(() => {
  unmount()
  root.remove()
  request.mockReset()
  flags.zh = false
})

async function preview() {
  request.mockResolvedValueOnce(success(plan))
  await click('convert-text')
  await click('preview')
}
async function execute() {
  request.mockResolvedValueOnce(success(receipt))
  await typeConfirm(plan.confirm)
  await click('confirm')
}

describe('whole-column conversion', () => {
  it('offers conversion only for text with both the feature and management permission', () => {
    mount(false, true)
    expect(button('convert-text')).toBeNull()
    unmount()
    mount(true, false)
    expect(button('convert-text')).toBeNull()
    unmount()
    mount()
    expect(root.querySelectorAll('[data-test="convert-text"]')).toHaveLength(1)
    expect(root.querySelectorAll('.meta-field-mgr__row')).toHaveLength(3)
    expect(losslessRetypeTargets('string')).toEqual(['longText'])
    expect(request).not.toHaveBeenCalled()
  })

  it('requires a new preview after changing target', async () => {
    mount()
    await preview()
    await typeConfirm(plan.confirm)
    expect(button('confirm')!.disabled).toBe(false)
    const select = panel().querySelector('select')!
    select.value = 'multiSelect'
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(button('confirm')).toBeNull()
  })

  it('previews multi-select, requires exact confirmations and keeps undo across a field refresh', async () => {
    const { fields, refresh } = mount()
    await click('convert-text')
    const select = panel().querySelector('select')!
    select.value = 'multiSelect'
    select.dispatchEvent(new Event('change'))
    request.mockResolvedValueOnce(success({ ...plan, targetType: 'multiSelect' }))
    await click('preview')
    expect(panel().textContent).toContain('To convert: 8 · Empty: 2 · Refused: 0')
    expect(panel().textContent).toContain('New options: 3')
    expect(panel().textContent).toContain('rewrites the entire column')
    await typeConfirm(plan.confirm + ' ')
    expect(button('confirm')!.disabled).toBe(true)
    await typeConfirm(plan.confirm)
    request.mockResolvedValueOnce(success(receipt))
    button('confirm')!.click()
    button('confirm')!.click()
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
    fields.value[0]!.type = 'multiSelect'
    await nextTick()
    expect(button('confirm')!.textContent).toContain('Undo this conversion')
    expect(button('confirm')!.disabled).toBe(true)
    request.mockResolvedValueOnce(success({ cells: { restored: 8 } }))
    await typeConfirm(receipt.undo.confirm)
    await click('confirm')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(panel().textContent).toContain('Cells restored: 8')
    expect(button('confirm')).toBeNull()
    expect(request.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      ['/api/multitable/fields/text/retype-preview', 'POST', { targetType: 'multiSelect' }],
      ['/api/multitable/fields/text/retype-execute', 'POST', { previewToken: 'preview', confirm: plan.confirm }],
      ['/api/multitable/fields/text/retype-undo', 'POST', { convertRevisionId: 'revision', confirm: receipt.undo.confirm }],
    ])
  })

  it('blocks rejected plans even with a token and shows reasons without record identifiers', async () => {
    mount()
    request.mockResolvedValueOnce(success({ ...plan, verdict: 'rejected', rejections: [
      { reason: 'whitespace_only', recordCount: 2, recordIds: ['not-for-display'] },
    ] }))
    await click('convert-text')
    await click('preview')
    expect(panel().textContent).toContain('Only whitespace: 2')
    expect(panel().textContent).not.toContain('not-for-display')
    expect(button('confirm')).toBeNull()
  })

  it.each([
    [403, 'FIELD_RETYPE_CONVERT_DISABLED', '', 'not enabled'],
    [403, 'FORBIDDEN', '', 'permission'],
    [403, 'FULL_TABLE_READ_REQUIRED', '', 'entire table'],
    [413, 'SHEET_TOO_LARGE', '', 'recycle bin'],
    [422, 'FIELD_RETYPE_CONVERT_NOT_SUPPORTED', 'plugin_managed_sheet', '插件'],
  ] as const)('explains %s %s', async (status, code, reason, message) => {
    flags.zh = status === 422
    mount()
    await click('convert-text')
    request.mockResolvedValueOnce(refuse(status, code, reason))
    await click('preview')
    expect(panel().textContent).toContain(message)
    expect(button('confirm')).toBeNull()
  })

  it.each([
    [409, 'PLAN_DRIFT', '', 'Data changed'],
    [401, 'PREVIEW_IDENTITY_INVALID', 'expired', 'no longer valid'],
    [409, 'FIELD_RETYPE_TRUST_REQUIRED', 'writer_fence_disabled', 'Write protection'],
  ] as const)('discards the old plan on %s %s', async (status, code, reason, message) => {
    mount()
    await preview()
    request.mockResolvedValueOnce(refuse(status, code, reason))
    await typeConfirm(plan.confirm)
    await click('confirm')
    expect(panel().textContent).toContain(message)
    expect(button('confirm')).toBeNull()
    expect(button('preview')!.disabled).toBe(false)
    expect(request.mock.calls[1]![1].suppressUnauthorizedRedirect).toBe(true)
  })

  it('does not offer a blind retry after a lost write response', async () => {
    mount()
    await preview()
    request.mockRejectedValueOnce(new Error('offline'))
    await typeConfirm(plan.confirm)
    await click('confirm')
    expect(panel().textContent).toContain('check the column')
    expect(button('confirm') ?? button('preview')).toBeNull()
  })

  it('retires undo when the original data expired', async () => {
    mount()
    await preview()
    await execute()
    request.mockResolvedValueOnce(refuse(409, 'PRE_IMAGE_EXPIRED'))
    await typeConfirm(receipt.undo.confirm)
    await click('confirm')
    expect(panel().textContent).toContain('Undo is no longer possible')
    expect(button('confirm')).toBeNull()
  })

  it.each(['close', 'replace'])('ignores a late execution after %s', async action => {
    const { fields, refresh } = mount()
    await preview()
    let resolve!: (value: ReturnType<typeof success>) => void
    request.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await typeConfirm(plan.confirm)
    await click('confirm')
    if (action === 'close') await click('close')
    else fields.value[0] = { id: 'other', name: 'Other', type: 'string' }
    await nextTick()
    await click('convert-text')
    resolve(success(receipt))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(button('preview')).not.toBeNull()
    expect(button('confirm')).toBeNull()
  })
})
