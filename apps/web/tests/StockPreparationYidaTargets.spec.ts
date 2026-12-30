import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, shallowRef, type App } from 'vue'
import { buildYidaStaticPlan } from '../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import StockPreparationYidaTargets from '../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import type { YidaCellLookup } from '../src/composables/useYidaTargetDelivery'
import { approval, catalog, commandId, connection, draft, fields, id, initialized, list, observation,
  ok, preview, setting, settingsList, submitted, token } from './fixtures/yidaTargetSettings'

describe('#7251 per-sheet YiDa workbench (synthetic HTTP)', () => {
  let app: App, root: HTMLDivElement
  const fetchSpy = vi.fn()
  const selectedIds = ref(['record1'])
  const availableRows = shallowRef<{ id: string; label: string }[]>()
  let readCell: YidaCellLookup | undefined
  const visibleRows = [{ id: 'record1', label: '物料甲' }, { id: 'record2', label: '物料乙' }]
  beforeEach(() => {
    root = document.createElement('div'); document.body.append(root)
    selectedIds.value = ['record1']
    availableRows.value = undefined
    readCell = undefined
    localStorage.setItem('auth_token', token); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockReset()
  })
  afterEach(() => { app.unmount(); root.remove(); vi.unstubAllGlobals() })
  const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  function q(testId: string, scope: ParentNode = document) {
    const element = scope.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)
    if (!element) throw new Error('Missing ' + testId + ' ' + document.body.textContent)
    return element
  }
  const row = (slot: number, record = 'record1') => q(`sp-delivery-${id(slot)}-${record}`)
  async function flush() { for (let i = 0; i < 120; i++) await Promise.resolve(); await nextTick() }
  async function click(key: string, scope?: ParentNode) { q(key, scope).click(); await flush() }
  async function type(key: string, value: string) {
    const input = q(key); input.value = value
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input')); await flush()
  }
  const sent = (suffix: string) => fetchSpy.mock.calls.filter(([url, req]) => url.endsWith(suffix) && req.method === 'POST')
    .map(([, req]) => JSON.parse(req.body))
  async function mount(options = {}, pageFields = fields) {
    fetchSpy.mockResolvedValueOnce(ok({ ...initialized, ...options }))
    app = createApp({ render: () => h(StockPreparationYidaTargets, { sheetId: 'sheet1', fields: pageFields, views: [{ id: 'view1', sheetId: 'sheet1', name: '待办记录', type: 'grid' }],
      availableRows: availableRows.value, readCell, selectedIds: selectedIds.value, labels: { record1: '齿轮', record2: '底座' } }) })
    app.mount(root)
    await flush()
    // Vue ignores a nested MtButton click at the outer MtPopover if its timestamp
    // equals the mount time. Cross that millisecond before a synthetic click.
    const mounted = Date.now()
    await vi.waitUntil(() => Date.now() > mounted, { interval: 1, timeout: 500 })
  }
  it('opens the shared settings from a project without drafting, approving or sending anything', async () => {
    fetchSpy.mockResolvedValueOnce(ok(initialized)).mockResolvedValueOnce(ok(list([1])))
      .mockResolvedValueOnce(ok(settingsList([setting(1)])))
    const onSettingsEntry = vi.fn()
    app = createApp(() => h(StockPreparationYidaTargets, {
      sheetId: 'sheet1', fields, views: [], availableRows: [], selectedIds: [], labels: {},
      openSettingsOnEntry: true, onSettingsEntry,
    }))
    app.mount(root)
    await flush()
    expect(onSettingsEntry).toHaveBeenCalledWith(true)
    expect(q('sp-target-dialog').textContent).toContain('宜搭推送与配置')
    expect(q('sp-target-edit-1').textContent).toContain('编辑')
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(sent('/target-settings/draft')).toEqual([])
    expect(sent('/approvals')).toEqual([])
    expect(sent('/submissions')).toEqual([])
  })

  async function open(slots = [1, 2, 3], configured = slots, options = {}, overrides: Record<number, Parameters<typeof setting>[1]> = {}) {
    await mount(options)
    fetchSpy.mockResolvedValueOnce(ok(list(slots)))
      .mockResolvedValueOnce(ok(settingsList(configured.map(slot => setting(slot, overrides[slot])))))
      .mockResolvedValueOnce(ok({ ...initialized, ...options }))
    await click('sp-push-open')
    await click('sp-push-settings')
  }
  const formReply = (formFields: readonly unknown[]) => ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true,
    tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: formFields } })
  const refusal = (code: string, status: number, reason?: string) => new Response(JSON.stringify({ ok: false, error: { code } }),
    { status, headers: { 'content-type': 'application/json', ...(reason ? { 'X-Yida-Setting-Reason': reason } : {}) } })
  async function readForm(slot: number, formFields = catalog(slot).fields) {
    fetchSpy.mockResolvedValueOnce(formReply(formFields))
    await click('sp-yida-reuse-read')
  }
  async function prepare(slots: number[]) {
    for (const slot of slots) {
      await click('sp-target-pick-' + slot)
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(slot) })).mockResolvedValueOnce(ok(preview(slot)))
    }
    await click('sp-target-preview')
  }
  async function approve(slot: number) {
    expect(q('sp-approve', row(slot)).disabled).toBe(true)
    await click('sp-approve-check', row(slot))
    fetchSpy.mockResolvedValueOnce(ok({ ...approval(slot), reused: false }, 201))
    await click('sp-approve', row(slot))
  }

  it('reads edit drafts only on entering settings from the sheet menu', async () => {
    await mount({ setupDraftsEnabled: true })
    fetchSpy.mockResolvedValueOnce(ok(list([1, 2]))).mockResolvedValueOnce(ok(settingsList([setting(2)])))
    await click('sp-push-open')
    expect(sent('/target-settings/edit-drafts')).toEqual([])
    fetchSpy.mockResolvedValueOnce(ok({ ...initialized, setupDraftsEnabled: true })).mockResolvedValueOnce(ok({ registrationId: 'reg', drafts: [] }))
    await click('sp-push-settings')
    expect(sent('/target-settings/edit-drafts')).toEqual([{ kind: 'list', sheetId: 'sheet1' }])
    expect(q('sp-target-edit-2').disabled).toBe(false)
  })
  it.each(['button', 'Escape', 'backdrop'])('asks before losing a pending mapping via %s', async action => {
    await mount({ setupDraftsEnabled: true })
    fetchSpy.mockResolvedValueOnce(ok(list([1, 2]))).mockResolvedValueOnce(ok(settingsList([setting(2)])))
      .mockResolvedValueOnce(ok({ ...initialized, setupDraftsEnabled: true })).mockResolvedValueOnce(ok({ registrationId: 'reg', drafts: [] }))
      .mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-push-open'); await click('sp-push-settings'); await click('sp-target-edit-2'); await readForm(2)
    await type('sp-target-column-component0', 'column5')
    const dialog = q('sp-target-dialog')
    const leave = () => {
      if (action === 'button') q('sp-target-close').click()
      else if (action === 'Escape') dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      else dialog.parentElement!.click()
    }
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    try {
      leave(); await flush()
      expect(confirm).toHaveBeenCalledOnce()
      expect(q('sp-target-column-component0').value).toBe('column5')
      leave(); await flush()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(find('sp-yida-target-editor')).toBeNull()
    } finally { confirm.mockRestore() }
  })
  it('keeps the entry hidden while multi-target is off', async () => {
    await mount({ multiTargetEnabled: false })
    expect(find('sp-target-open')).toBeNull()
    expect(find('sp-push-open')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it.each(['sp-target-toggle-1', 'sp-yida-owner-refresh-activity'])('reads operators only in settings and closes on removal via %s', async action => {
    await mount({ ownerRoleEnabled: true })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const replies = new Map([
      ['targets', ok(list([1]))], ['target-settings/list', ok(settingsList([setting(1)]))],
      ['initialization', ok({ ...initialized, ownerRoleEnabled: true })],
      ['owner-activity', ok({ isMember: true, members: ['合成甲'], entries: [] })],
    ])
    fetchSpy.mockImplementation(async url => replies.get(url.split('yida-owner-send/')[1]))
    await click('sp-push-open')
    expect(find('sp-yida-owner-activity')).toBeNull()
    await click('sp-push-settings')
    expect(q('sp-yida-members').textContent).toBe('合成甲')
    fetchSpy.mockResolvedValueOnce(action === 'sp-target-toggle-1'
      ? new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' } }),
        { status: 503, headers: { 'Content-Type': 'application/json', 'X-Yida-Owner-Reason': 'YIDA_OWNER_MEMBERSHIP_REQUIRED' } })
      : ok({ isMember: false, members: [], entries: [] }))
    await click(action)
    expect(find('sp-target-dialog')).toBeNull()
    expect(find('sp-yida-members')).toBeNull()
    expect(q('sp-target-closed').textContent).toMatch(/你还不是宜搭负责人|You are not a YiDa operator/u)
  })
  it('maximizes and restores the same editor, preserving the draft, scroll and keyboard controls', async () => {
    await open([1], [])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-1')
    await type('sp-target-name', '合成映射草稿')
    const editor = q('sp-yida-target-editor')
    const panel = q('sp-target-dialog')
    const body = editor.parentElement!
    const toggle = q('sp-target-resize')
    const close = q('sp-target-close')
    const calls = fetchSpy.mock.calls.length
    const expanded = () => panel.parentElement!.classList.contains('sp-yida-targets__overlay--maximized')
    // jsdom has no layout. Model the smaller maximum scrollTop of a taller viewport.
    let offset = 360
    Object.defineProperty(body, 'scrollTop', {
      get: () => {
        offset = Math.min(offset, expanded() ? 100 : 360)
        return offset
      },
      set: (value: number) => { offset = value },
    })

    expect(toggle.textContent).toBe('最大化')
    toggle.focus()
    await click('sp-target-resize')
    expect(expanded()).toBe(true)
    expect(toggle.textContent).toBe('还原')
    expect(document.activeElement).toBe(toggle)
    expect(body.scrollTop).toBe(100)
    await click('sp-target-resize')
    expect(expanded()).toBe(false)
    expect(toggle.textContent).toBe('最大化')
    expect(body.scrollTop).toBe(360)
    expect(document.activeElement).toBe(toggle)

    await click('sp-target-resize')
    body.scrollTop = 45
    await click('sp-target-resize')
    expect(body.scrollTop).toBe(45)
    expect(q('sp-yida-target-editor')).toBe(editor)
    expect(q('sp-target-name').value).toBe('合成映射草稿')
    expect(fetchSpy).toHaveBeenCalledTimes(calls)

    await click('sp-target-resize')
    expect(close.disabled).toBe(false)
    toggle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
    await flush()
    expect(panel.parentElement!.style.display).toBe('none')
    expect(document.activeElement).toBe(q('sp-push-open'))
    expect(expanded()).toBe(false)
  })
  describe('stock-preparation push menu', () => {
    async function menu(settings = [setting(1), setting(2), setting(3)]) {
      fetchSpy.mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok(settingsList(settings)))
      await click('sp-push-open')
    }
    it('withholds a saved key mismatch from preview and approval', async () => {
      await mount()
      await menu([setting(1, { enabled: false, closedReason: 'KEY_MISMATCH' })])
      expect(find('sp-push-pick-1')).toBeNull()
      expect(find('sp-push-preview')).toBeNull()
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-push-settings')
      expect(q('sp-target-pick-1').disabled).toBe(true)
      expect(q('sp-target-toggle-1').disabled).toBe(true)
      expect(q('sp-target-preview').disabled).toBe(true)
      expect(sent('/target-settings/draft')).toEqual([])
      expect(sent('/approvals')).toEqual([])
      expect(sent('/submissions')).toEqual([])
    })
    it('offers only enabled mappings for this sheet and previews exactly the checked targets on explicit action', async () => {
      availableRows.value = visibleRows
      selectedIds.value = ['offpage', 'record1']
      await mount()
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(root.querySelectorAll('button')).toHaveLength(1)
      expect(root.textContent).not.toContain('推送与配置')
      expect(find('sp-target-open')).toBeNull()
      await menu([setting(1), setting(2, { enabled: false }), setting(3)])
      expect(q('sp-push-open').getAttribute('aria-expanded')).toBe('true')
      expect(q('sp-push-menu').textContent).toContain('目标1')
      expect(find('sp-push-pick-2')).toBeNull()
      expect(q('sp-push-preview').disabled).toBe(true)
      await click('sp-push-pick-3')
      await click('sp-push-pick-1')
      expect(q('sp-push-preview').textContent).toContain('预览 1 条记录 · 2 个目标')
      expect(sent('/target-settings/draft')).toEqual([])
      for (const slot of [1, 3]) {
        fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(slot) })).mockResolvedValueOnce(ok(preview(slot)))
      }
      await click('sp-push-preview')
      expect(find('sp-push-menu')).toBeNull()
      expect(sent('/target-settings/draft')).toEqual([1, 3].map(slot => ({
        sheetId: 'sheet1', recordId: 'record1', version: 1, targetRef: id(slot),
      })))
      expect(q('sp-batch-counts').textContent).toContain('可授权 2')
      expect(q('sp-target-send-approved').disabled).toBe(true)
      expect(sent('/approvals')).toEqual([])
      expect(sent('/submissions')).toEqual([])
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-target-settings')
      expect(q('sp-target-pick-3').checked).toBe(true)
      expect(q('sp-target-pick-2').disabled).toBe(true)
      expect(q('sp-batch-counts').textContent).toContain('可授权 2')
      await click('sp-target-close')
      expect(document.activeElement).toBe(q('sp-push-open'))
    })
    it('lets a read-only owner choose rows after choosing a target without auto-preview or altering the grid', async () => {
      selectedIds.value = []
      availableRows.value = visibleRows
      await mount()
      await menu([setting(2)])
      expect(find('sp-push-pick-1')).toBeNull()
      await click('sp-push-pick-2')
      expect(q('sp-push-preview').textContent).toContain('选择记录')
      await click('sp-push-preview')
      expect(q('sp-source-toggle').closest('details')?.open).toBe(true)
      await click('sp-source-row-record2')
      expect(q('sp-target-preview').disabled).toBe(false)
      expect(sent('/target-settings/draft')).toEqual([])
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(2) })).mockResolvedValueOnce(ok(preview(2)))
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toEqual([{ sheetId: 'sheet1', recordId: 'record2', version: 1, targetRef: id(2) }])
      expect(selectedIds.value).toEqual([])
      expect(sent('/approvals')).toEqual([])
      expect(sent('/submissions')).toEqual([])
    })
    it('clears old choices on a source change or dismissal and rechecks the settings on next open', async () => {
      availableRows.value = visibleRows
      await mount()
      await menu()
      await click('sp-push-pick-1')
      availableRows.value = [...visibleRows]
      await flush()
      expect(q('sp-push-preview').disabled).toBe(true)
      await click('sp-push-pick-1')
      q('sp-push-menu').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
      await flush()
      expect(find('sp-push-menu')).toBeNull()
      expect(document.activeElement).toBe(q('sp-push-open'))
      await menu([setting(1), setting(3, { enabled: false })])
      expect(find('sp-push-pick-3')).toBeNull()
      expect(q('sp-push-pick-1').checked).toBe(false)
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-push-settings')
      expect(q('sp-target-dialog').textContent).toContain('宜搭推送与配置')
      expect(q('sp-target-pick-3').disabled).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(6)
    })
    it('checks the switch each time settings open, even when the sheet menu has already loaded the list', async () => {
      await mount({ credentialRotationEnabled: true })
      for (const enabled of [false, true]) {
        await menu()
        fetchSpy.mockResolvedValueOnce(ok(enabled ? { ...initialized, credentialRotationEnabled: true } : initialized))
        await click('sp-push-settings')
        expect(fetchSpy.mock.calls.at(-1)![0]).toMatch(/\/initialization$/)
        expect(!!find('sp-target-rotate-1')).toBe(enabled)
        expect(q('sp-target-reconciliation-2').querySelector('code')?.textContent).toBe(id(2))
        await click('sp-target-close')
      }
      expect(sent('/initialization/connection-test')).toEqual([])
    })
    it('keeps the history and settings accessible with sending off, including when no targets are enabled', async () => {
      await mount({ sendEnabled: false })
      await menu([setting(2)])
      expect(q('sp-push-pick-2').disabled).toBe(true)
      expect(find('sp-push-preview')).toBeNull()
      await click('sp-push-history')
      expect(q('sp-target-dialog').getAttribute('aria-label')).toBe('推送记录')
      expect(find('sp-target-preview')).toBeNull()
      await click('sp-target-close')
      await menu([])
      expect(q('sp-push-menu').textContent).toContain('尚未启用')
      fetchSpy.mockResolvedValueOnce(ok({ ...initialized, sendEnabled: false }))
      await click('sp-push-settings')
      expect(q('sp-target-add').disabled).toBe(false)
      expect(sent('/target-settings/draft')).toEqual([])
    })
    it('drops the live send list on entry to history while preserving revocation in settings', async () => {
      await open([1])
      await prepare([1]); await approve(1)
      expect(q('sp-target-send-approved').disabled).toBe(false)
      await click('sp-target-history')
      expect(q('sp-target-dialog').getAttribute('aria-label')).toBe('推送记录')
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-target-settings')
      expect(q('sp-target-send-approved').disabled).toBe(true)
      expect(find('sp-send')).toBeNull()
      expect(q('sp-revoke', row(1))).toBeTruthy()
      expect(sent('/submissions')).toEqual([])
    })
    it('opens durable records from the menu for the visible page even without send, then unloads the list', async () => {
      availableRows.value = visibleRows
      selectedIds.value = ['record1', 'offpage']
      await mount({ sendEnabled: false })
      await menu([setting(1)])
      const scope = { sheetId: 'sheet1', targetRef: id(1), version: 1 }
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, items: visibleRows.map(row => ({
        recordId: row.id, sourceKind: 'plm', status: 'unsubmitted', ledgerId: null, updatedAt: null, settingVersion: 1,
        comparison: 'none', changes: [], reviewToken: null, reviewedAt: null,
      })) }))
      await click('sp-push-history')
      expect(sent('/target-settings/history')).toEqual([{ ...scope, recordIds: ['record1', 'record2'] }])
      expect(q('sp-push-history-panel').textContent).toContain('物料乙')
      expect(q('sp-push-history-panel').textContent).toContain('未推送')
      expect(sent('/target-settings/draft')).toEqual([])
      await click('sp-target-close')
      expect(find('sp-push-history-panel')).toBeNull()
      expect(sent('/submissions')).toEqual([])
    })
    it('retries a failed delivery from the records only while sending is on, and holds the dialog until it settles', async () => {
      availableRows.value = [visibleRows[0]]
      const scope = { sheetId: 'sheet1', targetRef: id(1), version: 1 }, grantId = id(51), ledgerId = id(41)
      const failed = { recordId: 'record1', sourceKind: 'plm', status: 'prepared', ledgerId, updatedAt: '2026-12-24T08:00:00.000Z',
        settingVersion: 1, comparison: 'none', changes: [], reviewToken: null, reviewedAt: null, grantId }
      const expiresAt = Date.now() + 600000
      const observed = { retryAvailable: true, delivery: { id: ledgerId, status: 'prepared', durable: true },
        approval: { grantId, operationId: id(52), rowKey: id(53), targetRef: id(1), approvedAt: expiresAt - 900000, expiresAt,
          maxAttempts: 1, remainingAttempts: 0, status: 'admitted', revoked: false, admissionId: id(54), ledgerId,
          canSend: false, externalWriteAttempted: false } }
      await mount({ sendEnabled: false })
      await menu([setting(1)])
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, items: [failed] }))
      await click('sp-push-history')
      expect(q('sp-push-history-panel').textContent).toContain('发送开关未开启，不能重试')
      expect(find('sp-history-retry-check')).toBeNull()
      app.unmount()
      await mount()
      await menu([setting(1)])
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, items: [failed] }))
      await click('sp-push-history')
      fetchSpy.mockResolvedValueOnce(ok(observed))
      await click('sp-history-retry-check')
      await click('sp-history-retry-confirm')
      let lose!: (reason: Error) => void
      fetchSpy.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
        .mockRejectedValueOnce(new TypeError('offline'))
      await click('sp-history-retry')
      expect(q('sp-target-close').disabled).toBe(true)
      lose(new TypeError('offline'))
      await flush()
      expect(q('sp-target-close').disabled).toBe(false)
      expect(sent('/submissions/retry')).toHaveLength(1)
    })
    it('hides retained labels and payloads after denied history, without losing revocation or retrying the read', async () => {
      availableRows.value = visibleRows
      await open([1]); await prepare([1]); await approve(1)
      expect(row(1).textContent).toContain('物料甲')
      expect(row(1).textContent).toContain('示例-1-1')
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SHEET_SOURCE_DENIED' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }))
      await click('sp-target-history')
      expect(q('sp-target-dialog').textContent).not.toContain('物料甲')
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-target-settings')
      expect(q('sp-target-dialog').textContent).not.toContain('物料甲')
      expect(q('sp-target-dialog').textContent).not.toContain('示例-1-1')
      expect(q('sp-revoke', row(1))).toBeTruthy()
      expect(sent('/target-settings/history')).toHaveLength(1)
      expect(sent('/submissions')).toEqual([])
    })
    it('does not offer loaded targets if a later list cannot be verified', async () => {
      await mount()
      await menu()
      await click('sp-push-pick-1')
      await click('sp-push-open')
      fetchSpy.mockResolvedValueOnce(ok(list([1]))).mockResolvedValueOnce(ok(settingsList([setting(2)])))
      await click('sp-push-open')
      expect(q('sp-push-menu').textContent).toContain('无法读取')
      expect(find('sp-push-pick-1')).toBeNull()
      expect(find('sp-push-preview')).toBeNull()
      expect(sent('/target-settings/draft')).toEqual([])
    })
  })
  it('permits settings without opening send, and hides editing without saved connections', async () => {
    availableRows.value = visibleRows
    await open([1], [1], { sendEnabled: false, savedConnectionsEnabled: false })
    expect(find('sp-source-toggle')).toBeNull()
    expect(find('sp-target-add')).toBeNull()
    expect(find('sp-target-edit-1')).toBeNull()
    expect(find('sp-target-preview')).toBeNull()
    expect(q('sp-target-pick-1').disabled).toBe(true)
  })
  it('lets an owner without grid selection select only visible rows without changing the grid or making requests', async () => {
    selectedIds.value = []
    availableRows.value = [...visibleRows, visibleRows[0]]
    await open([1], [1], { savedConnectionsEnabled: false })
    expect(q('sp-source-toggle').closest('details')?.open).toBe(true)
    expect(document.querySelectorAll('[data-testid^="sp-source-row-"]')).toHaveLength(2)
    const requests = fetchSpy.mock.calls.length
    await click('sp-target-pick-1')
    expect(q('sp-target-preview').disabled).toBe(true)
    await click('sp-source-row-record1')
    expect(q('sp-source-all').indeterminate).toBe(true)
    expect(q('sp-target-preview').textContent).toContain('1 条记录')
    await click('sp-source-all')
    expect(q('sp-target-preview').textContent).toContain('2 条记录')
    await click('sp-source-all')
    expect(q('sp-target-preview').disabled).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(requests)
    expect(selectedIds.value).toEqual([])
  })
  it('intersects grid defaults with the current page, discarding panel overrides when reopened', async () => {
    selectedIds.value = ['record2', 'offpage', 'record2']
    availableRows.value = visibleRows
    await open([1])
    expect(q('sp-source-row-record2').checked).toBe(true)
    expect(q('sp-target-dialog').textContent).not.toContain('offpage')
    await click('sp-source-row-record2')
    await click('sp-source-row-record1')
    await prepare([1])
    expect(sent('/target-settings/draft').map(i => i.recordId)).toEqual(['record1'])
    expect(row(1).textContent).toContain('物料甲')
    await click('sp-batch-all'); await click('sp-batch-review')
    expect(find('sp-batch-final')).toBeTruthy()
    await click('sp-source-row-record2')
    expect(find('sp-batch-final')).toBeNull()
    expect(find('sp-batch-counts')).toBeNull()
    await click('sp-target-close')
    fetchSpy.mockResolvedValueOnce(ok(list([1]))).mockResolvedValueOnce(ok(settingsList([setting(1)])))
    await click('sp-push-open')
    fetchSpy.mockResolvedValueOnce(ok(initialized))
    await click('sp-push-settings')
    expect(q('sp-source-row-record1').checked).toBe(false)
    expect(q('sp-source-row-record2').checked).toBe(true)
    expect(selectedIds.value).toEqual(['record2', 'offpage', 'record2'])
    expect(sent('/approvals')).toEqual([])
  })
  it('drops the send list and old labels on a source refresh even when ids match', async () => {
    availableRows.value = visibleRows
    await open([1]); await prepare([1]); await approve(1)
    expect(q('sp-target-send-approved').disabled).toBe(false)
    availableRows.value = [{ id: 'record1', label: 'record1' }]
    await flush()
    expect(q('sp-target-send-approved').disabled).toBe(true)
    expect(find('sp-observe')).toBeNull()
    expect(q('sp-target-dialog').textContent).not.toContain('物料甲')
    expect(q('sp-target-preview').disabled).toBe(true)
    expect(q('sp-source-row-record1').checked).toBe(false)
    expect(sent('/submissions')).toEqual([])
  })
  it('cancels a pending preview when rows disappear without trapping the owner in the panel', async () => {
    availableRows.value = visibleRows
    await open([1]); await click('sp-target-pick-1')
    let finish!: (value: Response) => void
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    await click('sp-target-preview')
    expect(q('sp-source-row-record1').disabled).toBe(true)
    availableRows.value = []
    await flush()
    finish(ok({ matched: true, draft: draft(1) }))
    await flush()
    expect(find('sp-source-row-record1')).toBeNull()
    expect(q('sp-target-preview').disabled).toBe(true)
    expect(q('sp-target-close').disabled).toBe(false)
    expect(find('sp-batch-counts')).toBeNull()
    expect(q('sp-target-dialog').textContent).toContain('本次清单已清除')
    expect(sent('/previews')).toEqual([])
  })
  it('withholds row labels on a denied preview and hides the picker on a denied reload', async () => {
    availableRows.value = visibleRows
    await open([1]); await click('sp-target-pick-1')
    const denied = () => new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SHEET_SOURCE_DENIED' } }),
      { status: 403, headers: { 'Content-Type': 'application/json' } })
    fetchSpy.mockResolvedValueOnce(denied())
    await click('sp-target-preview')
    expect(q('sp-target-dialog').textContent).not.toContain('物料甲')
    expect(q('sp-target-dialog').textContent).toContain('物料乙')
    // A local grouping change is not proof that access to a denied title has returned.
    const requests = fetchSpy.mock.calls.length
    availableRows.value = [visibleRows[0]]
    await flush()
    expect(q('sp-source-row-record1').closest('label')?.textContent).not.toContain('物料甲')
    availableRows.value = visibleRows
    await flush()
    expect(q('sp-target-dialog').textContent).not.toContain('物料甲')
    expect(q('sp-target-dialog').textContent).toContain('物料乙')
    expect(fetchSpy).toHaveBeenCalledTimes(requests)
    fetchSpy.mockResolvedValueOnce(ok(initialized)).mockResolvedValueOnce(denied())
    await click('sp-target-reload')
    expect(find('sp-source-toggle')).toBeNull()
    expect(q('sp-target-dialog').textContent).not.toContain('物料乙')
  })
  it('maps the product form without a second set of selectors and preserves the complete saved business key', async () => {
    await open([1], [])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-1')
    await readForm(1)
    expect(q('sp-yida-target-editor').textContent).toContain('当前备料表字段')
    expect(find('sp-target-meaning-component0')).toBeNull()
    const calls = fetchSpy.mock.calls.length
    await click('sp-target-preview-example')
    expect(q('sp-target-example-panel').textContent).toContain('传动轴')
    await click('sp-target-confirm')
    expect(q('sp-target-save').disabled).toBe(false)
    await type('sp-target-column-component6', '')
    expect(find('sp-target-example-panel')).toBeNull()
    expect(q('sp-target-confirm').checked).toBe(false)
    expect(q('sp-target-save').disabled).toBe(true)
    await click('sp-target-auto-match')
    expect(q('sp-target-column-component6').value).toBe('column6')
    expect(fetchSpy).toHaveBeenCalledTimes(calls)
    await click('sp-target-confirm')
    fetchSpy.mockResolvedValueOnce(ok(setting(1)))
    await click('sp-target-save')
    expect(sent('/target-settings/save')[0]).toMatchObject({
      columns: setting(1).columns, config: setting(1).config, targetRef: id(1), expectedVersion: 0,
    })
    expect(sent('/target-settings/draft')).toEqual([])
    expect(sent('/approvals')).toEqual([])
    expect(sent('/submissions')).toEqual([])
  })

  it('offers the columns that the server lists, no matter what the page knows about them', async () => {
    await mount()
    fetchSpy.mockResolvedValueOnce(ok(list([1, 2]))).mockResolvedValueOnce(ok(settingsList([setting(2)], ['column0', 'column1', 'unknown'])))
    await click('sp-push-open')
    fetchSpy.mockResolvedValueOnce(ok(initialized))
    await click('sp-push-settings')
    const mapping = q('sp-target-mapping-2').textContent
    expect(mapping).toContain(fields[1].name + ' → component1')
    expect(mapping).toContain('列不可用 → component2')
    expect(mapping).not.toContain(fields[2].name)
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-2')
    await readForm(2)
    expect([...q('sp-target-column-component1').querySelectorAll('option')].map(option => option.getAttribute('value')).filter(Boolean))
      .toEqual(['column0', 'column1'])
  })

  it.each([1, 2])('shows the refusal of an option rule on an identity field beside that field, on the product form only (target %i)', async slot => {
    const reason = '身份字段必须原样发送，不能改成其他选项，也不能用多选。', identity = slot === 1
    await open([1, 2], [])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-' + slot)
    const form = catalog(slot).fields
    form[0].componentName = 'SelectField'
    await readForm(slot, form)
    expect(q('sp-choice-mode-component0').value).toBe(identity ? 'original' : 'raw')
    await type('sp-choice-mode-component0', 'raw')
    expect(q('sp-choice-component0').textContent?.includes('项目号用于查找宜搭已有记录')).toBe(identity)
    expect(q('sp-target-preview-example').disabled).toBe(identity)
    await type('sp-choice-mode-component0', 'map')
    await type('sp-choice-options-component0', 'SYN-P1\nSYN-P2')
    await type('sp-choice-from-component0-0', 'SYN-P1')
    await type('sp-choice-value-component0-0', 'SYN-P2')
    await type('sp-choice-sample-component0', 'SYN-P1')
    const box = q('sp-choice-component0'), result = q('sp-choice-result-component0')
    expect(box.textContent?.includes(reason)).toBe(identity)
    expect(result.textContent).toBe(identity ? '请先补全选项配置，再试算。' : '匹配结果：SYN-P2')
    expect(box.parentElement!.textContent?.includes('待核对选项')).toBe(identity)
    // Sent as it is, the value is accepted on both.
    await type('sp-choice-value-component0-0', 'SYN-P1')
    expect(box.textContent).not.toContain(reason)
    expect(result.textContent).toBe('匹配结果：SYN-P1')
  })

  it('requires a manual meaning for conflicting primary fields and never overwrites the chosen column', async () => {
    await open([1])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-1')
    await readForm(1)
    await type('sp-target-column-component1', '')
    await type('sp-target-column-component2', 'column1')
    expect(q('sp-target-meaning-component2').value).toBe('')
    await click('sp-target-auto-match')
    expect(q('sp-target-column-component2').value).toBe('column1')
    expect(q('sp-target-meaning-component2').value).toBe('')
    expect(q('sp-target-preview-example').disabled).toBe(true)
    expect(q('sp-target-save').disabled).toBe(true)
    expect(sent('/target-settings/save')).toEqual([])
  })

  it.each([false, true])('registers B just once after explicit review, including a save retry (stale read %s)', async stale => {
    await open([1], [1])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-add')
    await type('sp-target-name', '目标2'); await type('sp-target-view', 'view1')
    await type('sp-yida-reuse-select', connection.connectionId); await type('sp-yida-reuse-form', 'FORM-2')
    await readForm(2)
    expect(sent('/initialization/connection-test')[0]).toMatchObject({ commandId, mode: 'saved', form: { formUuid: 'FORM-2' } })
    expect(q('sp-target-column-component0').value).toBe('column0')
    await type('sp-target-review', 'R1')
    await click('sp-target-confirm')
    expect(q('sp-target-save').disabled).toBe(true)
    await click('sp-target-register-confirm')
    expect(q('sp-target-save').disabled).toBe(false)
    fetchSpy.mockImplementationOnce(async (_url, req) => ok(list([1, 2], {
      commandId: JSON.parse(req.body).commandId, slot: 2, targetRef: id(2), draft: draft(2),
    }), 201))
    if (stale) fetchSpy.mockResolvedValueOnce(refusal('YIDA_INITIALIZATION_FORM_READ_REQUIRED', 409))
      .mockResolvedValueOnce(formReply(catalog(2).fields))
    fetchSpy.mockResolvedValueOnce(ok(setting(2, { viewId: 'view1' })))
    await click('sp-target-save')
    expect(sent('/targets')).toHaveLength(1)
    const [registered] = sent('/targets')
    expect(registered.commandId).not.toBe(commandId)
    expect(JSON.parse(registered.draft.rowsText)[0].idempotencyKey).toBe(registered.commandId)
    const saved = sent('/target-settings/save')
    expect(saved).toHaveLength(stale ? 2 : 1)
    expect(saved[0]).toMatchObject({
      targetRef: id(2), expectedVersion: 0, viewId: 'view1', confirmRequired: true,
      columns: setting(2).columns, config: setting(2).config,
    })
    if (stale) expect(saved[1]).toEqual({ ...saved[0], reread: 'retry' })
    expect(q('sp-target-mapping-1').textContent).toContain('数量')
    expect(q('sp-target-mapping-2').textContent).toContain('待办记录')
    expect(sent('/submissions')).toEqual([])
  })
  it.each([
    ['YIDA_INITIALIZATION_APP_MISMATCH', 409, '另一个宜搭应用'],
    ['YIDA_INITIALIZATION_CONNECTION_REVOKED', 409, '换一个可用的连接'],
    ['YIDA_INITIALIZATION_ENCRYPTION_NOT_READY', 503, '凭据加密配置未就绪'],
  ] as const)('shows the concrete registration refusal %s before falling back to an unknown-result message', async (code, status, text) => {
    await open([1], [1])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-add')
    await type('sp-target-name', '目标2')
    await type('sp-yida-reuse-select', connection.connectionId)
    await type('sp-yida-reuse-form', 'FORM-2')
    await readForm(2)
    await type('sp-target-review', 'R1')
    await click('sp-target-confirm')
    await click('sp-target-register-confirm')
    fetchSpy.mockResolvedValueOnce(refusal(code, status))
    await click('sp-target-save')
    const message = q('sp-target-error').textContent ?? ''
    expect(message).toContain(text)
    expect(message).not.toContain('未确认登记结果')
    expect(q('sp-target-name').value).toBe('目标2')
    expect(q('sp-target-review').value).toBe('R1')
    expect(q('sp-target-confirm').checked).toBe(true)
    expect(q('sp-target-register-confirm').checked).toBe(true)
    expect(sent('/target-settings/save')).toHaveLength(0)
  })
  describe('a refused save', () => {
    async function refuse(code: string, status: number, reason?: string, slot = 2) {
      await open([1, 2], [1, 2])
      fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
      await click('sp-target-edit-' + slot)
      await readForm(slot)
      await click('sp-target-confirm')
      fetchSpy.mockResolvedValueOnce(refusal(code, status, reason))
      await click('sp-target-save')
      expect(q('sp-target-confirm').checked).toBe(true)
      expect(q('sp-target-column-component0').value).toBe('column0')
      expect(sent('/initialization/connection-test')).toHaveLength(1)
      expect(sent('/target-settings/save')).toHaveLength(1)
    }
    it.each([
      ['YIDA_INITIALIZATION_CONFLICT', 409, '登记此目标时不一致'],
      ['YIDA_INITIALIZATION_CONNECTION_REVOKED', 409, '换一个可用的连接'],
      ['YIDA_INITIALIZATION_APP_MISMATCH', 409, '另一个宜搭应用'],
      ['YIDA_INITIALIZATION_INPUT', 400, '不符合要求'],
      ['YIDA_INITIALIZATION_UNAVAILABLE', 503, '未确认配置保存结果'],
    ])('%s: says what to do beside the save button and moves focus there', async (code, status, text) => {
      await refuse(code, status)
      const note = q('sp-target-error')
      expect(note.textContent).toContain(text)
      expect(document.activeElement).toBe(note)
      expect(note.nextElementSibling?.contains(q('sp-target-save'))).toBe(true)
      expect(note.nextElementSibling?.textContent).not.toContain('重新勾选确认')
      expect(q('sp-target-save').disabled).toBe(false)
    })
    it.each([
      ['YIDA_SETTING_CHANGED', 2, '已被别处修改'],
      ['YIDA_SETTING_EXISTS', 2, '本表已有这张宜搭表单的推送配置'],
      ['YIDA_SETTING_TARGET_MISMATCH', 2, '核对应用和表单。'],
      // The product form also seals which fields identify a record.
      ['YIDA_SETTING_TARGET_MISMATCH', 1, '项目号、图号等关键字段的对应'],
      ['SOMETHING_ELSE', 2, '也可能是配置已在别处改过'],
    ])('a conflict named %s on form %i says that cause only', async (reason, slot, text) => {
      await refuse('YIDA_INITIALIZATION_CONFLICT', 409, reason, slot)
      const note = q('sp-target-error').textContent
      expect(note).toContain(text)
      if (reason !== 'SOMETHING_ELSE') expect(note).not.toContain('也可能是')
      expect(sent('/submissions')).toEqual([])
    })
    it('ignores a cause that comes with another refusal', async () => {
      await refuse('YIDA_INITIALIZATION_INPUT', 400, 'YIDA_SETTING_EXISTS')
      expect(q('sp-target-error').textContent).toContain('不符合要求')
    })
    it('retains the editor on a permission refusal but still discards it on a session change', async () => {
      await refuse('YIDA_INITIALIZATION_DENIED', 403)
      expect(q('sp-target-error').textContent).toContain('权限')
      window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
      await flush()
      expect(find('sp-target-dialog')).toBeNull()
      expect(find('sp-yida-target-editor')).toBeNull()
    })
    it('preserves the typed name, range, column, option list and confirmation on a version conflict', async () => {
      await open([1, 2])
      fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
      await click('sp-target-edit-2')
      await readForm(2, catalog(2).fields.map((field, i) => i ? field : { ...field, componentName: 'SelectField' }))
      await type('sp-target-name', '更新后的名称')
      await type('sp-target-view', 'view1')
      await type('sp-target-column-component0', 'column5')
      await type('sp-choice-options-component0', '甲\n乙')
      await click('sp-target-confirm')
      fetchSpy.mockResolvedValueOnce(refusal('YIDA_INITIALIZATION_CONFLICT', 409, 'YIDA_SETTING_CHANGED'))
      await click('sp-target-save')
      expect(q('sp-target-error').textContent).toContain('已被别处修改')
      expect(q('sp-target-name').value).toBe('更新后的名称')
      expect(q('sp-target-view').value).toBe('view1')
      expect(q('sp-target-column-component0').value).toBe('column5')
      expect(q('sp-choice-options-component0').value).toBe('甲\n乙')
      expect(q('sp-target-confirm').checked).toBe(true)
      expect(sent('/target-settings/save')).toHaveLength(1)
      expect(sent('/initialization/connection-test')).toHaveLength(1)
    })
  })
  it('keeps typed options and columns when the same form is read again, and names what no longer fits', async () => {
    await open([1, 2], [1, 2])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-2')
    const read = async (list: readonly unknown[]) => {
      fetchSpy.mockResolvedValueOnce(ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
        externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: list } }))
      await click('sp-yida-reuse-read')
    }
    const form = catalog(2).fields.map((field, i) => i === 0 ? { ...field, componentName: 'SelectField' } : field)
    await read(form)
    expect(find('sp-target-reread')).toBeNull()
    await type('sp-choice-options-component0', '甲\n乙')
    await type('sp-target-column-component4', '')
    await click('sp-target-confirm')
    // A failed read must not lose the draft either.
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    await click('sp-yida-reuse-read')
    expect(q('sp-target-draft-kept').textContent).toContain('重新读取同一张表单后')
    expect(find('sp-target-save')).toBeNull()
    await read(form)
    expect(q('sp-choice-options-component0').value).toBe('甲\n乙')
    expect(q('sp-target-column-component0').value).toBe('column0')
    expect(find('sp-target-column-component4')).toBeNull()
    expect(q('sp-target-reread').textContent).toContain('都已保留')
    expect(q('sp-yida-target-editor').textContent).not.toContain('已加载上次保存')
    expect(q('sp-target-confirm').checked).toBe(false)
    await read(form.filter((_, i) => i !== 1))
    expect(q('sp-target-reread').textContent).toContain('「图号」已不在表单中或改了类型')
    expect(q('sp-choice-options-component0').value).toBe('甲\n乙')
    expect(sent('/target-settings/save')).toEqual([])
  })
  it('fills a choice field from the form, saves that list, and only points out a later difference', async () => {
    await open([1, 2], [1, 2])
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-2')
    const form = (options: string[]) => catalog(2).fields.map((field, i) => i === 0 ? { ...field, componentName: 'SelectField', options } : field)
    await readForm(2, form(['甲', '乙']))
    expect(q('sp-choice-options-component0').value).toBe('甲\n乙')
    expect(q('sp-choice-form-component0').textContent).toContain('选项已从宜搭表单读取')
    await readForm(2, form(['甲', '丙']))
    expect(q('sp-choice-options-component0').value).toBe('甲\n乙')
    expect(q('sp-choice-form-component0').textContent).toContain('表单里有、上面没有：丙')
    await click('sp-target-confirm')
    await click('sp-choice-use-form-component0')
    expect(q('sp-choice-options-component0').value).toBe('甲\n丙')
    // Another list needs the administrator's check again.
    expect(q('sp-target-confirm').checked).toBe(false)
    await click('sp-target-confirm')
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    await click('sp-target-save')
    const [saved] = sent('/target-settings/save')
    expect(saved.config.fieldCatalog[0]).toEqual({ id: 'component0', control: 'select', required: false, options: ['甲', '丙'] })
    expect(JSON.stringify(saved)).not.toContain('formOptions')
  })
  it('locks required fields returned by the catalog and refuses to save without their source column', async () => {
    await open()
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-2')
    fetchSpy.mockResolvedValueOnce(ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true,
      tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok',
        fields: catalog(2).fields.map((field, i) => i === 0 ? { ...field, required: true } : field) } }))
    await click('sp-yida-reuse-read')
    expect(q('sp-target-required-component0').checked).toBe(true)
    expect(q('sp-target-required-component0').disabled).toBe(true)
    expect(q('sp-target-required-component1').disabled).toBe(false)
    await type('sp-target-column-component0', '')
    await click('sp-target-confirm')
    expect(q('sp-target-save').disabled).toBe(true)
    expect(sent('/target-settings/save')).toEqual([])
  })
  it('reopens B using its own connection and mappings, then disables only B while A and C remain available', async () => {
    await open()
    fetchSpy.mockResolvedValueOnce(ok({ connections: [connection] }))
    await click('sp-target-edit-2')
    expect(q('sp-yida-reuse-form').value).toBe('FORM-2')
    await readForm(2)
    await type('sp-target-column-component4', '')
    await type('sp-target-name', '新版')
    await click('sp-target-confirm')
    const current = setting(2, { version: 2, name: '新版' })
    fetchSpy.mockResolvedValueOnce(ok({ ...current, columns: current.columns.slice(0, 4), config: { ...current.config, fieldMap: current.config.fieldMap.slice(0, 4) } }))
    await click('sp-target-save')
    expect(sent('/targets')).toEqual([])
    const [saved] = sent('/target-settings/save')
    expect(saved.expectedVersion).toBe(1)
    expect(saved.config.fieldMap).toHaveLength(4)
    expect(saved.config.fieldCatalog).toHaveLength(5)
    fetchSpy.mockResolvedValueOnce(ok({ ...current, version: 3, enabled: false }))
    await click('sp-target-toggle-2')
    expect(sent('/target-settings/state')).toEqual([{ sheetId: 'sheet1', targetRef: id(2), expectedVersion: 2, enabled: false }])
    expect(q('sp-target-pick-2').disabled).toBe(true)
    expect(q('sp-target-pick-1').disabled).toBe(false)
    expect(q('sp-target-pick-3').disabled).toBe(false)
  })
  it('filters the checked records separately and only requests B, with no implicit approvals', async () => {
    selectedIds.value = ['record1', 'record2']
    await open()
    await click('sp-target-pick-2')
    fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(2) })).mockResolvedValueOnce(ok(preview(2)))
      .mockResolvedValueOnce(ok({ matched: false, draft: null }))
    await click('sp-target-preview')
    expect(sent('/target-settings/draft')).toEqual(['record1', 'record2'].map(recordId => ({ sheetId: 'sheet1', targetRef: id(2), version: 1, recordId })))
    expect(row(2).textContent).toContain('示例-2-4')
    expect(row(2, 'record2').textContent).toContain('已跳过')
    expect(sent('/approvals')).toEqual([])
    expect(sent('/submissions')).toEqual([])
  })
  it('sends A and B independently, then retries just the proven failure of B once', async () => {
    await open(); await prepare([1, 2]); await approve(1); await approve(2)
    expect(sent('/approvals').map(body => body.targetRef)).toEqual([id(1), id(2)])
    fetchSpy.mockResolvedValueOnce(ok(submitted(1, 'acknowledged'))).mockResolvedValueOnce(ok(submitted(2, 'prepared', true)))
    await click('sp-target-send-approved')
    expect(sent('/submissions').map(body => body.grantId)).toEqual([id(41), id(42)])
    expect(row(1).textContent).toContain('业务结果待核实')
    expect(row(2).textContent).toContain('明确失败')
    expect(q('sp-retry', row(2)).disabled).toBe(true)
    await click('sp-retry-check', row(2))
    fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'acknowledged')))
    await click('sp-retry', row(2))
    const [retry] = sent('/submissions/retry')
    expect(retry).toMatchObject({ grantId: id(42), acknowledgeOnce: true })
    expect(retry.submissionId).not.toBe(sent('/submissions')[1].submissionId)
    expect(find('sp-retry')).toBeNull()
    await click('sp-target-preview')
    expect(sent('/target-settings/draft')).toHaveLength(2)
    expect(sent('/submissions')).toHaveLength(2)
  })
  it.each(['prepared', 'outcome_unknown', 'dispatching', 'timeout'])('prevents a second send after %s and only reads history', async status => {
    await open(); await prepare([2]); await approve(2)
    if (status === 'timeout') fetchSpy.mockRejectedValueOnce(new Error('no-echo'))
    else fetchSpy.mockResolvedValueOnce(ok(submitted(2, status)))
    await click('sp-send', row(2))
    expect(find('sp-send')).toBeNull()
    expect(find('sp-retry')).toBeNull()
    expect(row(2).textContent).not.toContain('no-echo')
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'outcome_unknown')))
    await click('sp-observe', row(2))
    expect(row(2).textContent).toContain('禁止重发')
    await click('sp-target-preview')
    expect(sent('/submissions')).toHaveLength(1)
    expect(sent('/submissions/retry')).toEqual([])
  })
  it.each(['denied', 'revoked', 'expired', 'stale'])('allows a new draft after an unsubmitted authorization is %s', async reason => {
    await open(); await prepare([2])
    if (reason === 'denied' || reason === 'stale') {
      await click('sp-approve-check', row(2))
      const code = reason === 'stale' ? 'YIDA_SEND_APPROVAL_PREVIEW_STALE' : 'YIDA_SEND_APPROVAL_CONFLICT'
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code } }),
        { status: 409, headers: { 'content-type': 'application/json' } }))
      await click('sp-approve', row(2))
      if (reason === 'stale') {
        expect(row(2).textContent).toContain('请重新预览后再批准')
        expect(find('sp-send')).toBeNull()
      }
    } else if (reason === 'expired') {
      await click('sp-approve-check', row(2))
      fetchSpy.mockResolvedValueOnce(ok({ ...approval(2), approvedAt: 1000, expiresAt: 2000, reused: false }, 201))
      await click('sp-approve', row(2))
    } else {
      await approve(2)
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toHaveLength(1)
      fetchSpy.mockResolvedValueOnce(ok({ ...approval(2), status: 'revoked', revoked: true, remainingAttempts: 0, reused: false }))
      await click('sp-revoke', row(2))
    }
    fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(2) })).mockResolvedValueOnce(ok(preview(2)))
    await click('sp-target-preview')
    expect(sent('/target-settings/draft')).toHaveLength(2)
    expect(q('sp-approve-check', row(2)).checked).toBe(false)
    expect(sent('/submissions')).toHaveLength(0)
  })
  it('requires revocation before replacing an active grant after a settings change', async () => {
    await open(); await prepare([2]); await approve(2)
    fetchSpy.mockResolvedValueOnce(ok(initialized)).mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok(settingsList([setting(2, { version: 2 })])))
    await click('sp-target-reload')
    expect(find('sp-send')).toBeNull()
    expect(q('sp-revoke', row(2))).toBeTruthy()
    fetchSpy.mockResolvedValueOnce(ok({ ...approval(2), status: 'revoked', revoked: true, remainingAttempts: 0, reused: false }))
    await click('sp-revoke', row(2))
    fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(2) })).mockResolvedValueOnce(ok(preview(2)))
    await click('sp-target-preview')
    expect(sent('/target-settings/draft').at(-1)).toMatchObject({ version: 2 })
  })
  it.each(['submit', 'retry'])('treats a different approver as a clear refusal on %s', async action => {
    await open(); await prepare([2]); await approve(2)
    if (action === 'retry') {
      fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'prepared', true)))
      await click('sp-send', row(2))
      await click('sp-retry-check', row(2))
    }
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH' } }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }))
    await click(action === 'retry' ? 'sp-retry' : 'sp-send', row(2))
    expect(row(2).textContent).toContain('只有批准此行的人才能提交或重试')
    expect(row(2).textContent).not.toMatch(/结果待核实|结果未确认|可能已重试/u)
    expect(find('sp-retry')).toBeNull()
    expect(find('sp-send')).toBeNull()
    if (action === 'submit') {
      expect(find('sp-revoke')).toBeTruthy()
      expect(q('sp-batch-progress').textContent).toContain('明确失败 1 项 · 其余待核对 0 项')
    }
  })
  it('needs renewed server proof after a lost retry reply and uses the same retry submission id', async () => {
    await open(); await prepare([2]); await approve(2)
    fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'prepared', true)))
    await click('sp-send', row(2))
    await click('sp-retry-check', row(2)); fetchSpy.mockRejectedValueOnce(new Error('temporary'))
    await click('sp-retry', row(2))
    expect(find('sp-retry')).toBeNull()
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'prepared', true)))
    await click('sp-observe', row(2))
    expect(q('sp-retry', row(2)).disabled).toBe(true)
    await click('sp-retry-check', row(2)); fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'acknowledged')))
    await click('sp-retry', row(2))
    const commands = sent('/submissions/retry')
    expect(commands).toHaveLength(2)
    expect(commands[1]).toEqual(commands[0])
    expect(find('sp-retry')).toBeNull()
  })
  it('hides the name of a row to correct when a retry from the history is refused', async () => {
    await open(); await prepare([2]); await approve(2)
    fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'prepared', true)))
    await click('sp-send', row(2))
    await click('sp-target-pick-1')
    fetchSpy.mockResolvedValueOnce(refusal('YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', 422))
    await click('sp-target-preview')
    expect(row(1).textContent).toContain('齿轮')
    await click('sp-retry-check', row(2))
    fetchSpy.mockResolvedValueOnce(refusal('YIDA_SEND_APPROVAL_CONFLICT', 409))
    await click('sp-retry', row(2))
    expect(row(1).textContent).toContain('有必填的字段在备料表中是空的')
    expect(row(1).textContent).not.toContain('齿轮')
  })
  describe('#7279 reviewed row and target batches', () => {
    function pair(slot: number, record: number) {
      const code = slot + (record - 1) * 4
      const recordId = 'record' + record, targetRef = id(slot)
      const source = draft(code), data = preview(slot)
      const binding = { targetRef, operationId: source.operationId, rowKey: source.rows[0].rowKey,
        planDigest: code.toString(16).padStart(64, 'a'), rowPayloadDigest: code.toString(16).padStart(64, 'b') }
      const response = { ...data, operationId: binding.operationId, rowKey: binding.rowKey,
        planDigest: binding.planDigest, rowPayloadDigest: binding.rowPayloadDigest,
        payload: { ...data.payload, component0: 'source-' + recordId } }
      const grant = () => ({ ...approval(code), targetRef, reused: false })
      const result = (status: string, retry = false) => {
        const value = submitted(code, status, retry)
        return { ...value, approval: { ...value.approval, targetRef } }
      }
      return { slot, recordId, targetRef, source, binding, response, grant, result, card: () => row(slot, recordId) }
    }
    const a1 = pair(1, 1), a2 = pair(1, 2), b1 = pair(2, 1), b2 = pair(2, 2)
    const grid = [a1, a2, b1, b2]
    function matched(item: typeof a1) {
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: item.source })).mockResolvedValueOnce(ok(item.response))
    }
    function denied(code: string, status = 409) {
      return new Response(JSON.stringify({ ok: false, error: { code } }), { status, headers: { 'Content-Type': 'application/json' } })
    }
    it('uses the existing four-item review and explicit send for two independently selected records', async () => {
      availableRows.value = visibleRows
      selectedIds.value = []
      await open([1, 2])
      await click('sp-source-all')
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      grid.forEach(matched)
      await click('sp-target-preview')
      await click('sp-batch-all')
      await confirm(grid)
      await send(grid)
      expect(selectedIds.value).toEqual([])
    })
    async function arrange(filtered = false, overrides = {}) {
      selectedIds.value = ['record1', 'record2']
      await open([1, 2, 3], [1, 2, 3], {}, overrides)
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      for (const item of grid) {
        if (filtered && item === b2) fetchSpy.mockResolvedValueOnce(ok({ matched: false, draft: null }))
        else matched(item)
      }
      await click('sp-target-preview')
      await flush()
      expect(sent('/target-settings/draft').map(i => [i.targetRef, i.recordId])).toEqual(grid.map(i => [i.targetRef, i.recordId]))
      expect(sent('/approvals')).toEqual([])
      expect(sent('/submissions')).toEqual([])
    }
    async function confirm(items: typeof grid) {
      await click('sp-batch-review')
      const list = q('sp-batch-final')
      expect(list.querySelectorAll('li')).toHaveLength(items.length)
      items.forEach((item, index) => {
        const entry = list.querySelectorAll('li')[index]
        expect(entry.textContent).toContain(item.response.target.formUuid)
        expect(entry.textContent).toContain(item.response.payload.component0)
        // The owner approves this list, so each value names its source column, not only the component id.
        expect(entry.querySelector('dt')!.textContent).toMatch(/\S → component0$/u)
      })
      for (const item of items) fetchSpy.mockResolvedValueOnce(ok(item.grant(), 201))
      const button = q('sp-batch-confirm')
      button.click(); button.click()
      await flush()
      expect(sent('/submissions')).toEqual([])
    }
    async function send(items: typeof grid) {
      for (const item of items) fetchSpy.mockResolvedValueOnce(ok(item.result('acknowledged')))
      const button = q('sp-target-send-approved')
      button.click(); button.click()
      await flush()
      expect(sent('/submissions').map(i => i.grantId)).toEqual(items.map(i => i.grant().grantId))
    }

    it('confirms four independent grants once, then sends only the four reviewed pairs on a separate click', async () => {
      await arrange()
      expect(q('sp-batch-review').disabled).toBe(true)
      expect(q('sp-batch-counts').textContent).toContain('可授权 4')
      await click('sp-batch-all')
      expect(q('sp-batch-size').textContent).toContain('2 行 · 2 个目标 · 4 项')
      await click('sp-batch-review')
      expect(find('sp-target-send-approved')).toBeNull()
      await click('sp-batch-back')
      expect(sent('/approvals')).toEqual([])
      await confirm(grid)
      const commands = sent('/approvals')
      expect(commands).toHaveLength(4)
      expect(new Set(commands.map(item => item.confirmationId)).size).toBe(4)
      grid.forEach((item, i) => expect(commands[i]).toEqual({ ...item.binding,
        confirmationId: expect.any(String), acknowledgeOnce: true, ttlMs: 900000 }))
      expect(q('sp-batch-send-list').querySelectorAll('li')).toHaveLength(4)
      await send(grid)
      expect(q('sp-target-send-approved').disabled).toBe(true)
      expect(q('sp-batch-progress').textContent).toContain('收到应答 4')
    })

    it('omits B2 outside the view and A1 deselected by the user, with distinct row and target counts', async () => {
      await arrange(true)
      expect(b2.card().textContent).toContain('已跳过')
      expect(q('sp-batch-counts').textContent).toContain('已过滤 1')
      await click('sp-batch-target', q('sp-batch-group-' + id(2)))
      expect(q('sp-batch-size').textContent).toContain('1 行 · 1 个目标 · 1 项')
      await click('sp-batch-target', q('sp-batch-group-' + id(1)))
      await click('sp-batch-pick', a1.card())
      expect(q('sp-batch-all').indeterminate).toBe(true)
      expect(q('sp-batch-size').textContent).toContain('2 行 · 2 个目标 · 2 项')
      await confirm([a2, b1])
      expect(sent('/approvals').map(i => i.rowKey)).toEqual([a2.binding.rowKey, b1.binding.rowKey])
      await send([a2, b1])
    })

    it('summarizes duplicate identities, denied and stale items separately and excludes them from all selections', async () => {
      selectedIds.value = ['record1', 'record2', 'record1']
      await open()
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      matched(a1)
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: a2.source }))
        .mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_IDENTITY_RESERVED'))
        .mockResolvedValueOnce(denied('YIDA_SHEET_SOURCE_DENIED', 403))
        .mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_CONFLICT'))
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toHaveLength(4)
      expect(q('sp-batch-counts').textContent).toContain('可授权 1 · 已过滤 0 · 重复 1 · 无权 1 · 待核对 1')
      await click('sp-batch-all')
      await confirm([a1])
      expect(sent('/approvals')).toHaveLength(1)
      await send([a1])
    })

    it.each([
      ['YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED', '来源值没有对应的宜搭选项，请补充对应关系或修改备料表中的值。除查重用的项目号外，也可在目标设置中改用「原样写入」。已选原样写入时，请检查长度和特殊字符。看不出是哪一列时，请先刷新页面。'],
      ['YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', '有必填的字段在备料表中是空的，请填写后重新预览。看不出是哪一列时，请先刷新页面，并检查当前视图里隐藏的列。'],
    ])('names the row to correct after %s, not an unfinished operation; every other refusal still hides the name', async (code, text) => {
      selectedIds.value = ['record1', 'record2']
      await open()
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      matched(a1)
      fetchSpy.mockResolvedValueOnce(denied(code, 422)).mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_UNAVAILABLE', 503))
      matched(b2)
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toHaveLength(4)
      expect(a2.card().textContent).toContain(text)
      expect(a2.card().textContent).toContain('底座')
      expect(a2.card().textContent).not.toContain('YIDA_')
      expect(a2.card().querySelector('dl')).toBeNull()
      // Every other refusal keeps its text.
      expect(b1.card().textContent).toContain('操作未完成（YIDA_SEND_APPROVAL_UNAVAILABLE），请核对后重新预览。')
      expect(b1.card().textContent).not.toContain('齿轮')
      expect(q('sp-batch-counts').textContent).toContain('可授权 2 · 已过滤 0 · 重复 0 · 无权 0 · 待核对 2')
    })

    describe('local explanations of refused rows', () => {
      const empty = 'YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY'
      const unmapped = 'YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED'
      const genericEmpty = '有必填的字段在备料表中是空的，请填写后重新预览。看不出是哪一列时，请先刷新页面，并检查当前视图里隐藏的列。'
      const genericOption = '来源值没有对应的宜搭选项，请补充对应关系或修改备料表中的值。除查重用的项目号外，也可在目标设置中改用「原样写入」。已选原样写入时，请检查长度和特殊字符。看不出是哪一列时，请先刷新页面。'
      const optionText = (value: string) => `从当前页面的数据看，「类别」的值「${value}」没有对应的宜搭选项。请在目标设置中补充对应关系，或修改备料表中的值后重新预览。除查重用的项目号外，也可改用「原样写入」。如果这一行刚更新过，请先刷新页面。`
      const alert = (item: typeof a1) => item.card().querySelector('[role="alert"]')?.textContent
      function choices() {
        const { config } = setting(2)
        config.fieldCatalog[0] = { id: 'component0', control: 'select', required: false, options: ['外购', '自制'],
          selection: { mode: 'map', entries: [{ from: '自产', values: ['自制'] }] } }
        config.fieldCatalog[1] = { id: 'component1', control: 'checkbox', required: false, options: ['甲'],
          selection: { mode: 'fixed', values: ['甲'] } }
        return config
      }
      async function refusePair(slot: number, code: string) {
        availableRows.value = visibleRows
        selectedIds.value = ['record1', 'record2']
        await open([1, 2], [1, 2], {}, { 2: { config: choices() } })
        await click('sp-target-pick-' + slot)
        fetchSpy.mockResolvedValueOnce(denied(code, 422)).mockResolvedValueOnce(denied(code, 422))
        await click('sp-target-preview')
      }

      it('names one empty required cell but keeps the original text for a locally filled row', async () => {
        readCell = (id, field) => field === 'column7' ? { name: '需求数量', value: id === 'record1' ? null : 0 }
          : { name: field, value: field === 'column6' ? '' : '甲' }
        await refusePair(1, empty)
        expect(alert(a2)).toBe(genericEmpty)
        expect(alert(a1)).toBe('从当前页面的数据看，「需求数量」是空的，推送到这个目标时不能为空。请填写后重新预览。如果表里已经填了，请先刷新页面。')
      })

      it('names an unset column on the page when the server refuses a different required column', async () => {
        const { config, columns } = setting(1)
        const page: Record<string, string | number> = { projectNo: 'P1', componentCode: 'A', componentName: '齿轮',
          material: '钢', version: '1', parentCode: '', quantity: 1 }
        const server = { ...page, specification: 'M8', material: '' }
        readCell = (_id, field) => ({ name: fields.find(f => f.id === field)!.name,
          value: page[columns.find(c => c.fieldId === field)!.source] })
        await open([1])
        await click('sp-target-pick-1')
        const { issues } = buildYidaStaticPlan({ config, rows: [server] }).rows[0]
        expect(issues).toMatchObject([{ code: 'KEY_MISSING', fields: [{ source: 'material' }] }])
        fetchSpy.mockResolvedValueOnce(denied(empty, 422))
        await click('sp-target-preview')
        expect(alert(a1)).toBe('从当前页面的数据看，「规格」是空的，推送到这个目标时不能为空。请填写后重新预览。如果表里已经填了，请先刷新页面。')
      })

      it('names three of four empty columns, excluding the optional key and an unloaded row', async () => {
        const values = ['甲', '乙', '丙', '  ', null, undefined, '', '']
        readCell = (id, field) => {
          const index = fields.findIndex(f => f.id === field)
          return id === 'record1' ? { name: fields[index].name, value: values[index], note: field === 'column3' ? '当前视图已隐藏' : undefined } : undefined
        }
        await refusePair(1, empty)
        expect(alert(a2)).toBe(genericEmpty)
        expect(alert(a1)).toBe('从当前页面的数据看，「规格」（当前视图已隐藏）「材质」「版本」等 4 列是空的，推送到这个目标时都不能为空。请填写后重新预览。如果表里已经填了，请先刷新页面。')
      })

      it('checks the exact option map even for an existing option and skips mapped and fixed values', async () => {
        readCell = (id, field) => field === 'column0' ? { name: '类别', value: id === 'record1' ? '外购' : '自产' }
          : { name: field, value: '乙' }
        await refusePair(2, unmapped)
        expect(alert(b2)).toBe(genericOption)
        expect(alert(b1)).toBe(optionText('外购'))
      })

      it.each([
        ['2026-09-17T16:00:00Z', '2026-09-18'],
        ['2026-09-17T16：00Z', '2026-09-17'],
      ])('uses the grid day for %s and flags only the unmapped text column', async (value, day) => {
        const config = choices()
        config.fieldCatalog[1] = { id: 'component1', control: 'select', required: false, options: [day] }
        readCell = (_id, field) => field === 'column0' ? { name: '类别', value }
          : field === 'column1' ? { name: '交期', value } : undefined
        await mount({}, fields.map(field => field.id === 'column1' ? { ...field, type: 'date' as const } : field))
        fetchSpy.mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok(settingsList([setting(2, { config })])))
        await click('sp-push-open')
        await click('sp-push-pick-2')
        fetchSpy.mockResolvedValueOnce(denied(unmapped, 422))
        await click('sp-push-preview')
        expect(alert(b1)).toBe(optionText(value))
      })

      it('explains unsafe raw text without displaying the rejected value', async () => {
        const { config } = setting(2)
        config.fieldCatalog[0] = { id: 'component0', control: 'select', required: false, selection: { mode: 'raw' } }
        availableRows.value = visibleRows
        readCell = (_id, field) => field === 'column0' ? { name: '类别', value: 'SYN-PADDED ' } : undefined
        await open([1, 2], [2], {}, { 2: { config } })
        await click('sp-target-pick-2')
        fetchSpy.mockResolvedValueOnce(denied(unmapped, 422))
        await click('sp-target-preview')
        expect(alert(b1)).toContain('「类别」的值无法原样写入')
        expect(alert(b1)).toContain('首尾有空格')
        expect(alert(b1)).not.toContain('SYN-PADDED')
      })

      it('counts only readable columns with an exact option mismatch and shows at most three', async () => {
        const { config } = setting(2)
        config.fieldCatalog = config.fieldCatalog.map(({ id }) => ({ id, control: 'radio' as const, required: false, options: ['甲'] }))
        readCell = (_id, field) => ({ name: fields.find(f => f.id === field)!.name, value: '甲 ' })
        await mount()
        fetchSpy.mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok(settingsList(
          [setting(2, { config })], fields.slice(1).map(f => f.id),
        )))
        await click('sp-push-open')
        await click('sp-push-pick-2')
        fetchSpy.mockResolvedValueOnce(denied(unmapped, 422))
        await click('sp-push-preview')
        expect(alert(b1)).toBe('从当前页面的数据看，「图号」的值「甲 」（首尾有空格）、「名称」的值「甲 」（首尾有空格）、「规格」的值「甲 」（首尾有空格）等 4 列没有对应的宜搭选项。请在目标设置中补充对应关系，或修改备料表中的值后重新预览。除查重用的项目号外，也可改用「原样写入」。如果这一行刚更新过，请先刷新页面。')
      })

      it('cuts a value at 40 characters and withdraws it if the cell becomes hidden', async () => {
        const visible = ref(true)
        const prefix = '材'.repeat(39) + '🟢'
        readCell = (id, field) => visible.value && id === 'record1' && field === 'column0'
          ? { name: '类别', value: prefix + '尾部' } : undefined
        await refusePair(2, unmapped)
        expect(alert(b1)).toBe(optionText(prefix + '…'))
        visible.value = false
        await nextTick()
        expect(alert(b1)).toBe(genericOption)
      })

      it('withdraws an earlier value after another target denies the row and never restores it on re-preview', async () => {
        availableRows.value = visibleRows
        readCell = (_id, field) => field === 'column0' ? { name: '类别', value: '外购' } : undefined
        await open([1, 2, 3], [2, 3], {}, { 2: { config: choices() } })
        for (const slot of [2, 3]) await click('sp-target-pick-' + slot)
        let finish!: (response: Response) => void
        fetchSpy.mockResolvedValueOnce(denied(unmapped, 422))
          .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
        await click('sp-target-preview')
        expect(alert(b1)).toBe(optionText('外购'))
        finish(denied('YIDA_SHEET_SOURCE_DENIED', 403))
        await flush()
        expect(alert(b1)).toBe(genericOption)
        await click('sp-target-pick-3')
        fetchSpy.mockResolvedValueOnce(denied(unmapped, 422))
        await click('sp-target-preview')
        expect(alert(b1)).toBe(genericOption)
        expect(b1.card().textContent).not.toContain('物料甲')
      })
    })

    it('asks for a date mapping review without revealing the row or allowing approval', async () => {
      await open([1, 2])
      await click('sp-target-pick-2')
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SHEET_SOURCE_DATE_MAPPING', 422))
      await click('sp-target-preview')
      expect(b1.card().textContent).toContain('请核对日期列的唯一标识和选项对应，日期请按 YYYY-MM-DD 填写。')
      expect(b1.card().textContent).not.toContain('齿轮')
      expect(b1.card().textContent).not.toContain('YIDA_')
      expect(b1.card().querySelector('dl, [data-testid=sp-batch-pick]')).toBeNull()
      expect(sent('/approvals')).toEqual([])
      expect(sent('/submissions')).toEqual([])
    })

    it('keeps the name of a row to correct in the row list and in the next preview, until a read of it is refused', async () => {
      availableRows.value = visibleRows
      await open([1]); await click('sp-target-pick-1')
      const listed = () => q('sp-source-row-record1').closest('label')?.textContent
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', 422))
      await click('sp-target-preview')
      expect(a1.card().textContent).toContain('物料甲')
      expect(listed()).toContain('物料甲')
      matched(a1)
      await click('sp-target-preview')
      expect(a1.card().textContent).toContain('可授权')
      expect(a1.card().textContent).toContain('物料甲')
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SHEET_SOURCE_DENIED', 403))
      await click('sp-target-preview')
      expect(a1.card().textContent).not.toContain('物料甲')
      expect(listed()).not.toContain('物料甲')
      // Hidden once, it stays hidden, also when the next answer is about the row's data.
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', 422))
      await click('sp-target-preview')
      expect(a1.card().textContent).not.toContain('物料甲')
    })

    it.each([
      ['before', ['YIDA_SHEET_SOURCE_DENIED', 403], ['YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', 422]],
      ['after', ['YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED', 422], ['YIDA_SHEET_SOURCE_DENIED', 403]],
    ] as const)('hides the name on every target when a read of the row is refused %s the data problem', async (_when, first, second) => {
      await open()
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      fetchSpy.mockResolvedValueOnce(denied(...first)).mockResolvedValueOnce(denied(...second))
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toHaveLength(2)
      expect(a1.card().textContent).toContain('record1')
      for (const item of [a1, b1]) expect(item.card().textContent).not.toContain('齿轮')
      await click('sp-target-pick-2')
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY', 422))
      await click('sp-target-preview')
      expect(a1.card().textContent).not.toContain('齿轮')
    })

    it('continues independent grants after drift, shows only successes and never retries successful or unknown submissions', async () => {
      await arrange()
      await click('sp-batch-all'); await click('sp-batch-review')
      fetchSpy.mockResolvedValueOnce(ok(a1.grant(), 201)).mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_CONFLICT'))
        .mockResolvedValueOnce(ok(b1.grant(), 201)).mockResolvedValueOnce(ok(b2.grant(), 201))
      await click('sp-batch-confirm')
      expect(a2.card().textContent).toContain('重新预览')
      expect(a2.card().querySelector('dl')).toBeNull()
      expect(a2.card().textContent).not.toContain('底座')
      expect(q('sp-batch-progress').textContent).toContain('已授权 3 项 · 失败或失效 1 项')
      expect(q('sp-batch-send-list').querySelectorAll('li')).toHaveLength(3)
      expect(sent('/submissions')).toEqual([])
      fetchSpy.mockResolvedValueOnce(ok(a1.result('acknowledged'))).mockResolvedValueOnce(ok(b1.result('prepared', true)))
      await click('sp-target-send-approved')
      expect(sent('/submissions').map(i => i.grantId)).toEqual([a1, b1].map(i => i.grant().grantId))
      expect(q('sp-batch-progress').textContent).toContain('收到应答 1 项 · 明确失败 1 项 · 其余待核对 0 项 · 未发送 1 项')
      fetchSpy.mockResolvedValueOnce(ok(b2.result('outcome_unknown')))
      await click('sp-target-send-approved')
      expect(sent('/submissions').map(i => i.grantId)).toEqual([a1, b1, b2].map(i => i.grant().grantId))
      expect(b2.card().textContent).toContain('禁止重发')
      expect(document.querySelectorAll('[data-testid=sp-retry]')).toHaveLength(1)
      await click('sp-retry-check', b1.card())
      fetchSpy.mockResolvedValueOnce(ok(b1.result('acknowledged')))
      await click('sp-retry', b1.card())
      expect(sent('/submissions/retry').map(i => i.grantId)).toEqual([b1.grant().grantId])
      expect(find('sp-retry')).toBeNull()
    })

    const sentRows = () => sent('/submissions').map(i => i.grantId)
    const grants = (...items: typeof grid) => items.map(i => i.grant().grantId)
    const progress = () => q('sp-batch-progress').textContent

    it.each([
      ['has no known result', 'outcome_unknown', '禁止重发'],
      ['is still being sent', 'dispatching', '发送中'],
    ])('holds the other rows of a target back once one of them %s, and still sends the next target', async (_why, status, said) => {
      await arrange()
      await click('sp-batch-all'); await confirm(grid)
      for (const [item, answer] of [[a1, status], [b1, 'acknowledged'], [b2, 'acknowledged']] as const) fetchSpy.mockResolvedValueOnce(ok(item.result(answer)))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(a1, b1, b2))
      expect(a1.card().textContent).toContain(said)
      expect(progress()).toContain('收到应答 2 项 · 明确失败 0 项 · 其余待核对 1 项 · 未发送 1 项。')
      expect(a2.card().textContent).toContain('已授权，待发送')
      expect(q('sp-batch-send-list').querySelectorAll('li')).toHaveLength(1)
      // The row that waited has not lost anything: another click sends it, and only it.
      fetchSpy.mockResolvedValueOnce(ok(a2.result('acknowledged')))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(a1, b1, b2, a2))
      expect(progress()).toContain('收到应答 1 项 · 明确失败 0 项 · 其余待核对 0 项')
      expect(progress()).not.toContain('未发送')
    })

    it('explains a 401 during a batch and stops before the remaining rows', async () => {
      await arrange()
      await click('sp-batch-all'); await confirm(grid)
      fetchSpy.mockResolvedValueOnce(ok(a1.result('acknowledged'))).mockResolvedValueOnce(new Response(null, { status: 401 }))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(a1, a2))
      expect(find('sp-target-dialog')).toBeNull()
      expect(find('sp-target-closed')?.querySelector('span')?.textContent).toBe('登录已过期，窗口已关闭。请重新登录并刷新页面。如果刚才已经开始推送，请先在「推送记录」里核对哪些行已经发出，再继续。')
      await click('sp-target-closed-dismiss')
      expect(find('sp-target-closed')).toBeNull()
    })

    const beforeTheForm = (status: string, retry = false) => ok({ ...a1.result(status, retry), externalWriteAttempted: false })
    it.each([
      ['could not sign in at YiDa', () => beforeTheForm('prepared', true), '明确失败 1 项 · 其余待核对 0 项'],
      ['stopped before the form was asked', () => beforeTheForm('prepared'), '明确失败 0 项 · 其余待核对 1 项'],
      ['has no known result although the form was not asked', () => beforeTheForm('outcome_unknown'), '明确失败 0 项 · 其余待核对 1 项'],
      ['lost the answer', () => null, '明确失败 0 项 · 其余待核对 1 项'],
      ['took too long on the server', () => denied('YIDA_OWNER_RUNTIME_UNAVAILABLE', 503), '明确失败 0 项 · 其余待核对 1 项'],
      ['met a server that was stopping', () => denied('YIDA_OWNER_RUNTIME_CANCELLED'), '明确失败 0 项 · 其余待核对 1 项'],
      ['met a server that was not running', () => denied('YIDA_OWNER_RUNTIME_INACTIVE', 503), '明确失败 0 项 · 其余待核对 1 项'],
      ['met a server with sending switched off', () => denied('YIDA_OWNER_RUNTIME_DISABLED', 403), '明确失败 0 项 · 其余待核对 1 项'],
    ])('keeps every other row for another click once one %s, whatever its target or connection', async (_why, answer, counts) => {
      await arrange(false, { 2: { connectionId: id(91) } })
      await click('sp-batch-all'); await confirm(grid)
      const first = answer()
      if (first) fetchSpy.mockResolvedValueOnce(first); else fetchSpy.mockRejectedValueOnce(new Error('no-echo'))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(a1))
      expect(progress()).toContain(`收到应答 0 项 · ${counts} · 未发送 3 项。`)
      for (const item of [a2, b1, b2]) fetchSpy.mockResolvedValueOnce(ok(item.result('acknowledged')))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(a1, a2, b1, b2))
      expect(progress()).toContain('收到应答 3 项')
    })

    it.each([
      ['was cancelled before it left', () => beforeTheForm('not_sent')],
      ['was refused for itself', () => denied('YIDA_SEND_APPROVAL_CONFLICT')],
    ])('goes on after a row that %s', async (_why, answer) => {
      await arrange()
      await click('sp-batch-all'); await confirm(grid)
      fetchSpy.mockResolvedValueOnce(answer())
      for (const item of [a2, b1, b2]) fetchSpy.mockResolvedValueOnce(ok(item.result('acknowledged')))
      await click('sp-target-send-approved')
      expect(sentRows()).toEqual(grants(...grid))
      expect(progress()).toContain('收到应答 3 项')
      expect(progress()).not.toContain('未发送')
    })

    it('says beside a row that never left that it can be retried once, and only until its approval ends', async () => {
      vi.useFakeTimers()
      try {
        await open(); await prepare([1]); await approve(1)
        fetchSpy.mockResolvedValueOnce(beforeTheForm('prepared'))
        await click('sp-target-send-approved')
        // Without the server's word that nothing left, there is neither the note nor a retry.
        expect(a1.card().textContent).toContain('已受理，结果待核实')
        expect(find('sp-retry-note')).toBeNull(); expect(find('sp-retry')).toBeNull()
        fetchSpy.mockResolvedValueOnce(ok(observation(1, 'prepared', true)))
        await click('sp-observe', a1.card())
        for (const part of ['没有发送到宜搭', '授权到期前重试', '只能重试一次', '重试前不要修改这一行', '到期后，这一行不能再推送到此目标']) {
          expect(q('sp-retry-note').textContent).toContain(part)
        }
        expect(find('sp-retry')).toBeTruthy()
        await vi.advanceTimersByTimeAsync(900001); await flush()
        expect(find('sp-retry-note')).toBeNull(); expect(find('sp-retry')).toBeNull()
      } finally { vi.useRealTimers() }
    })

    it.each([true, false])('asks for a check of the record after the history was opened, where the same row can be retried (still open: %s)', async still => {
      await open(); await prepare([1]); await approve(1)
      fetchSpy.mockResolvedValueOnce(beforeTheForm('prepared', true))
      await click('sp-target-send-approved')
      expect(a1.card().textContent).toContain('明确失败'); expect(find('sp-retry')).toBeTruthy()
      await click('sp-target-history')
      fetchSpy.mockResolvedValueOnce(ok(initialized))
      await click('sp-target-settings'); await click('sp-target-pick-1')
      expect(a1.card().textContent).toContain('可能已重试，请先核对记录')
      expect(find('sp-retry-note')).toBeNull(); expect(find('sp-retry')).toBeNull()
      fetchSpy.mockResolvedValueOnce(ok(still ? observation(1, 'prepared', true) : observation(1, 'acknowledged')))
      await click('sp-observe', a1.card())
      expect(a1.card().textContent).toContain(still ? '明确失败' : '业务结果待核实')
      expect(!!find('sp-retry')).toBe(still)
    })

    it('keeps a prior live grant visible for revocation but never adds it to a later send list', async () => {
      await arrange()
      await approve(1)
      await click('sp-target-pick-1'); await click('sp-target-pick-1')
      expect(q('sp-target-send-approved').disabled).toBe(true)
      for (const item of [a2, b1, b2]) matched(item)
      await click('sp-target-preview')
      expect(q('sp-revoke', a1.card())).toBeTruthy()
      expect(q('sp-batch-counts').textContent).toContain('重复 1')
      await click('sp-batch-pick', b1.card())
      await confirm([b1])
      expect(q('sp-target-send-approved').textContent).toContain('1')
      await send([b1])
    })

    it('does not pull an earlier individual approval from this preview into a confirmed batch', async () => {
      await arrange()
      await approve(1)
      await click('sp-batch-pick', b1.card())
      await confirm([b1])
      expect(q('sp-send', a1.card())).toBeTruthy()
      await send([b1])
    })

    it('retains an ambiguous approval across previews and reuses its exact command only after explicit reconfirmation', async () => {
      await open(); await prepare([1])
      await click('sp-batch-all'); await click('sp-batch-review')
      fetchSpy.mockRejectedValueOnce(new Error('lost response'))
      await click('sp-batch-confirm')
      expect(a1.card().textContent).toContain('授权结果待核对')
      await click('sp-target-preview')
      expect(sent('/target-settings/draft')).toHaveLength(1)
      expect(sent('/approvals')).toHaveLength(1)
      fetchSpy.mockResolvedValueOnce(ok({ ...a1.grant(), reused: true }, 201))
      await click('sp-approve-check', a1.card()); await click('sp-approve', a1.card())
      const [first, retry] = sent('/approvals')
      expect(retry).toEqual(first)
      expect(q('sp-observe', a1.card())).toBeTruthy()
      expect(q('sp-target-send-approved').disabled).toBe(true)
      expect(sent('/submissions')).toEqual([])
    })

    it('restores a lost approval in its exact reviewed position without discarding other successes or including prior grants', async () => {
      await arrange()
      await approve(1)
      await click('sp-batch-all'); await click('sp-batch-review')
      fetchSpy.mockResolvedValueOnce(ok(a2.grant(), 201))
        .mockResolvedValueOnce(denied('YIDA_OWNER_RUNTIME_UNAVAILABLE', 503))
        .mockResolvedValueOnce(ok(b2.grant(), 201))
      await click('sp-batch-confirm')
      expect(q('sp-batch-send-list').querySelectorAll('li')).toHaveLength(2)
      expect(b1.card().querySelector('dl')).toBeNull()
      await click('sp-approve-check', b1.card())
      fetchSpy.mockResolvedValueOnce(ok({ ...b1.grant(), reused: true }, 201))
      await click('sp-approve', b1.card())
      const commands = sent('/approvals')
      expect(commands[4]).toEqual(commands[2])
      const entries = [...q('sp-batch-send-list').querySelectorAll('li')]
      expect(entries).toHaveLength(3)
      const recovered = [a2, b1, b2]
      recovered.forEach((item, i) => {
        expect(entries[i].textContent).toContain(item.response.payload.component0)
        expect(entries[i].textContent).toContain(item.response.target.formUuid)
      })
      expect(sent('/submissions')).toEqual([])
      await send(recovered)
    })

    it('does not replace or expand a newer batch when recovering an earlier approval from the same preview', async () => {
      await arrange()
      await click('sp-batch-pick', a1.card()); await click('sp-batch-review')
      fetchSpy.mockRejectedValueOnce(new Error('lost response'))
      await click('sp-batch-confirm')
      await click('sp-batch-pick', b1.card()); await confirm([b1])
      await click('sp-approve-check', a1.card())
      fetchSpy.mockResolvedValueOnce(ok({ ...a1.grant(), reused: true }, 201))
      await click('sp-approve', a1.card())
      expect(sent('/approvals')[2]).toEqual(sent('/approvals')[0])
      expect(q('sp-batch-send-list').querySelectorAll('li')).toHaveLength(1)
      await send([b1])
    })

    it('lets a revised setting recheck an ambiguous earlier operation with the server without replaying it', async () => {
      await open(); await prepare([1])
      await click('sp-batch-all'); await click('sp-batch-review')
      fetchSpy.mockRejectedValueOnce(new Error('lost response'))
      await click('sp-batch-confirm')
      fetchSpy.mockResolvedValueOnce(ok(initialized)).mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok(settingsList([setting(1, { version: 2 })])))
      await click('sp-target-reload')
      expect(find('sp-approve')).toBeNull()
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: a2.source }))
        .mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_IDENTITY_RESERVED'))
      await click('sp-target-preview')
      expect(sent('/target-settings/draft').map(i => i.version)).toEqual([1, 2])
      expect(q('sp-batch-counts').textContent).toContain('重复 1')
      expect(q('sp-target-send-approved').disabled).toBe(true)
      fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: a2.source }))
        .mockResolvedValueOnce(ok({ ...a2.response, payload: a1.response.payload }))
      await click('sp-target-preview')
      expect(q('sp-batch-counts').textContent).toContain('可授权 1')
      expect(sent('/approvals')).toHaveLength(1)
      expect(sent('/submissions')).toEqual([])
      expect(find('sp-batch-send-list')).toBeNull()
    })

    it('invalidates the review on selection changes and halts a running list even when the selection returns', async () => {
      await arrange()
      await click('sp-batch-all'); await click('sp-batch-review')
      selectedIds.value.push('record3')
      await flush()
      expect(find('sp-batch-confirm')).toBeNull()
      expect(sent('/approvals')).toEqual([])
      selectedIds.value.pop()
      await flush()
      for (const item of grid) matched(item)
      await click('sp-target-preview'); await flush()
      await click('sp-batch-all'); await click('sp-batch-review')
      let finish!: (r: Response) => void
      fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      await click('sp-batch-confirm')
      expect(q('sp-batch-progress').textContent).toContain('正在授权 1/4')
      selectedIds.value.splice(0, 1)
      await flush()
      selectedIds.value.unshift('record1')
      await flush()
      finish(ok(a1.grant(), 201))
      await flush()
      expect(sent('/approvals')).toHaveLength(1)
      expect(q('sp-observe', a1.card())).toBeTruthy()
      expect(q('sp-target-send-approved').disabled).toBe(true)
      expect(sent('/submissions')).toEqual([])
    })

    it('drops expired grants from the visible queue without a new selection or network call', async () => {
      vi.useFakeTimers()
      try {
        await open(); await prepare([1]); await approve(1)
        expect(q('sp-target-send-approved').textContent).toContain('1')
        await vi.advanceTimersByTimeAsync(900001)
        await flush()
        expect(q('sp-target-send-approved').disabled).toBe(true)
        expect(find('sp-batch-send-list')).toBeNull()
        expect(a1.card().textContent).toContain('已过期')
        expect(sent('/submissions')).toEqual([])
      } finally { vi.useRealTimers() }
    })

    it('rechecks every expiry before transport, including when a previous send is still running', async () => {
      vi.useFakeTimers()
      try {
        await open(); await prepare([1, 2])
        await click('sp-batch-all'); await click('sp-batch-review')
        fetchSpy.mockResolvedValueOnce(ok(a1.grant(), 201))
          .mockResolvedValueOnce(ok({ ...b1.grant(), expiresAt: Date.now() + 1000 }, 201))
        await click('sp-batch-confirm')
        let finish!: (r: Response) => void
        fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
        await click('sp-target-send-approved')
        expect(q('sp-batch-progress').textContent).toContain('正在发送 1/2')
        await vi.advanceTimersByTimeAsync(1200)
        finish(ok(a1.result('acknowledged'))); await flush()
        expect(b1.card().textContent).toContain('已过期')
        expect(progress()).toContain('收到应答 1 项 · 明确失败 0 项 · 其余待核对 0 项 · 授权已失效 1 项，请重新预览。')
        expect(progress()).not.toContain('未发送')
        expect(sent('/submissions').map(i => i.grantId)).toEqual([a1.grant().grantId])
        expect(q('sp-target-send-approved').disabled).toBe(true)
      } finally { vi.useRealTimers() }
    })

    it.each([
      ['YIDA_SHEET_SOURCE_DENIED', 403],
      ['YIDA_SEND_APPROVAL_CONFLICT', 409],
      ['YIDA_OWNER_RUNTIME_UNAVAILABLE', 503],
    ] as const)('hides source content after %s and never restores it from grant metadata alone', async (code, status) => {
      await open(); await prepare([1]); await approve(1)
      expect(a1.card().querySelector('dl')).toBeTruthy()
      fetchSpy.mockResolvedValueOnce(denied(code, status))
      await click('sp-target-send-approved')
      expect(a1.card().querySelector('dl')).toBeNull()
      expect(a1.card().textContent).not.toContain('齿轮')
      fetchSpy.mockResolvedValueOnce(ok({ approval: approval(1), delivery: null }))
      await click('sp-observe', a1.card())
      expect(a1.card().querySelector('dl')).toBeNull()
      expect(a1.card().textContent).not.toContain('齿轮')
      expect(find('sp-batch-send-list')).toBeNull()
      expect(find('sp-send')).toBeNull()
      expect(q('sp-revoke', a1.card())).toBeTruthy()
      expect(sent('/submissions')).toHaveLength(1)
    })

    it('does not resubmit a refused item or expose its payload after losing row access', async () => {
      await open()
      for (const slot of [1, 2]) await click('sp-target-pick-' + slot)
      matched(a1); matched(b1)
      await click('sp-target-preview')
      await click('sp-batch-all'); await confirm([a1, b1])
      fetchSpy.mockResolvedValueOnce(denied('YIDA_SHEET_SOURCE_DENIED', 403))
        .mockResolvedValueOnce(denied('YIDA_SEND_APPROVAL_CONFLICT'))
      await click('sp-target-send-approved')
      expect(a1.card().textContent).toContain('无权')
      expect(a1.card().querySelector('dl')).toBeNull()
      expect(b1.card().textContent).toContain('重新预览')
      expect(find('sp-retry')).toBeNull()
      await click('sp-target-send-approved')
      await click('sp-target-preview')
      expect(sent('/submissions')).toHaveLength(2)
      expect(sent('/target-settings/draft')).toHaveLength(2)
      expect(sent('/submissions/retry')).toEqual([])
    })
  })

  it('clears the panel and ignores pending previews after a tenant change', async () => {
    await open(); await click('sp-target-pick-2')
    let finish!: (r: Response) => void
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    await click('sp-target-preview')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    finish(ok({ matched: true, draft: draft(2) })); await flush()
    expect(find('sp-target-dialog')).toBeNull()
    expect(find('sp-target-closed')).toBeNull()
    expect(sent('/preview')).toEqual([])
  })
})
