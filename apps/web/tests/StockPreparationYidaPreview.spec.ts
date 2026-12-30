import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App as VueApp } from 'vue'
import StockPreparationYidaPreviewPanel from '../src/components/integration/stockPreparation/StockPreparationYidaPreviewPanel.vue'
import { provideWorkbenchDrafts } from '../src/components/integration/stockPreparation/workbenchDrafts'
import { parseYidaRuleTemplate } from '../../../plugins/plugin-integration-core/lib/yida-rule-template.mjs'
import { useLocale } from '../src/composables/useLocale'
import { buildYidaSetupConfig, defaultMappingRows, STOCK_PREP_YIDA_SOURCE_FIELDS } from '../src/services/integration/yidaSetupMapping'

// 宜搭表单配置（四步，T-13）. Mocked HTTP/jsdom only: synthetic identifiers and credentials, no real JWT,
// deployment anchor, DingTalk call or database. The server guards are covered by the backend suites.
const endpoint = '/api/integration/yida-owner-send/initialization'
const connections = '/api/integration/yida-owner-send/connections'
const ids = { command: '11111111-1111-4111-8111-111111111111', target: '33333333-3333-4333-8333-333333333333',
  operation: '44444444-4444-4444-8444-444444444444', row: '55555555-5555-4555-8555-555555555555' }
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU4tT1dORVIiLCJ0ZW5hbnRJZCI6IlNZTi1PUkcifQ.c3ludGhldGlj'
const secrets = { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET', systemToken: 'SYN-SYSTEM-TOKEN', userId: 'SYN-USER' }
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
  { fieldId: 'dateField_due', label: '交期', componentName: 'DateField', parentId: null },
]
function metadata() { return { targetRef: ids.target, operationId: ids.operation, status: 'unverified', identityKind: 'local-unverified',
  canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: 2,
  rows: [{ rowKey: ids.row, index: 0 }, { rowKey: '66666666-6666-4666-8666-666666666666', index: 1 }], reused: false } }
function ready(options: { test?: boolean; fields?: boolean; send?: boolean } = {}) {
  return { commandId: ids.command, status: 'ready', draft: null, canSend: false, tokenIssued: false, externalWriteAttempted: false,
    sendEnabled: options.send === true, ...(options.test !== false ? { connectionTestEnabled: true } : {}),
    ...(options.fields !== false ? { formFieldsReadEnabled: true } : {}) }
}
function initialized(options: { send?: boolean } = {}) { return { ...ready({ send: options.send }), status: 'initialized', draft: metadata() } }
const probeView = (outcome = 'ok', formRead?: unknown) => ({ commandId: ids.command, mode: 'candidate', outcome, tokenIssued: outcome === 'ok',
  tokenRetained: false, externalWriteAttempted: false, canSend: false, ...(formRead === undefined ? {} : { formRead }) })
function json(data: unknown, status = 200) { return new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } }) }
function failure(code: string, status = 503) { return new Response(JSON.stringify({ ok: false, error: { code } }), { status, headers: { 'Content-Type': 'application/json' } }) }
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); await nextTick() }

