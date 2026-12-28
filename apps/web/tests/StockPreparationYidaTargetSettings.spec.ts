import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import StockPreparationYidaTargetSettingsPanel from '../src/components/integration/stockPreparation/StockPreparationYidaTargetSettingsPanel.vue'
import StockPreparationYidaTargets from '../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import { useYidaTargetSettings, type YidaTargetSettingsOptions } from '../src/composables/useYidaTargetSettings'
import { useLocale } from '../src/composables/useLocale'
import { catalog, commandId, connection, fields, initialized, list, ok, setting, settingsList, token } from './fixtures/yidaTargetSettings'

type Reply = Response | Error | Promise<Response>
const fetchSpy = vi.fn()
const refuse = (code: string, status: number) => new Response(JSON.stringify({ ok: false, error: { code } }),
  { status, headers: { 'Content-Type': 'application/json' } })
const reply = (...values: Reply[]) => {
  for (const value of values) {
    if (value instanceof Error) fetchSpy.mockRejectedValueOnce(value)
    else fetchSpy.mockReturnValueOnce(Promise.resolve(value))
  }
}
const calls = () => fetchSpy.mock.calls.map(([url, req]) => req.method + ' ' + String(url).split('yida-owner-send')[1])
async function flush() { for (let i = 0; i < 120; i++) await Promise.resolve(); await nextTick() }
function pending() {
  let finish!: (value: Response) => void
  const value = new Promise<Response>(resolve => { finish = resolve })
  return { value, finish }
}
let opened: ReturnType<typeof useYidaTargetSettings>[] = []
function create(options: Partial<YidaTargetSettingsOptions> = {}) {
  const controller = useYidaTargetSettings({ sheetId: () => 'sheet1', fields: () => fields, active: () => true, ...options })
  opened.push(controller)
  return controller
}
async function ready(options: Partial<YidaTargetSettingsOptions> = {}, observed = {}) {
  reply(ok({ ...initialized, ...observed }))
  const controller = create(options)
  await controller.start()
  expect(controller.access.value).toBe('ready')
  return controller
}
beforeEach(() => {
  localStorage.setItem('auth_token', token); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockReset()
  opened = []
})
afterEach(() => { opened.forEach(controller => controller.dispose()); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })

