import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import Panel from '../src/components/integration/stockPreparation/StockPreparationYidaTargetSettingsPanel.vue'
import { useYidaTargetSettings, type YidaTargetSettingsController } from '../src/composables/useYidaTargetSettings'
import type { YidaEditDraft } from '../src/services/integration/yidaOwner'
import { catalog, commandId, connection, draft, fields, id, initialized, list, ok, setting, settingsList, token } from './fixtures/yidaTargetSettings'

describe('YiDa shared target editor across page loads', () => {
  const stored = new Map<string, YidaEditDraft>()
  const registrationId = 'synthetic-reg'
  const fetchSpy = vi.fn()
  let controller: YidaTargetSettingsController, app: App | undefined, root: HTMLDivElement
  let on: boolean, registered: boolean, settingVersion: number, form: readonly unknown[]
  let beforeWrite: (() => Promise<void>) | undefined
  let lose: 'draft' | 'register' | 'save' | 'list' | undefined
  let declineSave: boolean
  let reread: (() => void) | undefined
  const conflict = (code: string) => new Response(JSON.stringify({ ok: false, error: { code } }),
    { status: 409, headers: { 'Content-Type': 'application/json' } })
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.stubGlobal('fetch', fetchSpy)
    localStorage.setItem('auth_token', token)
    root = document.createElement('div'); document.body.append(root)
    stored.clear(); on = true; registered = false; settingVersion = 1; form = catalog(2).fields
    lose = undefined; beforeWrite = undefined; reread = undefined; declineSave = false
    fetchSpy.mockReset().mockImplementation(async (url: string, req: RequestInit) => {
      const path = url.split('yida-owner-send')[1]
      const body = JSON.parse(String(req.body ?? '{}'))
      const slots = registered ? [1, 2, 3, 4] : [1, 2, 3]
      if (path === '/initialization') return ok(on ? { ...initialized, setupDraftsEnabled: true } : initialized)
      if (path === '/targets' && req.method === 'GET') return ok(list(slots))
      if (path === '/target-settings/list') return ok(settingsList([setting(3, { version: settingVersion })]))
      if (path === '/connections') return ok({ connections: [connection] })
      if (path === '/initialization/connection-test') return ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true,
        tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: form } })
      if (path === '/target-settings/edit-drafts') {
        if (body.kind === 'list') {
          if (lose === 'list') throw new TypeError()
          return ok({ registrationId, drafts: [...stored.values()] })
        }
        await beforeWrite?.()
        const current = stored.get(body.targetRef)
        if ((current?.version ?? 0) !== body.expectedVersion) return conflict('YIDA_SETUP_DRAFT_CONFLICT')
        if (body.kind === 'discard') {
          stored.delete(body.targetRef)
          return ok({ discarded: true })
        }
        const version = (current?.version ?? 999999) + 1
        stored.set(body.targetRef, { targetRef: body.targetRef, version, draft: body.draft, connectionRevoked: false })
        if (lose === 'draft') throw new TypeError()
        return ok({ version })
      }
      if (path === '/targets') {
        registered = true
        const item = stored.get('')
        if (item) { stored.delete(''); stored.set(id(4), { ...item, targetRef: id(4) }) }
        if (lose === 'register') throw new TypeError()
        return ok(list([...slots, 4], { commandId: body.commandId, slot: 4, targetRef: id(4), draft: draft(4) }), 201)
      }
      if (path === '/target-settings/save') {
        const { expectedVersion, expectedDraftVersion, registrationId: _registration, confirmRequired: _confirmed, reread: retry, ...data } = body
        if (on && (stored.get(data.targetRef)?.version ?? 0) !== expectedDraftVersion) return conflict('YIDA_SETUP_DRAFT_REFRESH_REQUIRED')
        if (declineSave) return new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_INITIALIZATION_INPUT' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } })
        if (reread && !retry) { reread(); return conflict('YIDA_INITIALIZATION_FORM_READ_REQUIRED') }
        stored.delete(data.targetRef)
        if (lose === 'save') throw new TypeError()
        return ok({ ...data, version: expectedVersion + 1,
          ...(retry === 'changed' ? { enabled: false, closedReason: 'FORM_READ_REQUIRED' } : {}) })
      }
      throw new Error('Unexpected request')
    })
  })
  function unmount() { app?.unmount(); app = undefined; controller?.dispose() }
  afterEach(() => {
    unmount(); root.remove(); localStorage.removeItem('auth_token')
    vi.unstubAllGlobals(); vi.useRealTimers()
  })
  const sent = (path: string) => fetchSpy.mock.calls.filter(([url, req]) => url.endsWith(path) && req.method === 'POST')
    .map(([, req]) => JSON.parse(req.body))
  const edits = () => sent('/edit-drafts').filter(body => body.kind !== 'list')
  const saves = () => sent('/target-settings/save')
  const find = (key: string) => root.querySelector<HTMLInputElement>('[data-testid="sp-' + key + '"]')
  function q(key: string) {
    const node = find(key)
    if (!node) throw new Error('Missing ' + key + ' ' + root.textContent)
    return node
  }
  async function flush() { for (let i = 0; i < 250; i++) await Promise.resolve(); await nextTick() }
  async function tick() { vi.advanceTimersByTime(1500); await flush() }
  async function click(key: string) { q(key).click(); await flush() }
  async function type(key: string, value: string) {
    const node = q(key); node.value = value
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); await flush()
  }
  async function mount(columns = fields) {
    unmount()
    controller = useYidaTargetSettings({ sheetId: () => 'sheet1', fields: () => columns, active: () => true })
    await controller.start(); await controller.load()
    app = createApp(() => h(Panel, { controller, sheetId: 'sheet1',
      views: [{ id: 'view1', sheetId: 'sheet1', type: 'grid', name: '待办' }] }))
    app.mount(root); await flush()
  }
  async function open(slot = 2) {
    await mount(); await click('target-edit-' + slot); await click('yida-reuse-read')
  }
  async function add() {
    await mount(); await click('target-add'); await type('target-name', '第四张表')
    await type('yida-reuse-select', connection.connectionId); await type('yida-reuse-form', 'FORM-4')
    await click('yida-reuse-read'); await type('target-review', 'SYN-4')
    await click('target-confirm'); await click('target-register-confirm')
  }

  it('keeps the previous registration and save wire format when the switch is absent', async () => {
    on = false
    await add(); await tick(); await click('target-save')
    expect(sent('/edit-drafts')).toEqual([])
    expect(sent('/targets')[0]).not.toHaveProperty('sheetId')
    expect(sent('/targets')[0]).not.toHaveProperty('expectedDraftVersion')
    expect(saves()[0]).not.toHaveProperty('expectedDraftVersion')
    expect(sent('/targets')[0]).not.toHaveProperty('registrationId')
    expect(saves()[0]).not.toHaveProperty('registrationId')
    expect(find('target-resume')).toBeNull()
  })

  it('restores compatible choices and the view against current required fields, without restoring confirmation', async () => {
    const choice = catalog(2).fields.map((f, i) => i ? f : { ...f, componentName: 'SelectField' })
    form = choice
    await open()
    await type('target-name', '第二张表'); await type('target-view', 'view1')
    await type('target-column-component0', 'column5')
    await type('choice-mode-component0', 'map'); await type('choice-options-component0', '甲\n乙')
    await click('target-confirm')
    expect(edits()).toEqual([])
    await tick()
    expect(edits()).toHaveLength(1)
    expect(edits()[0]).toMatchObject({ sheetId: 'sheet1', targetRef: id(2), expectedVersion: 0, draft: { baseVersion: 0 } })
    expect(JSON.stringify(edits())).not.toMatch(/label|componentName|formOptions|confirm|tokenIssued/u)
    form = choice.map((f, i) => i === 0 ? { ...f, required: true } : i === 1 ? { ...f, componentName: 'NumberField', required: true } : f)
    await mount(); await click('target-resume'); await tick()
    expect(q('target-name').value).toBe('第二张表')
    expect(q('target-view').value).toBe('view1')
    expect(q('target-column-component0').value).toBe('column5')
    expect(q('choice-mode-component0').value).toBe('map')
    expect(q('choice-options-component0').value).toBe('甲\n乙')
    expect(q('target-required-component0').disabled).toBe(true)
    expect(q('target-column-component1').value).toBe('')
    expect(q('target-confirm').checked).toBe(false)
    expect(edits()).toHaveLength(1)
    expect(saves()).toEqual([])
    expect(sent('/initialization/connection-test')).toHaveLength(2)
  })

  it('saves a mapped text field beside 64 untouched optional choices through the editor', async () => {
    form = [catalog(2).fields[0], ...Array.from({ length: 64 }, (_, i) => ({
      fieldId: 'optional' + i, componentName: 'SelectField', label: '选项' + i, parentId: null, options: ['甲', '乙'],
    }))]
    await open(); await type('target-name', '大表单'); await click('target-confirm'); await click('target-save')
    expect(edits()[0].draft.rows).toMatchObject([{ fieldId: 'column0', target: 'component0' }])
    expect(saves()).toMatchObject([{ name: '大表单', config: { fieldCatalog: [{ id: 'component0' }] } }])
    expect(find('yida-target-editor')).toBeNull()
  })

  it('registers and saves large option lists with the last acknowledged draft version, including a re-read', async () => {
    form = catalog(2).fields.slice(0, 3).map(field => ({ ...field, componentName: 'SelectField' }))
    await add(); await tick()
    const options = Array.from({ length: 64 }, (_, i) => '甲'.repeat(110) + i)
    for (const i of [0, 1, 2]) {
      await type('choice-mode-component' + i, 'original')
      await type('choice-options-component' + i, options.join('\n'))
    }
    await tick()
    expect(q('target-draft-status').textContent).toContain('本次修改未保存为草稿')
    expect(edits()).toHaveLength(1)
    const leave = vi.fn(() => false)
    vi.stubGlobal('confirm', leave)
    await click('target-cancel')
    expect(leave).toHaveBeenCalledOnce()
    reread = vi.fn()
    await click('target-confirm'); await click('target-register-confirm'); await click('target-save')
    expect(sent('/targets')).toMatchObject([{ registrationId, expectedDraftVersion: 1000000 }])
    expect(saves()).toMatchObject([{ expectedDraftVersion: 1000000 }, { expectedDraftVersion: 1000000, reread: 'retry' }])
    expect(saves()[1].config.fieldCatalog.map((field: { options: string[] }) => field.options)).toEqual([options, options, options])
    expect(stored.size).toBe(0)
    expect(find('yida-target-editor')).toBeNull()
  })

  it('saves a newly matched field even when 64 explicit clears already fill the draft', async () => {
    const choices = Array.from({ length: 64 }, (_, i) => ({
      fieldId: 'optional' + i, componentName: 'SelectField', label: '选项' + i, parentId: null,
    }))
    form = [catalog(2).fields[0], ...choices]
    stored.set(id(2), { targetRef: id(2), version: 7, connectionRevoked: false, draft: {
      name: '大表单', viewId: '', enabled: true, reviewRef: '', connectionId: connection.connectionId,
      appType: connection.appType, formUuid: 'FORM-2', baseVersion: 0,
      rows: choices.map(({ fieldId }, i) => ({ fieldId: '', target: fieldId, source: 'col' + (i + 1),
        control: 'select', optionsText: '', yidaRequired: false })),
    } })
    await mount(); await click('target-resume'); await click('target-auto-match')
    await click('target-confirm'); await click('target-save')
    expect(edits()).toEqual([])
    expect(saves()).toMatchObject([{ expectedDraftVersion: 7, config: { fieldMap: [{ target: 'component0' }] } }])
    expect(find('yida-target-editor')).toBeNull()
  })

  it('persists a deliberate removal even when it clears the last auto-matched row', async () => {
    form = [{ ...catalog(2).fields[0], componentName: 'SelectField' },
      { fieldId: 'optional', componentName: 'SelectField', label: '选项', parentId: null }]
    await open(); await click('target-remove-component0'); await tick()
    expect(edits()[0].draft.rows).toMatchObject([{ fieldId: '', target: 'component0' }])
    await mount(); await click('target-resume'); await type('target-name', '未对应'); await tick()
    expect(find('target-column-component0')).toBeNull()
    expect(q('target-reread').textContent).not.toContain('表单新增')
    expect(edits()[1].draft.rows).toMatchObject([{ fieldId: '', target: 'component0' }])
  })

  it('keeps explicit empty options on a fresh read while an inherited list follows the form', async () => {
    const choices = (options: string[]) => catalog(2).fields.map((f, i) => i < 2 ? { ...f, componentName: 'SelectField', options } : f)
    form = choices(['甲', '乙'])
    await open(); await type('target-name', '核对选项')
    for (const index of [0, 1]) await type('choice-mode-component' + index, 'original')
    expect(q('choice-options-component0').value).toBe('甲\n乙')
    await type('choice-options-component0', ''); await tick()
    expect(edits()[0].draft.rows[0]).toMatchObject({ optionsEdited: true, optionsText: '' })
    expect(edits()[0].draft.rows[1]).not.toHaveProperty('optionsEdited')
    form = choices(['甲', '丙'])
    await mount(); await click('target-resume')
    await click('target-connection-toggle'); await click('yida-reuse-read')
    expect(q('choice-options-component0').value).toBe('')
    expect(q('choice-options-component1').value).toBe('甲\n丙')
    expect(root.textContent).toContain('请填写宜搭中已有的选项值')
    await click('target-confirm')
    expect(q('target-save').disabled).toBe(true)
    await click('choice-use-form-component0'); await tick()
    expect(edits()[1].draft.rows[0]).not.toHaveProperty('optionsEdited')
  })

  it('keeps the existing re-read behavior when drafts are off', async () => {
    on = false
    form = catalog(2).fields.map((f, i) => i ? f : { ...f, componentName: 'SelectField', options: ['甲'] })
    await open(); await type('choice-mode-component0', 'original')
    await type('choice-options-component0', '')
    await click('target-connection-toggle'); await click('yida-reuse-read'); await tick()
    expect(q('choice-options-component0').value).toBe('甲')
    expect(sent('/edit-drafts')).toEqual([])
  })

  it('keeps an unresolved source visible and blocks committing until it is resolved', async () => {
    await open(); await type('target-name', '待复核'); await click('target-required-component0'); await tick()
    await mount(fields.slice(1)); await click('target-resume')
    expect(q('target-column-component0').value).toBe('column0')
    expect(root.textContent).toContain('来源列不可用')
    await click('target-confirm')
    expect(q('target-save').disabled).toBe(true)
    expect(edits()).toHaveLength(1)
  })

  it('retains a newer optional mapping and selection on list refresh with older sheet metadata', async () => {
    form = catalog(2).fields.map((f, i) => i ? f : { ...f, componentName: 'SelectField', options: ['甲'] })
    await open(); await type('target-name', '新列'); await type('target-column-component0', 'column5')
    await type('choice-mode-component0', 'fixed'); await type('choice-value-component0-0', '甲'); await tick()
    const newer = stored.get(id(2))!
    stored.clear()
    await mount(fields.slice(0, 5))
    stored.set(id(2), newer)
    await click('target-reload'); await click('target-resume'); await type('target-name', '仅改名称'); await tick()
    expect(edits()[1]).toMatchObject({ expectedVersion: newer.version, draft: { name: '仅改名称' } })
    expect(edits()[1].draft.rows[0]).toMatchObject({ fieldId: 'column5', selection: { mode: 'fixed', values: ['甲'] } })
    await click('target-confirm')
    expect(q('target-save').disabled).toBe(true)
    await mount(); await click('target-resume')
    expect(q('target-column-component0').value).toBe('column5')
    expect(q('choice-value-component0-0').value).toBe('甲')
  })

  it('keeps the latest destination through a picker refresh and a page refresh', async () => {
    await add(); await tick(); await mount(); await click('target-resume')
    await click('target-connection-toggle'); await type('yida-reuse-form', 'FORM-5')
    await click('yida-reuse-reload'); await tick()
    expect(q('yida-reuse-form').value).toBe('FORM-5')
    await mount(); await click('target-resume')
    expect(q('yida-reuse-form').value).toBe('FORM-5')
    expect(q('target-review').value).toBe('SYN-4')
    expect(q('target-register-confirm').checked).toBe(false)
    expect(sent('/targets')).toEqual([])
  })

  it('keeps only the destination of an unfinished new connection', async () => {
    await mount(); await click('target-add'); await click('yida-new-open')
    await type('yida-new-app', 'APP_SYN'); await type('yida-new-form', 'FORM-4')
    await type('yida-new-appSecret', 'synthetic-private'); await tick()
    expect(stored.get('')?.draft).toMatchObject({ connectionId: '', appType: 'APP_SYN', formUuid: 'FORM-4' })
    expect(JSON.stringify(edits())).not.toContain('synthetic-private')
    await mount(); await click('target-resume'); await click('yida-new-open')
    expect(q('yida-new-form').value).toBe('FORM-4')
    expect(q('yida-new-appSecret').value).toBe('')
    expect(sent('/initialization/connection-test')).toEqual([])
  })

  it('retains the pending form and its mappings after revocation, rename and refresh', async () => {
    await add(); await type('target-column-component0', 'column5'); await tick()
    const rows = stored.get('')!.draft.rows
    await click('target-connection-toggle'); await click('yida-reuse-revoke')
    fetchSpy.mockResolvedValueOnce(ok({ connectionId: connection.connectionId, revoked: true }))
    await click('yida-reuse-revoke-confirm'); await tick()
    expect(edits()).toHaveLength(1)
    await type('target-name', '保留对应'); await tick()
    expect(stored.get('')?.draft).toMatchObject({ appType: connection.appType, formUuid: 'FORM-4', connectionId: '', rows })
    await mount()
    fetchSpy.mockResolvedValueOnce(ok({ connections: [{ ...connection, connectionId: id(91) }] }))
    await click('target-resume'); await type('yida-reuse-select', id(91))
    expect(q('yida-reuse-form').value).toBe('FORM-4')
    await click('yida-reuse-read')
    expect(q('target-column-component0').value).toBe('column5')
  })

  it('preserves the pending form when a field read finds a revoked connection', async () => {
    await add(); await type('target-column-component0', 'column5'); await tick()
    const rows = stored.get('')!.draft.rows
    await click('target-connection-toggle')
    fetchSpy.mockResolvedValueOnce(conflict('YIDA_CONNECTION_TEST_CONNECTION_REVOKED'))
    await click('yida-reuse-read'); await tick()
    expect(edits()).toHaveLength(1)
    await type('target-name', '等候重选'); await tick()
    expect(stored.get('')?.draft).toMatchObject({ connectionId: '', appType: connection.appType, formUuid: 'FORM-4', rows })
  })

  it('keeps acknowledged identifiers when a new connection test fails', async () => {
    await mount(); await click('target-add'); await click('yida-new-open')
    await type('yida-new-name', '新连接'); await type('yida-new-app', 'APP_NEW'); await type('yida-new-form', 'FORM-4')
    for (const key of ['appKey', 'appSecret', 'systemToken', 'userId']) await type('yida-new-' + key, 'synthetic')
    await tick()
    fetchSpy.mockRejectedValueOnce(new TypeError())
    await click('yida-new-save'); await tick()
    expect(sent('/initialization/connection-test')).toHaveLength(1)
    expect(edits()).toHaveLength(1)
    await type('target-name', '稍后重试'); await tick()
    await mount(); await click('target-resume'); await click('yida-new-open')
    expect(q('yida-new-app').value).toBe('APP_NEW')
    expect(q('yida-new-form').value).toBe('FORM-4')
    expect(q('yida-new-appSecret').value).toBe('')
  })

  it('waits for the last acknowledgement before saving and does not discard separately', async () => {
    let release!: () => void
    beforeWrite = () => new Promise<void>(resolve => { release = resolve })
    await open(); await type('target-name', '草稿甲'); await tick()
    await type('target-name', '草稿乙'); await click('target-confirm'); await click('target-save')
    expect(edits()).toHaveLength(1)
    expect(saves()).toEqual([])
    beforeWrite = undefined; release(); await flush()
    expect(edits().map(body => body.expectedVersion)).toEqual([0, 1000000])
    expect(saves()).toMatchObject([{ expectedDraftVersion: 1000001, expectedVersion: 0, name: '草稿乙' }])
    expect(find('target-resume')).toBeNull()
    expect(find('yida-target-editor')).toBeNull()
  })

  it('uses an observed zero on an untouched edit and refuses a draft created in another window', async () => {
    await open(3)
    stored.set(id(3), { targetRef: id(3), version: 8, connectionRevoked: false, draft: {
      name: '另一页', viewId: '', enabled: true, reviewRef: '', connectionId: connection.connectionId, appType: connection.appType,
      formUuid: 'FORM-3', rows: [], baseVersion: 1,
    } })
    await click('target-confirm'); await click('target-save')
    expect(saves()).toMatchObject([{ expectedVersion: 1, expectedDraftVersion: 0 }])
    expect(controller.draftIssue.value).toBe('conflict')
    expect(q('target-save').disabled).toBe(true)
    await type('target-name', '旧页'); await tick()
    expect(edits()).toEqual([])
    const leave = vi.fn(() => false)
    vi.stubGlobal('confirm', leave)
    await click('target-cancel')
    expect(leave).toHaveBeenCalledOnce()
    expect(q('target-name').value).toBe('旧页')
  })

  it('retains the old base after a configuration change and checks discard against the observed version', async () => {
    await open(3); await type('target-name', '原版本'); await tick()
    settingVersion++
    await mount(); await click('target-edit-3'); await click('target-confirm')
    expect(q('target-save').disabled).toBe(true)
    expect(root.textContent).toContain('配置已在别处修改')
    const leave = vi.fn(() => true)
    vi.stubGlobal('confirm', leave)
    await type('target-name', '临时修改')
    await click('target-cancel'); stored.get(id(3))!.version++
    expect(leave).toHaveBeenCalledOnce()
    await click('target-discard')
    expect(controller.draftIssue.value).toBe('conflict')
    await click('target-reload'); await click('target-discard')
    expect(edits().map(item => item.expectedVersion)).toEqual([0, 1000000, 1000001])
    expect(edits().every(item => item.registrationId === registrationId)).toBe(true)
    expect(find('target-resume')).toBeNull()
  })

  it('requires a successful listing after an unavailable list or a lost autosave reply even if typing is undone', async () => {
    lose = 'list'; await mount()
    expect(q('target-add').disabled).toBe(true)
    lose = 'draft'; await click('target-reload'); await click('target-edit-3'); await click('yida-reuse-read')
    await type('target-name', '已提交'); await tick(); await type('target-name', '目标3'); await tick()
    await click('target-confirm'); await click('target-save')
    expect(controller.draftIssue.value).toBe('unknown')
    expect(edits()).toHaveLength(1)
    expect(saves()).toEqual([])
    const leave = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    vi.stubGlobal('confirm', leave)
    await click('target-cancel')
    expect(leave).toHaveBeenCalledOnce()
    expect(q('target-name').value).toBe('目标3')
    await click('target-cancel')
    expect(leave).toHaveBeenCalledTimes(2)
    expect(q('target-edit-3').disabled).toBe(true)
    lose = undefined; await click('target-reload'); await click('target-resume')
    expect(q('target-name').value).toBe('已提交')
  })

  it('asks on the first return when flushing finds a conflict and keeps the edit if declined', async () => {
    const leave = vi.fn(() => false)
    vi.stubGlobal('confirm', leave)
    await open(); await type('target-name', '待保留')
    fetchSpy.mockResolvedValueOnce(conflict('YIDA_SETUP_DRAFT_CONFLICT'))
    await click('target-cancel')
    expect(leave).toHaveBeenCalledOnce()
    expect(q('target-name').value).toBe('待保留')
    await click('target-confirm')
    expect(q('target-save').disabled).toBe(true)
    expect(saves()).toEqual([])
  })

  it('blocks a non-size refusal, asks on cancel, then returns without asking once corrected and synced', async () => {
    const leave = vi.fn(() => false)
    vi.stubGlobal('confirm', leave)
    await open(); await type('target-name', '待修改')
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SETUP_DRAFT_INPUT' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }))
    await tick(); await click('target-confirm'); await click('target-save')
    expect(saves()).toEqual([])
    root.querySelector<HTMLButtonElement>('.target-edit__actions button')!.click(); await flush()
    expect(leave).toHaveBeenCalledOnce()
    await type('target-name', '已修改'); await click('target-cancel')
    expect(stored.get(id(2))?.draft.name).toBe('已修改')
    expect(leave).toHaveBeenCalledOnce()
    expect(find('yida-target-editor')).toBeNull()
  })

  it('edits and retries the registered draft after a definite save refusal without registering twice', async () => {
    declineSave = true; await add(); await click('target-save')
    expect(controller.editDrafts.value.map(d => d.targetRef)).toEqual([id(4)])
    expect(saves()).toMatchObject([{ targetRef: id(4), expectedDraftVersion: 1000000 }])
    declineSave = false; await type('target-name', '新名称'); await click('target-confirm'); await click('target-save')
    expect(edits()[1]).toMatchObject({ targetRef: id(4), expectedVersion: 1000000 })
    expect(saves()[1]).toMatchObject({ targetRef: id(4), expectedDraftVersion: 1000001, name: '新名称' })
    expect(sent('/targets')).toHaveLength(1)
    expect(controller.editDrafts.value).toEqual([])
    expect(find('yida-target-editor')).toBeNull()
  })

  it('recovers a lost registration reply under the registered key and stops on an uncertain final save', async () => {
    lose = 'register'; await add(); await click('target-save')
    expect(sent('/targets')).toMatchObject([{ sheetId: 'sheet1', registrationId, expectedDraftVersion: 1000000 }])
    expect(controller.draftIssue.value).toBe('unknown')
    expect(saves()).toEqual([])
    lose = 'save'; await mount(); await click('target-resume')
    expect(find('target-register-confirm')).toBeNull()
    await click('target-confirm'); await click('target-save'); await tick()
    expect(sent('/targets')).toHaveLength(1)
    expect(saves()).toMatchObject([{ targetRef: id(4), expectedDraftVersion: 1000000 }])
    expect(controller.draftIssue.value).toBe('unknown')
    expect(q('target-save').disabled).toBe(true)
    expect(stored.size).toBe(0)
    expect(edits()).toHaveLength(1)
  })

  it('uses one observed version throughout re-reading and starts a fresh draft after a disabled save', async () => {
    await open(3); await type('target-name', '修订')
    reread = () => { form = catalog(3).fields.map((f, i) => i ? f : { ...f, required: true }) }
    await click('target-confirm'); await click('target-save')
    expect(saves()).toMatchObject([{ registrationId, expectedDraftVersion: 1000000 }, { registrationId, reread: 'changed', expectedDraftVersion: 1000000 }])
    expect(q('target-confirm').checked).toBe(false)
    await type('target-name', '再核对'); await tick()
    expect(edits()[1]).toMatchObject({ expectedVersion: 0, draft: { baseVersion: 2 } })
  })

  it('does not substitute another connection or write after the editor lifetime ends', async () => {
    await open(); await type('target-name', '待关联'); await tick()
    const item = stored.get(id(2))!
    item.connectionRevoked = true; item.draft.connectionId = ''
    await mount(); await click('target-resume')
    expect(q('yida-reuse-select').value).toBe('')
    expect(sent('/initialization/connection-test')).toHaveLength(1)
    await type('target-name', '更改'); unmount(); await tick()
    expect(edits()).toHaveLength(1)
  })
})
