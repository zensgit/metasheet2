import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const require = createRequire(__filename)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const path = '/api/attendance/notification-deliveries'

const delivery = {
  id: 'newest', org_id: 'org-a', source_type: 'unscheduled_reminder',
  source_id: 'reminder', source_key: 'reminder-key', recipient_user_id: 'recipient',
  recipient_role: 'subject', channel: 'dingtalk_work_notification',
  status: 'outcome_unknown', attempt_count: 1,
}
const rows = [
  delivery,
  { ...delivery, id: 'previous', source_key: 'previous-key', channel: 'wecom_work_notification' },
  { ...delivery, id: 'failed', source_key: 'failed-key', status: 'failed' },
  { ...delivery, id: 'foreign', org_id: 'org-b' },
  { ...delivery, id: 'legacy', org_id: 'org-c', status: 'failed' },
]
const item = {
  id: 'newest', orgId: 'org-a', sourceType: 'unscheduled_reminder',
  sourceId: 'reminder', sourceKey: 'reminder-key', recipientUserId: 'recipient',
  recipientRole: 'subject', channel: 'dingtalk_work_notification', status: 'outcome_unknown',
  attemptCount: 1, nextAttemptAt: null, lastAttemptAt: null, claimedAt: null,
  claimExpiresAt: null, claimWorkerId: null, deliveredAt: null, lastError: null,
  payload: {}, createdAt: null, updatedAt: null,
}
const legacyCounters = { pending: 0, sending: 0, sent: 0, retrying: 0, failed: 1, skipped: 0 }
const counters = { ...legacyCounters, outcome_unknown: 2 }

const query = vi.fn(async (sql: string, params: unknown[] = []) => {
  if (sql.includes('FROM user_permissions')) {
    const granted = params[0] === 'admin' ? 'attendance:admin' : 'attendance:read'
    return params[1] === granted ? [{ ok: 1 }] : []
  }
  if (!sql.includes('FROM attendance_notification_deliveries')) return []

  expect(sql).toMatch(/WHERE org_id = \$1/)
  const orgRows = rows.filter(row => row.org_id === params[0])
  if (sql.includes('AS counter_rows')) {
    expect(sql.match(/WHERE org_id = \$1/g)).toHaveLength(2)
    expect(sql).toContain('ORDER BY updated_at DESC, created_at DESC, id DESC')
    expect(sql).toContain('ORDER BY page.updated_at DESC, page.created_at DESC, page.id DESC')
    const [, status, limit, offset] = params
    const matches = status ? orgRows.filter(row => row.status === status) : orgRows
    const page = matches.slice(Number(offset), Number(offset) + Number(limit))
    const counterRows = [...new Set(orgRows.map(row => row.status))]
      .map(status => ({ status, count: orgRows.filter(row => row.status === status).length }))
    return (page.length ? page : [{ id: null }]).map(row => ({
      ...row, matched: matches.length, counter_rows: counterRows,
    }))
  }
  const filtered = sql.includes('AND status = $2')
  const matches = filtered ? orgRows.filter(row => row.status === params[1]) : orgRows
  if (sql.includes('GROUP BY status')) {
    expect(params).toHaveLength(1)
    expect(filtered).toBe(false)
    return [...new Set(orgRows.map(row => row.status))]
      .map(status => ({ status, count: String(orgRows.filter(row => row.status === status).length) }))
  }
  if (sql.includes('AS total')) return [{ total: String(matches.length) }]
  const [limit, offset] = params.slice(filtered ? 2 : 1).map(Number)
  return matches.slice(offset, offset + limit)
})
type Response = {
  statusCode: number
  body: unknown
  status(code: number): Response
  json(body: unknown): Response
}
type Handler = (req: unknown, res: Response) => Promise<void>
let handler: Handler | undefined