describe('useYidaTargetSettings access (synthetic HTTP)', () => {
  it('checks the setup without reading the list, then lists on request', async () => {
    const controller = create()
    expect(controller.access.value).toBe('idle')
    reply(ok(initialized))
    const starting = controller.start()
    expect(controller.access.value).toBe('checking')
    await starting
    expect(controller.access.value).toBe('ready')
    expect(controller.canEdit.value).toBe(true)
    expect(calls()).toEqual(['GET /initialization'])
    reply(ok(list([1, 2])), ok(settingsList([setting(2, { enabled: false }), setting(1)])))
    await controller.load()
    expect(controller.entries.value.map(entry => entry.setting?.name)).toEqual(['目标1', '目标2'])
    expect(controller.enabledEntries.value.map(entry => entry.target.slot)).toEqual([1])
    expect(calls()).toEqual(['GET /initialization', 'GET /targets', 'POST /target-settings/list'])
  })
  it.each([
    ['setup-required', ok({ ...initialized, status: 'ready', draft: null })],
    ['multi-target-off', ok({ ...initialized, multiTargetEnabled: false })],
    ['not-owner', refuse('YIDA_INITIALIZATION_DENIED', 403)],
    ['session-changed', refuse('UNAUTHORIZED', 401)],
    ['unavailable', refuse('YIDA_INITIALIZATION_DISABLED', 403)],
    ['unavailable', refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503)],
    ['unavailable', new Error('synthetic network')],
  ] as const)('%s after the status read ends this instance for good', async (expected, answer) => {
    reply(answer)
    const controller = create()
    await controller.start()
    expect(controller.access.value).toBe(expected)
    expect(controller.client.value).toBeUndefined()
    expect(controller.signal.aborted).toBe(true)
    await controller.load()
    await controller.start()
    controller.dispose()
    expect(controller.access.value).toBe(expected)
    expect(calls()).toEqual(['GET /initialization'])
  })
  const targetsFail = (answer: Response) => [answer]
  const settingsFail = (answer: Response) => [ok(list([1])), answer]
  it.each([
    ['targets', 'not-owner', targetsFail(refuse('YIDA_INITIALIZATION_DENIED', 403)), true],
    ['settings', 'sheet-denied', settingsFail(refuse('YIDA_INITIALIZATION_DENIED', 403)), true],
    ['settings', 'sheet-denied', settingsFail(refuse('YIDA_SHEET_SOURCE_DENIED', 403)), false],
    ['targets', 'multi-target-off', targetsFail(refuse('NOT_FOUND', 404)), false],
    ['settings', 'multi-target-off', settingsFail(refuse('NOT_FOUND', 404)), false],
    ['targets', 'unavailable', targetsFail(refuse('YIDA_OWNER_HTTP_UNAVAILABLE', 503)), false],
    ['settings', 'unavailable', settingsFail(ok(settingsList([setting(2)]))), false],
    ['targets', 'session-changed', targetsFail(refuse('UNAUTHORIZED', 401)), true],
  ] as const)('a failure while reading %s says %s', async (_step, expected, answers, ended) => {
    const onInvalidated = vi.fn(), onListLost = vi.fn()
    const controller = await ready({ onInvalidated, onListLost })
    reply(...answers)
    await controller.load()
    expect(controller.access.value).toBe(expected)
    expect(controller.loaded.value).toBe(false)
    expect(controller.entries.value).toEqual([])
    expect(controller.busy.value).toBe(false)
    expect(controller.signal.aborted).toBe(ended)
    expect(onInvalidated).toHaveBeenCalledTimes(ended ? 1 : 0)
    // An ended session has no list to retry, so it must not leave the retry sentence either.
    expect(onListLost).toHaveBeenCalledTimes(ended ? 0 : 1)
    expect(controller.error.value === '').toBe(ended)
  })
  it('a later owner refusal is not blamed on the sheet, and a retry after a passing fault recovers', async () => {
    const controller = await ready()
    reply(refuse('YIDA_OWNER_HTTP_UNAVAILABLE', 503))
    await controller.load()
    expect(controller.access.value).toBe('unavailable')
    reply(ok(list([1])), ok(settingsList([setting(1)])))
    await controller.load()
    expect(controller.access.value).toBe('ready')
    expect(controller.error.value).toBe('')
    reply(refuse('YIDA_INITIALIZATION_DENIED', 403))
    await controller.load()
    expect(controller.access.value).toBe('not-owner')
  })
  it('a refused switch change blames the sheet, a changed one asks for a refresh', async () => {
    const onSaved = vi.fn()
    const controller = await ready({ onSaved })
    const lists = () => reply(ok(list([1])), ok(settingsList([setting(1)])))
    lists(); await controller.load()
    reply(refuse('YIDA_INITIALIZATION_CONFLICT', 409))
    await controller.toggle(controller.settings.value[0])
    expect(controller.error.value).toContain('已在其他页面修改')
    expect(controller.loaded.value).toBe(false)
    lists(); await controller.load()
    reply(ok(setting(1, { version: 2, enabled: false })))
    await controller.toggle(controller.settings.value[0])
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(controller.enabledEntries.value).toEqual([])
    reply(refuse('YIDA_INITIALIZATION_DENIED', 403))
    await controller.toggle(controller.settings.value[0])
    expect(controller.access.value).toBe('sheet-denied')
    expect(controller.error.value).toBe('')
  })
  it('names exactly the switches that are missing', async () => {
    const controller = await ready({}, { connectionTestEnabled: false, formFieldsReadEnabled: false })
    expect(controller.canEdit.value).toBe(false)
    expect(controller.missingEditSwitches.value.map(item => item.zh)).toEqual(['测试连接', '读取表单字段'])
    reply(ok(list([1])), ok(settingsList([setting(1)])))
    await controller.load()
    controller.edit()
    expect(controller.editing.value).toBeNull()
  })
  it('dispose aborts the read in flight, drops everything and ignores the late reply', async () => {
    const controller = await ready()
    reply(ok(list([1])), ok(settingsList([setting(1)])))
    await controller.load()
    controller.edit(controller.targets.value[0])
    const late = pending()
    reply(late.value)
    const loading = controller.load()
    const { signal } = fetchSpy.mock.calls.at(-1)![1] as RequestInit
    expect(signal!.aborted).toBe(false)
    controller.dispose()
    expect(signal!.aborted).toBe(true)
    late.finish(ok(list([1, 2])))
    await loading
    expect(controller.access.value).toBe('idle')
    expect([controller.targets.value, controller.settings.value, controller.editing.value]).toEqual([[], [], null])
    expect(controller.state.value).toBeUndefined()
    expect(controller.error.value).toBe('')
    expect(calls()).toHaveLength(4)
    expect(() => controller.sessionClient()).toThrow('Session changed')
  })
  it('does not start after it was disposed', async () => {
    const controller = create()
    controller.dispose()
    await controller.start()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(controller.access.value).toBe('idle')
  })
  it('ignores a list that arrives after the host closed, and waits while the host is busy', async () => {
    let active = true, delivering = true
    const controller = await ready({ active: () => active, blocked: () => delivering })
    await controller.load()
    expect(calls()).toHaveLength(1)
    delivering = false
    const ready2 = await ready({ active: () => active })
    const late = pending()
    reply(late.value)
    const loading = ready2.load()
    active = false
    late.finish(ok(list([1])))
    await loading
    expect(ready2.loaded.value).toBe(false)
    expect(calls().filter(call => call.includes('target-settings'))).toEqual([])
  })
  it('a change of tenant ends the session without a server code', async () => {
    const onInvalidated = vi.fn()
    const controller = await ready({ onInvalidated })
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    expect(controller.access.value).toBe('session-changed')
    expect(onInvalidated).toHaveBeenCalledWith(undefined)
    expect(onInvalidated).toHaveBeenCalledTimes(1)
  })
})

