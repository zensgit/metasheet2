import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import AuthorizationAuditFeed from '../src/components/AuthorizationAuditFeed.vue'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', () => ({ apiFetch: fetchMock }))
const flush = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
const EMPTY_LABEL = '默认账户与权限资源'
const HINT = '安全动作验证和管理员登录许可命令需在资源类型中单独选择。结果为空不代表没有发生。'
const MISSING_ACTOR = '\u2014'

function mountFeed() {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(AuthorizationAuditFeed)
  app.mount(host)
}

async function openFeed() {
  const details = host!.querySelector('details') as HTMLDetailsElement
  details.open = true
  details.dispatchEvent(new Event('toggle'))
  await flush()
}

function resourceSelect() {
  return host!.querySelector('select[aria-label="资源类型"]') as HTMLSelectElement
}

function actionSelect() {
  return host!.querySelector('select[aria-label="动作"]') as HTMLSelectElement
}

function setSelect(select: HTMLSelectElement, value: string) {
  select.value = value
  select.dispatchEvent(new Event('change'))
}

function optionValues(select: HTMLSelectElement) {
  return [...select.options].map((option) => option.value)
}

function optionLabel(select: HTMLSelectElement, value: string) {
  return [...select.options].find((option) => option.value === value)?.textContent?.trim() ?? ''
}

function clickText(text: string) {
  const button = [...host!.querySelectorAll('button')].find((item) => item.textContent?.includes(text))
  if (!button) throw new Error(`missing button ${text}`)
  ;(button as HTMLButtonElement).click()
}

function paramsOf(url: string) {
  return new URL(url, 'http://localhost').searchParams
}

function feedItem(overrides: Record<string, unknown> = {}) {
  return {
    created_at: '2026-03-01T00:00:00.000Z',
    actor_id: 'fixture-actor',
    resource_type: 'permission',
    action: 'grant',
    resource_id: 'fixture-target',
    action_details: { operationKind: 'fixture.grant' },
    source: 'audit_logs',
    source_id: 'fixture-1',
    ...overrides,
  }
}

function feedOk(items: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data: { total: items.length, page: 1, pageSize: 20, items, ...extra } }),
  }
}

function feedFail(status: number, message: string) {
  return {
    ok: false,
    status,
    json: async () => ({
      ok: false,
      error: { message },
      data: { items: [feedItem({ actor_id: 'fixture-should-not-render', source_id: `err-${status}` })] },
    }),
  }
}

function setField(selector: string, value: string) {
  const input = host!.querySelector(selector) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input'))
}

async function withCsvDownload(run: () => Promise<void>) {
  const create = URL.createObjectURL
  const revoke = URL.revokeObjectURL
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    await run()
  } finally {
    click.mockRestore()
    URL.createObjectURL = create
    URL.revokeObjectURL = revoke
  }
}

async function chooseResourceAndAction(resourceValue: string, actionValue: string) {
  setSelect(resourceSelect(), resourceValue)
  await flush()
  setSelect(actionSelect(), actionValue)
  await flush()
}

async function queryListAndCsv() {
  const listIndex = fetchMock.mock.calls.length
  clickText('查询权限审计')
  await flush()
  const listUrl = String(fetchMock.mock.calls[listIndex][0])
  fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['csv']) })
  const csvIndex = fetchMock.mock.calls.length
  await withCsvDownload(async () => {
    clickText('导出权限审计 CSV')
    await flush()
  })
  const csvUrl = String(fetchMock.mock.calls[csvIndex][0])
  return { listUrl, csvUrl, list: paramsOf(listUrl), csv: paramsOf(csvUrl) }
}
type Filters = { resourceType: string; action: string; q: string; from: string; to: string }
const applied: Filters = {
  resourceType: 'org-profile', action: 'create', q: 'alpha', from: '2026-03-01', to: '2026-03-31',
}
const draft: Filters = {
  resourceType: 'user', action: 'update', q: 'beta', from: '2026-04-01', to: '2026-04-30',
}

