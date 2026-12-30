import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import StockPreparationYidaProjectSettings from '../src/components/integration/stockPreparation/StockPreparationYidaProjectSettings.vue'
import StockPreparationYidaTargets from '../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
import { useLocale } from '../src/composables/useLocale'
import { approval, catalog, commandId, connection, draft, fields, id, initialized, list, ok, preview, setting, settingsList, target, token } from './fixtures/yidaTargetSettings'

const fetchSpy = vi.fn()
const refuse = (code: string, status: number) => new Response(JSON.stringify({ ok: false, error: { code } }),
  { status, headers: { 'Content-Type': 'application/json' } })
const reply = (...responses: Response[]) => responses.forEach(value => fetchSpy.mockResolvedValueOnce(value))
const calls = () => fetchSpy.mock.calls.map(([url, req]) => req.method + ' ' + String(url).split('yida-owner-send')[1])
const sent = (path = '/credential-rotation') => fetchSpy.mock.calls.filter(([url]) => url.endsWith(path)).map(([, req]) => JSON.parse(req.body))
const executor = 'SYN-PRIVATE-EXECUTOR'
const other = { ...connection, connectionId: id(91), name: '同一应用的新连接' }
const changedAt = '2026-12-27T01:02:03.004Z'
const enabled = { ...initialized, sendEnabled: false, credentialRotationEnabled: true }
const project = 'stock-prep-project-yida'
const savedTest = { commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
  externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: catalog(2).fields } }
let app: App, root: HTMLDivElement
const find = (key: string) => document.querySelector<HTMLInputElement>(`[data-testid="${key}"]`)
function q(key: string) {
  const element = find(key)
  if (!element) throw new Error('Missing ' + key)
  return element
}
async function flush() { for (let i = 0; i < 120; i++) await Promise.resolve(); await nextTick() }
async function click(key: string) { q(key).click(); await flush() }
async function type(key: string, value: string) {
  const input = q(key)
  input.value = value
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  await flush()
}
function lists(generation = 2) {
  const response = list([1, 2, 3])
  Object.assign(response.targets[1], { credentialGeneration: generation, credentialChangedAt: changedAt })
  Object.assign(response.targets[2], { credentialUnavailable: true })
  // Form two is registered but not mapped to this sheet.
  return [ok(response), ok(settingsList([setting(1)]))]
}
async function mount(status = ok(enabled)) {
  const readYidaConfiguration = vi.fn().mockResolvedValue({ status: 'ready', sheetId: 'sheet1', fields, views: [] })
  app = createApp(() => h(StockPreparationYidaProjectSettings, {
    projectNo: 'SYN-1', sheetId: 'sheet1', sheetStatus: 'active', api: { readYidaConfiguration },
    isCurrent: () => true, allowed: true, openingSheet: false, sheetBlocked: false, sheetError: false,
  } as never))
  app.mount(root)
  reply(status, ...(status.ok ? lists() : []))
  await click(project + '-toggle')
}
async function choose(slot = 2) {
  reply(ok({ connections: [connection, other, { ...connection, name: '另一应用', appType: 'APP_OTHER', connectionId: id(92) }] }))
  await click('sp-target-rotate-' + slot)
  await type('sp-rotation-connection', other.connectionId)
}
async function prepare() {
  await mount()
  await prepareChange()
}
async function prepareChange() {
  await choose()
  reply(ok(savedTest))
  await click('sp-rotation-test')
  await type('sp-rotation-executor', executor)
  await click('sp-rotation-confirm')
}
function acceptChange() {
  fetchSpy.mockImplementationOnce(async (_url, req) => {
    const body = JSON.parse(req.body)
    return ok({ commandId: body.commandId, targetRef: body.targetRef, credentialGeneration: body.expectedGeneration + 1 })
  })
}

