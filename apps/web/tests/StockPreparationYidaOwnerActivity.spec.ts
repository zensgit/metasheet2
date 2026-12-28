import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import StockPreparationYidaPreviewPanel from '../src/components/integration/stockPreparation/StockPreparationYidaPreviewPanel.vue'
import StockPreparationYidaProjectSettings from '../src/components/integration/stockPreparation/StockPreparationYidaProjectSettings.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { createYidaInitializationClient } from '../src/services/integration/yidaInitialization'
import { fields, initialized, list, ok, setting, settingsList, token } from './fixtures/yidaTargetSettings'

const ownerApi = '/api/integration/yida-owner-send/'
const setup = { ...initialized, status: 'ready', draft: null, savedConnectionsEnabled: false }
const entry = { occurredAt: '2026-12-28T03:00:00.000Z', operatorName: '合成甲', action: 'register_target', form: '表单 2', started: false }
const activity = { isMember: true, members: ['合成甲', '合成乙'], entries: [entry] }
const fetchSpy = vi.fn()
const membership = 'YIDA_OWNER_MEMBERSHIP_REQUIRED'
function refusal(code = 'YIDA_INITIALIZATION_DENIED', reason = '') {
  return new Response(JSON.stringify({ ok: false, error: { code } }),
    { status: 403, headers: { 'Content-Type': 'application/json', ...(reason ? { 'X-Yida-Owner-Reason': reason } : {}) } })
}
let app: App | undefined, root: HTMLDivElement
const find = (key: string) => root.querySelector<HTMLElement>(`[data-testid="${key}"]`)
const calls = () => fetchSpy.mock.calls.map(([url]) => url.slice(ownerApi.length))
async function flush() { for (let i = 0; i < 100; i++) await Promise.resolve(); await nextTick() }
async function mountSetup(status: Response, log?: Response) {
  fetchSpy.mockResolvedValueOnce(status)
  if (log) fetchSpy.mockResolvedValueOnce(log)
  app = createApp(StockPreparationYidaPreviewPanel)
  app.mount(root)
  await flush()
}
async function mountProject(status: Response, log: Response) {
  const replies = new Map([
    ['initialization', status], ['owner-activity', log], ['targets', ok(list([1]))], ['target-settings/list', ok(settingsList([setting(1)]))],
  ])
  fetchSpy.mockImplementation(async url => replies.get(url.slice(ownerApi.length)))
  app = createApp(StockPreparationYidaProjectSettings, {
    allowed: true, openingSheet: false, sheetBlocked: false, sheetError: false, projectNo: 'SYN', sheetId: 'sheet1',
    sheetStatus: 'active', isCurrent: () => true,
    api: { readYidaConfiguration: async () => ({ status: 'ready', sheetId: 'sheet1', viewId: 'view1', fields, views: [] }) },
  })
  app.mount(root)
  expect(fetchSpy).not.toHaveBeenCalled()
  find('stock-prep-project-yida-toggle')!.click()
  await flush()
}

