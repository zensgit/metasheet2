import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import StockPreparationYidaTargets from '../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import { approval, catalog, commandId, connection, draft, fields, id, initialized, list, observation,
  ok, preview, setting, submitted, token } from './fixtures/yidaTargetSettings'

describe('#7251 per-sheet YiDa workbench (synthetic HTTP)', () => {
  let app: App, root: HTMLDivElement
  const fetchSpy = vi.fn()
  const selectedIds = ref(['record1'])
  beforeEach(() => {
    root = document.createElement('div'); document.body.append(root)
    selectedIds.value = ['record1']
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
  async function mount(options = {}) {
    fetchSpy.mockResolvedValueOnce(ok({ ...initialized, ...options }))
    app = createApp(StockPreparationYidaTargets, { sheetId: 'sheet1', fields, views: [{ id: 'view1', sheetId: 'sheet1', name: '待办记录', type: 'grid' }],
      selectedIds: selectedIds.value, labels: { record1: '齿轮', record2: '底座' } })
    app.mount(root)
    await flush()
  }
  async function open(slots = [1, 2, 3], configured = slots, options = {}) {
    await mount(options)
    fetchSpy.mockResolvedValueOnce(ok(list(slots))).mockResolvedValueOnce(ok({ settings: configured.map(slot => setting(slot)) }))
    await click('sp-target-open')
  }
  async function readForm(slot: number) {
    fetchSpy.mockResolvedValueOnce(ok({ commandId, mode: 'saved', outcome: 'ok', tokenIssued: true,
      tokenRetained: false, externalWriteAttempted: false, canSend: false,
      formRead: { outcome: 'ok', fields: catalog(slot).fields } }))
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

  it('keeps the entry hidden while multi-target is off', async () => {
    await mount({ multiTargetEnabled: false })
    expect(find('sp-target-open')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it('permits settings without opening send, and hides editing without saved connections', async () => {
    await open([1], [1], { sendEnabled: false, savedConnectionsEnabled: false })
    expect(find('sp-target-add')).toBeNull()
    expect(find('sp-target-edit-1')).toBeNull()
    expect(find('sp-target-preview')).toBeNull()
    expect(q('sp-target-pick-1').disabled).toBe(true)
  })
  it('registers B with a synthetic sample and saves the selected mapping only after explicit review', async () => {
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
    }), 201)).mockResolvedValueOnce(ok(setting(2, { viewId: 'view1' })))
    await click('sp-target-save')
    const [registered] = sent('/targets')
    expect(registered.commandId).not.toBe(commandId)
    expect(JSON.parse(registered.draft.rowsText)[0].idempotencyKey).toBe(registered.commandId)
    expect(sent('/target-settings/save')).toEqual([expect.objectContaining({
      targetRef: id(2), expectedVersion: 0, viewId: 'view1', confirmRequired: true,
      columns: setting(2).columns, config: setting(2).config,
    })])
    expect(q('sp-target-mapping-1').textContent).toContain('数量')
    expect(q('sp-target-mapping-2').textContent).toContain('待办记录')
    expect(sent('/submissions')).toEqual([])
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
  it.each(['denied', 'revoked', 'expired'])('allows a new draft after an unsubmitted authorization is %s', async reason => {
    await open(); await prepare([2])
    if (reason === 'denied') {
      await click('sp-approve-check', row(2))
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SEND_APPROVAL_CONFLICT' } }),
        { status: 409, headers: { 'content-type': 'application/json' } }))
      await click('sp-approve', row(2))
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
    fetchSpy.mockResolvedValueOnce(ok(list())).mockResolvedValueOnce(ok({ settings: [setting(2, { version: 2 })] }))
    await click('sp-target-reload')
    expect(find('sp-send')).toBeNull()
    expect(q('sp-revoke', row(2))).toBeTruthy()
    fetchSpy.mockResolvedValueOnce(ok({ ...approval(2), status: 'revoked', revoked: true, remainingAttempts: 0, reused: false }))
    await click('sp-revoke', row(2))
    fetchSpy.mockResolvedValueOnce(ok({ matched: true, draft: draft(2) })).mockResolvedValueOnce(ok(preview(2)))
    await click('sp-target-preview')
    expect(sent('/target-settings/draft').at(-1)).toMatchObject({ version: 2 })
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
  it('clears the panel and ignores pending previews after a tenant change', async () => {
    await open(); await click('sp-target-pick-2')
    let finish!: (r: Response) => void
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    await click('sp-target-preview')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    finish(ok({ matched: true, draft: draft(2) })); await flush()
    expect(find('sp-target-dialog')).toBeNull()
    expect(sent('/preview')).toEqual([])
  })
})
