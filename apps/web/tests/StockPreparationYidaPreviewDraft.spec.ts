import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App as VueApp } from 'vue'
import { provideWorkbenchDrafts } from '../src/components/integration/stockPreparation/workbenchDrafts'
import StockPreparationYidaPreviewPanel from '../src/components/integration/stockPreparation/StockPreparationYidaPreviewPanel.vue'
import { useLocale } from '../src/composables/useLocale'
import { defaultMappingRows } from '../src/services/integration/yidaSetupMapping'

// Issue #7066 「填写过程中刷新后继续」. Mocked HTTP/jsdom only: synthetic identifiers and credentials, no real JWT, anchor,
// DingTalk call or database. The server's isolation, encryption and switch are covered by yida-setup-draft.test.ts.
const endpoint = '/api/integration/yida-owner-send/initialization'
// Saved connections sit beside /initialization at this root, so they read as '/connections' in calls().
const ownerSendRoot = '/api/integration/yida-owner-send'
const command = '11111111-1111-4111-8111-111111111111'
const connectionId = '77777777-7777-4777-8777-777777777777'
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU4tT1dORVIiLCJ0ZW5hbnRJZCI6IlNZTi1PUkcifQ.c3ludGhldGlj'
const yidaFields = [
  { fieldId: 'textField_proj', label: '项目号', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_code', label: '图号', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_name', label: '名称', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_spec', label: '规格', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_mat', label: '材质', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_ver', label: '版本', componentName: 'TextField', parentId: null },
  { fieldId: 'textField_parent', label: '父组件图号', componentName: 'TextField', parentId: null },
  { fieldId: 'numberField_qty', label: '数量', componentName: 'NumberField', parentId: null },
  { fieldId: 'selectField_pri', label: '优先级', componentName: 'SelectField', parentId: null },
]
const secrets = { appKey: 'SYN-KEY-0123456789', appSecret: 'SYN-SECRET', systemToken: 'SYN-SYSTEM-TOKEN', userId: 'SYN-USER' }
function ready(extra: Record<string, unknown> = {}) {
  return { commandId: command, status: 'ready', draft: null, canSend: false, tokenIssued: false, externalWriteAttempted: false,
    sendEnabled: false, connectionTestEnabled: true, formFieldsReadEnabled: true, setupDraftsEnabled: true, ...extra }
}
const metadata = { targetRef: '33333333-3333-4333-8333-333333333333', operationId: '44444444-4444-4444-8444-444444444444', status: 'unverified',
  identityKind: 'local-unverified', canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: 1,
  rows: [{ rowKey: '55555555-5555-4555-8555-555555555555', index: 0 }], reused: false }
const content = (overrides: Record<string, unknown> = {}) => ({
  appType: 'APP_SYN01', formUuid: 'FORM-SYN-02', organizationId: 'SYN-ORG', connectionId: '',
  mappingRows: [
    { source: 'projectNo', target: 'textField_proj', control: 'text', optionsText: '', yidaRequired: true },
    { source: 'priority', target: 'selectField_pri', control: 'select', optionsText: 'normal\nrush', yidaRequired: false },
  ],
  rowsText: '[{"projectNo":"SYN-P1","componentCode":"SYN-001","quantity":4}]', allocationMode: 'equal_integer',
  allocationProjectsText: 'SYN-P1\nSYN-P2', reviewRef: 'SYN-REVIEW', ...overrides,
})
const draftView = (draft: unknown) => ({ commandId: command, draft })
const stored = (overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  draftView({ version: 3, updatedAt: '2026-12-04T09:00:00.000Z', connectionDropped: false, content: content(overrides), ...extra })
const savedReply = (version: number) => ({ commandId: command, version, updatedAt: '2026-12-04T09:05:00.000Z' })
function json(data: unknown, status = 200) { return new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } }) }
function failure(code: string, status: number) { return new Response(JSON.stringify({ ok: false, error: { code } }), { status, headers: { 'Content-Type': 'application/json' } }) }
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); await nextTick() }

