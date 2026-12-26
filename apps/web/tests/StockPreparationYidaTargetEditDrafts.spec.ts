import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import Panel from '../src/components/integration/stockPreparation/StockPreparationYidaTargetSettingsPanel.vue'
import { useYidaTargetSettings } from '../src/composables/useYidaTargetSettings'
import Targets from '../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import Project from '../src/components/integration/stockPreparation/StockPreparationYidaProjectSettings.vue'
import type { YidaEditDraft } from '../src/services/integration/yidaOwner'
import { draft, id, catalog, commandId, connection, fields, initialized, list, ok, setting, settingsList, token } from './fixtures/yidaTargetSettings'

const fetchSpy = vi.fn()
const drafts = new Map<string, YidaEditDraft>()
const initialDraftVersion = 123456789
let nextDraftVersion: number
const sent = (path: string) => fetchSpy.mock.calls.filter(([url, req]) => url.endsWith(path) && req.method === 'POST')
  .map(([, req]) => JSON.parse(req.body))
const edits = () => sent('/target-settings/edit-drafts')
const writes = () => edits().filter(body => body.kind === 'save')
const refuse = (code: string, status: number) => new Response(JSON.stringify({ ok: false, error: { code } }),
  { status, headers: { 'Content-Type': 'application/json' } })
let version: number, slots: number[], form: ReturnType<typeof catalog>['fields']
let unavailable: boolean, off: boolean, failSave: boolean
const root = document.createElement('div')
let app: App
let controller: ReturnType<typeof useYidaTargetSettings>
async function flush() { for (let i = 0; i < 250; i++) await Promise.resolve(); await nextTick() }
function q(key: string) {
  const el = document.querySelector<HTMLInputElement>('[data-testid="sp-' + key + '"]')
  if (!el) throw new Error('Missing ' + key)
  return el
}
async function click(key: string) { q(key).click(); await flush() }
async function type(key: string, value: string) {
  const input = q(key)
  input.value = value
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  await flush()
}
async function mount() {
  controller = useYidaTargetSettings({ sheetId: () => 'sheet1', fields: () => fields, active: () => true })
  await controller.start()
  await controller.load()
  app = createApp({ render: () => h(Panel, { controller, sheetId: 'sheet1', views: [{ id: 'view1', sheetId: 'sheet1', name: '测试视图', type: 'grid' }] }) })
  app.mount(root)
  await flush()
}
function close() { app.unmount(); controller.dispose() }
async function refresh() { close(); await mount() }
const sync = async () => { await vi.advanceTimersByTimeAsync(1800); await flush() }
beforeEach(() => {
  document.body.append(root)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  localStorage.setItem('auth_token', token)
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockReset()
  drafts.clear()
  nextDraftVersion = initialDraftVersion
  version = 1; slots = [1, 2, 3]; form = catalog(2).fields
  unavailable = off = failSave = false
  fetchSpy.mockImplementation(async (url: string, req: RequestInit) => {
    const body = JSON.parse(String(req.body ?? '{}'))
    switch (url.split('yida-owner-send')[1]) {
      case '/initialization': return ok(off ? initialized : { ...initialized, setupDraftsEnabled: true })
      case '/targets':
        if (req.method === 'GET') return ok(list(slots))
        slots.push(4)
        return ok(list(slots, { commandId: body.commandId, slot: 4, targetRef: id(4), draft: draft(4) }), 201)
      case '/initialization/connection-test':
        return ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
          externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: form } })
      case '/target-settings/save': {
        if (failSave || (body.targetRef === id(3) && body.expectedVersion !== version)) return refuse('YIDA_INITIALIZATION_CONFLICT', 409)
        const { expectedVersion, confirmRequired: _confirm, ...data } = body
        return ok({ ...data, version: expectedVersion + 1 })
      }
      case '/target-settings/list': return ok(settingsList([setting(3, { version })]))
      case '/connections': return ok({ connections: [connection] })
      case '/target-settings/edit-drafts': {
        if (unavailable) return refuse('YIDA_SETUP_DRAFT_UNAVAILABLE', 503)
        if (body.kind === 'list') return ok({ drafts: [...drafts.values()] })
        if (body.expectedVersion !== (drafts.get(body.targetRef)?.version ?? 0)) return refuse('YIDA_SETUP_DRAFT_CONFLICT', 409)
        if (body.kind === 'discard') { drafts.delete(body.targetRef); return ok({ discarded: true }) }
        const version = body.expectedVersion === 0 ? nextDraftVersion++ : body.expectedVersion + 1
        drafts.set(body.targetRef, { targetRef: body.targetRef, version, draft: body.draft, connectionRevoked: false })
        return ok({ version })
      }
      default: throw new Error('Unexpected request')
    }
  })
})
afterEach(() => { close(); root.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear() })