describe('宜搭表单配置 — four operator steps', () => {
  let app: VueApp<Element> | null = null
  let root: HTMLDivElement | null = null
  const fetchSpy = vi.fn()
  beforeEach(() => { useLocale().setLocale('zh-CN'); localStorage.setItem('auth_token', token); fetchSpy.mockReset(); vi.stubGlobal('fetch', fetchSpy) })
  afterEach(() => { app?.unmount(); root?.remove(); app = null; root = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

  async function mount(first: Response = json(ready())) {
    fetchSpy.mockResolvedValueOnce(first)
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp(StockPreparationYidaPreviewPanel); app.mount(root)
    await flush()
  }
  function q<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = root?.querySelector<T>(`[data-testid="sp-yida-${id}"]`)
    if (!node) throw new Error(`MISSING ${id}`)
    return node
  }
  const absent = (id: string) => root?.querySelector(`[data-testid="sp-yida-${id}"]`) === null
  async function type(id: string, value: string) { const node = q<HTMLInputElement>(id); node.value = value; node.dispatchEvent(new Event('input')); await flush() }
  async function choose(id: string, value: string) { const node = q<HTMLSelectElement>(id); node.value = value; node.dispatchEvent(new Event('change')); await flush() }
  async function check(id: string) { const node = q<HTMLInputElement>(id); node.checked = true; node.dispatchEvent(new Event('change')); await flush() }
  async function click(id: string) { q<HTMLButtonElement>(id).click(); await flush() }
  async function fillStep1(organization = 'SYN-ORG') {
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01'); await type('organization', organization)
    for (const [key, value] of Object.entries(secrets)) await type(key, key === 'userId' ? value : `${value}\n`)
  }
  async function testOk(fields = yidaFields) {
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'ok', fields })))
    await click('connection-test')
  }
  const sentBody = (call: number) => JSON.parse(fetchSpy.mock.calls[call][1].body as string)

  it('reads server status on open, shows four steps, groups each required marker with its label and leaves the organization optional', async () => {
    await mount()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(endpoint)
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' })
    expect([1, 2, 3, 4].map(n => q(`step-${n}`).textContent)).toEqual(['1 表单信息与测试连接（当前）', '2 字段映射', '3 预演', '4 保存启用'])
    const text = root!.textContent ?? ''
    for (const gone of ['手动 GET', '选合同', '生成并存档规则草稿', '打开本地初始化']) expect(text).not.toContain(gone)
    expect(absent('preview-mode')).toBe(true)
    // R-107 revision (2026-12-04): six required inputs in step 1; organizationId is optional.
    expect(q('form-info').querySelectorAll('input[required]')).toHaveLength(6)
    for (const id of ['app-type', 'form-uuid', 'appKey', 'appSecret', 'systemToken', 'userId', 'review']) {
      const input = q<HTMLInputElement>(id)
      const caption = input.previousElementSibling
      expect(input.required).toBe(true)
      expect(input.labels?.[0]).toBe(caption?.parentElement)
      expect(caption?.textContent).toMatch(/\S.+\*$/)
      expect(caption?.querySelector('[aria-hidden="true"]')?.textContent).toBe('*')
    }
    const organization = q<HTMLInputElement>('organization')
    expect(organization.required).toBe(false)
    expect(organization.getAttribute('aria-required')).toBeNull()
    expect(organization.labels?.[0]).toBe(organization.previousElementSibling?.parentElement)
    expect(organization.previousElementSibling?.textContent).toBe('organizationId（钉钉组织 ID，选填）')
    expect(organization.previousElementSibling?.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(q('form-info').textContent).toContain('带 * 的六项必填；organizationId 选填')
    expect(q('status').textContent).toContain('服务器已就绪')
    expect(absent('status-retry')).toBe(true)
  })

  // ── one step at a time ─────────────────────────────────────────────────────────────────────────────
  /** Which steps are on screen: a hidden one stays in the page with everything typed in it. */
  const shownSteps = () => ['form-info', 'mapping', 'preview', 'save']
    .flatMap((id, index) => !absent(id) && q(id).style.display !== 'none' && !q(id).closest('[data-testid="sp-yida-body"][style*="none"]') ? [index + 1] : [])

  it('shows one step at a time, moves only when asked, and keeps everything typed', async () => {
    await mount()
    expect(shownSteps()).toEqual([1])
    expect(absent('prev')).toBe(true)
    await fillStep1(); await testOk()
    expect(q('step-1').textContent).toContain('已完成')
    expect(shownSteps()).toEqual([1])
    await click('next')
    expect(shownSteps()).toEqual([2])
    expect(document.activeElement).toBe(q('mapping').querySelector('legend'))
    // The mapping is complete with this, and the reader is still checking it.
    await choose('map-mode-8', 'original')
    await type('map-options-8', 'normal\nrush')
    expect(q('step-2').textContent).toBe('2 字段映射（已完成）')
    expect(shownSteps()).toEqual([2])
    await click('next'); await click('run')
    expect(q('step-3').textContent).toBe('3 预演（已完成）')
    expect(shownSteps()).toEqual([3])
    await click('next')
    expect(shownSteps()).toEqual([4])
    expect(absent('next')).toBe(true)
    await type('review', 'SYN-REVIEW')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
    await click('step-open-1')
    expect(shownSteps()).toEqual([1])
    expect(q('step-open-1').getAttribute('aria-pressed')).toBe('true')
    for (const [key, value] of Object.entries(secrets)) expect(q<HTMLInputElement>(key).value.trim()).toBe(value)
    await click('step-open-4'); await click('prev')
    expect(shownSteps()).toEqual([3])
    expect(q('summary').textContent).toContain('计划创建 2')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('normal\nrush')
    expect(q<HTMLInputElement>('review').value).toBe('SYN-REVIEW')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('lets the reader go on with an unfinished step, and says at the end what is missing', async () => {
    await mount()
    for (let step = 1; step < 4; step++) await click('next')
    expect(shownSteps()).toEqual([4])
    expect(q('save-blocked').textContent).toContain('第 1 步的表单信息没有填完')
  })

  it('keeps an error on screen whichever step shows', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_THROTTLED', 429)); await click('connection-test')
    for (const step of [1, 2, 3, 4]) {
      await click(`step-open-${step}`)
      for (const id of ['error', 'error-hint', 'status']) expect(q(id).closest('fieldset, [style*="none"]'), `${id} on step ${step}`).toBeNull()
    }
  })

  it('moves between steps while a request runs, because only the fields are locked', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockReturnValueOnce(new Promise<Response>(() => {})); await click('connection-test')
    expect(q<HTMLFieldSetElement>('form-info').disabled).toBe(true)
    expect(q<HTMLButtonElement>('next').matches(':disabled')).toBe(false)
    await click('next')
    expect(shownSteps()).toEqual([2])
  })

  const switchStates = () => Object.fromEntries([...q('switches').querySelectorAll<HTMLElement>('li')].map(item => [item.dataset.switch, item.textContent]))

  it('a finished setup shows a summary with the switches instead of the steps', async () => {
    await mount(json({ ...initialized(), multiTargetEnabled: true, savedConnectionsEnabled: false }))
    expect(shownSteps()).toEqual([])
    expect(q('steps').style.display).toBe('none')
    for (const id of ['prev', 'next']) expect(absent(id)).toBe(true)
    expect(q('initialized').textContent).toContain('首次接入已完成。保存配置不会向宜搭发送数据。')
    expect(switchStates()).toEqual({ 'multi-target': '多目标配置：已开启', send: '发送：未开启', 'saved-connections': '保存连接：未开启',
      'form-fields': '读取表单字段：已开启' })
    expect(q('where-next').textContent).toContain('请在各项目的「表设置」里配置推送目标')
    expect(q('initialized-tech').textContent).toContain(ids.target)
    expect(root!.textContent).not.toMatch(/canSend|单行 CREATE/)
  })

  it('a finished setup without the multi-target switch says who has to act', async () => {
    await mount(json(initialized({ send: true })))
    expect(switchStates()).toMatchObject({ 'multi-target': '多目标配置：未开启', send: '发送：已开启' })
    expect(q('where-next').textContent).toContain('需要实施人员在服务器上开启后')
  })

  it('keeps the older single-row push folded, and unfolds it for as long as a grant is in progress', async () => {
    await mount(json(initialized({ send: true })))
    const body = q('body')
    expect(body.style.display).toBe('none')
    await click('legacy-toggle')
    expect(q('legacy-toggle').getAttribute('aria-expanded')).toBe('true')
    // All three local steps together, and no fourth.
    expect(shownSteps()).toEqual([1, 2, 3])
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01')
    for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
    await click('run')
    expect(q('owner-open').textContent).toBe('打开旧版单行推送确认')
    await click('owner-open')
    fetchSpy.mockResolvedValueOnce(json(metadata(), 201)); await click('owner-save')
    await choose('owner-row', ids.row)
    fetchSpy.mockResolvedValueOnce(json({ operationId: ids.operation, rowKey: ids.row, planDigest: 'a'.repeat(64), rowPayloadDigest: 'b'.repeat(64),
      target: { targetRef: ids.target, identityKind: 'owner-attested-single-target', evidenceVersion: 1, reviewRef: 'SYN-REVIEW',
        organizationId: 'SYN-ORG', appType: 'APP_SYN01', formUuid: 'FORM-SYN-01' },
      payload: { 'manual-0': 'SYN-P1' },
      policy: { intent: 'create', maxAttempts: 1, maxTtlMs: 900000, requiresExplicitConfirmation: true, unknownMustNotRetry: true },
      canSend: false, externalWriteAttempted: false }))
    await click('owner-preview')
    // Folding hides it and loses nothing.
    await click('legacy-toggle')
    expect(body.style.display).toBe('none')
    await click('legacy-toggle')
    await check('owner-ack')
    fetchSpy.mockReturnValueOnce(new Promise<Response>(() => {})); await click('owner-approve')
    expect(q<HTMLButtonElement>('legacy-toggle').disabled).toBe(true)
    expect(body.style.display).toBe('')
    expect(q('legacy-toggle').getAttribute('aria-expanded')).toBe('true')
    expect(q('body')).toBe(body)
  })

  it('never goes back to the steps once the setup is done, not even after a refusal', async () => {
    await mountWithConnections([connection], { ...initialized(), savedConnectionsEnabled: true })
    await choose('reuse-select', connectionId); await type('reuse-form', 'FORM-SYN-02')
    fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_DENIED', 403)); await click('reuse-read')
    expect(q('status').textContent).toContain('没有权限')
    expect(absent('initialized')).toBe(true)
    expect(shownSteps()).toEqual([])
    expect(q('steps').style.display).toBe('none')
  })

  it.each([
    ['setup', () => json(ready())],
    ['enabled', () => json({ ...initialized(), multiTargetEnabled: true })],
    ['multi-target-off', () => json(initialized())],
    ['unconfirmed', () => failure('YIDA_INITIALIZATION_UNAVAILABLE')],
    ['closed', () => failure('YIDA_INITIALIZATION_DENIED', 403)],
  ])('tells the page around it that the setup is %s, after reading', async (last, reply) => {
    const phase = vi.fn()
    fetchSpy.mockResolvedValueOnce(reply())
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp(StockPreparationYidaPreviewPanel, { onPhase: phase }); app.mount(root); await flush()
    expect(phase.mock.calls.map(([value]) => value)).toEqual(['reading', last])
  })

  it('a failed status read is retried automatically, then offers one retry button; nothing is POSTed', async () => {
    vi.useFakeTimers()
    await mount(failure('YIDA_INITIALIZATION_UNAVAILABLE'))
    for (const delay of [2000, 5000, 10000]) {
      expect(q('status').textContent).toBe('服务器状态未确认，系统正在自动重新读取；确认之前不能保存。')
      expect(absent('status-retry')).toBe(true)
      fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_UNAVAILABLE'))
      await vi.advanceTimersByTimeAsync(delay); await flush()
    }
    expect(fetchSpy).toHaveBeenCalledTimes(4)
    expect(fetchSpy.mock.calls.every(call => call[1].method === 'GET')).toBe(true)
    expect(q('status-retry')).toBeTruthy()
    // It has stopped, and says so. The server gives a missing owner registration no code of its own.
    expect(q('status').textContent).toBe('服务器状态未确认，自动重新读取已停止；确认之前不能保存。')
    expect(q('error-hint').textContent).toContain('可能是服务器还没有登记接入负责人')
    fetchSpy.mockResolvedValueOnce(json(ready())); await click('status-retry')
    expect(q('status').textContent).toContain('服务器已就绪')
    expect(absent('error-hint')).toBe(true)
  })

  it('brings a refusal into view after the request the operator sent, and never after an automatic read', async () => {
    vi.useFakeTimers()
    const scrolled: string[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(`${this.getAttribute('data-testid')}|${q('error').textContent}`) }
    try {
      await mount(failure('YIDA_INITIALIZATION_UNAVAILABLE'))
      fetchSpy.mockResolvedValueOnce(json(ready())); await vi.advanceTimersByTimeAsync(2000); await flush()
      await fillStep1(); await testOk()
      expect(scrolled).toEqual([])
      fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_THROTTLED', 429)); await click('connection-test')
      expect(scrolled.splice(0)).toEqual(['sp-yida-status|YIDA_CONNECTION_TEST_THROTTLED'])
      await testOk(); await click('run'); await type('review', 'SYN-REVIEW')
      fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_ENCRYPTION_NOT_READY')).mockResolvedValueOnce(json(ready()))
      await click('save-submit'); await flush()
      expect(scrolled).toEqual(['sp-yida-status|YIDA_INITIALIZATION_ENCRYPTION_NOT_READY'])
      expect(q('error-hint').textContent).toContain('ENCRYPTION_KEY')
    } finally { Element.prototype.scrollIntoView = original }
  })

  it('测试连接 sends the pair and the named form, then the YiDa fields fill the mapping by label', async () => {
    await mount(); await fillStep1()
    expect(q('connection-test').textContent).toContain('并读取表单字段')
    await testOk()
    const body = sentBody(1)
    expect(fetchSpy.mock.calls[1][0]).toBe(`${endpoint}/connection-test`)
    expect(body).toEqual({ commandId: ids.command, mode: 'candidate', material: { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET' },
      form: { appType: 'APP_SYN01', formUuid: 'FORM-SYN-01', systemToken: 'SYN-SYSTEM-TOKEN', userId: 'SYN-USER' } })
    expect(q('connection-result').textContent).toContain('appKey/appSecret 有效')
    expect(q('form-read-result').textContent).toContain('10 个字段（可映射 9 个）')
    expect(q('step-1').textContent).toContain('已完成')
    // Auto-matched by label; the date field is never offered.
    expect(q<HTMLSelectElement>('map-target-0').value).toBe('textField_proj')
    expect(q<HTMLSelectElement>('map-target-7').value).toBe('numberField_qty')
    expect([...q<HTMLSelectElement>('map-target-0').options].map(option => option.value)).not.toContain('dateField_due')
    // The number source offers only number fields.
    expect([...q<HTMLSelectElement>('map-target-7').options].map(option => option.value)).toEqual(['', 'numberField_qty'])
    expect(q<HTMLSelectElement>('map-mode-8').value).toBe('raw')
    expect(q('map-row-8').textContent).toContain('直接写入「优先级」的内容，不检查是否在宜搭选项中。')
    expect(absent('map-options-8')).toBe(true)
    expect(absent('map-issues')).toBe(true)
    await click('run')
    expect(q('summary').textContent).toContain('计划创建 2')
  })

  // 优先级 is row 8; the form has two text choice fields it can go to.
  const withOptions = (first: string[] | undefined, second?: string[]) => [
    ...yidaFields.map(field => field.fieldId === 'selectField_pri' && first ? { ...field, options: first } : field),
    { fieldId: 'radioField_other', label: '处理方式', componentName: 'RadioField', parentId: null, ...(second ? { options: second } : {}) },
  ]
  it('keeps the selected mode on a fresh read and explains an unmatched or unsafe value', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['暂缓']))
    await choose('map-mode-8', 'original')
    await testOk(withOptions(['另行通知']))
    expect(q<HTMLSelectElement>('map-mode-8').value).toBe('original')
    await click('run')
    expect(q('result-row-0').textContent).toContain('可改用「原样写入」')
    await choose('map-mode-8', 'raw')
    await testOk(withOptions(['待确认']))
    expect(absent('map-options-note-8')).toBe(true)
    await click('run')
    expect(q('summary').textContent).toContain('计划创建 2')
    const rows = JSON.parse(q<HTMLTextAreaElement>('rows').value)
    rows[0].priority = 'SYN-PADDED '
    await type('rows', JSON.stringify(rows)); await click('run')
    expect(q('result-row-0').textContent).toContain('首尾不能有空格')
  })
  it('defaults manual choice controls to raw and protects the project lookup and scalar identity', async () => {
    await mount(json(ready({ fields: false }))); await fillStep1()
    for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
    await choose('map-control-8', 'multiSelect')
    expect(q<HTMLSelectElement>('map-mode-8').value).toBe('raw')
    await choose('map-control-1', 'radio')
    expect(absent('map-issues')).toBe(true)
    await choose('map-control-1', 'checkbox')
    expect(q('map-issues').textContent).toContain('不能用多选')
    await choose('map-control-0', 'select')
    expect(q<HTMLSelectElement>('map-mode-0').value).toBe('original')
    await choose('map-mode-0', 'raw')
    expect(q('map-issues').textContent).toContain('项目号用于查找')
  })
  it('fills an empty option list from the form, and drops it when the row moves to another field', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急'], ['自制', '外协']))
    await choose('map-mode-8', 'original')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    expect(q('map-options-note-8').textContent).toContain('选项已从宜搭表单读取，共 2 个')
    await choose('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('自制\n外协')
    await testOk(withOptions(['普通', '加急']))
    // Same field, list unknown this time: what is there stays, without a claim about the form.
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('自制\n外协')
    expect(absent('map-options-note-8')).toBe(true)
    await choose('map-target-8', 'selectField_pri')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    await choose('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
  })
  it('follows the form on a new read only while the list is untouched', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急']))
    await choose('map-mode-8', 'original')
    await testOk(withOptions(['普通', '特急']))
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n特急')
    await type('map-options-8', '普通\n暂缓')
    await testOk(withOptions(['普通', '加急'], ['自制']))
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n暂缓')
    expect(q('map-options-note-8').textContent).toContain('表单里有、这里没有：加急。这里有、表单里没有：暂缓。')
    await choose('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n暂缓')
    expect(q('map-options-note-8').textContent).toContain('不一致，请核对')
  })
  it('a typed list that equals the form once is still typed: no later read replaces it and no move clears it', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(undefined))
    await choose('map-mode-8', 'original')
    await type('map-options-8', '普通\n加急')
    await testOk(withOptions(['普通', '加急']))
    expect(q('map-options-note-8').textContent).toContain('与填写的一致')
    await testOk(withOptions(['普通', '特急']))
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    expect(q('map-options-note-8').textContent).toContain('表单里有、这里没有：特急。这里有、表单里没有：加急。')
    await testOk(withOptions(['普通', '加急']))
    await choose('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
  })
  it('keeps a list edited back to the original text when the form changes', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急']))
    await choose('map-mode-8', 'original')
    await type('map-options-8', '普通\n暂缓')
    await type('map-options-8', '普通\n加急')
    await testOk(withOptions(['普通', '特急']))
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    expect(q('map-options-note-8').textContent).toContain('这里有、表单里没有：加急')
  })
  it('a filled list does not follow the row to a component ID typed by hand', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急']))
    await choose('map-mode-8', 'original')
    // The read fails, so the component ID is an input.
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [] }))); await click('connection-test')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    await type('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
    await testOk(withOptions(['普通', '加急']))
    expect(q<HTMLSelectElement>('map-target-8').value).toBe('radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
    expect(q('step-2').textContent).not.toContain('已完成')
    // The same while the next read is still on its way; a typed list stays.
    await choose('map-target-8', 'selectField_pri')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('普通\n加急')
    let reply!: (response: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve })); await click('connection-test')
    await type('map-target-8', 'radioField_other')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
    await type('map-options-8', '自制')
    await type('map-target-8', 'selectField_pri')
    reply(json(probeView('ok', { outcome: 'ok', fields: withOptions(['普通', '加急']) }))); await flush()
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('自制')
  })
  it('names a repeated line instead of calling the list equal to the form', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急']))
    await choose('map-mode-8', 'original')
    await type('map-options-8', '普通\n普通\n加急')
    expect(q('map-options-note-8').textContent).toBe('与从宜搭表单读取的选项不一致，请核对。这里重复填写：普通。')
  })
  it('does not carry a filled list to another form', async () => {
    await mount(); await fillStep1(); await testOk(withOptions(['普通', '加急']))
    await choose('map-mode-8', 'original')
    await type('form-uuid', 'FORM-SYN-02')
    await testOk(withOptions(undefined))
    await choose('map-mode-8', 'original')
    expect(q<HTMLSelectElement>('map-target-8').value).toBe('selectField_pri')
    expect(q<HTMLTextAreaElement>('map-options-8').value).toBe('')
  })
  it.each(['MultiSelectField', 'CheckboxField'])('blocks a %s identity field on first read and re-read', async componentName => {
    const fields = yidaFields.map(field => field.fieldId === 'textField_mat' ? { ...field, componentName } : field)
    await mount(); await fillStep1(); await testOk(fields); await click('map-remove-8')
    const material = q<HTMLSelectElement>('map-target-4')
    expect(material.value).toBe('')
    expect([...material.options].some(option => option.value === 'textField_mat' && !option.disabled)).toBe(false)
    for (const word of ['材质', '多选', '文本']) expect(q('map-issues').textContent).toContain(word)
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)

    await testOk(); await click('run')
    expect(q('summary').textContent).toContain('无效 0')
    await testOk(fields)
    if (!absent('map-options-4')) await type('map-options-4', 'MAT-1')
    expect(absent('result')).toBe(true)
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
  })

  it('locks the required parent on match and reselection, rejects a blank parent and prevents dropping the required field', async () => {
    const fields = yidaFields.map(field => field.fieldId === 'textField_parent' ? { ...field, required: true } : field)
    await mount(); await fillStep1(); await testOk([...fields,
      { fieldId: 'other', label: '备注', componentName: 'TextField', parentId: null }])
    await click('map-remove-8')
    const required = q<HTMLInputElement>('map-required-6')
    expect(required.checked).toBe(true)
    expect(required.disabled).toBe(true)
    await click('run')
    expect(q('result-row-0').textContent).toContain('父组件图号')
    expect(q('preview-blocked').textContent).toContain('无效')

    await choose('map-target-6', 'other')
    expect(required.disabled).toBe(false)
    if (required.checked) await click('map-required-6')
    expect(q('map-issues').textContent).toContain('必填')
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)
    await choose('map-target-6', 'textField_parent')
    expect(required.checked).toBe(true)
    expect(required.disabled).toBe(true)
    expect(q<HTMLButtonElement>('run').disabled).toBe(false)
  })

  it('keeps the first form’s required choice in the older single-row preview', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await mount(); await fillStep1()
    await testOk(yidaFields.map((field, i) => i === 8 ? { ...field, required: true } : field))
    await click('run'); await type('review', 'SYN-REVIEW')
    fetchSpy.mockResolvedValueOnce(json(initialized({ send: true }), 201))
    await click('save-submit')
    expect(q('initialized')).toBeTruthy()
    expect(q<HTMLInputElement>('map-required-8').disabled).toBe(true)
    await click('map-remove-8')
    expect(q('map-issues').textContent).toContain('优先级')
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)
    await type('form-uuid', 'FORM-SYN-02')
    expect(root?.querySelector('[data-code="YIDA_INITIALIZATION_REQUIRED_FIELD"]')).toBeNull()
    await type('form-uuid', 'FORM-SYN-01')
    expect(q('map-issues').textContent).toContain('优先级')
  })

  it.each([
    ['YIDA_INITIALIZATION_IDENTITY_ALTERED', 400, '4', '材质', '单选'],
    ['YIDA_INITIALIZATION_REQUIRED_FIELD', 409, '6', '重新读表', '必填'],
  ] as const)('explains %s without using an index from another field directory', async (code, status, index, label, fix) => {
    await mount(); await fillStep1(); await testOk(); await click('map-remove-8')
    await click('run'); await type('review', 'SYN-REVIEW')
    const refusal = failure(code, status)
    refusal.headers.set('X-Yida-Field-Index', index)
    fetchSpy.mockResolvedValueOnce(refusal).mockResolvedValueOnce(json(ready()))
    await click('save-submit'); await flush()
    expect(q('error').textContent).toBe(code)
    expect(q('error-hint').textContent).toContain(label)
    expect(q('error-hint').textContent).toContain(fix)
    expect(q('error-hint').textContent).not.toContain('父组件图号')
  })

  it('a successful read without mappable fields cannot fall back to manual field IDs', async () => {
    await mount(); await fillStep1(); await testOk([])
    expect(q('form-read-result').textContent).toContain('可映射字段为 0 个')
    expect(q('map-target-0').tagName).toBe('SELECT')
    expect([...q<HTMLSelectElement>('map-target-0').options].map(option => option.value)).toEqual([''])
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)
  })

  it('separates an unreadable MetaSheet response from a DingTalk rejection', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(json({}))
    await click('connection-test')
    expect(q('error-hint').textContent).toContain('YIDA_CONNECTION_TEST_RESULT')
    expect(absent('connection-result')).toBe(true)
    expect(absent('form-read-result')).toBe(true)
  })

  it('with the form read switch off: only the pair is tested and manual mappings can still be saved', async () => {
    await mount(json(ready({ fields: false }))); await fillStep1()
    expect(q('fields-manual').textContent).toContain('手动填写')
    fetchSpy.mockResolvedValueOnce(json(probeView('ok'))); await click('connection-test')
    expect(Object.keys(sentBody(1))).toEqual(['commandId', 'mode', 'material'])
    expect(q<HTMLInputElement>('map-target-0').tagName).toBe('INPUT')
    expect(q('step-1').textContent).toContain('已完成')
    await type('form-uuid', 'FORM-SYN-02')
    for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
    await click('run'); await type('review', 'SYN-REVIEW')
    // Issue #7092: without a field directory nothing can be checked, so the key fields are confirmed by hand.
    expect(q('map-flag-7-no-catalog').textContent).toContain('无法核对')
    expect(q('key-check-quantity').textContent).toContain('未读表，无法自动核对')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    expect(q('save-blocked').textContent).toContain('主要字段核对')
    await check('key-check-ack')
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await click('save-submit')
    expect(sentBody(2).draft.config).toMatchObject({
      target: { appType: 'APP_SYN01', formUuid: 'FORM-SYN-02' },
      fieldMap: STOCK_PREP_YIDA_SOURCE_FIELDS.map((_, index) => ({ target: `manual-${index}` })),
    })
  })

  it('a rejected form read says why in plain words and leaves the mapping manual', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [] }))); await click('connection-test')
    expect(q('form-read-result').textContent).toContain('宜搭表单数据读权限')
    expect(q('step-1').textContent).not.toContain('已完成')
    expect(q<HTMLInputElement>('map-target-0').tagName).toBe('INPUT')
  })

  it('confirms and saves once only after preview and review, without starting a send', async () => {
    await mount(json(ready({ send: true }))); await fillStep1(); await testOk()
    const button = q<HTMLButtonElement>('save-submit')
    expect(button.textContent).toBe('确认并保存启用')
    expect(absent('ack')).toBe(true)
    const description = document.getElementById(button.getAttribute('aria-describedby') ?? '')
    expect(description).toBe(button.previousElementSibling)
    expect(description?.textContent).toMatch(/核对宜搭表单和执行人.*永久占用一个槽位.*仅保存配置.*不向宜搭发送数据/)

    await type('review', 'SYN-REVIEW')
    expect(q('save-blocked').textContent).toContain('预演还没有通过')
    expect(button.disabled).toBe(true)
    button.click()
    await type('review', '')
    await click('run')
    expect(q('save-blocked').textContent).toContain('请填写人工审核编号')
    expect(button.disabled).toBe(true)
    button.click()
    await type('review', 'SYN-REVIEW')
    expect(button.disabled).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    let reply!: (response: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve }))
    button.click()
    button.click()
    await flush()
    expect(button.disabled).toBe(true)
    expect(fetchSpy.mock.calls.slice(2).map(([url, init]) => [url, init.method])).toEqual([[endpoint, 'POST']])
    reply(json(initialized({ send: true }), 201))
    await flush()
    expect(q('initialized').textContent).toContain('保存配置不会向宜搭发送数据')
    expect(q('owner-open')).toBeTruthy()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it('guards rows edited back on step 3 while step 4 is saving without autosave', async () => {
    fetchSpy.mockResolvedValueOnce(json(ready()))
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp({
      setup() {
        provideWorkbenchDrafts(zh => zh)
        return () => h(StockPreparationYidaPreviewPanel)
      },
    })
    app.mount(root)
    await flush(); await fillStep1(); await testOk()
    await click('next')
    await click('next'); await click('run')
    await click('next'); await type('review', 'SYN-REVIEW')
    let reply!: (response: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve }))
    await click('save-submit')
    await click('prev')
    expect(shownSteps()).toEqual([3])
    await type('rows', '[]')
    reply(json(initialized(), 201))
    await flush()
    expect(q('initialized')).toBeTruthy()
    const canLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    expect(canLeave()).toBe(false)
    await type('rows', sentBody(2).draft.rowsText)
    expect(canLeave()).toBe(true)
  })

  // R-107 revision: a blank organization input is an explicit omission (no key, never '' or a default organization).
  it.each(['SYN-ORG', '', '  '])('mapping → preview → 保存启用: one POST with the v2 seven-key contract, trimmed credentials and an auto-archived rule draft (organization input %j)', async organization => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:synthetic'), revokeObjectURL: vi.fn() }))
    await mount(); await fillStep1(organization); await testOk()
    expect(absent('map-issues')).toBe(true)
    expect(q<HTMLButtonElement>('run').disabled).toBe(false)
    await click('run')
    expect(q('summary').textContent).toContain('计划创建 2')
    expect(q('step-3').textContent).toContain('已完成')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await type('review', 'SYN-REVIEW')
    expect(absent('save-blocked')).toBe(true)
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await click('save-submit')
    const body = sentBody(2)
    expect(fetchSpy.mock.calls[2][0]).toBe(endpoint)
    expect(Object.keys(body)).toEqual(['commandId', 'material', 'draft', 'attestation'])
    expect(body.material).toEqual(secrets)
    expect(body.attestation).toEqual({ kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW',
      ...(organization.trim() ? { organizationId: organization } : {}), executionIdentity: 'SYN-USER' })
    expect('organizationId' in body.attestation).toBe(organization.trim() !== '')
    expect(body.draft.config).toMatchObject({ version: 2, intent: 'create', target: { appType: 'APP_SYN01', formUuid: 'FORM-SYN-01' },
      businessKey: ['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode'], emptyKeyFields: ['parentCode'] })
    expect(body.draft.config.fieldCatalog[8]).toEqual({ id: 'selectField_pri', control: 'select', required: false, selection: { mode: 'raw' } })
    expect(body.draft.allocation).toEqual({ mode: 'original' })
    // The rule draft was archived automatically: rules only, no target or credential.
    expect(download).toHaveBeenCalledTimes(1)
    const archive = q<HTMLTextAreaElement>('rule-archive-text').value
    expect(parseYidaRuleTemplate(archive).rules).toMatchObject({ version: 2, intent: 'create', fieldCatalog: body.draft.config.fieldCatalog })
    for (const leaked of ['APP_SYN01', 'FORM-SYN-01', 'SYN-KEY', 'SYN-SECRET', 'SYN-SYSTEM-TOKEN']) expect(archive).not.toContain(leaked)
    expect(q('archived').textContent).toContain('yida-rule-draft-FORM-SYN-01-')
    expect(q('initialized').textContent).toContain('保存配置不会向宜搭发送数据')
    expect(q('step-4').textContent).toContain('已完成')
    // Inputs no longer hold the credentials.
    for (const key of ['organization', ...Object.keys(secrets)]) expect(q<HTMLInputElement>(key).value).toBe('')
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it('an edit after the preview drops it (no save from a stale preview); credentials typed first are kept', async () => {
    await mount(); await fillStep1(); await testOk()
    await click('run'); expect(q('step-3').textContent).toContain('已完成')
    await choose('map-target-0', '')
    expect(absent('result')).toBe(true)
    expect(q('step-3').textContent).not.toContain('已完成')
    // jsdom strips the line break from a password box's value; the typed text itself is kept.
    expect(q<HTMLInputElement>('appKey').value).toBe('SYN-KEY')
  })

  it.each([
    ['form-uuid', 'FORM-SYN-02', { appType: 'APP_SYN01', formUuid: 'FORM-SYN-02' }],
    ['app-type', 'APP_SYN02', { appType: 'APP_SYN02', formUuid: 'FORM-SYN-01' }],
  ] as const)('changing %s cannot save field IDs from the previous form', async (input, value, target) => {
    const newFields = yidaFields.map(field => ({ ...field, fieldId: `${field.fieldId}_new` }))
    await mount(); await fillStep1(); await testOk()
    await click('run'); await type('review', 'SYN-REVIEW')
    await type(input, value)
    await click('run'); await click('save-submit')
    expect(fetchSpy.mock.calls.filter(call => call[0] === endpoint && call[1].method === 'POST')).toHaveLength(0)
    expect(q<HTMLInputElement>('map-target-0').value).toBe('')
    expect(absent('form-read-result')).toBe(true)
    for (const key of ['appKey', 'appSecret', 'userId'] as const) expect(q<HTMLInputElement>(key).value).toBe(secrets[key])
    const systemToken = input === 'app-type' ? 'SYN-SECOND-APP-TOKEN' : secrets.systemToken
    if (input === 'app-type') {
      expect(q<HTMLInputElement>('systemToken').value).toBe('')
      expect(q<HTMLButtonElement>('connection-test').disabled).toBe(true)
      expect(q('connection-blocked').textContent).toContain('部署运维')
      await type('systemToken', systemToken)
    } else {
      expect(q<HTMLInputElement>('systemToken').value).toBe(systemToken)
    }
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(false)
    await testOk(newFields)
    expect(sentBody(2).form).toEqual({ ...target, systemToken, userId: secrets.userId })
    await click('run')
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await click('save-submit')
    expect(sentBody(3).draft.config).toMatchObject({
      target,
      fieldMap: newFields.slice(0, -1).map(field => ({ target: field.fieldId })),
    })
  })

  it.each([
    ['userId', 'SYN-USER-2'],
    ['systemToken', 'SYN-SYSTEM-TOKEN-2'],
  ] as const)('changing %s requires a successful read and a fresh preview before saving', async (input, value) => {
    await mount(); await fillStep1(); await testOk()
    await click('run'); await type('review', 'SYN-REVIEW')
    expect(q('step-1').textContent).toContain('已完成')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
    await type(input, value)
    expect(q('step-1').textContent).toContain('当前')
    expect(absent('form-read-result')).toBe(true)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    expect(absent('result')).toBe(true)
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [] })))
    await click('connection-test')
    expect(sentBody(2).form[input]).toBe(value)
    expect(q('form-read-result').textContent).toContain('钉钉拒绝')
    await click('run'); await click('save-submit')
    expect(fetchSpy.mock.calls.filter(call => call[0] === endpoint && call[1].method === 'POST')).toHaveLength(0)
    await testOk()
    expect(sentBody(3).form[input]).toBe(value)
    expect(q('step-1').textContent).toContain('已完成')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await click('run')
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await click('save-submit')
    expect(sentBody(4).material[input]).toBe(value)
  })

  it.each([
    [{ category: 'permission_denied', httpStatus: 403, code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied', subcode: null },
      ['权限不足', '宜搭表单数据读权限', 'HTTP 403', '错误码 Forbidden.AccessDenied.AccessTokenPermissionDenied']],
    [{ category: 'invalid_request', httpStatus: 400, code: 'InvalidParameter', subcode: 'user.invalid' },
      ['请求参数不对', 'systemToken', 'HTTP 400', '错误码 InvalidParameter', '子错误码 user.invalid']],
    [{ category: 'invalid_request', httpStatus: 200, code: 'accessKeyNotMatch', subcode: null },
      ['systemToken', '同一个宜搭应用', 'HTTP 200', 'accessKeyNotMatch']],
    [{ category: 'invalid_request', httpStatus: 400, code: null, subcode: 'accessKeyNotMatch' },
      ['systemToken', '同一个宜搭应用', 'HTTP 400', 'accessKeyNotMatch']],
    [{ category: 'not_found', httpStatus: 404, code: null, subcode: null }, ['找不到这张表单', 'HTTP 404']],
    [{ category: 'throttled', httpStatus: 429, code: null, subcode: null }, ['限流']],
  ] as const)('issue #7062: a refused field read names the DingTalk reason (%o)', async (rejection, expected) => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [], rejection })))
    await click('connection-test')
    const text = q('form-read-result').textContent ?? ''
    for (const part of expected) expect(text).toContain(part)
    expect(text).not.toContain('系统无法区分')
  })

  it('issue #7062: a refused read without a reason keeps the generic copy', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [] })))
    await click('connection-test')
    expect(q('form-read-result').textContent).toContain('系统无法区分')
  })

  it.each([
    [{ category: 'invalid_request', httpStatus: 400, code: 'invalidParameter.parameter.accessKeyNotMatch', subcode: null },
      ['当前 appType', '部署运维', 'systemToken', 'HTTP 400', '错误码 invalidParameter.parameter.accessKeyNotMatch']],
    [{ category: 'unexpected_response', httpStatus: 200, code: null, subcode: null },
      ['钉钉已应答', 'MetaSheet 未能从应答中解析出表单字段', 'HTTP 200']],
  ] as const)('diagnoses a failed field read for a new application after the old application succeeded (%o)', async (rejection, expected) => {
    await mount(); await fillStep1(); await testOk()
    expect(q('step-1').textContent).toContain('已完成')
    await type('app-type', 'APP_SYN02'); await type('form-uuid', 'FORM-SYN-02')
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(true)
    await type('systemToken', 'SYN-SECOND-APP-TOKEN')
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'upstream_rejected', fields: [], rejection })))
    await click('connection-test')
    const text = q('form-read-result').textContent ?? ''
    for (const part of expected) expect(text).toContain(part)
    expect(text).not.toContain('请逐项核对')
    expect(q('connection-result').textContent).toContain('钉钉发了令牌')
    expect(q('step-1').textContent).toContain('当前')
    expect(q<HTMLButtonElement>('run').disabled).toBe(true)
  })

  it('keeps a token entered before the first app and clears it when the committed app is erased', async () => {
    await mount(); await type('systemToken', secrets.systemToken)
    for (const value of ['A', 'AP', 'APP_SYN01']) await type('app-type', value)
    q('app-type').dispatchEvent(new Event('change')); await flush()
    await type('app-type', ' APP_SYN01 ')
    expect(q<HTMLInputElement>('systemToken').value).toBe(secrets.systemToken)
    await type('app-type', '')
    await type('app-type', 'APP_SYN02')
    expect(q<HTMLInputElement>('systemToken').value).toBe('')
  })

  it('can still test the DingTalk pair alone on an application change when field reading is off', async () => {
    await mount(json(ready({ fields: false }))); await fillStep1()
    await type('app-type', 'APP_SYN02')
    expect(q<HTMLInputElement>('systemToken').value).toBe('')
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(false)
    fetchSpy.mockResolvedValueOnce(json(probeView('ok'))); await click('connection-test')
    expect(sentBody(1)).toEqual({ commandId: ids.command, mode: 'candidate', material: { appKey: secrets.appKey, appSecret: secrets.appSecret } })
  })

  it('a late field read does not restore mappings after the target changes during the request', async () => {
    await mount(); await fillStep1()
    let reply!: (response: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve }))
    await click('connection-test')
    await type('form-uuid', 'FORM-SYN-02')
    reply(json(probeView('ok', { outcome: 'ok', fields: yidaFields })))
    await flush()
    expect(absent('form-read-result')).toBe(true)
    expect(q<HTMLInputElement>('map-target-0').value).toBe('')
    expect(q('step-1').textContent).toContain('当前')
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(false)
  })

  it('a changed appKey after an ok test blocks saving until a re-test or the owner override', async () => {
    await mount(json(ready({ fields: false }))); await fillStep1()
    fetchSpy.mockResolvedValueOnce(json(probeView('ok'))); await click('connection-test')
    for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
    await click('run'); await type('review', 'SYN-REVIEW')
    await check('key-check-ack')
    await type('appKey', 'SYN-KEY-2')
    expect(q('connection-mismatch')).toBeTruthy()
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await check('connection-override')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
  })

  it('keeps this window’s edits when a different submission finished setup', async () => {
    fetchSpy.mockResolvedValueOnce(json(ready()))
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp({ setup() {
      provideWorkbenchDrafts(zh => zh)
      return () => h(StockPreparationYidaPreviewPanel)
    } })
    app.mount(root)
    await flush(); await fillStep1(); await testOk()
    await click('run'); await type('review', 'SYN-REVIEW')
    fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_CONFLICT', 409))
    fetchSpy.mockResolvedValueOnce(json(initialized()))
    await click('save-submit'); await flush()
    expect(q('status').textContent).toContain('本页修改未保存')
    expect(q('error').textContent).toBe('YIDA_INITIALIZATION_CONFLICT')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  })

  it('a lost save reply is never re-POSTed: the page re-reads the status until it is known', async () => {
    vi.useFakeTimers()
    await mount(); await fillStep1(); await testOk()
    await click('run'); await type('review', 'SYN-REVIEW')
    fetchSpy.mockRejectedValueOnce(new TypeError('synthetic network loss'))
    fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_UNAVAILABLE'))
    await click('save-submit'); await flush()
    expect(q('status').textContent).toContain('未确认')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    fetchSpy.mockResolvedValueOnce(json(initialized(), 200))
    await vi.advanceTimersByTimeAsync(2000); await flush()
    expect(q('initialized')).toBeTruthy()
    expect(q('status').textContent).toContain('本页提交结果未确认')
    expect(fetchSpy.mock.calls.filter(call => call[1].method === 'POST' && call[0] === endpoint)).toHaveLength(1)
  })

  it('an initialized slot permits a fresh local preview without reopening credentials or saving again', async () => {
    await mount(json(initialized({ send: true })))
    expect(q('initialized')).toBeTruthy()
    for (const key of ['organization', ...Object.keys(secrets)]) expect(q<HTMLInputElement>(key).disabled).toBe(true)
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(true)
    expect(absent('save')).toBe(true)
    expect(q<HTMLButtonElement>('owner-open').disabled).toBe(true)
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01')
    for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
    await click('run')
    expect(q('summary').textContent).toContain('计划创建 2')
    expect(q<HTMLButtonElement>('owner-open').disabled).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('a DENIED test clears every private input and closes the session', async () => {
    await mount(); await fillStep1()
    fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_DENIED', 403)); await click('connection-test')
    for (const key of ['organization', ...Object.keys(secrets)]) expect(q<HTMLInputElement>(key).value).toBe('')
    expect(q('status').textContent).toContain('不是宜搭锚点 owner')
  })

  it('never writes typed credentials to browser storage or the console', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem'), log = vi.spyOn(console, 'log'), warn = vi.spyOn(console, 'warn')
    await mount(); await fillStep1(); await testOk()
    for (const spy of [set, log, warn]) {
      for (const call of spy.mock.calls) for (const value of Object.values(secrets)) expect(JSON.stringify(call)).not.toContain(value)
    }
  })
  // ── saved application connections (issue #7066) ─────────────────────────────────────────────────────
  const connectionId = '77777777-7777-4777-8777-777777777777'
  const connection = { connectionId, name: '备料测试应用', appType: 'APP_SYN01', organizationId: 'SYN-ORG',
    appKeyHint: 'SY**01', executorHint: 'SY**ER', version: 1 }
  const savedReady = () => ({ ...ready(), savedConnectionsEnabled: true })
  async function mountWithConnections(connections: unknown[] = [connection], initial: unknown = savedReady()) {
    fetchSpy.mockResolvedValueOnce(json(initial))
    fetchSpy.mockResolvedValueOnce(json({ connections }))
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp(StockPreparationYidaPreviewPanel); app.mount(root)
    await flush()
  }
  describe('#7250 reuse from an enabled first form', () => {
    const other = { ...connection, name: '第二个连接', connectionId: '88888888-8888-4888-8888-888888888888', appType: 'APP_SYN02' }
    const status = { ...initialized({ send: true }), savedConnectionsEnabled: true }
    const read = () => json({ ...probeView('ok', { outcome: 'ok', fields: yidaFields }), mode: 'saved' })
    async function prepare() {
      await mountWithConnections([connection, other], status)
      await choose('reuse-select', connectionId)
      await type('reuse-form', 'FORM-SYN-02')
    }

    it('copies with an explicit confirmation and reads only the new form, keeping the old preview and sender intact', async () => {
      await mountWithConnections([], { ...status, setupDraftsEnabled: true })
      for (const id of ['save', 'connection', 'connection-test', ...Object.keys(secrets)]) expect(absent(id)).toBe(true)
      await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01')
      for (const index of STOCK_PREP_YIDA_SOURCE_FIELDS.keys()) await type(`map-target-${index}`, `manual-${index}`)
      await click('run')
      expect(q<HTMLButtonElement>('owner-open').disabled).toBe(false)
      await type('reuse-name', connection.name)
      expect(q<HTMLButtonElement>('reuse-save').disabled).toBe(true)
      await check('reuse-confirm'); await type('reuse-name', '改名')
      expect(q<HTMLInputElement>('reuse-confirm').checked).toBe(false)
      await type('reuse-name', connection.name); await check('reuse-confirm')
      let finish!: (response: Response) => void
      fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      await click('reuse-save'); await click('reuse-save')
      expect(fetchSpy).toHaveBeenCalledTimes(3)
      expect(sentBody(2)).toEqual({ commandId: ids.command, name: connection.name, confirm: true })
      finish(json(connection)); await flush()
      expect(q<HTMLSelectElement>('reuse-select').value).toBe(connectionId)
      expect(q('reuse-summary').textContent).toContain(connection.executorHint)
      expect(q('reuse-notice').textContent).toContain(connection.name)
      await type('reuse-name', connection.name)
      expect(q<HTMLInputElement>('reuse-confirm').disabled).toBe(true)
      await type('reuse-form', 'FORM-SYN-02')
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      expect(sentBody(3)).toEqual({ commandId: ids.command, mode: 'saved', connectionId,
        form: { appType: connection.appType, formUuid: 'FORM-SYN-02' } })
      expect(q('reuse-catalog').textContent).toContain('10 个字段')
      expect(q<HTMLSelectElement>('reuse-map-textField_proj').value).toBe('projectNo')
      await choose('reuse-map-textField_proj', '')
      expect(absent('reuse-map-dateField_due')).toBe(true)
      expect(q<HTMLInputElement>('map-target-0').value).toBe('manual-0')
      expect(q<HTMLInputElement>('form-uuid').value).toBe('FORM-SYN-01')
      expect(q<HTMLButtonElement>('owner-open').disabled).toBe(false)
      expect(fetchSpy.mock.calls.map(([url, req]) => [req.method, url])).toEqual([
        ['GET', endpoint], ['GET', connections], ['POST', connections + '/from-initialized'], ['POST', endpoint + '/connection-test'],
      ])
    })
    it('does not list when the saved connection switch is off', async () => {
      await mount(json(initialized()))
      expect(absent('reuse')).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
    it.each(['connectionTestEnabled', 'formFieldsReadEnabled'])('hides the read button without %s', async bit => {
      await mountWithConnections([connection], { ...status, [bit]: false })
      await choose('reuse-select', connectionId)
      expect(q('reuse-disabled').textContent).toContain('开启')
      expect(absent('reuse-read')).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
    it('clears results on edits, connection switches, refresh and a failed repeat read', async () => {
      await prepare()
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      expect(absent('reuse-catalog')).toBe(false)
      await type('reuse-form', 'FORM-SYN-03')
      expect(absent('reuse-catalog')).toBe(true)
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      await choose('reuse-select', other.connectionId)
      expect(absent('reuse-catalog')).toBe(true)
      expect(q<HTMLInputElement>('reuse-form').value).toBe('')
      await type('reuse-form', 'FORM-SYN-04')
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      expect(sentBody(4)).toMatchObject({ connectionId: other.connectionId, form: { appType: other.appType } })
      fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_APP_MISMATCH', 409)); await click('reuse-read')
      expect(absent('reuse-catalog')).toBe(true)
      expect(q('reuse-error').textContent).toContain('应用不匹配')
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      fetchSpy.mockResolvedValueOnce(json({ connections: [] })); await click('reuse-reload')
      expect(absent('reuse-catalog')).toBe(true)
      expect(absent('reuse-summary')).toBe(true)
    })
    it.each(['id', 'selection', 'session'])('discards a late read after changing the %s, even after changing back', async action => {
      await prepare()
      let finish!: (response: Response) => void
      fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      await click('reuse-read')
      if (action === 'id') { await type('reuse-form', 'FORM-SYN-03'); await type('reuse-form', 'FORM-SYN-02') }
      if (action === 'selection') { await choose('reuse-select', other.connectionId); await choose('reuse-select', connectionId) }
      if (action === 'session') { window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' })); await flush() }
      expect(fetchSpy.mock.calls[2][1].signal.aborted).toBe(true)
      finish(read()); await flush()
      expect(absent('reuse-catalog')).toBe(true)
      expect(absent('reuse-error')).toBe(true)
      if (action === 'session') expect(absent('reuse')).toBe(true)
    })
    it('keeps other connections available when the first form cannot be used', async () => {
      await mountWithConnections([other], { ...status, multiTargetEnabled: true, credentialUnavailable: true })
      expect(q('status').textContent).toContain('第一张表单的凭据不可用')
      expect(absent('reuse-create')).toBe(true)
      expect(q('reuse-select').textContent).toContain(other.name)
    })
    it.each([
      ['zh-CN', '这张表单的凭据已更换过，不能再导入登记时的连接。请选用已保存的连接，或新增一条连接。'],
      ['en', 'The credentials for this form have changed. You can no longer import the original connection. Select a saved connection or add a new one.'],
    ])('explains how to proceed after an import refusal in %s', async (language, message) => {
      useLocale().setLocale(language)
      await mountWithConnections([other], status)
      await type('reuse-name', connection.name); await check('reuse-confirm')
      fetchSpy.mockResolvedValueOnce(failure('YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED', 409))
      await click('reuse-save')
      expect(q('reuse-error').textContent).toBe(message)
      expect(q('reuse-select').textContent).toContain(other.name)
    })
    it('does not replay an uncertain save, and allows manual list recovery', async () => {
      await mountWithConnections([], status)
      await type('reuse-name', connection.name); await check('reuse-confirm')
      fetchSpy.mockRejectedValueOnce(new Error('do-not-echo'))
      await click('reuse-save')
      expect(q('reuse-error').textContent).toContain('未确认')
      expect(root!.textContent).not.toContain('do-not-echo')
      expect(q<HTMLInputElement>('reuse-confirm').checked).toBe(false)
      await click('reuse-save')
      fetchSpy.mockResolvedValueOnce(json({ connections: [connection] })); await click('reuse-reload')
      expect(q('reuse-select').textContent).toContain(connection.name)
      expect(fetchSpy.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(1)
    })
    it.each([['YIDA_CONNECTION_TEST_DISABLED', 403], ['YIDA_CONNECTION_TEST_CONNECTION_REVOKED', 409]] as const)(
      'drops the selected connection and any prior catalog after %s', async (code, statusCode) => {
        await prepare()
        fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
        fetchSpy.mockResolvedValueOnce(failure(code, statusCode)); await click('reuse-read')
        expect(absent('reuse-summary')).toBe(true)
        expect(absent('reuse-catalog')).toBe(true)
        expect(q('reuse-error').textContent).toContain('刷新')
      })
    it('drops a late creation reply after a session change', async () => {
      await mountWithConnections([], status)
      await type('reuse-name', connection.name); await check('reuse-confirm')
      let finish!: (response: Response) => void
      fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      await click('reuse-save')
      window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' })); await flush()
      expect(fetchSpy.mock.calls[2][1].signal.aborted).toBe(true)
      finish(json(connection)); await flush()
      expect(absent('reuse')).toBe(true)
      expect(root!.textContent).not.toContain(connection.name)
    })
    it('loses the list and fields on a denied read', async () => {
      await prepare()
      fetchSpy.mockResolvedValueOnce(read()); await click('reuse-read')
      fetchSpy.mockResolvedValueOnce(failure('YIDA_CONNECTION_TEST_DENIED', 403)); await click('reuse-read')
      expect(absent('reuse')).toBe(true)
      expect(root!.textContent).not.toContain(other.name)
      expect(q('status').textContent).toContain('没有权限')
    })
  })
  it('lists saved connections, and picking one fills appType/organization and hides the credential inputs', async () => {
    await mountWithConnections()
    expect(fetchSpy.mock.calls[1][0]).toBe(connections)
    expect(q('connection-select').textContent).toContain('备料测试应用 · APP_SYN01 · SY**01')
    await choose('connection-select', connectionId)
    expect(q('connection-summary').textContent).toContain('SYN-ORG')
    expect(q('connection-summary').textContent).toContain('SY**ER')
    expect((q<HTMLInputElement>('app-type') as HTMLInputElement).value).toBe('APP_SYN01')
    for (const id of ['appKey', 'appSecret', 'systemToken', 'userId', 'organization']) expect(absent(id)).toBe(true)
    expect(q('connection-hint').textContent).toContain('只需填写表单 ID')
  })
  it('a picked connection tests the new form by id only: no credential leaves the browser, fields still load', async () => {
    await mountWithConnections()
    await choose('connection-select', connectionId)
    await type('form-uuid', 'FORM-SYN-02')
    fetchSpy.mockResolvedValueOnce(json({ ...probeView('ok', { outcome: 'ok', fields: yidaFields }), mode: 'saved' }))
    await click('connection-test')
    expect(sentBody(2)).toEqual({ commandId: ids.command, mode: 'saved', connectionId,
      form: { appType: 'APP_SYN01', formUuid: 'FORM-SYN-02' } })
    expect(q('form-read-result').textContent).toContain('10 个字段')
    expect(q<HTMLSelectElement>('map-target-0').value).toBe('textField_proj')
  })
  it('editing the application away from the picked connection asks for a matching connection instead', async () => {
    await mountWithConnections()
    await choose('connection-select', connectionId)
    await type('app-type', 'APP_OTHER')
    expect(q('connection-app-mismatch').textContent).toContain('请选择与该应用匹配的连接')
    expect(q('connection-blocked').textContent).toContain('与所选连接不一致')
    expect(q<HTMLButtonElement>('connection-test').disabled).toBe(true)
  })
  it('after a passing candidate read it saves the connection under a name, then keeps it selected', async () => {
    await mountWithConnections([])
    await fillStep1(); await testOk()
    await type('connection-name', '备料测试应用')
    fetchSpy.mockResolvedValueOnce(json(connection, 201))
    await click('connection-save-submit')
    expect(fetchSpy.mock.calls[3][0]).toBe(connections)
    expect(sentBody(3)).toEqual({ name: '备料测试应用', appType: 'APP_SYN01', organizationId: 'SYN-ORG',
      material: { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET', systemToken: 'SYN-SYSTEM-TOKEN', userId: 'SYN-USER' } })
    expect(q('connection-notice').textContent).toContain('已保存连接「备料测试应用」')
  })
  // R-107 revision: a connection may be saved without an organization (no key; the server stores NULL) and shows 未提供.
  it.each(['', '  '])('saves a connection with a blank organization input (%j) without the key, and shows 未提供', async organization => {
    await mountWithConnections([])
    await fillStep1(organization); await testOk()
    await type('connection-name', '备料测试应用')
    expect(q<HTMLButtonElement>('connection-save-submit').disabled).toBe(false)
    const { organizationId: _organizationId, ...withoutOrganization } = connection
    fetchSpy.mockResolvedValueOnce(json(withoutOrganization, 201))
    await click('connection-save-submit')
    const sent = sentBody(3)
    expect(sent).toEqual({ name: '备料测试应用', appType: 'APP_SYN01',
      material: { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET', systemToken: 'SYN-SYSTEM-TOKEN', userId: 'SYN-USER' } })
    expect('organizationId' in sent).toBe(false)
    expect(q('connection-summary').textContent).toContain('所属组织 未提供')
  })
  it('a listed connection without an organization shows 未提供, and initializing with it names the connection only', async () => {
    const { organizationId: _organizationId, ...withoutOrganization } = connection
    await mountWithConnections([withoutOrganization])
    await choose('connection-select', connectionId)
    expect(q('connection-summary').textContent).toContain('所属组织 未提供')
    expect(q<HTMLInputElement>('app-type').value).toBe('APP_SYN01')
    await type('form-uuid', 'FORM-SYN-02')
    fetchSpy.mockResolvedValueOnce(json({ ...probeView('ok', { outcome: 'ok', fields: yidaFields }), mode: 'saved' }))
    await click('connection-test')
    await click('run')
    await type('review', 'SYN-REVIEW')
    expect(absent('save-blocked')).toBe(true)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await click('save-submit')
    const sent = sentBody(3)
    expect(Object.keys(sent)).toEqual(['commandId', 'connectionId', 'draft', 'attestation'])
    expect(sent.attestation).toEqual({ kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW' })
  })
  it.each([null, ''])('refuses a saved-connection list whose organization is present but %j', async organizationId => {
    await mountWithConnections([{ ...connection, organizationId }])
    expect(q('connection-error').textContent).toBe('YIDA_INITIALIZATION_RESPONSE_INVALID')
    expect(q<HTMLSelectElement>('connection-select').textContent).not.toContain('备料测试应用')
  })
  it('revoking asks twice, then says so and takes the connection out of the picker', async () => {
    await mountWithConnections()
    await choose('connection-select', connectionId)
    await click('connection-revoke')
    expect(absent('connection-revoke-confirm')).toBe(false)
    fetchSpy.mockResolvedValueOnce(json({ connectionId, revoked: true }))
    fetchSpy.mockResolvedValueOnce(json({ connections: [] }))
    await click('connection-revoke-confirm')
    expect(fetchSpy.mock.calls[2][0]).toBe(`${connections}/${connectionId}/revoke`)
    expect(sentBody(2)).toEqual({ expectedVersion: 1 })
    expect(q('connection-notice').textContent).toContain('已撤销 备料测试应用')
    expect(q<HTMLSelectElement>('connection-select').textContent).not.toContain('备料测试应用')
  })
  it('no save-connection block without the switch or without a passing form read', async () => {
    await mount(); await fillStep1()
    expect(absent('connection-save')).toBe(true)
    await mountWithConnections([])
    await fillStep1()
    expect(absent('connection-save')).toBe(true)
  })
  it('#7092 two YiDa fields titled 数量: each ID shows its own column, key fields are confirmed by hand, the preview shows titles', async () => {
    const twins = [...yidaFields.filter(field => field.fieldId !== 'numberField_qty'),
      { fieldId: 'numberField_qtyA', label: '数量', componentName: 'NumberField', parentId: null },
      { fieldId: 'numberField_qtyB', label: '数量', componentName: 'NumberField', parentId: null }]
    await mount(); await fillStep1(); await testOk(twins)
    // Same title twice: never auto-filled, and the operator picks by ID.
    expect(q<HTMLSelectElement>('map-target-7').value).toBe('')
    expect(q('map-name-0').textContent).toBe('对应宜搭字段：「项目号」 · 单行文本 · textField_proj（已核对）')
    await choose('map-target-7', 'numberField_qtyA')
    expect(q('map-name-7').textContent).toContain('「数量」 · 数字 · numberField_qtyA')
    expect(q('map-flag-7-same-title').textContent).toContain('numberField_qtyB')
    await choose('map-target-7', 'numberField_qtyB')
    expect(q('map-name-7').textContent).toContain('numberField_qtyB')
    expect(q('map-flag-7-same-title').textContent).toContain('numberField_qtyA')
    await click('run')
    // The first row as YiDa receives it, under each field's YiDa title, keyed by ID.
    expect(q('preview-sample').textContent).toContain('写进宜搭的样子')
    expect(q('preview-sample-numberField_qtyB').textContent).toMatch(/^数量numberField_qtyB\S+数量$/u)
    expect(q('preview-sample-textField_proj').textContent).toContain('项目号textField_proj')
    expect(absent('preview-sample-numberField_qtyA')).toBe(true)
    await type('review', 'SYN-REVIEW')
    expect(q('key-check-quantity').textContent).toContain('请核对')
    expect(q('key-check-projectNo').textContent).toContain('已核对')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    expect(q('save-blocked').textContent).toContain('主要字段核对')
    await check('key-check-ack')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
    // Another choice withdraws the confirmation (and the preview).
    await choose('map-target-7', 'numberField_qtyA')
    expect(q<HTMLInputElement>('key-check-ack').checked).toBe(false)
    expect(absent('preview-sample')).toBe(true)
    // Another form: the IDs and their checks belong to the previous form.
    await type('form-uuid', 'FORM-SYN-02')
    expect(q<HTMLInputElement>('map-target-7').value).toBe('')
    expect(absent('map-check-7')).toBe(true)
    expect(absent('map-name-0')).toBe(true)
  })
})

describe('宜搭表单配置 — key-field confirmation (issue #7092 review)', () => {
  let app: VueApp<Element> | null = null
  let root: HTMLDivElement | null = null
  const fetchSpy = vi.fn()
  beforeEach(() => { localStorage.setItem('auth_token', token); fetchSpy.mockReset(); vi.stubGlobal('fetch', fetchSpy) })
  afterEach(() => { app?.unmount(); root?.remove(); app = null; root = null; vi.unstubAllGlobals(); vi.restoreAllMocks() })
  function q<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = root?.querySelector<T>(`[data-testid="sp-yida-${id}"]`)
    if (!node) throw new Error(`MISSING ${id}`)
    return node
  }
  async function type(id: string, value: string) { const node = q<HTMLInputElement>(id); node.value = value; node.dispatchEvent(new Event('input')); await flush() }
  async function choose(id: string, value: string) { const node = q<HTMLSelectElement>(id); node.value = value; node.dispatchEvent(new Event('change')); await flush() }
  async function setBox(id: string, value: boolean) { const node = q<HTMLInputElement>(id); node.checked = value; node.dispatchEvent(new Event('change')); await flush() }
  // 数量 is auto-matched (the only field titled exactly 数量), next to two look-alike number fields.
  const lookAlikes = [...yidaFields, { fieldId: 'numberField_apply', label: '申请数量', componentName: 'NumberField', parentId: null },
    { fieldId: 'numberField_total', label: '总数量', componentName: 'NumberField', parentId: null },
    { fieldId: 'selectField_pri2', label: '紧急度', componentName: 'SelectField', parentId: null }]
  async function readyToSave(fields = lookAlikes) {
    fetchSpy.mockResolvedValueOnce(json(ready()))
    root = document.createElement('div'); document.body.appendChild(root)
    app = createApp(StockPreparationYidaPreviewPanel); app.mount(root); await flush()
    await type('app-type', 'APP_SYN01'); await type('form-uuid', 'FORM-SYN-01'); await type('organization', 'SYN-ORG')
    for (const [key, value] of Object.entries(secrets)) await type(key, value)
    fetchSpy.mockResolvedValueOnce(json(probeView('ok', { outcome: 'ok', fields })))
    q<HTMLButtonElement>('connection-test').click(); await flush()
    q<HTMLButtonElement>('run').click(); await flush()
    await type('review', 'SYN-REVIEW')
  }

  it('数量 on its exact-titled field still names 「申请数量」 and 「总数量」, and saving waits for the confirmation', async () => {
    await readyToSave()
    expect(q<HTMLSelectElement>('map-target-7').value).toBe('numberField_qty')
    const flag = q('map-flag-7-similar-elsewhere').textContent ?? ''
    for (const part of ['「申请数量」numberField_apply', '「总数量」numberField_total']) expect(flag).toContain(part)
    expect(q('key-check-quantity').textContent).toContain('请核对')
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await setBox('key-check-ack', true)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
  })

  it('图号 mapped to 「父组件图号」 shows 请核对 on the 图号 row and asks for the confirmation', async () => {
    // 「父图号」 is on the form too, so 父组件图号 can take it and 图号 can (wrongly) take 「父组件图号」.
    await readyToSave([...lookAlikes, { fieldId: 'textField_parent2', label: '父图号', componentName: 'TextField', parentId: null }])
    await choose('map-target-6', 'textField_parent2')
    expect(q('key-check-componentCode').textContent).toContain('已核对')
    await choose('map-target-1', 'textField_parent')
    expect(q('map-flag-1-other-field-name').textContent).toContain('「父组件图号」的列选给「图号」')
    expect(q('key-check-componentCode').textContent).toContain('请核对')
    q<HTMLButtonElement>('run').click(); await flush()
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    expect(q('save-blocked').textContent).toContain('主要字段核对')
  })

  it('any mapping change withdraws the confirmation: a key field\'s 宜搭里是必填, or the 优先级 field ID', async () => {
    await readyToSave()
    await setBox('key-check-ack', true)
    expect(q<HTMLInputElement>('map-required-0').checked).toBe(true)
    await setBox('map-required-0', false)
    expect(q<HTMLInputElement>('key-check-ack').checked).toBe(false)
    q<HTMLButtonElement>('run').click(); await flush()
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    await setBox('key-check-ack', true)
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(false)
    await choose('map-target-8', 'selectField_pri2')
    expect(q<HTMLInputElement>('key-check-ack').checked).toBe(false)
    q<HTMLButtonElement>('run').click(); await flush()
    expect(q<HTMLButtonElement>('save-submit').disabled).toBe(true)
    expect(q('save-blocked').textContent).toContain('主要字段核对')
  })
})

describe('宜搭表单配置 — mapping rules (pure)', () => {
  it('auto-matches only unambiguous labels with a compatible control', () => {
    const rows = defaultMappingRows([
      { fieldId: 'a', label: '项目号', componentName: 'TextField', parentId: null },
      { fieldId: 'b', label: '项目号', componentName: 'TextField', parentId: null },
      { fieldId: 'c', label: '数量', componentName: 'TextField', parentId: null },
      { fieldId: 'd', label: '名称', componentName: 'TextField', parentId: 'tableField_x' },
    ])
    expect(rows.find(row => row.source === 'projectNo')?.target).toBe('')
    expect(rows.find(row => row.source === 'quantity')?.target).toBe('')
    expect(rows.find(row => row.source === 'componentName')?.target).toBe('')
  })
  it('requires the seven identity fields and quantity, refuses duplicates and number/text mismatches', () => {
    const rows = defaultMappingRows([])
    const empty = buildYidaSetupConfig({ appType: 'APP_A', formUuid: 'FORM-A', rows })
    expect(empty.ok).toBe(false)
    const filled = STOCK_PREP_YIDA_SOURCE_FIELDS.map((field, index) => ({ source: field.source, target: `f_${index}`,
      control: field.type === 'number' ? 'number' as const : 'text' as const, optionsText: '', yidaRequired: field.required }))
    const built = buildYidaSetupConfig({ appType: 'APP_A', formUuid: 'FORM-A', rows: filled })
    expect(built.ok).toBe(true)
    if (built.ok) expect(built.config.businessKey).toHaveLength(7)
    expect(buildYidaSetupConfig({ appType: 'APP_A', formUuid: 'FORM-A', rows: [...filled, { ...filled[0], target: 'f_x' }] }).ok).toBe(false)
    expect(buildYidaSetupConfig({ appType: 'APP_A', formUuid: 'FORM-A', rows: filled.map((row, index) => index === 7 ? { ...row, control: 'text' as const } : row) }).ok).toBe(false)
    expect(buildYidaSetupConfig({ appType: 'APP/A', formUuid: 'FORM-A', rows: filled }).ok).toBe(false)
    // A required YiDa parent field is no longer an empty-key field.
    const strictParent = buildYidaSetupConfig({ appType: 'APP_A', formUuid: 'FORM-A', rows: filled.map(row => row.source === 'parentCode' ? { ...row, yidaRequired: true } : row) })
    expect(strictParent.ok && strictParent.config.emptyKeyFields).toEqual([])
  })
})