beforeAll(async () => {
  vi.stubEnv('RBAC_BYPASS', 'false')
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', '')
  await plugin.activate({
    api: {
      database: { query },
      http: {
        addRoute(method: string, route: string, registered: Handler) {
          if (method === 'GET' && route === path) handler = registered
        },
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  })
})
afterAll(async () => {
  await plugin.deactivate()
  vi.unstubAllEnvs()
})

async function list(queryParams: Record<string, string | string[]> = {}, id = 'admin', orgId = 'org-a') {
  const res: Response = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
  query.mockClear()
  if (!handler) throw new Error('Notification delivery GET was not registered')
  await handler({ user: { id, orgId }, query: queryParams, headers: {} }, res)
  expect(query.mock.calls.every(([sql]) => /^SELECT\s/.test(sql.trim()))).toBe(true)
  const binds = query.mock.calls
    .filter(([sql]) => sql.includes('FROM attendance_notification_deliveries'))
    .map(([, params]) => params)
  return { status: res.statusCode, body: res.body, binds }
}

describe('attendance admin notification delivery list', () => {
  it('counts outcome_unknown across the organization independently of pagination', async () => {
    expect(await list({ status: 'all', page: '2', pageSize: '1' })).toEqual({
      status: 200,
      body: { ok: true, data: { items: [{ ...item, id: 'previous', sourceKey: 'previous-key', channel: 'wecom_work_notification' }], total: 3, page: 2, pageSize: 1, counters } },
      binds: [['org-a'], ['org-a', 1, 1], ['org-a']],
    })
  })

  it.each([
    ['outcome_unknown', 'outcome_unknown', item, 2],
    [' OUTCOME_UNKNOWN ', 'outcome_unknown', item, 2],
    ['failed', 'failed', { ...item, id: 'failed', sourceKey: 'failed-key', status: 'failed' }, 1],
  ] as const)('filters items and total by %s while keeping organization counters', async (raw, status, expectedItem, total) => {
    expect(await list({ status: raw, pageSize: '1' })).toEqual({
      status: 200,
      body: { ok: true, data: { items: [expectedItem], total, page: 1, pageSize: 1, counters } },
      binds: [['org-a', status], ['org-a', status, 1, 0], ['org-a']],
    })
  })

  it('keeps the six counters for an organization with no outcome_unknown rows', async () => {
    expect(await list({ status: 'outcome_unknown' }, 'admin', 'org-c')).toEqual({
      status: 200,
      body: { ok: true, data: { items: [], total: 0, page: 1, pageSize: 50, counters: legacyCounters } },
      binds: [['org-c', 'outcome_unknown'], ['org-c', 'outcome_unknown', 50, 0], ['org-c']],
    })
  })

  it.each([
    { status: 'all', page: '2', id: 'previous', total: 3, bind: null },
    { status: ' OUTCOME_UNKNOWN ', page: '2', id: 'previous', total: 2, bind: 'outcome_unknown' },
    { status: 'failed', page: '2', id: null, total: 1, bind: 'failed' },
  ])('reads one organization snapshot for $status including an empty page', async ({ status, page, id, total, bind }) => {
    const items = id ? [{ ...item, id, sourceKey: 'previous-key', channel: 'wecom_work_notification' }] : []
    expect(await list({ consistency: 'snapshot', status, page, pageSize: '1' })).toEqual({
      status: 200,
      body: { ok: true, data: { items, total, page: 2, pageSize: 1, counters } },
      binds: [['org-a', bind, 1, 1]],
    })
  })

  it('retains zero counters and the page-size cap for an empty snapshot', async () => {
    expect(await list({ consistency: 'snapshot', pageSize: '500' }, 'admin', 'empty')).toEqual({
      status: 200,
      body: { ok: true, data: { items: [], total: 0, page: 1, pageSize: 200, counters: { ...legacyCounters, failed: 0 } } },
      binds: [['empty', null, 200, 0]],
    })
  })

  it.each<Record<string, string | string[]>>([
    { consistency: 'other' }, { consistency: ['snapshot', 'snapshot'] },
    { status: ['failed', 'sent'] }, { page: 'abc' }, { page: '1.5' }, { pageSize: '0' },
    { pageSize: ['1', '2'] }, { page: '9007199254740991', pageSize: '2' },
  ])('rejects an invalid snapshot query before reading deliveries (%j)', async query => {
    expect(await list({ consistency: 'snapshot', ...query })).toEqual({
      status: 400,
      body: { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid delivery list query' } },
      binds: [],
    })
  })

  it('keeps the same reader permission check for snapshots', async () => {
    expect(await list({ consistency: 'snapshot' }, 'reader')).toEqual({
      status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } }, binds: [],
    })
  })

  it('rejects an invalid status before reading deliveries', async () => {
    expect(await list({ status: 'unknown' })).toEqual({
      status: 400,
      body: { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid delivery status filter' } },
      binds: [],
    })
  })

  it('denies a reader before reading deliveries', async () => {
    expect(await list({ status: 'outcome_unknown' }, 'reader')).toEqual({
      status: 403,
      body: { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } },
      binds: [],
    })
  })
})