async function started() {
  await mount()
  await click('target-add')
  await type('target-name', '合成未完成目标')
  await type('yida-reuse-select', connection.connectionId)
  await type('yida-reuse-form', 'FORM-4')
  await click('yida-reuse-read')
  await type('target-review', 'SYN-R')
}
describe('宜搭目标配置的服务端编辑草稿', () => {
  it.each(['add', 'edit-2', 'edit-3'])('刷新后继续填写 %s', async action => {
    await mount()
    await click('target-' + action)
    await type('target-name', '合成未完成目标')
    await sync()
    await refresh()
    expect(root.textContent).toContain('继续填写')
    await click('target-resume')
    expect(q('target-name').value).toBe('合成未完成目标')
  })

  it('debounces real edits, re-reads the current catalog and restores only compatible choices', async () => {
    form[0].componentName = 'SelectField'
    await started()
    await type('target-view', 'view1')
    await click('target-enabled')
    await type('target-column-component1', 'column6')
    await type('choice-options-component0', 'one\ntwo')
    await type('choice-mode-component0', 'map')
    await type('choice-from-component0-0', 'from')
    await type('choice-value-component0-0', 'two')
    await click('target-confirm')
    await click('target-register-confirm')
    expect(writes()).toHaveLength(0)
    expect(root.textContent).toContain('尚未同步')
    await sync()
    expect(writes()).toHaveLength(1)
    expect(root.textContent).toContain('草稿已保存')
    const { draft: saved } = writes()[0]
    expect(Object.keys(saved).sort()).toEqual(['name', 'viewId', 'enabled', 'reviewRef', 'connectionId',
      'appType', 'formUuid', 'rows', 'baseVersion', 'registeredTargetRef'].sort())
    expect(saved.rows[0]).toEqual({ source: 'col1', target: 'component0', fieldId: 'column0', control: 'select',
      optionsText: 'one\ntwo', yidaRequired: false, selection: { mode: 'map', entries: [{ from: 'from', values: ['two'] }] } })
    expect(JSON.stringify([localStorage, sessionStorage, location.href, fetchSpy.mock.calls.map(([url]) => url)]))
      .not.toContain('合成未完成目标')
    form.pop()
    await refresh()
    expect(sent('/initialization/connection-test')).toHaveLength(1)
    await click('target-resume')
    expect(sent('/initialization/connection-test')).toHaveLength(2)
    expect(q('target-reread').textContent).toContain('component4')
    expect(q('target-view').value).toBe('view1')
    expect(q('target-enabled').checked).toBe(false)
    expect(q('target-review').value).toBe('SYN-R')
    expect(q('target-column-component1').value).toBe('column6')
    expect(q('choice-value-component0-0').value).toBe('two')
    expect(q('target-confirm').checked).toBe(false)
    expect(q('target-register-confirm').checked).toBe(false)
    for (const path of ['/targets', '/target-settings/save', '/target-settings/draft', '/submissions']) expect(sent(path)).toEqual([])
  })
  it('does not include the new connection material or write until something has changed', async () => {
    await mount()
    await click('target-edit-2')
    await sync()
    expect(writes()).toEqual([])
    await click('yida-new-open')
    for (const key of ['appKey', 'appSecret', 'systemToken', 'userId']) await type('yida-new-' + key, 'synthetic-private')
    await type('target-name', '新名称')
    await sync()
    expect(writes()).toHaveLength(1)
    expect(JSON.stringify(writes())).not.toMatch(/synthetic-private|appKey|appSecret|systemToken|userId|token/i)
  })
  it('discards just the selected draft and keeps another target for this sheet', async () => {
    await mount()
    for (const slot of [2, 3]) {
      await click('target-edit-' + slot)
      await type('target-name', '未完成' + slot)
      await click('target-cancel')
    }
    await refresh()
    expect(drafts.size).toBe(2)
    await click('target-discard')
    expect(edits().at(-1)).toEqual({ kind: 'discard', sheetId: 'sheet1', targetRef: id(2), expectedVersion: initialDraftVersion })
    await refresh()
    expect(root.textContent).not.toContain('未完成2')
    expect(root.textContent).toContain('未完成3')
  })
  it('stops on a conflict, including stale discards', async () => {
    await started()
    await sync()
    drafts.get('')!.version++
    await type('target-name', '第二次')
    await sync()
    expect(root.textContent).toContain('另一窗口已更新')
    await type('target-name', '第三次')
    await sync()
    expect(writes()).toHaveLength(2)
    await click('target-cancel')
    await click('target-discard')
    expect(root.textContent).toContain('另一窗口已更新')
    expect(drafts.size).toBe(1)
  })
  it('reports conflicts on save and discard when another window recreates a legacy draft', async () => {
    nextDraftVersion = 1
    await started()
    await sync()
    expect(controller.editDrafts.value[0].version).toBe(1)
    // Window B uses the same HTTP service without refreshing A's open editor.
    const client = controller.client.value!
    const scope = { sheetId: 'sheet1', targetRef: '' }
    const replacement = { ...drafts.get('')!.draft, name: '另一份草稿' }
    await client.discardEditDraft({ ...scope, expectedVersion: 1 })
    nextDraftVersion = initialDraftVersion
    await client.saveEditDraft({ ...scope, expectedVersion: 0, draft: replacement })
    await type('target-name', '旧窗口修改')
    await sync()
    expect(writes().at(-1).expectedVersion).toBe(1)
    expect(q('target-draft-status').textContent).toContain('另一窗口已更新')
    await click('target-cancel')
    await click('target-discard')
    expect(edits().at(-1)).toMatchObject({ kind: 'discard', expectedVersion: 1 })
    expect(root.textContent).toContain('另一窗口已更新')
    expect(drafts.get('')).toMatchObject({ version: initialDraftVersion, draft: replacement })
  })
  it('validates positive initial versions and requires exactly one increment on updates', async () => {
    await started()
    await sync()
    const draft = drafts.get('')!.draft
    const save = (expectedVersion: number, version: number) => {
      fetchSpy.mockResolvedValueOnce(ok({ version }))
      return controller.client.value!.saveEditDraft({ sheetId: 'sheet1', targetRef: '', expectedVersion, draft })
    }
    for (const version of [1, initialDraftVersion, 2147483647]) await expect(save(0, version)).resolves.toBe(version)
    for (const version of [0, -1, 1.5, 2147483648]) {
      await expect(save(0, version)).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    await expect(save(80, 81)).resolves.toBe(81)
    for (const version of [80, 82]) await expect(save(80, version)).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
  })
  it('queues edits behind an in-flight write and uses its acknowledged version', async () => {
    await mount()
    await click('target-edit-2')
    let finish!: () => void
    const delayed = new Promise<void>(resolve => { finish = resolve })
    const respond = fetchSpy.getMockImplementation()!
    fetchSpy.mockImplementationOnce(async (...args) => { await delayed; return respond(...args) })
    await type('target-name', '第一次')
    await sync()
    await type('target-name', '第二次')
    await sync()
    expect(writes()).toHaveLength(1)
    finish()
    await flush()
    expect(writes().map(item => item.expectedVersion)).toEqual([0, initialDraftVersion])
    expect(drafts.get(id(2))?.version).toBe(initialDraftVersion + 1)
    expect(drafts.get(id(2))?.draft.name).toBe('第二次')
    expect(root.textContent).toContain('草稿已保存')
  })
  it('clears the editor when edit access is denied during autosave', async () => {
    await started()
    fetchSpy.mockResolvedValueOnce(refuse('YIDA_SETUP_DRAFT_DENIED', 403))
    await sync()
    expect(controller.signal.aborted).toBe(true)
    expect(controller.editDrafts.value).toEqual([])
    expect(controller.editing.value).toBeNull()
    expect(root.querySelector('[data-testid="sp-target-name"]')).toBeNull()
  })
  it('retains unsynced inputs when a write fails', async () => {
    await started()
    unavailable = true
    await sync()
    expect(q('target-draft-status').textContent).toContain('尚未同步')
    expect(q('target-draft-status').textContent).toContain('这次不会自动保存')
    expect(q('target-name').value).toBe('合成未完成目标')
    await type('target-name', '还能修改')
    await sync()
    expect(writes()).toHaveLength(1)
  })
  it('keeps formal save available when draft discovery fails', async () => {
    unavailable = true
    await mount()
    await click('target-edit-2')
    await type('target-name', '关联')
    await sync()
    expect(root.textContent).toContain('这次不会自动保存')
    expect(writes()).toEqual([])
    await click('yida-reuse-read')
    await click('target-confirm')
    await click('target-save')
    expect(root.textContent).toContain('已保存「关联」')
  })
  it('does not select a substitute or read the form for a revoked connection', async () => {
    await started()
    await sync()
    const item = drafts.get('')!
    item.connectionRevoked = true; item.draft.connectionId = ''
    await refresh()
    await click('target-resume')
    expect(q('yida-reuse-select').value).toBe('')
    expect(root.textContent).toContain('重新选择连接')
    expect(sent('/initialization/connection-test')).toHaveLength(1)
  })
  it('uses the original configuration version, including after another edit', async () => {
    await mount()
    await click('target-edit-3')
    await type('target-name', '旧版本')
    await sync()
    version++
    await refresh()
    await click('target-resume')
    expect(root.textContent).toContain('配置已在别处修改')
    await type('target-name', '仍是旧版本')
    await click('target-confirm')
    await click('target-save')
    expect(writes().at(-1).draft.baseVersion).toBe(1)
    expect(sent('/target-settings/save')[0].expectedVersion).toBe(1)
    expect(drafts.has(id(3))).toBe(true)
  })
  it('retains a registered target across a failed save and a refresh, then removes only the new draft', async () => {
    failSave = true
    await started()
    await click('target-confirm')
    await click('target-register-confirm')
    await click('target-save')
    expect(sent('/targets')).toHaveLength(1)
    expect(drafts.get('')?.draft.registeredTargetRef).toBe(id(4))
    expect(sent('/target-settings/save')).toHaveLength(1)
    await refresh()
    await click('target-resume')
    expect(q('target-name').value).toBe('合成未完成目标')
    expect(root.querySelector('[data-testid="sp-target-register-confirm"]')).toBeNull()
    failSave = false
    await click('target-confirm')
    await click('target-save')
    expect(sent('/targets')).toHaveLength(1)
    expect(sent('/target-settings/save')).toHaveLength(2)
    expect(edits().at(-1)).toMatchObject({ kind: 'discard', targetRef: '' })
    expect(drafts.size).toBe(0)
    expect(root.textContent).toContain('已保存「合成未完成目标」')
  })
  it('clears restored data and cancels the debounce on a session change', async () => {
    await started()
    await sync()
    await refresh()
    await click('target-resume')
    await type('target-name', '未同步')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    await sync()
    expect(controller.editDrafts.value).toEqual([])
    expect(controller.editing.value).toBeNull()
    expect(root.textContent).not.toContain('合成未完成目标')
    expect(writes()).toHaveLength(1)
  })
  it('makes no draft request and shows no status when off', async () => {
    off = true
    await started()
    await sync()
    expect(edits()).toEqual([])
    expect(root.textContent).not.toMatch(/尚未同步|草稿已保存|不会自动保存/)
  })
  it('shares the same pending edit across the sheet dialog and project settings', async () => {
    await mount()
    close()
    app = createApp(() => h(Targets, { sheetId: 'sheet1', fields, views: [], availableRows: [], selectedIds: [],
      labels: {}, openSettingsOnEntry: true }))
    app.mount(root)
    await flush()
    await click('target-edit-2')
    await type('target-name', '跨入口')
    await sync()
    app.unmount()
    const readYidaConfiguration = async () => ({ status: 'ready', sheetId: 'sheet1', viewId: 'view1', fields, views: [] })
    app = createApp(() => h(Project, { projectNo: 'SYN', sheetId: 'sheet1', sheetStatus: 'active', api: { readYidaConfiguration },
      isCurrent: () => true, allowed: true, openingSheet: false, sheetBlocked: false, sheetError: false } as never))
    app.mount(root)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-yida-toggle"]')!.click()
    await flush()
    await click('target-resume')
    expect(q('target-name').value).toBe('跨入口')
  })
})