async function fillFilters(filters: Filters) {
  await chooseResourceAndAction(filters.resourceType, filters.action)
  setField('input[type="search"]', filters.q)
  setField('input[aria-label="开始日期"]', filters.from)
  setField('input[aria-label="结束日期"]', filters.to)
}

function lastParams() {
  return Object.fromEntries(paramsOf(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])))
}

async function exportParams() {
  fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['csv']) })
  await withCsvDownload(async () => {
    clickText('导出权限审计 CSV')
    await flush()
  })
  return lastParams()
}

let host: HTMLDivElement | undefined
let app: ReturnType<typeof createApp> | undefined
afterEach(() => { app?.unmount(); host?.remove(); fetchMock.mockReset() })

describe('authorization audit panel', () => {
  it('opens the unified feed, renders a text actor, and uses the same filters for CSV', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: { total: 1, page: 1, items: [{ created_at: '2026-01-02', actor_id: 'actor-text-id', resource_type: 'legacy-permission', action: 'revoke', resource_id: 'target', action_details: { operationKind: 'legacy.revoke' }, source: 'authorization_operation', source_id: 'actor:uuid' }] } }) })
    host = document.createElement('div'); document.body.appendChild(host); app = createApp(AuthorizationAuditFeed); app.mount(host)
    const details = host.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); await flush()
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/admin/audit-activity?')
    expect(host.textContent).toContain('actor-text-id'); expect(host.textContent).toContain('legacy.revoke')
    const select = host.querySelector('select[aria-label="资源类型"]') as HTMLSelectElement
    select.value = 'legacy-permission'; select.dispatchEvent(new Event('change'))
    const search = host.querySelector('input[type="search"]') as HTMLInputElement
    search.value = 'actor-text-id'; search.dispatchEvent(new Event('input'))
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: { items: [], total: 0, page: 1 } }) })
    const queryButton = [...host.querySelectorAll('button')].find(item => item.textContent?.includes('查询权限审计'))!
    queryButton.click(); await flush()
    expect(String(fetchMock.mock.calls[1][0])).toContain('resourceType=legacy-permission')
    expect(String(fetchMock.mock.calls[1][0])).toContain('q=actor-text-id')
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => 'blob:test'); URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['csv']) })
      const button = [...host.querySelectorAll('button')].find(item => item.textContent?.includes('导出权限审计 CSV'))!
      button.click(); await flush()
      const exportUrl = String(fetchMock.mock.calls[2][0])
      expect(exportUrl).toContain('/api/admin/audit-activity/export.csv?')
      expect(exportUrl).toContain('resourceType=legacy-permission'); expect(exportUrl).toContain('q=actor-text-id')
      expect(click).toHaveBeenCalled()
    } finally { click.mockRestore(); URL.createObjectURL = create; URL.revokeObjectURL = revoke }
  })

  it('lists only the two new resources and keeps the original action set on the default resource', async () => {
    mountFeed()
    const resource = resourceSelect()
    expect(optionValues(resource)).toEqual([
      '',
      'permission',
      'legacy-permission',
      'permission-template',
      'user-role',
      'user-namespace-admission',
      'user',
      'org-profile',
      'user-security-action',
      'admin_login_grant_command',
    ])
    expect(optionLabel(resource, '')).toBe(EMPTY_LABEL)
    expect(optionLabel(resource, 'user-security-action')).toBe('安全动作验证')
    expect(optionLabel(resource, 'admin_login_grant_command')).toBe('管理员登录许可命令')
    expect(optionLabel(resource, 'org-profile')).toBe('企业信息')
    expect(host!.textContent).toContain(HINT)
    expect(optionValues(actionSelect())).toEqual(['', 'grant', 'revoke', 'update'])
    setSelect(resource, 'permission')
    await flush()
    expect(optionValues(actionSelect())).toEqual(['', 'grant', 'revoke', 'update'])
    setSelect(resource, 'user-security-action')
    await flush()
    expect(optionValues(actionSelect())).toEqual(['', 'security_action_verify'])
    setSelect(resource, 'admin_login_grant_command')
    await flush()
    expect(optionValues(actionSelect())).toEqual(['', 'admin_login_grant_enable'])
    setSelect(resource, 'org-profile')
    await flush()
    expect(optionValues(actionSelect())).toEqual(['', 'create', 'update'])
  })

  it('clears an incompatible action when the resource changes and does not query until the button', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const resource = resourceSelect()
    const action = actionSelect()
    setSelect(resource, 'user-security-action')
    await flush()
    setSelect(action, 'security_action_verify')
    await flush()
    setSelect(resource, 'legacy-permission')
    await flush()
    expect(actionSelect().value).toBe('')
    expect(optionValues(actionSelect())).not.toContain('security_action_verify')

    setSelect(resource, 'user-security-action')
    await flush()
    setSelect(actionSelect(), 'security_action_verify')
    await flush()
    setSelect(resource, '')
    await flush()
    expect(actionSelect().value).toBe('')
    expect(optionValues(actionSelect())).toEqual(['', 'grant', 'revoke', 'update'])

    setSelect(resource, 'admin_login_grant_command')
    await flush()
    setSelect(actionSelect(), 'admin_login_grant_enable')
    await flush()
    setSelect(resource, 'user-security-action')
    await flush()
    expect(actionSelect().value).toBe('')
    expect(optionValues(actionSelect())).toEqual(['', 'security_action_verify'])
    expect(optionValues(actionSelect())).not.toContain('admin_login_grant_enable')

    setSelect(resource, 'user-role')
    await flush()
    setSelect(actionSelect(), 'grant')
    await flush()
    setSelect(resource, 'permission')
    await flush()
    expect(actionSelect().value).toBe('grant')

    setSelect(resource, 'user-security-action')
    await flush()
    expect(actionSelect().value).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends the same fixture filters for the list and the CSV, including an empty action', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([
      feedItem({
        actor_id: 'fixture-audit-logs-actor',
        resource_type: 'user-security-action',
        action: 'security_action_verify',
        resource_id: 'user:fixture-security-target',
        action_details: { operationKind: 'fixture.security' },
        source: 'audit_logs',
        source_id: 'fixture-audit-1',
      }),
      feedItem({
        actor_id: 'fixture-operation-actor',
        resource_type: 'admin_login_grant_command',
        action: 'admin_login_grant_enable',
        resource_id: 'user:fixture-grant-target',
        action_details: { operationKind: 'fixture.grant' },
        source: 'authorization_operation',
        source_id: 'fixture-op-1',
      }),
    ], { total: 2 }))
    mountFeed()
    await openFeed()
    expect(host!.textContent).toContain('fixture-audit-logs-actor')
    expect(host!.textContent).toContain('fixture-operation-actor')
    expect(host!.textContent).toContain('fixture.security')
    expect(host!.textContent).toContain('fixture.grant')
    expect(host!.textContent).not.toContain('生产记录')

    const resource = resourceSelect()
    setSelect(resource, 'user-security-action')
    await flush()
    setSelect(actionSelect(), 'security_action_verify')
    setField('input[type="search"]', 'fixture&actor')
    setField('input[aria-label="开始日期"]', '2026-02-01')
    setField('input[aria-label="结束日期"]', '2026-02-28')
    fetchMock.mockResolvedValueOnce(feedOk([feedItem({
      actor_id: 'fixture-matched-actor',
      resource_type: 'user-security-action',
      action: 'security_action_verify',
      source: 'audit_logs',
      source_id: 'fixture-match-1',
    })]))
    clickText('查询权限审计')
    await flush()
    const listUrl = String(fetchMock.mock.calls[1][0])
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(listUrl).not.toContain('/api/audit-logs')
    const list = paramsOf(listUrl)
    expect(list.get('resourceType')).toBe('user-security-action')
    expect(list.get('action')).toBe('security_action_verify')
    expect(list.get('q')).toBe('fixture&actor')
    expect(list.get('from')).toBe('2026-02-01')
    expect(list.get('to')).toBe('2026-02-28')
    expect(list.get('page')).toBe('1')
    expect(list.get('pageSize')).toBe('20')
    expect(host!.textContent).toContain('fixture-matched-actor')

    const create = URL.createObjectURL
    const revoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['fixture-csv']) })
      clickText('导出权限审计 CSV')
      await flush()
      const csvUrl = String(fetchMock.mock.calls[2][0])
      expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
      const csv = paramsOf(csvUrl)
      for (const key of ['resourceType', 'action', 'q', 'from', 'to']) {
        expect(csv.get(key)).toBe(list.get(key))
      }
      expect(csv.get('limit')).toBe('5000')
      expect(csv.get('page')).toBeNull()
      expect(csv.get('pageSize')).toBeNull()
    } finally {
      click.mockRestore()
      URL.createObjectURL = create
      URL.revokeObjectURL = revoke
    }

    setSelect(actionSelect(), '')
    fetchMock.mockResolvedValueOnce(feedOk([]))
    clickText('查询权限审计')
    await flush()
    const emptyAction = paramsOf(String(fetchMock.mock.calls[3][0]))
    expect(emptyAction.get('resourceType')).toBe('user-security-action')
    expect(emptyAction.has('action')).toBe(false)

    setSelect(resource, 'user')
    await flush()
    setSelect(actionSelect(), 'update')
    fetchMock.mockResolvedValueOnce(feedOk([]))
    clickText('查询权限审计')
    await flush()
    const original = paramsOf(String(fetchMock.mock.calls[4][0]))
    expect(original.get('resourceType')).toBe('user')
    expect(original.get('action')).toBe('update')
    expect(original.get('action')).not.toBe('security_action_verify')
  })

  it('shows an em dash when the fixture has no actor and does not borrow a target id', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([
      feedItem({ actor_id: 'fixture-present-actor', source_id: 'fixture-present' }),
      feedItem({
        actor_id: null,
        resource_id: 'user:fixture-target-99',
        action_details: { userId: 'meta-user-77' },
        meta: { userId: 'meta-user-77' },
        source: 'authorization_operation',
        source_id: 'fixture-missing-actor',
      }),
    ]))
    mountFeed()
    await openFeed()
    const rows = host!.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0].children[1]?.textContent?.trim()).toBe('fixture-present-actor')
    const missing = rows[1].children[1]?.textContent?.trim()
    expect(missing).toBe(MISSING_ACTOR)
    expect(missing).not.toContain('fixture-target-99')
    expect(missing).not.toContain('meta-user-77')
    expect(missing).not.toContain('user:')
  })

  it('shows an alert without the empty state or rows when the fixture read returns 403', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(403, 'fixture read forbidden'))
    mountFeed()
    await openFeed()
    const alert = host!.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    expect(alert?.textContent?.trim()).toBe('fixture read forbidden')
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).not.toContain('暂无权限审计记录')
    expect(host!.textContent).not.toContain('fixture-should-not-render')
  })

  it('shows an alert without the empty state or rows when the fixture read returns 503', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture read unavailable'))
    mountFeed()
    await openFeed()
    const alert = host!.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    expect(alert?.textContent?.trim()).toBe('fixture read unavailable')
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).not.toContain('暂无权限审计记录')
    expect(host!.textContent).not.toContain('fixture-should-not-render')
  })

  it('shows the empty state only when a fixture read succeeds with zero rows', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([], { total: 0 }))
    mountFeed()
    await openFeed()
    expect(host!.querySelector('[role="alert"]')).toBeNull()
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).toContain('暂无权限审计记录')
  })

  it('drops the previous fixture rows when the next page fails', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([
      feedItem({ actor_id: 'fixture-page-one-actor', source_id: 'fixture-page-1' }),
    ], { total: 21, page: 1 }))
    mountFeed()
    await openFeed()
    expect(host!.textContent).toContain('fixture-page-one-actor')
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture page unavailable'))
    clickText('下一页')
    await flush()
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain('fixture page unavailable')
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).not.toContain('fixture-page-one-actor')
    expect(host!.textContent).not.toContain('暂无权限审计记录')
  })

  it('leaves the action parameter off the list and CSV when the resource changes from user-security-action to legacy-permission', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    await chooseResourceAndAction('user-security-action', 'security_action_verify')
    setSelect(resourceSelect(), 'legacy-permission')
    await flush()
    const { listUrl, csvUrl, list, csv } = await queryListAndCsv()
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(list.get('resourceType')).toBe('legacy-permission')
    expect(list.has('action')).toBe(false)
    expect(csv.get('resourceType')).toBe('legacy-permission')
    expect(csv.has('action')).toBe(false)
  })

  it('leaves the action parameter off the list and CSV when the resource changes from user-security-action to the empty resource', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    await chooseResourceAndAction('user-security-action', 'security_action_verify')
    setSelect(resourceSelect(), '')
    await flush()
    const { listUrl, csvUrl, list, csv } = await queryListAndCsv()
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(list.has('resourceType')).toBe(false)
    expect(list.has('action')).toBe(false)
    expect(csv.has('resourceType')).toBe(false)
    expect(csv.has('action')).toBe(false)
  })

  it('leaves the action parameter off the list and CSV when the resource changes from user-security-action to admin_login_grant_command', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    await chooseResourceAndAction('user-security-action', 'security_action_verify')
    setSelect(resourceSelect(), 'admin_login_grant_command')
    await flush()
    const { listUrl, csvUrl, list, csv } = await queryListAndCsv()
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(list.get('resourceType')).toBe('admin_login_grant_command')
    expect(list.has('action')).toBe(false)
    expect(csv.get('resourceType')).toBe('admin_login_grant_command')
    expect(csv.has('action')).toBe(false)
  })

  it('leaves the action parameter off the list and CSV when the resource changes from admin_login_grant_command to user-security-action', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    await chooseResourceAndAction('admin_login_grant_command', 'admin_login_grant_enable')
    setSelect(resourceSelect(), 'user-security-action')
    await flush()
    const { listUrl, csvUrl, list, csv } = await queryListAndCsv()
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(list.get('resourceType')).toBe('user-security-action')
    expect(list.has('action')).toBe(false)
    expect(csv.get('resourceType')).toBe('user-security-action')
    expect(csv.has('action')).toBe(false)
  })

  it('sends admin_login_grant_command and admin_login_grant_enable for the list and the CSV', async () => {
    fetchMock.mockResolvedValue(feedOk([]))
    mountFeed()
    await openFeed()
    await chooseResourceAndAction('admin_login_grant_command', 'admin_login_grant_enable')
    const { listUrl, csvUrl, list, csv } = await queryListAndCsv()
    expect(listUrl.startsWith('/api/admin/audit-activity?')).toBe(true)
    expect(csvUrl.startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(list.get('resourceType')).toBe('admin_login_grant_command')
    expect(list.get('action')).toBe('admin_login_grant_enable')
    expect(csv.get('resourceType')).toBe('admin_login_grant_command')
    expect(csv.get('action')).toBe('admin_login_grant_enable')
  })

  it('keeps the list alert without the empty state after a failed read and a successful CSV export', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture read unavailable'))
    mountFeed()
    await openFeed()
    expect(host!.querySelector('[role="alert"]')?.textContent?.trim()).toBe('fixture read unavailable')
    expect(host!.textContent).not.toContain('暂无权限审计记录')
    fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['csv']) })
    await withCsvDownload(async () => {
      clickText('导出权限审计 CSV')
      await flush()
    })
    expect(String(fetchMock.mock.calls[1][0]).startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    expect(host!.textContent).not.toContain('暂无权限审计记录')
    const alerts = [...host!.querySelectorAll('[role="alert"]')]
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.textContent?.trim()).toBe('fixture read unavailable')
  })

  it('shows an export alert and keeps the rows without the empty state when the CSV export returns 500', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([
      feedItem({ actor_id: 'fixture-export-row-actor', source_id: 'fixture-export-row' }),
    ]))
    mountFeed()
    await openFeed()
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(host!.textContent).toContain('fixture-export-row-actor')
    expect(host!.querySelector('[role="alert"]')).toBeNull()

    fetchMock.mockResolvedValueOnce(feedFail(500, 'fixture csv export rejected'))
    clickText('导出权限审计 CSV')
    await flush()
    expect(String(fetchMock.mock.calls[1][0]).startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    const alerts = [...host!.querySelectorAll('[role="alert"]')]
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.textContent?.trim()).toBe('导出权限审计失败')
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(host!.textContent).toContain('fixture-export-row-actor')
    expect(host!.textContent).not.toContain('暂无权限审计记录。')
    expect(host!.textContent).not.toContain('fixture csv export rejected')
    expect(host!.textContent).not.toContain('fixture-should-not-render')
  })

  it('shows only the export alert when the CSV export returns 500 after an empty successful read', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([], { total: 0 }))
    mountFeed()
    await openFeed()
    expect(host!.querySelector('[role="alert"]')).toBeNull()
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).toContain('暂无权限审计记录。')

    fetchMock.mockResolvedValueOnce(feedFail(500, 'fixture csv export rejected'))
    clickText('导出权限审计 CSV')
    await flush()
    expect(String(fetchMock.mock.calls[1][0]).startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    const alerts = [...host!.querySelectorAll('[role="alert"]')]
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.textContent?.trim()).toBe('导出权限审计失败')
    expect(alerts[0]?.textContent).not.toContain('fixture csv export rejected')
    expect(alerts[0]?.textContent).not.toContain('加载权限审计失败')
    const empty = [...host!.querySelectorAll('p')].find((el) => el.textContent?.includes('暂无权限审计记录。'))
    expect(empty).toBeTruthy()
    expect(empty).not.toBe(alerts[0])
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).not.toContain('fixture-should-not-render')
  })

  it('shows separate list and export alerts without the empty state when the read returns 503 and the CSV export returns 500', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture read unavailable'))
    mountFeed()
    await openFeed()
    expect(host!.querySelector('[role="alert"]')?.textContent?.trim()).toBe('fixture read unavailable')
    expect(host!.textContent).not.toContain('暂无权限审计记录。')

    fetchMock.mockResolvedValueOnce(feedFail(500, 'fixture csv export rejected'))
    clickText('导出权限审计 CSV')
    await flush()
    expect(String(fetchMock.mock.calls[1][0]).startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    const alerts = [...host!.querySelectorAll('[role="alert"]')]
    expect(alerts).toHaveLength(2)
    const listAlert = alerts.find((el) => el.textContent?.trim() === 'fixture read unavailable')
    const exportAlert = alerts.find((el) => el.textContent?.trim() === '导出权限审计失败')
    expect(listAlert).toBeTruthy()
    expect(exportAlert).toBeTruthy()
    expect(listAlert).not.toBe(exportAlert)
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
    expect(host!.textContent).not.toContain('暂无权限审计记录。')
    expect(host!.textContent).not.toContain('fixture csv export rejected')
    expect(host!.textContent).not.toContain('fixture-should-not-render')
  })

  it('clears the export alert after a later successful CSV export and keeps the list alert', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture read unavailable'))
    mountFeed()
    await openFeed()
    fetchMock.mockResolvedValueOnce(feedFail(500, 'fixture csv export rejected'))
    clickText('导出权限审计 CSV')
    await flush()
    const during = [...host!.querySelectorAll('[role="alert"]')]
    expect(during).toHaveLength(2)
    const listAlert = during.find((el) => el.textContent?.trim() === 'fixture read unavailable')
    const exportAlert = during.find((el) => el.textContent?.trim() === '导出权限审计失败')
    expect(listAlert).toBeTruthy()
    expect(exportAlert).toBeTruthy()
    expect(listAlert).not.toBe(exportAlert)

    fetchMock.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['csv']) })
    await withCsvDownload(async () => {
      clickText('导出权限审计 CSV')
      await flush()
    })
    expect(String(fetchMock.mock.calls[2][0]).startsWith('/api/admin/audit-activity/export.csv?')).toBe(true)
    const after = [...host!.querySelectorAll('[role="alert"]')]
    expect(after).toHaveLength(1)
    expect(after[0]?.textContent?.trim()).toBe('fixture read unavailable')
    expect(host!.textContent).not.toContain('导出权限审计失败')
    expect(host!.textContent).not.toContain('暂无权限审计记录。')
    expect(host!.querySelectorAll('tbody tr')).toHaveLength(0)
  })

  it('uses the filters captured at query time for both page directions and CSV until the next successful query', async () => {
    fetchMock.mockResolvedValue(feedOk([], { total: 25 }))
    mountFeed()
    await openFeed()
    await fillFilters(applied)
    let finish!: (result: ReturnType<typeof feedOk>) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    clickText('查询权限审计')
    await fillFilters(draft)
    finish(feedOk([feedItem()], { total: 25 }))
    await flush()

    expect(await exportParams()).toEqual({ ...applied, limit: '5000' })
    fetchMock.mockResolvedValueOnce(feedOk([], { total: 25, page: 2 }))
    clickText('下一页')
    await flush()
    expect(lastParams()).toEqual({ ...applied, page: '2', pageSize: '20' })
    clickText('上一页')
    await flush()
    expect(lastParams()).toEqual({ ...applied, page: '1', pageSize: '20' })
    expect(actionSelect().value).toBe(draft.action)

    clickText('查询权限审计')
    await flush()
    expect(await exportParams()).toEqual({ ...draft, limit: '5000' })
  })

  it('retains the last successful filters after a failed query, including the default before the first success', async () => {
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture unavailable'))
    mountFeed()
    await openFeed()
    await fillFilters(applied)
    expect(await exportParams()).toEqual({ limit: '5000' })

    fetchMock.mockResolvedValueOnce(feedOk([], { total: 25 }))
    clickText('查询权限审计')
    await flush()
    await fillFilters(draft)
    fetchMock.mockResolvedValueOnce(feedFail(503, 'fixture unavailable'))
    clickText('查询权限审计')
    await flush()
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('fixture unavailable')
    expect(await exportParams()).toEqual({ ...applied, limit: '5000' })

    fetchMock.mockResolvedValueOnce(feedOk([], { total: 25, page: 2 }))
    clickText('下一页')
    await flush()
    expect(lastParams()).toEqual({ ...applied, page: '2', pageSize: '20' })
  })

  it('keeps the newer successful query when an older response arrives last', async () => {
    fetchMock.mockResolvedValueOnce(feedOk([]))
    mountFeed()
    await openFeed()
    let finishOld!: (result: ReturnType<typeof feedOk>) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    setField('input[type="search"]', 'older')
    clickText('查询权限审计')
    setField('input[type="search"]', 'newer')
    fetchMock.mockResolvedValueOnce(feedOk([feedItem({ actor_id: 'newer-result' })]))
    clickText('查询权限审计')
    await flush()
    finishOld(feedOk([feedItem({ actor_id: 'older-result' })]))
    await flush()
    expect(host!.querySelector('tbody')?.textContent).toContain('newer-result')
    expect(await exportParams()).toEqual({ q: 'newer', limit: '5000' })
  })
})