const dialogPrototype = HTMLDialogElement.prototype
const original = Object.getOwnPropertyDescriptors(dialogPrototype)
beforeAll(() => {
  // jsdom has the element but does not put dialogs in the top layer.
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
})
afterAll(() => {
  for (const key of ['showModal', 'close'] as const) {
    if (original[key]) Object.defineProperty(dialogPrototype, key, original[key])
    else Reflect.deleteProperty(dialogPrototype, key)
  }
})
beforeEach(() => {
  localStorage.setItem('auth_token', token)
  useLocale().setLocale('zh-CN')
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockReset()
  root = document.createElement('div')
  document.body.append(root)
})
afterEach(() => {
  app.unmount()
  root.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('YiDa credential change from the shared form settings (synthetic HTTP)', () => {
  it('has no change entry or connection requests when the switch is absent', async () => {
    await mount(ok(initialized))
    expect(q('sp-target-edit-1')).toBeTruthy()
    expect(root.querySelector('[data-testid^="sp-target-rotate-"]')).toBeNull()
    expect(calls()).toEqual(['GET /initialization', 'GET /targets', 'POST /target-settings/list'])
  })
  it('rereads the rotation switch on refresh and hides the controls if status cannot be confirmed', async () => {
    await mount()
    reply(ok(initialized), ...lists())
    await click('sp-target-reload')
    expect(find('sp-target-rotate-2')).toBeNull()
    expect(q('sp-target-edit-2').disabled).toBe(false)
    reply(ok(enabled), ...lists())
    await click('sp-target-reload')
    expect(q('sp-target-rotate-2').disabled).toBe(false)
    reply(refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503))
    await click('sp-target-reload')
    expect(find('sp-target-rotate-2')).toBeNull()
    expect(q(project + '-state').dataset.state).toBe('list-unavailable')
    expect(sent('/connection-test')).toEqual([])
  })
  it('does not offer another administrator the registered owner’s controls', async () => {
    await mount(refuse('YIDA_INITIALIZATION_DENIED', 403))
    expect(q(project + '-state').dataset.state).toBe('not-owner')
    expect(find('sp-target-rotate-1')).toBeNull()
    expect(calls()).toEqual(['GET /initialization'])
  })
  it.each(['savedConnectionsEnabled', 'connectionTestEnabled', 'formFieldsReadEnabled'])('cannot proceed without %s', async key => {
    await mount(ok({ ...enabled, [key]: false }))
    expect(q('sp-target-rotate-2').disabled).toBe(true)
    await click('sp-target-rotate-2')
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
  it('shows every registered form, its own generation and optional timestamp, even with sending off', async () => {
    await mount()
    expect(root.querySelectorAll('[data-testid^="sp-target-rotate-"]')).toHaveLength(3)
    expect(q('sp-target-generation-1').textContent).toContain('第 1 代')
    expect(q('sp-target-generation-1').querySelector('time')).toBeNull()
    expect(q('sp-target-generation-2').textContent).toContain('第 2 代')
    expect(q('sp-target-generation-2').querySelector('time')?.dateTime).toBe(changedAt)
    expect(q('sp-target-rotate-3').disabled).toBe(true)
    expect(q('sp-target-rotate-3').closest('article')?.textContent).toContain('凭据不可用')
    expect(find('sp-target-generation-3')).toBeNull()
    await click('sp-target-rotate-3')
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
  it('uses the selected connection to read exactly this form, confirms once, refreshes and leads to reconciliation', async () => {
    await mount()
    await choose()
    expect(q('sp-rotation-connection').textContent).not.toContain('另一应用')
    expect(q('sp-rotation-executor').disabled).toBe(true)
    expect(q('sp-rotation-submit').disabled).toBe(true)
    reply(ok(savedTest))
    await click('sp-rotation-test')
    expect(sent('/connection-test')).toEqual([{ commandId, mode: 'saved', connectionId: other.connectionId,
      form: { appType: target(2).appType, formUuid: target(2).formUuid } }])
    const input = q('sp-rotation-executor')
    expect(input.type).toBe('password')
    expect(input.autocomplete).toBe('off')
    expect(input.value).toBe('')
    expect(q('sp-rotation-confirm').disabled).toBe(true)
    await type('sp-rotation-executor', executor)
    expect(q('sp-rotation-submit').disabled).toBe(true)
    await click('sp-rotation-confirm')
    for (const text of ['15 分钟', '未使用的批准都会失效', '每一行都要重新批准', '对账会中断', '整张表单',
      '先重新对账，完成后再推送', '重复创建', '只推送一行', '到宜搭核对', '旧版后端', '不会误发', '迁移不能再回退']) {
      expect(q('sp-rotation').textContent).toContain(text)
    }
    expect(sent()).toEqual([])
    acceptChange()
    reply(ok(enabled), ...lists(3))
    q('sp-rotation-submit').click()
    await click('sp-rotation-submit')
    expect(sent()).toEqual([{ commandId: expect.any(String), expectedGeneration: 2, connectionId: other.connectionId,
      targetRef: id(2), executor, confirm: true }])
    expect(sent()[0].commandId).not.toBe(commandId)
    expect(input.value).toBe('')
    expect(find('sp-rotation-executor')).toBeNull()
    expect(q('sp-target-generation-2').textContent).toContain('第 3 代')
    const next = q('sp-rotation-success')
    expect(document.activeElement).toBe(next)
    expect(next.textContent).toMatch(/重新对账.*先只推送一行.*宜搭.*旧连接.*手动撤销/s)
    expect(next.textContent).toContain('撤销原批准或等它到期')
    expect(next.querySelector('details')?.textContent).toContain(id(2))
    expect(next.querySelector('details')?.textContent).toContain('POST /api/integration/yida-owner-send/reconciliations')
    expect(calls()).toEqual(['GET /initialization', 'GET /targets', 'POST /target-settings/list', 'GET /connections',
      'POST /initialization/connection-test', 'POST /credential-rotation', 'GET /initialization', 'GET /targets', 'POST /target-settings/list'])
    expect(JSON.stringify([calls(), localStorage, sessionStorage, root.innerHTML])).not.toContain(executor)
    await click('sp-rotation-done')
    expect(find('sp-rotation')).toBeNull()
    const manual = readFileSync(resolve(__dirname, '../../../docs/development/takeover-beiliao-20260821/runbook-yida-credential-rotation-20261228.md'), 'utf8')
    expect(manual).toMatch(/配置推送目标.*推送与配置.*列表.*查看对账步骤.*targetRef/)
    const terminal = /TOTAL_CHANGED.*BUDGET.*停止重试.*新命令号从第一页/
    expect(manual).toMatch(terminal)
    for (const slot of [1, 2, 3]) {
      const steps = q('sp-target-reconciliation-' + slot)
      expect(steps.querySelector('summary')?.textContent).toBe('查看对账步骤')
      expect(steps.querySelector('code')?.textContent).toBe(id(slot))
      expect(steps.textContent).toContain('POST /api/integration/yida-owner-send/reconciliations')
      expect(steps.textContent).toMatch(/count.*register/)
      expect(steps.textContent).toMatch(terminal)
      expect(steps.textContent).toContain('BUDGET（未读完）')
    }
  })

  it('requires a successful field read, and discards it and the input when the connection changes', async () => {
    await mount()
    await choose()
    reply(ok({ ...savedTest, formRead: { outcome: 'upstream_rejected', fields: [] } }))
    await click('sp-rotation-test')
    expect(q('sp-rotation-error').textContent).toContain('未能读取本表单字段')
    expect(q('sp-rotation-executor').disabled).toBe(true)
    reply(ok(savedTest))
    await click('sp-rotation-test')
    await type('sp-rotation-executor', executor)
    await click('sp-rotation-confirm')
    await type('sp-rotation-connection', connection.connectionId)
    expect(q('sp-rotation-executor').value).toBe('')
    expect(q('sp-rotation-executor').disabled).toBe(true)
    expect(q('sp-rotation-confirm').checked).toBe(false)
    expect(q('sp-rotation-submit').disabled).toBe(true)
    expect(sent()).toEqual([])
  })

  it('keeps one command on a lost or unreadable reply, even if refreshing the list then fails', async () => {
    await prepare()
    fetchSpy.mockRejectedValueOnce(new Error('SYN-PRIVATE-ERROR'))
    await click('sp-rotation-submit')
    expect(q('sp-rotation-error').textContent).toContain('重试原请求')
    expect(root.textContent).not.toContain('SYN-PRIVATE')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000)
    reply(new Response(null, { status: 502 }))
    await click('sp-rotation-submit')
    expect(q('sp-rotation-submit').textContent).toContain('重试原请求')
    acceptChange()
    reply(ok(enabled), refuse('YIDA_OWNER_HTTP_UNAVAILABLE', 503))
    await click('sp-rotation-submit')
    expect(sent()).toEqual([sent()[0], sent()[0], sent()[0]])
    expect(q('sp-rotation-success').textContent).toContain('第 3 代')
    expect(find('sp-rotation-submit')).toBeNull()
    await click('sp-rotation-done')
    expect(q(project + '-state').dataset.state).toBe('list-unavailable')
  })

  it('requires another saved form read for a new request after the 15 minute window', async () => {
    await prepare()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000)
    await click('sp-rotation-submit')
    expect(sent()).toEqual([])
    expect(q('sp-rotation-error').textContent).toContain('重新测试')
    expect(q('sp-rotation-executor').value).toBe('')
    expect(q('sp-rotation-submit').disabled).toBe(true)
  })

  it('uses a new command after editing even back to the same values, and after a definite refusal', async () => {
    await prepare()
    const lose = async () => {
      fetchSpy.mockRejectedValueOnce(new Error('lost'))
      await click('sp-rotation-submit')
    }
    await lose()
    await type('sp-rotation-executor', 'SYN-NEW')
    await type('sp-rotation-executor', executor)
    expect(q('sp-rotation-confirm').checked).toBe(false)
    await click('sp-rotation-confirm')
    await lose()
    await click('sp-rotation-confirm')
    await click('sp-rotation-confirm')
    await lose()
    await type('sp-rotation-connection', connection.connectionId)
    await type('sp-rotation-connection', other.connectionId)
    reply(ok(savedTest))
    await click('sp-rotation-test')
    await type('sp-rotation-executor', executor)
    await click('sp-rotation-confirm')
    reply(refuse('YIDA_INITIALIZATION_SENDING_IN_PROGRESS', 409))
    await click('sp-rotation-submit')
    await lose()
    expect(sent()).toHaveLength(5)
    expect(new Set(sent().map(change => change.commandId)).size).toBe(5)
  })

  it.each([
    ['YIDA_INITIALIZATION_UNAVAILABLE', 503], ['YIDA_INITIALIZATION_CANCELLED', 409],
    ['YIDA_INITIALIZATION_INACTIVE', 503], ['YIDA_INITIALIZATION_ENCRYPTION_NOT_READY', 503],
    ['YIDA_OWNER_HTTP_UNAVAILABLE', 503], ['UNEXPECTED_GATEWAY_ERROR', 500],
  ] as const)('recovers the original receipt after %s without retesting', async (code, status) => {
    await prepare()
    reply(refuse(code, status))
    await click('sp-rotation-submit')
    expect(q('sp-rotation-submit').textContent).toContain('重试原请求')
    expect(q('sp-rotation-error').textContent).toContain('未收到可确认的结果')
    const request = sent()[0]
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000)
    reply(ok({ commandId: request.commandId, targetRef: id(2), credentialGeneration: 3 }), ok(enabled), ...lists(3))
    await click('sp-rotation-submit')
    expect(sent()).toEqual([request, request])
    expect(sent('/connection-test')).toHaveLength(1)
    expect(q('sp-rotation-success').textContent).toContain('第 3 代')
  })

  it('keeps the receipt and form reference if multiple targets are switched off during refresh', async () => {
    await prepare()
    acceptChange()
    reply(ok({ ...initialized, multiTargetEnabled: false }))
    await click('sp-rotation-submit')
    expect(calls().at(-1)).toBe('GET /initialization')
    expect(q('sp-rotation-success').textContent).toContain(id(2))
    expect(find('sp-rotation-submit')).toBeNull()
  })

  it('preserves the confirmed result when access ends during the list refresh', async () => {
    await prepare()
    acceptChange()
    reply(refuse('UNAUTHORIZED', 401))
    await click('sp-rotation-submit')
    expect(find('sp-rotation')).toBeNull()
    expect(q(project + '-state').textContent).toMatch(/凭据已更换.*重新登录.*对账/)
    expect(sent()).toHaveLength(1)
  })

  it.each([
    ['DISABLED', 403, '开关已关闭'], ['DENIED', 403, '只有登记的负责人'], ['INPUT', 400, '无法识别更换信息'],
    ['CONFLICT', 409, '表单登记状态'],
    ['TARGET_UNAVAILABLE', 409, '凭据不可用'], ['GENERATION_CHANGED', 409, '已在别处更换'],
    ['CONNECTION_REVOKED', 409, '连接已失效'], ['APP_MISMATCH', 409, '另一个宜搭应用'],
    ['ORGANIZATION_MISMATCH', 409, '组织信息不一致'], ['EXECUTOR_MISMATCH', 409, '执行人与所选连接不一致'],
    ['CONNECTION_TEST_REQUIRED', 409, '重新测试，通过后在 15 分钟内提交'], ['SAME_CREDENTIALS', 409, '完全相同'],
    ['SENDING_IN_PROGRESS', 409, '按派送恢复手册核对，结果不明切勿重发'], ['OPEN_AUTHORIZATIONS', 409, '最后一份授权过期满 5 分钟'],
    ['COMMAND_CONFLICT', 409, '编号已用于'],
  ] as const)('explains %s and how to proceed', async (suffix, status, sentence) => {
    await prepare()
    reply(refuse('YIDA_INITIALIZATION_' + suffix, status))
    await click('sp-rotation-submit')
    const note = suffix === 'DENIED' ? q(project + '-state') : q('sp-rotation-error')
    expect(note.textContent).toContain(sentence)
    expect(note.textContent).not.toContain('YIDA_')
    expect(find('sp-rotation-success')).toBeNull()
    if (suffix === 'CONNECTION_TEST_REQUIRED') expect(q('sp-rotation-submit').disabled).toBe(true)
    if (suffix === 'DENIED') expect(find('sp-target-rotate-1')).toBeNull()
    expect(sent()).toHaveLength(1)
  })

  it.each([
    ['UNAUTHORIZED', 401, '登录已过期'], ['NOT_FOUND', 404, '核对后端版本'],
    ['YIDA_OWNER_HTTP_INPUT', 400, '无法读取本次请求'], ['YIDA_OWNER_HTTP_DENIED', 403, '登录正确的组织'],
  ] as const)('shows the next step on HTTP refusal %s, including after the owner session ends', async (code, status, text) => {
    await prepare()
    reply(refuse(code, status))
    await click('sp-rotation-submit')
    expect(root.textContent).toContain(text)
    expect(find('sp-rotation-success')).toBeNull()
  })

  it('uses the existing leave question, protects unsaved input and clears it on an agreed leave', async () => {
    await prepare()
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const input = q('sp-rotation-executor')
    const beforeUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(beforeUnload)
    expect(beforeUnload.defaultPrevented).toBe(true)
    await click(project + '-toggle')
    expect(ask).toHaveBeenCalledWith('宜搭配置还没有保存，离开会丢失。确定离开吗？')
    expect(input.value).toBe(executor)
    useLocale().setLocale('en')
    await nextTick()
    expect(q('sp-rotation').textContent).toContain('Re-enter the full DingTalk executor ID')
    ask.mockReturnValue(true)
    await click('sp-rotation-cancel')
    expect(ask).toHaveBeenLastCalledWith(expect.stringContaining('Leave anyway?'))
    expect(input.value).toBe('')
    expect(find('sp-rotation')).toBeNull()
    expect(sent()).toEqual([])
  })

  it('guards the sheet while submitting and warns about losing same-request recovery until confirmed', async () => {
    const sheet = ref<InstanceType<typeof StockPreparationYidaTargets>>()
    reply(ok(enabled), ...lists())
    app = createApp(() => h(StockPreparationYidaTargets, {
      ref: sheet, sheetId: 'sheet1', fields, views: [], selectedIds: [], labels: {}, openSettingsOnEntry: true,
    }))
    app.mount(root)
    await flush()
    await prepareChange()
    expect(sheet.value!.rotationUnresolved).toBe(false)
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
    let finish!: (value: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    await click('sp-rotation-submit')
    expect(sheet.value!.rotationUnresolved).toBe(true)
    expect(sheet.value!.mayLeave()).toBe(false)
    expect(ask).not.toHaveBeenCalled()
    finish(refuse('YIDA_INITIALIZATION_UNAVAILABLE', 503))
    await flush()
    expect(sheet.value!.rotationUnresolved).toBe(true)
    expect(sheet.value!.mayLeave()).toBe(false)
    expect(ask).toHaveBeenCalledWith(expect.stringMatching(/结果尚未确认.*离开后将无法重试原请求/))
    useLocale().setLocale('en')
    await click('sp-rotation-cancel')
    expect(ask).toHaveBeenLastCalledWith(expect.stringMatching(/unknown.*retrying the same request/))
    acceptChange()
    reply(ok(enabled), ...lists(3))
    await click('sp-rotation-submit')
    expect(sent()).toEqual([sent()[0], sent()[0]])
    expect(sheet.value!.rotationUnresolved).toBe(false)
    expect(sheet.value!.mayLeave()).toBe(true)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it.each(['revocation', 'expiry'])('keeps a superseded grant out of the send queue and its row reserved until %s', async release => {
    const sending = { ...enabled, sendEnabled: true }
    reply(ok(sending), ...lists())
    app = createApp(() => h(StockPreparationYidaTargets, {
      sheetId: 'sheet1', fields, views: [], selectedIds: ['record1'], labels: {}, openSettingsOnEntry: true,
    }))
    app.mount(root)
    await flush()
    await click('sp-target-pick-1')
    expect(q('sp-target-pick-1').checked).toBe(true)
    const grant = approval(1)
    reply(ok({ matched: true, draft: draft(1) }), ok(preview(1)), ok({ ...grant, reused: false }, 201))
    await click('sp-target-preview')
    await click('sp-approve-check')
    await click('sp-approve')
    expect(q('sp-target-send-approved').disabled).toBe(false)
    await choose(1)
    reply(ok({ ...savedTest, formRead: { outcome: 'ok', fields: catalog(1).fields } }))
    await click('sp-rotation-test')
    await type('sp-rotation-executor', executor)
    await click('sp-rotation-confirm')
    acceptChange()
    reply(ok(sending), ok({ ...list([1]), targets: [{ ...target(1), credentialGeneration: 2 }] }), ok(settingsList([setting(1)])))
    await click('sp-rotation-submit')
    expect(sent()[0].expectedGeneration).toBe(1)
    await click('sp-rotation-done')
    expect(q('sp-target-pick-1').checked).toBe(false)
    expect(q('sp-target-send-approved').disabled).toBe(true)
    expect(q('sp-batch-group-history').textContent).toContain(grant.grantId)
    expect(find('sp-send')).toBeNull()
    reply(ok({ approval: { ...grant, status: 'expired', remainingAttempts: 0 }, delivery: null }))
    await click('sp-observe')
    expect(q('sp-batch-group-history').textContent).toContain('撤销或等到原授权到期')
    await click('sp-target-pick-1')
    await click('sp-target-preview')
    expect(sent('/preview')).toHaveLength(1)
    expect(q('sp-batch-counts').textContent).toContain('重复 1')
    expect(q('sp-revoke').disabled).toBe(false)
    if (release === 'revocation') {
      reply(ok({ ...grant, status: 'revoked', revoked: true, remainingAttempts: 0, reused: false }))
      await click('sp-revoke')
      expect(sent('/approvals/' + grant.grantId + '/revoke')).toHaveLength(1)
    } else {
      vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt)
    }
    reply(ok({ matched: true, draft: draft(1) }), ok(preview(1)))
    await click('sp-target-preview')
    expect(q('sp-batch-counts').textContent).toContain('可授权 1')
    expect(q('sp-approve-check').checked).toBe(false)
    expect(sent('/approvals')).toHaveLength(1)
    expect(sent('/submissions')).toEqual([])
  })
})