describe('StockPreparationYidaTargetSettingsPanel without a send slot', () => {
  let app: App | undefined, root: HTMLDivElement
  const panel = ref<InstanceType<typeof StockPreparationYidaTargetSettingsPanel>>()
  const manage = ref<boolean>()
  beforeEach(() => { root = document.createElement('div'); document.body.append(root); manage.value = undefined; useLocale().setLocale('zh-CN') })
  afterEach(() => { app?.unmount(); app = undefined; root.remove() })
  const find = (key: string) => root.querySelector<HTMLInputElement>(`[data-testid="${key}"]`)
  function q(key: string) {
    const element = find(key)
    if (!element) throw new Error('Missing ' + key)
    return element
  }
  async function click(key: string) { q(key).click(); await flush() }
  async function type(key: string, value: string) {
    const input = q(key); input.value = value
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); await flush()
  }
  async function mount(slots = [1, 2], configured = [1], observed = {}) {
    const controller = await ready({}, observed)
    reply(ok(list(slots)), ok(settingsList(configured.map(slot => setting(slot)))))
    await controller.load()
    const views = [{ id: 'view1', name: '示例视图', sheetId: 'sheet1', type: 'grid' }]
    app = createApp({ render: () => h(StockPreparationYidaTargetSettingsPanel, { ref: panel, controller, sheetId: 'sheet1', fields, views, manage: manage.value }) })
    app.mount(root)
    await flush()
    return controller
  }
  async function openEditor(slot = 1) {
    reply(ok({ connections: [connection] }))
    await click('sp-target-edit-' + slot)
  }
  const formRead = (slot: number) => ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
    externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: catalog(slot).fields } })
  const asks = (answer: boolean) => vi.spyOn(window, 'confirm').mockReturnValue(answer)

  it('lists and switches the targets with sending on, but offers nothing to send', async () => {
    await mount()
    expect(root.textContent).toContain('本表已配置 1 个目标')
    expect(root.textContent).toContain('目标1')
    expect(root.textContent).toContain('已登记，未关联本表')
    expect(root.querySelectorAll('input')).toHaveLength(0)
    for (const key of ['sp-target-pick-', 'sp-source-', 'sp-batch-', 'sp-send', 'sp-target-send', 'sp-target-preview', 'sp-approve']) {
      expect(root.querySelector(`[data-testid^="${key}"]`), key).toBeNull()
    }
    reply(ok(setting(1, { version: 2, enabled: false })))
    await click('sp-target-toggle-1')
    expect(root.textContent).toContain('已停用')
    expect(root.textContent).toContain('未发送数据')
    expect(calls()).toEqual(['GET /initialization', 'GET /targets', 'POST /target-settings/list', 'POST /target-settings/state'])
  })
  it('keeps both settings listed and disables only the target with unavailable credentials', async () => {
    await mount([1, 2], [1, 2], { credentialUnavailable: true })
    expect(fetchSpy.mock.calls[0][1].headers['X-MetaSheet-Yida-Targets-Version']).toBe('2')
    const response = list([1, 2])
    Object.assign(response.targets[0], { credentialUnavailable: true })
    reply(ok({ ...initialized, credentialUnavailable: true }), ok(response), ok(settingsList([setting(1), setting(2)])))
    await click('sp-target-reload')
    expect(root.textContent).toContain('凭据不可用')
    expect(q('sp-target-mapping-1').textContent).toContain('配置 v1')
    expect(q('sp-target-edit-1').disabled).toBe(true)
    expect(q('sp-target-toggle-1').disabled).toBe(true)
    expect(q('sp-target-edit-2').disabled).toBe(false)
    expect(q('sp-target-add').disabled).toBe(false)
  })
  it('shows the messages only when the host is not managing', async () => {
    manage.value = false
    const controller = await mount()
    expect(find('sp-target-reload')).toBeNull()
    expect(find('sp-target-toggle-1')).toBeNull()
    controller.notice.value = '合成提示'
    await flush()
    expect(root.textContent!.trim()).toBe('合成提示')
  })
  it('saves through the same editor and returns to the refreshed list', async () => {
    const controller = await mount()
    await openEditor()
    reply(formRead(1))
    await click('sp-yida-reuse-read')
    await click('sp-target-confirm')
    reply(ok(setting(1, { version: 2 })))
    await click('sp-target-save')
    expect(find('sp-yida-target-editor')).toBeNull()
    expect(q('sp-target-mapping-1').textContent).toContain('配置 v2')
    expect(controller.busy.value).toBe(false)
    expect(calls().at(-1)).toBe('POST /target-settings/save')
  })
  it('blames the account, not the sheet, when the connection list is refused', async () => {
    const controller = await mount()
    reply(refuse('YIDA_SAVED_CONNECTION_DENIED', 403))
    await click('sp-target-edit-1')
    expect(controller.access.value).toBe('not-owner')
    expect(find('sp-yida-target-editor')).toBeNull()
    expect(calls().at(-1)).toBe('GET /connections')
  })

  describe('mayLeave', () => {
    it('does not ask for the list or for an editor that was only opened', async () => {
      const confirm = asks(false)
      const controller = await mount()
      expect(panel.value!.mayLeave()).toBe(true)
      await openEditor()
      expect(panel.value!.mayLeave()).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
      expect(controller.editing.value).not.toBeNull()
    })
    it('does not ask once changes are reverted', async () => {
      const confirm = asks(false)
      await mount()
      await openEditor()
      await type('sp-target-name', '合成草稿')
      await type('sp-target-name', setting(1).name)
      await click('sp-target-enabled')
      await click('sp-target-enabled')
      expect(panel.value!.mayLeave()).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
    })
    it.each([
      ['a typed name', () => type('sp-target-name', '合成草稿')],
      ['a checkbox', () => click('sp-target-enabled')],
      ['the push range', () => type('sp-target-view', 'view1')],
      ['a form that was read', async () => { reply(formRead(1)); await click('sp-yida-reuse-read') }],
      ['a typed credential', async () => {
        await click('sp-yida-new-open')
        await type('sp-yida-new-appSecret', 'SYN-SECRET')
      }],
    ])('only asks after %s: the editor stays whatever the answer, until the host closes', async (_name, change) => {
      const confirm = asks(false)
      const controller = await mount()
      await openEditor()
      await change()
      const element = q('sp-yida-target-editor')
      expect(panel.value!.mayLeave()).toBe(false)
      await flush()
      expect(q('sp-yida-target-editor')).toBe(element)
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][0]).toBe('宜搭配置还没有保存，离开会丢失。确定离开吗？')
      confirm.mockReturnValue(true)
      expect(panel.value!.mayLeave()).toBe(true)
      await flush()
      expect(q('sp-yida-target-editor')).toBe(element)
      controller.dispose()
      // A second guard on the same way out may run before the page has re-rendered, or after it.
      expect(panel.value!.mayLeave()).toBe(true)
      await flush()
      expect(find('sp-yida-target-editor')).toBeNull()
      expect(panel.value!.mayLeave()).toBe(true)
      expect(confirm).toHaveBeenCalledTimes(2)
    })
    it('asks in English on an English page', async () => {
      const confirm = asks(false)
      await mount()
      await openEditor()
      await type('sp-target-name', 'draft')
      useLocale().setLocale('en')
      expect(panel.value!.mayLeave()).toBe(false)
      expect(confirm.mock.calls[0][0]).toBe('The YiDa settings are not saved and will be lost. Leave anyway?')
      useLocale().setLocale('zh-CN')
    })
    it.each(['editor', 'switch'])('refuses without asking while the %s is writing, and a session change frees it', async kind => {
      const confirm = asks(true)
      const controller = await mount()
      const write = pending()
      if (kind === 'editor') {
        await openEditor()
        reply(formRead(1))
        await click('sp-yida-reuse-read')
        await click('sp-target-confirm')
        reply(write.value)
        await click('sp-target-save')
      } else {
        reply(write.value)
        await click('sp-target-toggle-1')
      }
      expect(panel.value!.mayLeave()).toBe(false)
      expect(confirm).not.toHaveBeenCalled()
      window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
      await flush()
      expect(controller.access.value).toBe('session-changed')
      expect(panel.value!.mayLeave()).toBe(true)
      write.finish(ok(setting(1, { version: 2 })))
      await flush()
      expect(controller.settings.value).toEqual([])
      expect(controller.notice.value).toBe('')
      expect(controller.error.value).toBe('')
    })
    it('lets the user leave while the list is only being read', async () => {
      const controller = await mount()
      const late = pending()
      reply(late.value)
      const loading = controller.load()
      expect(controller.busy.value).toBe(true)
      expect(panel.value!.mayLeave()).toBe(true)
      controller.dispose()
      late.finish(ok(list([1])))
      await loading
    })
  })
})