describe('宜搭表单配置 — refresh and continue (issue #7066)', () => {
  let app: VueApp<Element> | null = null
  let root: HTMLDivElement | null = null
  const fetchSpy = vi.fn()
  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    localStorage.clear(); sessionStorage.clear(); localStorage.setItem('auth_token', token)
    fetchSpy.mockReset(); vi.stubGlobal('fetch', fetchSpy)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => { app?.unmount(); root?.remove(); app = null; root = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

  async function mount(...replies: Response[]) {
    for (const reply of replies) fetchSpy.mockResolvedValueOnce(reply)
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp({ setup() {
      provideWorkbenchDrafts(zh => zh)
      return () => h(StockPreparationYidaPreviewPanel)
    } })
    app.mount(root)
    await flush(); await flush()
  }
  function q<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = root?.querySelector<T>(`[data-testid="sp-yida-${id}"]`)
    if (!node) throw new Error(`MISSING ${id}`)
    return node
  }
  const absent = (id: string) => root?.querySelector(`[data-testid="sp-yida-${id}"]`) === null
  async function type(id: string, value: string) { const node = q<HTMLInputElement>(id); node.value = value; node.dispatchEvent(new Event('input')); await flush() }
  async function click(id: string) { q<HTMLButtonElement>(id).click(); await flush() }
  async function choose(id: string, value: string) {
    const node = q<HTMLSelectElement>(id)
    node.value = value; node.dispatchEvent(new Event('change')); await flush()
  }
  async function autosave(reply: Response) {
    fetchSpy.mockResolvedValueOnce(reply)
    vi.advanceTimersByTime(1600); await flush(); await flush()
  }
  function delayNextReply() {
    let finish!: (reply: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    return finish
  }
  const calls = () => fetchSpy.mock.calls.map(call => `${(call[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(call[0]).replace(endpoint, '').replace(ownerSendRoot, '')}`)
  const body = (index: number) => JSON.parse(fetchSpy.mock.calls[index][1].body as string)

  it('1 · a half-filled form (no test, no mapping) is saved as a draft; the page says 尚未同步, then 草稿已保存', async () => {
    await mount(json(ready()), json(draftView(null)))
    expect(calls()).toEqual(['GET ', 'GET /draft'])
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-0')
    expect(q('draft-status').textContent).toContain('尚未同步')
    await autosave(json(savedReply(1)))
    expect(calls()[2]).toBe('POST /draft')
    expect(body(2)).toMatchObject({ commandId: command, expectedVersion: 0, content: { appType: 'APP_SYN01', formUuid: 'FORM-SYN-0', connectionId: '' } })
    expect(q('draft-status').textContent).toContain('草稿已保存')
    expect(q('draft-status').textContent).toContain('正式生效仍要第 4 步「保存启用」')
    // The next change carries the stored version.
    await type('review', 'SYN-REVIEW')
    await autosave(json(savedReply(2)))
    expect(body(3).expectedVersion).toBe(1)
  })

  it.each([true, false])('keeps edits made before a draft reply (existing=%s)', async existing => {
    fetchSpy.mockResolvedValueOnce(json(ready()))
    const finish = delayNextReply()
    await mount()
    await type('app-type', 'APP_LOCAL')
    finish(json(existing ? stored() : draftView(null)))
    await flush(); await flush()
    expect(q<HTMLInputElement>('app-type').value).toBe('APP_LOCAL')
    if (existing) {
      vi.advanceTimersByTime(5000); await flush()
      expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
      expect(calls()).toEqual(['GET ', 'GET /draft'])
    } else {
      await autosave(json(savedReply(1)))
      expect(body(2)).toMatchObject({ expectedVersion: 0, content: { appType: 'APP_LOCAL' } })
    }
  })

  it('keeps typed inputs when the delayed draft uses a different connection', async () => {
    const connection = { connectionId, name: '备料测试应用', appType: 'APP_SYN01', appKeyHint: 'SY***89', executorHint: 'SY***ER', version: 1 }
    fetchSpy.mockResolvedValueOnce(json(ready({ savedConnectionsEnabled: true }))).mockResolvedValueOnce(json({ connections: [connection] }))
    const finish = delayNextReply()
    await mount()
    await type('appKey', secrets.appKey)
    finish(json(stored({ connectionId }))); await flush(); await flush()
    expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
    expect(q<HTMLInputElement>('appKey').value).toBe(secrets.appKey)
    expect(q<HTMLSelectElement>('connection-select').value).toBe('')
  })

  it('keeps a revert dirty when the previous write lost its reply', async () => {
    await mount(json(ready()), json(stored({ reviewRef: 'A' })))
    const clean = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    expect(clean()).toBe(true)
    await type('review', 'B')
    fetchSpy.mockRejectedValueOnce(new Error('lost reply'))
    vi.advanceTimersByTime(1600); await flush()
    expect(q('draft-status').getAttribute('data-state')).toBe('error')
    await type('review', 'C'); await type('review', 'A')
    expect(clean()).toBe(false)
    expect(q('draft-status').textContent).not.toContain('草稿已保存')
    await autosave(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    expect(body(3)).toMatchObject({ expectedVersion: 3, content: { reviewRef: 'A' } })
    expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
    expect(clean()).toBe(false)
    fetchSpy.mockResolvedValueOnce(json(stored({ reviewRef: 'B' }, { version: 4 })))
    fetchSpy.mockResolvedValueOnce(json(savedReply(5)))
    await click('draft-overwrite'); await flush()
    expect(clean()).toBe(true)
  })

  it('keeps an in-flight edit reverted to the saved value unsynced until the revert is saved', async () => {
    await mount(json(ready()), json(stored({ reviewRef: 'A' })))
    await click('step-open-4')
    const finish = delayNextReply()
    await type('review', 'B')
    vi.advanceTimersByTime(1600); await flush()
    expect(body(2)).toMatchObject({ expectedVersion: 3, content: { reviewRef: 'B' } })
    await type('review', 'A')
    expect(q('draft-status').textContent).toContain('尚未同步')
    finish(json(savedReply(4))); await flush(); await flush()
    expect(q('draft-status').textContent).toContain('尚未同步')
    await autosave(json(savedReply(5)))
    expect(body(3)).toMatchObject({ expectedVersion: 4, content: { reviewRef: 'A' } })
    expect(q('draft-status').textContent).toContain('草稿已保存')
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toHaveLength(4)
  })

  it('2 · after F5 the mapping, controls, options, preview rows and allocation come back; the test and preview do not', async () => {
    await mount(json(ready()), json(stored()))
    expect(q('draft-restored').textContent).toContain('继续填写')
    expect(q<HTMLInputElement>('app-type').value).toBe('APP_SYN01')
    expect(q<HTMLInputElement>('form-uuid').value).toBe('FORM-SYN-02')
    expect(q<HTMLInputElement>('organization').value).toBe('SYN-ORG')
    expect(q<HTMLInputElement>('review').value).toBe('SYN-REVIEW')
    expect(q<HTMLInputElement>('map-target-0').value).toBe('textField_proj')
    expect(q<HTMLSelectElement>('map-control-1').value).toBe('select')
    expect(q<HTMLSelectElement>('map-mode-1').value).toBe('original')
    expect(q<HTMLTextAreaElement>('map-options-1').value).toBe('normal\nrush')
    expect(q<HTMLTextAreaElement>('rows').value).toContain('SYN-P1')
    expect(q<HTMLSelectElement>('allocation-mode').value).toBe('equal_integer')
    expect(q<HTMLTextAreaElement>('allocation-projects').value).toBe('SYN-P1\nSYN-P2')
    // Restored fields still require a fresh connection test and preview before saving; restored IDs wait for a
    // fresh field read before they can be checked (#7092).
    expect(absent('connection-result')).toBe(true)
    expect(absent('result')).toBe(true)
    expect(q('map-flag-0-no-catalog').textContent).toContain('无法核对')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    for (const key of Object.keys(secrets)) expect(q<HTMLInputElement>(key).value).toBe('')
    expect(q('draft-credentials').textContent).toContain('凭据不随草稿保存')
    expect(q('draft-recheck').textContent).toContain('不占用槽位')
    expect(q('draft-status').textContent).toContain('草稿已保存')
    // Restoring sent nothing: no test, no initialization, no draft write.
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toEqual(['GET ', 'GET /draft'])
    // A restored draft starts at step 1, whose test must run again, and is announced above every step.
    expect(q('form-info').style.display).toBe('')
    expect(q('save').style.display).toBe('none')
    for (const step of [2, 3, 4]) {
      await click(`step-open-${step}`)
      for (const id of ['draft-restored', 'draft-status']) expect(q(id).closest('fieldset, [style*="none"]')).toBeNull()
    }
    await click('draft-continue')
    expect(absent('draft-restored')).toBe(true)
  })

  it('a lost discard reply leaves the unchanged editor unsynced', async () => {
    await mount(json(ready()), json(stored()))
    fetchSpy.mockRejectedValueOnce(new Error('lost reply'))
    await click('draft-discard')
    expect(q('draft-status').getAttribute('data-state')).toBe('error')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /draft/discard'])
  })

  it('3 · a draft that could not be discarded says so on whichever step shows', async () => {
    await mount(json(ready()), json(stored()))
    await click('step-open-3')
    await type('rows', '[]')
    const finish = delayNextReply()
    await click('draft-discard')
    vi.advanceTimersByTime(1600); await flush()
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /draft/discard'])
    finish(failure('YIDA_SETUP_DRAFT_UNAVAILABLE', 503)); await flush(); await flush()
    expect(q('connection-error').textContent).toBe('YIDA_SETUP_DRAFT_UNAVAILABLE')
    expect(q('draft-status').getAttribute('data-state')).toBe('pending')
    expect(q('connection-error').closest('fieldset, [style*="none"]')).toBeNull()
    expect(q<HTMLInputElement>('form-uuid').value).toBe('FORM-SYN-02')
    await autosave(json(savedReply(4)))
    expect(body(3)).toMatchObject({ expectedVersion: 3, content: { rowsText: '[]' } })
  })

  it('4 · credentials and tokens never reach the draft, browser storage or the URL', async () => {
    const href = window.location.href
    await mount(json(ready()), json(draftView(null)))
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-02'); await type('organization', 'SYN-ORG')
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    await autosave(json(savedReply(1)))
    const sent = fetchSpy.mock.calls[2][1].body as string
    expect(Object.keys(JSON.parse(sent).content).sort()).toEqual(['allocationMode', 'allocationProjectsText', 'appType', 'connectionId',
      'formUuid', 'mappingRows', 'organizationId', 'reviewRef', 'rowsText'])
    for (const secret of Object.values(secrets)) expect(sent).not.toContain(secret)
    const dump = (store: Storage) => Array.from({ length: store.length }, (_, index) => store.key(index) as string)
      .map(name => [name, store.getItem(name)] as const)
    const storage = JSON.stringify([...dump(localStorage), ...dump(sessionStorage)])
    for (const secret of Object.values(secrets)) expect(storage).not.toContain(secret)
    expect(dump(localStorage).map(([name]) => name)).toEqual(['auth_token'])
    expect(sessionStorage.length).toBe(0)
    expect(window.location.href).toBe(href)
  })

  it('3 · 丢弃草稿 deletes it on the server and clears the inputs; it is not offered again', async () => {
    await mount(json(ready()), json(stored()))
    await type('review', 'B')
    const finish = delayNextReply()
    await click('draft-discard')
    vi.advanceTimersByTime(1600); await flush()
    expect(calls()).toHaveLength(3)
    finish(json({ commandId: command, discarded: true })); await flush(); await flush()
    expect(calls()[2]).toBe('POST /draft/discard')
    expect(body(2)).toEqual({ commandId: command, expectedVersion: 3 })
    expect(absent('draft-restored')).toBe(true)
    expect(q<HTMLInputElement>('form-uuid').value).toBe('')
    expect(q<HTMLTextAreaElement>('rows').value).toBe('')
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toHaveLength(3)
  })

  it('a stale discard shows the conflict and keeps the restored inputs', async () => {
    await mount(json(ready()), json(stored()))
    fetchSpy.mockResolvedValueOnce(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    await click('draft-discard')
    expect(body(2)).toEqual({ commandId: command, expectedVersion: 3 })
    expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
    expect(q<HTMLInputElement>('review').value).toBe('SYN-REVIEW')
    expect(absent('draft-restored')).toBe(false)
  })

  async function previewNewDraft(draftRead = json(draftView(null))) {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:synthetic'), revokeObjectURL: vi.fn() }))
    await mount(json(ready()), draftRead)
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01'); await type('organization', 'SYN-ORG')
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    fetchSpy.mockResolvedValueOnce(json({ commandId: command, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: yidaFields } }))
    await click('connection-test')
    expect(q<HTMLSelectElement>('map-mode-8').value).toBe('raw')
    await click('run')
    await type('review', 'SYN-REVIEW')
    // Every key field matches its usual YiDa title, so no hand confirmation is asked for (#7092).
    expect(absent('key-check-ack')).toBe(true)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(!draftRead.ok)
  }

  it('requires a refresh before activation when the initial draft read failed', async () => {
    await previewNewDraft(failure('YIDA_SETUP_DRAFT_UNAVAILABLE', 503))
    expect(q('draft-status').textContent).toContain('刷新')
    expect(q('save-blocked').textContent).toContain('请刷新页面后核对草稿')
    await click('save-submit')
    vi.advanceTimersByTime(1600); await flush()
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /connection-test'])
  })

  it('blocks finalization during an unresolved autosave conflict', async () => {
    await previewNewDraft()
    await autosave(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await click('save-submit')
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /connection-test', 'POST /draft'])
  })

  it('waits for a delayed first autosave reply and finalizes exactly its version', async () => {
    await previewNewDraft()
    const finish = delayNextReply()
    vi.advanceTimersByTime(1600); await flush()
    expect(body(3).expectedVersion).toBe(0)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await click('save-submit')
    expect(calls()).toHaveLength(4)
    finish(json(savedReply(1))); await flush(); await flush()
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), status: 'initialized', draft: metadata }, 201))
    await click('save-submit'); await flush()
    expect(body(4).expectedDraftVersion).toBe(1)
    expect(calls().slice(3)).toEqual(['POST /draft', 'POST '])
    expect(absent('draft-status')).toBe(true)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })

  it.each(['refused', 'unknown'])('warns before leaving when activation consumed the autosave but this submission is %s', async outcome => {
    await previewNewDraft()
    // Submitting clears these inputs. The remaining edits then match the old autosave exactly.
    await type('organization', '')
    await type('review', '')
    await autosave(json(savedReply(1)))
    await type('review', 'SYN-REVIEW')
    if (outcome === 'refused') fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_CONFLICT', 409))
    else fetchSpy.mockRejectedValueOnce(new TypeError('synthetic network loss'))
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), status: 'initialized', draft: metadata }))
    await click('save-submit'); await flush()
    expect(q('status').textContent).toContain(outcome === 'refused' ? '本页修改未保存' : '本页提交结果未确认')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    vi.advanceTimersByTime(5000); await flush()
    expect(calls().slice(3)).toEqual(['POST /draft', 'POST ', 'GET '])
  })

  it('a stale finalization asks for a refresh and stops writing', async () => {
    await previewNewDraft()
    const error = { code: 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED', message: '请刷新页面后重试。' }
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error }), { status: 409, headers: { 'Content-Type': 'application/json' } }))
    fetchSpy.mockResolvedValueOnce(json(ready()))
    await click('save-submit'); await flush()
    expect(q('error-hint').textContent).toContain('刷新')
    expect(q('draft-status').getAttribute('data-state')).toBe('refresh')
    vi.advanceTimersByTime(5000); await flush()
    expect(calls().slice(3)).toEqual(['POST ', 'GET '])
  })

  it('3 · 保存启用 succeeding drops the draft; the page shows 已保存启用, not a draft state', async () => {
    await previewNewDraft()
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), status: 'initialized', draft: metadata }, 201))
    await click('save-submit'); await flush()
    expect(body(3).expectedDraftVersion).toBe(0)
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /connection-test', 'POST '])
    // The pending autosave was dropped with the draft: nothing is written after the save.
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toHaveLength(4)
    expect(absent('draft-status')).toBe(true)
    expect(q('initialized').textContent).toContain('首次接入已完成')
  })

  it('4 · a draft naming a saved connection selects it again; a revoked one is dropped and the page asks for credentials', async () => {
    const connection = { connectionId, name: '备料测试应用', appType: 'APP_SYN01', organizationId: 'SYN-ORG', appKeyHint: 'SY***89', executorHint: 'SY***ER', version: 1 }
    await mount(json(ready({ savedConnectionsEnabled: true })), json({ connections: [connection] }), json(stored({ connectionId, organizationId: '' })))
    expect(calls()).toEqual(['GET ', 'GET /connections', 'GET /draft'])
    expect(q<HTMLSelectElement>('connection-select').value).toBe(connectionId)
    expect(q('draft-credentials').textContent).toContain('备料测试应用')
    app!.unmount(); root!.remove(); fetchSpy.mockReset()
    await mount(json(ready({ savedConnectionsEnabled: true })), json({ connections: [] }), json(stored({}, { connectionDropped: true })))
    expect(q<HTMLSelectElement>('connection-select').value).toBe('')
    expect(q('draft-credentials').textContent).toContain('已撤销或你已无权使用')
  })

  // R-107 revision (2026-12-04): the organization is optional. A draft keeps what was typed ('' for nothing) and an older
  // or foreign draft may lack the key; either way the input restores blank and 确认并保存启用 sends NO organizationId key.
  it.each([{ organizationId: '' }, { organizationId: undefined }])('R-107 · a draft without an organization (%j) restores blank and saves with no organizationId key', async overrides => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:synthetic'), revokeObjectURL: vi.fn() }))
    const mappingRows = defaultMappingRows(yidaFields).map(row => ({ source: row.source, target: row.target, control: row.control,
      optionsText: row.control === 'select' ? 'normal\nrush' : row.optionsText, yidaRequired: row.yidaRequired }))
    await mount(json(ready()), json(stored({ ...overrides, formUuid: 'FORM-SYN-01', mappingRows, rowsText: '', allocationMode: 'original',
      allocationProjectsText: '' })))
    expect(q('draft-restored').textContent).toContain('继续填写')
    expect(q<HTMLInputElement>('organization').value).toBe('')
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    fetchSpy.mockResolvedValueOnce(json({ commandId: command, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: yidaFields } }))
    await click('connection-test')
    await click('run')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), status: 'initialized', draft: metadata }, 201))
    await click('save-submit'); await flush()
    expect(calls()).toEqual(['GET ', 'GET /draft', 'POST /connection-test', 'POST '])
    const sent = body(3)
    expect(sent.expectedDraftVersion).toBe(3)
    expect(sent.attestation).toEqual({ kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW', executionIdentity: 'SYN-USER' })
    expect('organizationId' in sent.attestation).toBe(false)
  })
  it('R-107 · clearing a restored organization autosaves the blank text over the stored value; nothing is defaulted', async () => {
    await mount(json(ready()), json(stored()))
    expect(q<HTMLInputElement>('organization').value).toBe('SYN-ORG')
    await type('organization', '')
    await autosave(json(savedReply(4)))
    expect(calls()[2]).toBe('POST /draft')
    expect(body(2)).toMatchObject({ commandId: command, expectedVersion: 3, content: { organizationId: '', formUuid: 'FORM-SYN-02' } })
    expect(q('draft-status').textContent).toContain('草稿已保存')
  })
  it('a restored option list stays as saved, and the page names what the form has now', async () => {
    await mount(json(ready()), json(stored({ allocationMode: 'original', allocationProjectsText: '' })))
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    fetchSpy.mockResolvedValueOnce(json({ commandId: command, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok',
        fields: yidaFields.map(field => field.componentName === 'SelectField' ? { ...field, options: ['normal', 'later'] } : field) } }))
    await click('connection-test')
    expect(q<HTMLTextAreaElement>('map-options-1').value).toBe('normal\nrush')
    expect(q('map-options-note-1').textContent).toContain('表单里有、这里没有：later。这里有、表单里没有：rush。')
  })
  it('saves and restores a raw multi-select without an option list', async () => {
    await mount(json(ready()), json(draftView(null)))
    await type('map-target-8', 'SYN-CHOICE')
    await choose('map-control-8', 'multiSelect')
    await autosave(json(savedReply(1)))
    const saved = body(2).content
    expect(saved.mappingRows[8]).toMatchObject({ control: 'multiSelect', selection: { mode: 'raw' }, optionsText: '' })
    app?.unmount(); root?.remove()
    await mount(json(ready()), json(stored(saved)))
    expect(q<HTMLSelectElement>('map-mode-8').value).toBe('raw')
    expect(absent('map-options-8')).toBe(true)
  })
  it('keeps a typed option list through raw mode, a saved draft and the way back', async () => {
    await mount(json(ready()), json(draftView(null)))
    await type('map-target-8', 'SYN-CHOICE')
    await choose('map-control-8', 'select')
    await choose('map-mode-8', 'original')
    await type('map-options-8', '合成甲\n合成乙')
    await choose('map-mode-8', 'raw')
    await autosave(json(savedReply(1)))
    const saved = body(2).content
    expect(saved.mappingRows[8]).toMatchObject({ selection: { mode: 'raw' }, optionsText: '合成甲\n合成乙' })
    app?.unmount(); root?.remove()
    await mount(json(ready()), json(stored(saved)))
    await choose('map-mode-8', 'original')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('合成甲\n合成乙')
  })
  it.each([false, true])('reloads only untouched options from the form after F5 (cleared=%s)', async cleared => {
    async function readForm(first = false) {
      for (const [key, value] of Object.entries(secrets)) await type(key, value)
      const fields = [
        ...yidaFields.map(field => field.componentName === 'SelectField' ? { ...field, options: ['normal', 'rush'] } : field),
        { fieldId: 'radioField_other', label: '处理方式', componentName: 'RadioField', parentId: null },
      ]
      fetchSpy.mockResolvedValueOnce(json({ commandId: command, mode: 'candidate', outcome: 'ok', tokenIssued: true,
        tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields } }))
      await click('connection-test')
      if (first) await choose('map-mode-8', 'original')
      expect(q<HTMLTextAreaElement>('map-options-8').value).toBe(!first && cleared ? '' : 'normal\nrush')
    }
    await mount(json(ready()), json(draftView(null)))
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01')
    await readForm(true)
    if (cleared) await type('map-options-8', '')
    await autosave(json(savedReply(1)))
    const saved = body(3).content
    app?.unmount(); root?.remove()
    await mount(json(ready()), json(stored(saved)))
    await readForm()
    if (cleared) {
      expect(q<HTMLButtonElement>('run').disabled).toBe(true)
      return
    }
    const target = q<HTMLSelectElement>('map-target-8')
    target.value = 'radioField_other'; target.dispatchEvent(new Event('change')); await flush()
    expect(target.value).toBe('radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
    expect(saved.mappingRows[8].optionsText).toBe('')
  })
  it('a list from the form that is too long for a draft does not stop the draft from saving', async () => {
    const options = Array.from({ length: 64 }, (_, n) => '选项'.repeat(30) + n)
    await mount(json(ready()), json(draftView(null)))
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01')
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    fetchSpy.mockResolvedValueOnce(json({ commandId: command, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok',
        fields: yidaFields.map(field => field.componentName === 'SelectField' ? { ...field, options } : field) } }))
    await click('connection-test')
    await choose('map-mode-8', 'original')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe(options.join('\n'))
    await autosave(json(savedReply(1)))
    expect(q('draft-status').textContent).toContain('草稿已保存')
    const row = body(3).content.mappingRows[8]
    expect(row).toMatchObject({ target: 'selectField_pri', optionsText: '' })
    expect(Object.keys(row)).toEqual(['source', 'target', 'control', 'optionsText', 'yidaRequired'])
  })
  it('another window saved first: 尚未同步 with a conflict, and 用本页内容覆盖草稿 re-reads the version and writes', async () => {
    await mount(json(ready()), json(stored()))
    await type('review', 'SYN-REVIEW-B')
    await autosave(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
    expect(q('draft-status').textContent).toContain('另一个窗口')
    fetchSpy.mockResolvedValueOnce(json(stored({}, { version: 5 })))
    fetchSpy.mockResolvedValueOnce(json(savedReply(6)))
    await click('draft-overwrite'); await flush()
    expect(calls().slice(-2)).toEqual(['GET /draft', 'POST /draft'])
    expect(body(fetchSpy.mock.calls.length - 1)).toMatchObject({ expectedVersion: 5, content: { reviewRef: 'SYN-REVIEW-B' } })
    expect(q('draft-status').textContent).toContain('草稿已保存')
  })

  it.each(['read', 'write'])('a failed overwrite %s keeps the conflict and the restored version', async stage => {
    await mount(json(ready()), json(stored()))
    await type('review', 'SYN-LOCAL')
    await autosave(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    if (stage === 'write') fetchSpy.mockResolvedValueOnce(json(stored({}, { version: 5 })))
    fetchSpy.mockRejectedValueOnce(new Error('lost reply'))
    await click('draft-overwrite'); await flush()
    expect(q('draft-status').getAttribute('data-state')).toBe('conflict')
    fetchSpy.mockResolvedValueOnce(failure('YIDA_SETUP_DRAFT_CONFLICT', 409))
    await click('draft-discard')
    expect(body(fetchSpy.mock.calls.length - 1).expectedVersion).toBe(3)
  })

  it('switch off: no draft request, no draft state (the page behaves as before)', async () => {
    await mount(json(ready({ setupDraftsEnabled: undefined })))
    await type('app-type', 'APP_SYN01')
    vi.advanceTimersByTime(5000); await flush()
    expect(calls()).toEqual(['GET '])
    expect(absent('draft-status')).toBe(true)
  })

  it('3 · the server refuses the draft for this account (lost permission): the page is cleared and shows nothing of it', async () => {
    await mount(json(ready()), json(stored()))
    await type('review', 'SYN-REVIEW-B')
    await autosave(failure('YIDA_SETUP_DRAFT_DENIED', 403))
    expect(q('status').textContent).toContain('没有权限')
    expect(q<HTMLInputElement>('form-uuid').value).toBe('')
    expect(q<HTMLTextAreaElement>('rows').value).toBe('')
    expect(absent('draft-restored')).toBe(true)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })
})
