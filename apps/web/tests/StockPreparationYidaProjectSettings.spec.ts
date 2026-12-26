import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App } from 'vue'
import StockPreparationYidaProjectSettings from '../src/components/integration/stockPreparation/StockPreparationYidaProjectSettings.vue'
import { useLocale } from '../src/composables/useLocale'
import { catalog, commandId, connection, fields, initialized, list, ok, setting, settingsList, token } from './fixtures/yidaTargetSettings'

const fetchSpy = vi.fn()
const refuse = (code: string, status: number) => new Response(JSON.stringify({ ok: false, error: { code } }),
  { status, headers: { 'Content-Type': 'application/json' } })
const reply = (...values: (Response | Promise<Response>)[]) => {
  for (const value of values) fetchSpy.mockReturnValueOnce(Promise.resolve(value))
}
const calls = () => fetchSpy.mock.calls.map(([url, req]) => req.method + ' ' + String(url).split('yida-owner-send')[1])
async function flush() { for (let i = 0; i < 120; i++) await Promise.resolve(); await nextTick() }
function pending<T>() {
  let finish!: (value: T) => void
  const value = new Promise<T>(resolve => { finish = resolve })
  return { value, finish }
}

const readable = { status: 'ready', sheetId: 'sheet1', viewId: 'view1', fields, views: [] }
const readYidaConfiguration = vi.fn()
const events = { onOpenSheet: vi.fn(), onOpenSetup: vi.fn(), onRecheck: vi.fn() }
const panel = ref<InstanceType<typeof StockPreparationYidaProjectSettings>>()
let app: App | undefined, root: HTMLDivElement, props: Record<string, unknown>

const find = (key: string) => root.querySelector<HTMLInputElement>(`[data-testid="${key}"]`)
function q(key: string) {
  const element = find(key)
  if (!element) throw new Error('Missing ' + key)
  return element
}
async function click(key: string) { q(key).click(); await flush() }
async function type(key: string, value: string) {
  const input = q(key); input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true })); await flush()
}
const part = 'stock-prep-project-yida'
const shown = () => q(part + '-state').dataset.state
async function mount(changes: Record<string, unknown> = {}) {
  props = reactive({ projectNo: 'SYN-1', sheetId: 'sheet1', sheetStatus: 'active', api: { readYidaConfiguration }, isCurrent: () => true,
    allowed: true, openingSheet: false, sheetBlocked: false, sheetError: false, ...changes })
  app = createApp({ render: () => h(StockPreparationYidaProjectSettings, { ref: panel, ...props, ...events } as never) })
  app.mount(root)
  await flush()
}
const lists = (...settings: unknown[]) => [ok(list([1, 2])), ok(settingsList(settings))]
async function mountOpen(observed = {}, settings: unknown[] = [setting(1)], columnIds?: string[]) {
  await mount()
  reply(ok({ ...initialized, ...observed }), ok(list([1, 2])), ok(settingsList(settings, columnIds)))
  await click(part + '-toggle')
}
async function openEditor() {
  reply(ok({ connections: [connection] }))
  await click('sp-target-edit-1')
}
async function editName() {
  await openEditor()
  await type('sp-target-name', '合成草稿')
}
function unloadBlocked() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  localStorage.setItem('auth_token', token); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockReset()
  readYidaConfiguration.mockReset().mockResolvedValue(readable)
  Object.values(events).forEach(event => event.mockReset())
  root = document.createElement('div'); document.body.append(root); useLocale().setLocale('zh-CN')
})
afterEach(() => { app?.unmount(); app = undefined; root.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })

describe('StockPreparationYidaProjectSettings', () => {
  it('asks nothing and says nothing about the server until it is opened, and again after it is collapsed', async () => {
    await mount()
    expect(q(part + '-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(find(part + '-body')).toBeNull()
    expect(readYidaConfiguration).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    reply(ok(initialized), ...lists(setting(1)))
    await click(part + '-toggle')
    expect(readYidaConfiguration).toHaveBeenCalledWith('SYN-1', 'sheet1', expect.any(Function))
    expect(q('sp-target-mapping-1')).not.toBeNull()
    await click(part + '-toggle')
    expect(find(part + '-body')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
  it('tells anyone but a platform admin whom to ask, with nothing to press', async () => {
    await mount({ allowed: false, sheetError: true })
    expect(root.textContent!.replace(/\s+/g, '')).toBe('宜搭宜搭推送目标由平台管理员配置，请联系平台管理员。')
    expect(root.querySelectorAll('button')).toHaveLength(0)
    expect(readYidaConfiguration).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('opens the sheet through the page, with or without this part open', async () => {
    await mount()
    const push = q('stock-prep-project-board-yida')
    expect(push.textContent).toBe('到多维表推送')
    push.click()
    expect(events.onOpenSheet).toHaveBeenCalledOnce()
    props.openingSheet = true; await flush()
    expect(push.disabled).toBe(true)
    expect(push.textContent).toBe('正在打开…')
    Object.assign(props, { openingSheet: false, sheetBlocked: true, sheetError: true }); await flush()
    expect(push.disabled).toBe(true)
    expect(q(part + '-error').getAttribute('role')).toBe('alert')
    expect(events.onOpenSheet).toHaveBeenCalledOnce()
  })

  it.each([
    ['absent', '还没有备料表'],
    ['archived', '已归档'],
  ])('says a sheet that is %s without reading anything', async (sheetStatus, sentence) => {
    await mount({ sheetId: '', sheetStatus })
    await click(part + '-toggle')
    expect(shown()).toBe(sheetStatus)
    expect(q(part + '-state').textContent).toContain(sentence)
    expect(q(part + '-body').querySelectorAll('button')).toHaveLength(0)
    expect(readYidaConfiguration).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it.each([
    ['absent', { status: 'absent' }, '还没有备料表', null],
    ['archived', { status: 'archived' }, '请先恢复', null],
    ['sheets-disabled', { status: 'sheets-disabled' }, '没有启用按项目建表', null],
    ['unreadable', { status: 'unreadable' }, '读取权限', null],
    ['no-export', { status: 'no-export' }, '需要这张表的导出权限', null],
    ['export-closed', { status: 'export-closed' }, '通用导出已关闭', null],
    ['changed', { status: 'changed' }, '没有核对上', '-recheck'],
    ['changed', { ...readable, sheetId: 'sheet2' }, '没有核对上', '-recheck'],
    ['no-fields', { ...readable, fields: [] }, '列权限', '-retry'],
    ['sheet-unavailable', { status: 'unavailable' }, '暂时读不到本项目的备料表', '-retry'],
    ['sheet-unavailable', new Error('synthetic'), '暂时读不到本项目的备料表', '-retry'],
  ])('a problem with the sheet (%s) is explained and never reaches the YiDa routes', async (state, answer, sentence, action) => {
    if (answer instanceof Error) readYidaConfiguration.mockRejectedValue(answer)
    else readYidaConfiguration.mockResolvedValue(answer)
    await mount()
    await click(part + '-toggle')
    expect(shown()).toBe(state)
    expect(q(part + '-state').textContent).toContain(sentence)
    expect([...q(part + '-body').querySelectorAll('button')].map(button => button.dataset.testid)).toEqual(action ? [part + action] : [])
    expect(find('sp-target-reload')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('reads as unavailable on a client that cannot answer the question', async () => {
    await mount({ api: {} })
    await click(part + '-toggle')
    expect(shown()).toBe('sheet-unavailable')
  })
  it('never edits a sheet the registry has not confirmed to the page, even when the read finds one', async () => {
    await mount({ sheetId: '', sheetStatus: null })
    await click(part + '-toggle')
    expect(readYidaConfiguration).toHaveBeenCalledWith('SYN-1', null, expect.any(Function))
    expect(shown()).toBe('changed')
    await click(part + '-recheck')
    expect(events.onRecheck).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('reads on by itself once the page has confirmed the same sheet again', async () => {
    readYidaConfiguration.mockResolvedValueOnce({ status: 'changed' })
    await mount()
    await click(part + '-toggle')
    props.sheetStatus = null; await flush()
    expect(readYidaConfiguration).toHaveBeenCalledOnce()
    reply(ok(initialized), ...lists(setting(1)))
    props.sheetStatus = 'active'; await flush()
    expect(shown()).toBe('ready')
    // The same change while the list is on screen starts nothing: an open editor must stay.
    props.sheetStatus = null; await flush()
    props.sheetStatus = 'active'; await flush()
    expect(readYidaConfiguration).toHaveBeenCalledTimes(2)
  })

  it.each(['absent', 'archived'])('reads on by itself when a sheet that was %s is no longer known to be one', async sheetStatus => {
    readYidaConfiguration.mockResolvedValue({ status: 'changed' })
    await mount({ sheetId: '', sheetStatus })
    props.sheetStatus = null; await flush()
    props.sheetStatus = sheetStatus; await flush()
    expect(readYidaConfiguration, 'closed').not.toHaveBeenCalled()
    await click(part + '-toggle')
    const late = pending<unknown>()
    readYidaConfiguration.mockReturnValueOnce(late.value)
    props.sheetStatus = null; await flush()
    expect(shown()).toBe('reading')
    expect(readYidaConfiguration).toHaveBeenCalledOnce()
    // The page changes its mind while that read is on its way: one read is enough.
    props.sheetStatus = sheetStatus; await flush()
    props.sheetStatus = null; await flush()
    expect(readYidaConfiguration).toHaveBeenCalledOnce()
    late.finish({ status: 'changed' }); await flush()
    expect(shown()).toBe('changed')
    expect(find(part + '-recheck')).not.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('reads again after a collapse cut the first read short', async () => {
    await mount({ sheetId: '', sheetStatus: null })
    readYidaConfiguration.mockReturnValueOnce(pending<unknown>().value).mockResolvedValue({ status: 'changed' })
    await click(part + '-toggle')
    props.sheetStatus = 'absent'; await flush()
    await click(part + '-toggle')
    await click(part + '-toggle')
    expect(readYidaConfiguration).toHaveBeenCalledOnce()
    props.sheetStatus = null; await flush()
    expect(readYidaConfiguration).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('changed')
  })

  const listRefused = (code: string, status: number) => [ok(initialized), ok(list([1])), refuse(code, status)]
  it.each([
    ['setup-required', [ok({ ...initialized, status: 'ready', draft: null })], '还没有完成首次接入', ['-setup', '-retry']],
    ['multi-target-off', [ok({ ...initialized, multiTargetEnabled: false })], '没有开启多目标配置', ['-setup']],
    ['not-owner', [refuse('YIDA_INITIALIZATION_DENIED', 403)], '负责人账号', []],
    ['sheet-denied', listRefused('YIDA_INITIALIZATION_DENIED', 403), '服务器拒绝了本表', ['-retry']],
    ['unavailable', [refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503)], '还没有开启宜搭', []],
    ['list-unavailable', listRefused('YIDA_OWNER_HTTP_UNAVAILABLE', 503), '首次接入已完成', ['-retry']],
    ['session-changed', [refuse('UNAUTHORIZED', 401)], '请重新打开', ['-retry']],
  ])('explains %s and offers only what helps', async (state, answers, sentence, actions) => {
    await mount()
    reply(...answers)
    await click(part + '-toggle')
    expect(shown()).toBe(state)
    expect(q(part + '-state').textContent).toContain(sentence)
    expect([...q(part + '-body').querySelectorAll('button')].map(button => button.dataset.testid)).toEqual(actions.map(action => part + action))
    if (actions.includes('-setup')) {
      await click(part + '-setup')
      expect(events.onOpenSetup).toHaveBeenCalledOnce()
    }
  })
  it.each([
    ['zh-CN', ['还没有开启宜搭', '没有登记接入负责人', '网络不通', '实施人员']],
    ['en', ['not turned on', 'no setup owner', 'network is down', 'implementation team']],
  ] as const)('names every reason the Yida settings cannot be read, most common first (%s)', async (language, causes) => {
    useLocale().setLocale(language)
    await mount()
    reply(refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503))
    await click(part + '-toggle')
    const sentence = q(part + '-state').textContent ?? ''
    let from = -1
    for (const cause of causes) {
      const at = sentence.indexOf(cause)
      expect(at, cause).toBeGreaterThan(from)
      from = at
    }
    expect(q(part + '-body').querySelectorAll('button')).toHaveLength(0)
    useLocale().setLocale('zh-CN')
  })
  it.each([
    ['zh-CN', ['读取和导出权限', '所用的列是否已被删除或当前账号不能读取', '已归档', '分批拉取试点']],
    ['en', ['read and export permission', 'a column it uses was deleted or cannot be read', 'archived', 'pilot']],
  ] as const)('names every cause the server refuses a save for with one code (%s)', async (language, causes) => {
    useLocale().setLocale(language)
    await mountOpen()
    reply(refuse('YIDA_INITIALIZATION_DENIED', 403))
    await click('sp-target-toggle-1')
    expect(shown()).toBe('sheet-denied')
    for (const cause of causes) expect(q(part + '-state').textContent).toContain(cause)
    useLocale().setLocale('zh-CN')
  })
  it('starts over with a new client after the old one was shut out', async () => {
    await mount()
    reply(...listRefused('YIDA_INITIALIZATION_DENIED', 403))
    await click(part + '-toggle')
    expect(shown()).toBe('sheet-denied')
    reply(ok(initialized), ...lists(setting(1)))
    await click(part + '-retry')
    expect(shown()).toBe('ready')
    expect(readYidaConfiguration).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    await flush()
    expect(shown()).toBe('session-changed')
    expect(find('sp-target-reload')).toBeNull()
    expect(q(part + '-retry').textContent!.trim()).toBe('重新打开')
  })

  it('manages the targets and offers nothing that sends', async () => {
    await mountOpen({}, [setting(1), setting(2)])
    expect(q(part + '-state').textContent).toContain('在多维表里进行')
    expect(find('sp-target-add')).not.toBeNull()
    expect(find(part + '-switches')).toBeNull()
    expect(find(part + '-unseen')).toBeNull()
    reply(ok(setting(1, { version: 2, enabled: false })))
    await click('sp-target-toggle-1')
    expect(root.textContent).toContain('未发送数据')
    await editName()
    for (const key of ['sp-target-pick-', 'sp-source-', 'sp-batch-', 'sp-send', 'sp-target-send', 'sp-target-preview', 'sp-approve']) {
      expect(root.querySelector(`[data-testid^="${key}"]`), key).toBeNull()
    }
    expect(calls().filter(call => /draft|approval|submission|preview|send$/i.test(call))).toEqual([])
    expect(new Set(calls())).toEqual(new Set(['GET /initialization', 'GET /targets', 'POST /target-settings/list',
      'POST /target-settings/state', 'GET /connections']))
  })
  it('names the switches that are missing, once, and says that sending is off', async () => {
    await mountOpen({ sendEnabled: false, connectionTestEnabled: false, formFieldsReadEnabled: false })
    expect(q(part + '-state').textContent).toContain('发送开关未开启，这里只管理配置。')
    expect(q(part + '-switches').textContent).toBe('可以查看和启停。新增或修改还需要开启：测试连接、读取表单字段。')
    expect(root.textContent).not.toContain('需要同时开启')
    expect(find('sp-target-add')).toBeNull()
    expect(find('sp-target-toggle-1')).not.toBeNull()
  })
  it.each(['not readable', 'deleted'])('warns when a saved mapping uses a column that is %s', async cause => {
    if (cause === 'deleted') readYidaConfiguration.mockResolvedValue({ ...readable, fields: fields.slice(1) })
    await mountOpen({}, [setting(1)], cause === 'deleted' ? undefined : fields.slice(1).map(field => field.id))
    expect(shown()).toBe('ready')
    expect(q(part + '-unseen').textContent).toContain('这里没有列出的列')
  })
  it('says so when this account can read no column at all, and reads again on request', async () => {
    await mountOpen({}, [], [])
    expect(shown()).toBe('no-fields')
    expect(find('sp-target-reload')).toBeNull()
    reply(ok(initialized), ...lists())
    await click(part + '-retry')
    expect(shown()).toBe('ready')
  })
  it('saves the product form although the fill view hides one of its required columns', async () => {
    const views = [{ id: 'view1', sheetId: 'sheet1', name: '备料填写', type: 'grid', hiddenFieldIds: ['column5'] }]
    readYidaConfiguration.mockResolvedValue({ ...readable, views })
    await mountOpen({}, [])
    await openEditor()
    reply(ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false, externalWriteAttempted: false,
      canSend: false, formRead: { outcome: 'ok', fields: catalog(1).fields } }))
    await click('sp-yida-reuse-read')
    expect(q('sp-target-column-component5').value).toBe('column5')
    // The range limits which records may be pushed, not which columns.
    q('sp-target-view').value = 'view1'
    q('sp-target-view').dispatchEvent(new Event('change', { bubbles: true })); await flush()
    await click('sp-target-confirm')
    reply(ok(setting(1, { viewId: 'view1' })))
    await click('sp-target-save')
    const [, saved] = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/target-settings/save'))!
    expect(JSON.parse(saved.body)).toMatchObject({ viewId: 'view1', columns: setting(1).columns })
  })

  it('asks before unsaved input is collapsed, once, and guards the tab only while there is some', async () => {
    await mountOpen()
    expect(unloadBlocked()).toBe(false)
    await openEditor()
    expect(unloadBlocked()).toBe(false)
    await type('sp-target-name', '合成草稿')
    expect(unloadBlocked()).toBe(true)
    const editor = q('sp-yida-target-editor')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await click(part + '-toggle')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(q('sp-yida-target-editor')).toBe(editor)
    expect(q('sp-target-name').value).toBe('合成草稿')
    confirm.mockReturnValue(true)
    expect(panel.value!.mayLeave()).toBe(true)
    await flush()
    // The answer alone closes nothing: the page may still have to stay for its other editor.
    expect(q('sp-yida-target-editor')).toBe(editor)
    expect(q('sp-target-name').value).toBe('合成草稿')
    panel.value!.close()
    expect(panel.value!.mayLeave()).toBe(true)
    await flush()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(find(part + '-body')).toBeNull()
    expect(unloadBlocked()).toBe(false)
  })
  it('stays put without asking while a save is on its way', async () => {
    await mountOpen()
    await editName()
    reply(ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false, externalWriteAttempted: false,
      canSend: false, formRead: { outcome: 'ok', fields: catalog(1).fields } }))
    await click('sp-yida-reuse-read')
    await click('sp-target-confirm')
    const save = pending<Response>()
    reply(save.value)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await click('sp-target-save')
    expect(q(part + '-saving').textContent).toContain('完成后才能收起或离开')
    await click(part + '-toggle')
    expect(panel.value!.saving).toBe(true)
    expect(panel.value!.mayLeave()).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(find(part + '-body')).not.toBeNull()
    save.finish(ok(setting(1, { version: 2, name: '合成草稿' })))
    await flush()
    expect(find(part + '-saving')).toBeNull()
    expect(q('sp-target-mapping-1').textContent).toContain('配置 v2')
    expect(panel.value!.saving).toBe(false)
    expect(panel.value!.mayLeave()).toBe(true)
  })

  it('drops a sheet read that arrives after collapsing, and its owner check then says no', async () => {
    const late = pending<unknown>()
    readYidaConfiguration.mockReturnValue(late.value)
    let current = true
    await mount({ isCurrent: () => current })
    await click(part + '-toggle')
    expect(shown()).toBe('reading')
    const live = readYidaConfiguration.mock.calls[0][2] as () => boolean
    expect(live()).toBe(true)
    current = false
    expect(live()).toBe(false)
    current = true
    await click(part + '-toggle')
    expect(live()).toBe(false)
    late.finish(readable)
    await flush()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it.each(['unmount', 'collapse'])('an %s stops the request in flight and ignores its reply', async how => {
    await mount()
    const late = pending<Response>()
    reply(late.value)
    await click(part + '-toggle')
    const { signal } = fetchSpy.mock.calls[0][1] as RequestInit
    expect(signal!.aborted).toBe(false)
    if (how === 'collapse') await click(part + '-toggle')
    else { app!.unmount(); app = undefined }
    expect(signal!.aborted).toBe(true)
    late.finish(ok(initialized))
    await flush()
    expect(calls()).toEqual(['GET /initialization'])
  })
  it('speaks English on an English page', async () => {
    useLocale().setLocale('en')
    await mountOpen({ connectionTestEnabled: false })
    expect(q(part + '-toggle').textContent!.trim()).toBe('Collapse')
    expect(q(part + '-switches').textContent).toContain('also needs: connection test.')
    expect(q(part + '-state').textContent).toContain('in the multitable')
    useLocale().setLocale('zh-CN')
  })
})