// The sheet dialog's own spec stays as it was. These cases pin what the dialog now has to pass to the shared part.
describe('the sheet dialog on the shared settings', () => {
  let app: App | undefined, root: HTMLDivElement
  const onSettingsEntry = vi.fn()
  beforeEach(() => { root = document.createElement('div'); document.body.append(root); onSettingsEntry.mockReset() })
  afterEach(() => { app?.unmount(); app = undefined; root.remove() })
  function q(key: string) {
    const element = document.querySelector<HTMLInputElement>(`[data-testid="${key}"]`)
    if (!element) throw new Error('Missing ' + key)
    return element
  }
  async function click(key: string) { q(key).click(); await flush() }
  const lists = (...settings: unknown[]) => reply(ok(list([1, 2])), ok(settingsList(settings)))
  const rows = [{ id: 'record1', label: '合成物料' }]
  async function mount(answer: Reply, ...settings: unknown[]) {
    reply(answer)
    if (settings.length) lists(...settings)
    app = createApp({ render: () => h(StockPreparationYidaTargets, { sheetId: 'sheet1', fields, views: [], selectedIds: [], labels: {},
      availableRows: rows, openSettingsOnEntry: true, onSettingsEntry }) })
    app.mount(root)
    await flush()
  }

  it('drops a pick that was disabled elsewhere, disabled here, or lost with the list', async () => {
    await mount(ok(initialized), setting(1), setting(2))
    expect(onSettingsEntry.mock.calls).toEqual([[true]])
    await click('sp-target-pick-1')
    expect(q('sp-target-pick-1').checked).toBe(true)
    reply(ok(initialized))
    lists(setting(1, { enabled: false }), setting(2))
    await click('sp-target-reload')
    expect(q('sp-target-pick-1').checked).toBe(false)

    await click('sp-target-pick-2')
    reply(ok(setting(2, { version: 2, enabled: false })))
    await click('sp-target-toggle-2')
    expect(q('sp-target-pick-2').checked).toBe(false)

    reply(ok(initialized))
    lists(setting(1), setting(2))
    await click('sp-target-reload')
    await click('sp-target-pick-1')
    await click('sp-source-row-record1')
    reply(ok(initialized), refuse('YIDA_OWNER_HTTP_UNAVAILABLE', 503))
    await click('sp-target-reload')
    reply(ok(initialized))
    lists(setting(1), setting(2))
    await click('sp-target-reload')
    expect(q('sp-target-pick-1').checked).toBe(false)
    expect(q('sp-source-row-record1').checked).toBe(false)
    expect(calls().filter(call => /draft|approvals|submissions/u.test(call))).toEqual([])
  })
  it('stops reading when the menu closes, and aborts when the page leaves', async () => {
    reply(ok(initialized))
    app = createApp({ render: () => h(StockPreparationYidaTargets, { sheetId: 'sheet1', fields, views: [], selectedIds: [], labels: {} }) })
    app.mount(root)
    await flush()
    const mounted = Date.now()
    await vi.waitUntil(() => Date.now() > mounted, { interval: 1, timeout: 500 })
    const late = pending()
    reply(late.value)
    await click('sp-push-open')
    await click('sp-push-open')
    late.finish(ok(list([1])))
    await flush()
    expect(calls()).toEqual(['GET /initialization', 'GET /targets'])
    reply(pending().value)
    await click('sp-push-open')
    const { signal } = fetchSpy.mock.calls.at(-1)![1] as RequestInit
    expect(signal!.aborted).toBe(false)
    app.unmount(); app = undefined
    expect(signal!.aborted).toBe(true)
  })
  it.each([
    ['multi-target is off', ok({ ...initialized, multiTargetEnabled: false }), [[false]]],
    ['setup is not finished', ok({ ...initialized, status: 'ready', draft: null }), [[false]]],
    ['the service is down', refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503), [[false]]],
    ['the account is refused', refuse('YIDA_INITIALIZATION_DENIED', 403), [[false]]],
  ] as const)('answers the project link when %s', async (_name, answer, expected) => {
    await mount(answer)
    expect(onSettingsEntry.mock.calls).toEqual(expected)
    expect(document.querySelector('[data-testid="sp-target-dialog"]')).toBeNull()
  })
})