beforeEach(() => {
  localStorage.setItem('auth_token', token)
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockReset()
  useLocale().setLocale('zh-CN')
  root = document.createElement('div')
  document.body.append(root)
})
afterEach(() => {
  app?.unmount()
  app = undefined
  root.remove()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('YiDa operators and configuration activity', () => {
  it('does not load or show activity for a pre-role or disabled server', async () => {
    await mountSetup(ok(setup))
    expect(calls()).toEqual(['initialization'])
    expect(find('sp-yida-owner-activity')).toBeNull()
    expect(root.textContent).not.toContain('角色管理')
  })

  it('shows the roster, guidance and last 100 actions with local time and display names only', async () => {
    const started = { ...entry, operatorName: null, action: 'start_reconciliation', form: null, started: true }
    await mountSetup(ok({ ...setup, ownerRoleEnabled: true }), ok({ ...activity, entries: [entry, ...Array(99).fill(started)] }))
    expect(calls()).toEqual(['initialization', 'owner-activity'])
    for (const [url, req] of fetchSpy.mock.calls) {
      expect(url).toMatch(/^\/api\/integration\/yida-owner-send\/(?:initialization|owner-activity)$/u)
      expect(req).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'omit', mode: 'same-origin',
        headers: { 'X-MetaSheet-Yida-Owner-Role-Version': '1' } })
      expect(req.body).toBeUndefined()
    }
    const section = find('sp-yida-owner-activity')!
    expect(section.textContent).toContain('2 人')
    expect(section.textContent).toContain('合成甲、合成乙')
    expect(section.textContent).toContain('平台管理员')
    expect(section.textContent).toContain('建议安排两人左右')
    expect(section.textContent).toContain('每行必须由批准人本人提交或重试')
    expect(section.textContent).toContain('不会改变钉钉执行人')
    expect(section.querySelector('a')!.getAttribute('href')).toMatch(/\/admin\/roles$/u)
    expect(section.querySelector('input, select')).toBeNull()
    expect(root.querySelector('#sp-yida-save-confirmation')!.textContent).toContain('登记账号固定，平台管理员可以更换负责人')
    const log = find('sp-yida-action-log')!
    expect(log.querySelector('summary')?.textContent).toContain('操作记录')
    expect(log.querySelectorAll('tbody tr')).toHaveLength(100)
    const [first, second] = log.querySelectorAll('tbody tr')
    expect(first.querySelector('time')?.getAttribute('datetime')).toBe(entry.occurredAt)
    expect(Array.from(first.querySelectorAll('td')).slice(1).map(cell => cell.textContent)).toEqual(['合成甲', '登记目标表单', '表单 2'])
    expect(second.textContent).toContain('姓名不可用')
    expect(second.textContent).toContain('发起对账 · 已发起')
    expect(log.textContent).toContain('请另行核对结果')
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('合成甲')
  })

  it('labels all fourteen actions without exposing their API codes', async () => {
    const actions = ['register_target', 'save_setting', 'enable_setting', 'disable_setting', 'create_connection',
      'replace_connection', 'revoke_connection', 'change_credential', 'start_reconciliation', 'finish_reconciliation_step',
      'abandon_reconciliation', 'save_setup_draft', 'discard_setup_draft', 'initialize']
    await mountSetup(ok({ ...setup, ownerRoleEnabled: true }), ok({ ...activity, entries: actions.map(action => ({ ...entry, action })) }))
    expect([...find('sp-yida-action-log')!.querySelectorAll('tbody td:nth-child(3)')].map(cell => cell.textContent)).toEqual([
      '登记目标表单', '保存推送配置', '启用推送配置', '停用推送配置', '新建连接', '更换连接凭据', '撤销连接', '更换表单凭据',
      '发起对账', '执行对账步骤', '放弃对账', '保存接入草稿', '丢弃接入草稿', '首次接入',
    ])
  })

  it('a platform admin without appointment reads an empty roster and log but cannot configure a target', async () => {
    await mountProject(refusal(undefined, membership), ok({ isMember: false, members: [], entries: [] }))
    expect(calls()).toEqual(['initialization', 'owner-activity'])
    expect(find('stock-prep-project-yida-state')?.textContent).toContain('你还不是宜搭负责人')
    expect(find('sp-target-reload')).toBeNull()
    const text = find('sp-yida-owner-activity')!.textContent
    expect(text).toContain('0 人')
    expect(text).toContain('目前无人负责')
    expect(text).toContain('暂无操作记录')
    expect(text).toContain('仍需获任命')
    expect(root.textContent).not.toMatch(/负责人账号|YIDA_/u)
  })

  it('a project member sees a single-operator warning and can refresh without changing settings', async () => {
    await mountProject(ok({ ...initialized, ownerRoleEnabled: true }), ok({ ...activity, members: ['合成甲'] }))
    expect(find('sp-target-edit-1')).not.toBeNull()
    expect(find('sp-yida-owner-activity')?.textContent).toContain('目前只有一人负责')
    fetchSpy.mockResolvedValueOnce(ok({ ...activity, members: ['合成乙', '合成乙'] }))
    find('sp-yida-owner-refresh-activity')!.click()
    await flush()
    expect(calls().at(-1)).toBe('owner-activity')
    expect(find('sp-yida-members')?.textContent).toBe('合成乙、合成乙')
    expect(find('sp-yida-owner-activity')?.textContent).not.toContain('目前只有一人')
    expect(fetchSpy).toHaveBeenCalledTimes(5)
    find('stock-prep-project-yida-toggle')!.click()
    await flush()
    expect(find('sp-yida-owner-activity')).toBeNull()
  })

  it.each([false, true])('retires project settings on membership loss during refresh (platform admin %s)', async admin => {
    await mountProject(ok({ ...initialized, ownerRoleEnabled: true }), ok(activity))
    expect(find('sp-target-edit-1')).not.toBeNull()
    fetchSpy.mockResolvedValueOnce(admin ? ok({ ...activity, isMember: false, members: ['合成乙'] }) : refusal(membership))
    find('sp-yida-owner-refresh-activity')!.click()
    await flush()
    expect(find('stock-prep-project-yida-state')?.dataset.state).toBe('membership-required')
    expect(find('sp-target-edit-1')).toBeNull()
    expect(find('sp-target-reload')).toBeNull()
    expect(find('sp-yida-members')?.textContent).toBe(admin ? '合成乙' : undefined)
    expect(calls().filter(path => path === 'owner-activity')).toHaveLength(2)
  })

  it('explains a missing appointment without disclosing activity when the read is also denied', async () => {
    await mountSetup(refusal(undefined, membership), refusal(membership))
    expect(find('sp-yida-status')?.textContent).toContain('你还不是宜搭负责人')
    expect(find('sp-yida-owner-activity')).toBeNull()
    expect(root.textContent).not.toMatch(/锚点 owner|YIDA_OWNER_|YIDA_INITIALIZATION_/u)
  })

  it('never treats an unknown header or a rejected sheet as an appointment decision', async () => {
    await mountSetup(refusal(undefined, 'SYN-PRIVATE'))
    expect(calls()).toEqual(['initialization'])
    expect(root.textContent).not.toMatch(/SYN-PRIVATE|你还不是宜搭负责人/u)
  })

  it('clears names immediately and drops a late refresh when the session changes', async () => {
    await mountSetup(ok({ ...setup, ownerRoleEnabled: true }), ok(activity))
    expect(root.textContent).toContain('合成甲')
    let finish!: (response: Response) => void
    fetchSpy.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    find('sp-yida-owner-refresh-activity')!.click()
    await flush()
    notifyAuthPrincipalChange()
    await flush()
    expect(fetchSpy.mock.calls.at(-1)![1].signal.aborted).toBe(true)
    expect(root.textContent).not.toContain('合成甲')
    finish(ok(activity))
    await flush()
    expect(root.textContent).not.toContain('合成甲')
  })

  it('clears a previously visible log when the next read refuses the former member', async () => {
    await mountSetup(ok({ ...setup, ownerRoleEnabled: true }), ok(activity))
    expect(root.textContent).toContain('合成甲')
    fetchSpy.mockResolvedValueOnce(refusal(membership))
    find('sp-yida-owner-refresh-activity')!.click()
    await flush()
    expect(root.textContent).not.toContain('合成甲')
    expect(find('sp-yida-status')?.textContent).toContain('你还不是宜搭负责人')
    expect(find('sp-yida-action-log')).toBeNull()
  })

  it.each([
    { members: [''] }, { isMember: 'true' }, { entries: Array(101).fill(entry) }, { entries: [{ ...entry, action: 'toString' }] },
    { entries: [{ ...entry, occurredAt: 'yesterday' }] }, { entries: [{ ...entry, form: 'SYN-PRIVATE' }] },
    { entries: [{ ...entry, operatorId: 'SYN-PRIVATE' }] }, { entries: [{ ...entry, started: 1 }] }, { ownerId: 'SYN-PRIVATE' },
  ])('rejects malformed activity response %#', async change => {
    const client = createYidaInitializationClient()
    fetchSpy.mockResolvedValueOnce(ok({ ...activity, ...change }))
    try { await expect(client.readOwnerActivity()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' }) }
    finally { client.dispose() }
  })

  it.each([false, 1, 'true'])('accepts only literal true when ownerRoleEnabled is present (%s)', async ownerRoleEnabled => {
    const client = createYidaInitializationClient()
    fetchSpy.mockResolvedValueOnce(ok({ ...setup, ownerRoleEnabled }))
    try { await expect(client.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' }) }
    finally { client.dispose() }
  })
})
