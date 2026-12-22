/**
 * AOI-12 (attendance org isolation, decision D15 (a)) — cancel-round decisions and the session org,
 * through the running server and PostgreSQL.
 *
 * With session-org enforcement on, the approval service refuses approve, reject and revoke on a cancel
 * round whose original document is an attendance request, unless the dispatch comes from the
 * cancel-round entry port: the host port behind the attendance routes, which resolve the row in the
 * caller's session org first. The four doors that reach the service:
 *   G1  the attendance cancel-round routes (entry port)   keep deciding, in both switch states;
 *   G2  POST /api/approvals/:id/actions                   refused under enforcement;
 *   G3  POST /api/approval-card-deliveries/:id/actions    refused under enforcement;
 *   G4  the card stream callback                          refused under enforcement, and the card says so.
 * The legacy approve / reject routes and the inbox decision already refuse a cancel round; they are
 * kept here as closed controls, compared across the two switch states.
 * Under enforcement the refusal has no exception: not for a caller holding the admin role (A1b), not
 * for anything a request carries (A2, A3, A13). The door that stays open, G1, finds the request in
 * the caller's session org only (A14). A15 pins a known limit as it stands: on a request whose org is
 * neither a UUID nor 'default', an approve at the central or the card door sends neither the instance
 * row lock nor the gate's identification read, is not decided and writes nothing; a reject is refused.
 * A16 (AOI-14): a round whose row no longer names its engine instance (made by SQL only) is refused
 * too, with nothing committed; B7 is its switch-off control, decided as before.
 *
 * Enforcement is flipped the way a deployment flips it: the switch plus a re-activation of the plugin
 * (which reads the switch at activation). The core reads it per dispatch. The few rows that change
 * only the switch text call the service directly and never enter the plugin; the one that deletes the
 * variable (A13) decides on the central route, which is a core route.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE as REFUSED_CODE,
  CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE as REFUSED_MESSAGE,
  grantCancelRoundEntryPortDispatchV1,
  isCancelRoundEntryPortDispatchV1,
} from '../../src/approvals/approval-cancel-round-central-decision-gate'
import {
  APPROVAL_CANCEL_ROUND_WORKFLOW_KEY,
  ATTENDANCE_APPROVAL_WORKFLOW_KEY,
} from '../../src/attendance/w4c3b-central-approval-hooks'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_CANCEL_ROUND_DECISION_REAL_DATABASE_REQUIRED')

const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}

type ProductModule = typeof import('../../src/services/ApprovalProductService')
type CallbackModule = typeof import('../../src/integrations/dingtalk/interactive-card-callback')
type DeliveriesModule = typeof import('../../src/integrations/dingtalk/approval-card-deliveries')
type PoolModule = typeof import('../../src/integration/db/connection-pool')
type SecretsModule = typeof import('../../src/security/encrypted-secrets')
type CardUpdate = import('../../src/integrations/dingtalk/interactive-card-update').DingTalkApprovalCardTerminalUpdate
type FixtureUser = { userId: string; token: string }
type Round = { requestId: string; documentId: string; roundId: string; engineInstanceId: string }
type Reply = { status: number; body: ReturnType<typeof JSON.parse>; raw: string }
type Recorded = { text: string; values: readonly unknown[] }

const fixture = createOnlinePunchDbFixture()
const { pool, orgId } = fixture
const RUN = randomUUID().slice(0, 8)
const CARD_LINK_SECRET = `aoi12-card-link-${randomUUID()}`
const STORED_CARD_LINK_SECRET = `aoi12-stored-card-link-${randomUUID()}`
const INTEGRATION = randomUUID()
const DIRECTORY_ACCOUNT = randomUUID()
const CORP = `aoi12_corp_${RUN}`
const CARD_OPERATOR = `aoi12_operator_${RUN}`
const IN_APP_TEXT = '请在应用内处理'

const ROW_LOCK = "SELECT * FROM approval_instances WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform' FOR UPDATE"
const IDENTIFICATION =
  'SELECT o.id, o.workflow_key, o.business_key FROM approval_rounds r JOIN approval_instances o ON o.id = r.document_id WHERE r.engine_instance_id = $1'
const ROW_LOCK_CLAUSE = /\bFOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i

let product: ProductModule
let callback: CallbackModule
let deliveries: DeliveriesModule
let pools: PoolModule
let secrets: SecretsModule

let admin: FixtureUser
let employee: FixtureUser
let approver: FixtureUser
let outsider: FixtureUser
let leaveTypeId = ''
let flowId = ''
// The same flow with the platform admin as its named approver: a round whose only seat is an admin's.
let adminFlowId = ''
let templateId = ''
let dayCounter = 0

const requestIds = new Set<string>()
const approvalIds = new Set<string>()
const deliveryIds = new Set<string>()

// The statement list of an entry-port reject under enforcement (A10), compared with the off list (B4).
let enforcedPortRejectStatements: string[] | null = null
// The closed doors' answers under enforcement (A9), compared with the off answers (B6).
let enforcedClosedDoors: Record<string, [number, unknown]> | null = null

const q = (sql: string, params?: unknown[]) => pool.query(sql, params)

function parseBody(raw: string) {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

async function http(
  method: string,
  route: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await fetch(fixture.getBaseUrl() + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const raw = await response.text()
  return { status: response.status, body: parseBody(raw), raw }
}

// Plugin routes always name the fixture org: with the switch off the org comes from the selector,
// with it on a selector equal to the session org is accepted.
const attendanceRoute = (path: string) => `/api/attendance/${path}?orgId=${orgId}`

async function activateAttendance(enforce: boolean) {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  const result = await http('POST', '/api/admin/plugins/plugin-attendance/enable', admin.token)
  expect(result.status, result.raw).toBe(200)
  expect(result.body.runtime?.status).toBe('active')
}

function nextWorkDate() {
  dayCounter += 1
  return new Date(Date.UTC(2032, 0, 1) + dayCounter * 86_400_000).toISOString().slice(0, 10)
}

/** Who asks for the leave, and who the flow names to decide it. Defaults: the employee, the approver's flow. */
type Parties = { requester?: FixtureUser; decider?: FixtureUser; flow?: string }

async function approvedLeave({ requester = employee, decider = approver, flow = flowId }: Parties = {}) {
  const create = await http('POST', attendanceRoute('requests'), requester.token, {
    workDate: nextWorkDate(),
    requestType: 'leave',
    leaveTypeId,
    minutes: 120,
    approvalFlowId: flow,
  })
  expect(create.status, create.raw).toBe(201)
  const requestId = create.body.data.request.id as string
  requestIds.add(requestId)
  const approve = await http('POST', attendanceRoute(`requests/${requestId}/approve`), decider.token, { comment: 'ok' })
  expect(approve.status, approve.raw).toBe(200)
  const row = await q('SELECT status, approval_instance_id FROM attendance_requests WHERE id = $1', [requestId])
  expect(row.rows[0]?.status).toBe('approved')
  const documentId = row.rows[0].approval_instance_id as string
  approvalIds.add(documentId)
  return { requestId, documentId }
}

/** A real pending cancel round over an approved attendance leave; the seat is the flow's named approver. */
async function pendingRound(parties: Parties = {}): Promise<Round> {
  const { requester = employee, decider = approver } = parties
  const leave = await approvedLeave(parties)
  const launch = await http('POST', attendanceRoute(`requests/${leave.requestId}/cancel-round`), requester.token, {})
  expect(launch.status, launch.raw).toBe(201)
  const round = launch.body.data.round as { roundId: string; engineInstanceId: string }
  approvalIds.add(round.engineInstanceId)
  const seats = await q('SELECT assignee_id FROM approval_assignments WHERE instance_id = $1 AND is_active = TRUE', [round.engineInstanceId])
  expect(seats.rows.map((row) => row.assignee_id)).toEqual([decider.userId])
  return { ...leave, roundId: round.roundId, engineInstanceId: round.engineInstanceId }
}

async function roundState(round: Pick<Round, 'engineInstanceId'> & Partial<Round>) {
  const result = await q(
    `SELECT (SELECT outcome FROM approval_rounds WHERE engine_instance_id = $1) AS outcome,
            (SELECT status FROM approval_instances WHERE id = $1) AS engine_status,
            (SELECT version FROM approval_instances WHERE id = $1) AS engine_version,
            (SELECT status FROM attendance_requests WHERE id::text = $2) AS request_status,
            (SELECT COUNT(*)::int FROM approval_records WHERE instance_id = $1) AS records,
            (SELECT COUNT(*)::int FROM approval_assignments WHERE instance_id = $1 AND is_active = TRUE) AS seats`,
    [round.engineInstanceId, round.requestId ?? null],
  )
  return result.rows[0] as {
    outcome: string | null
    engine_status: string
    engine_version: number
    request_status: string | null
    records: number
    seats: number
  }
}

// G1: the attendance routes.
const portDecide = (round: Round, token: string, action: 'approve' | 'reject', comment?: string) =>
  http('POST', attendanceRoute(`requests/${round.requestId}/cancel-round/actions`), token, {
    action,
    expectedRoundId: round.roundId,
    ...(comment ? { comment } : {}),
  })
const portWithdraw = (round: Round, token: string) =>
  http('POST', attendanceRoute(`requests/${round.requestId}/cancel-round/withdraw`), token, { expectedRoundId: round.roundId })

// G2: the central actions route.
const central = (engineInstanceId: string, token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  http('POST', `/api/approvals/${engineInstanceId}/actions`, token, body, headers)

function expectRefused(reply: Reply) {
  expect(reply.status, reply.raw).toBe(409)
  expect(reply.body?.error?.code).toBe(REFUSED_CODE)
  expect(reply.body?.error?.message).toBe(REFUSED_MESSAGE)
}

// G3 / G4: a sent card for the recipient's live seat on the round's own instance (the approver's, unless named).
async function sentDelivery(
  engineInstanceId: string,
  kind: 'work_notice_action_card' | 'interactive_card',
  recipient: FixtureUser = approver,
) {
  const seat = await q(
    `SELECT a.node_key, a.entry_epoch::int AS entry_epoch, i.current_node_key
       FROM approval_assignments a JOIN approval_instances i ON i.id = a.instance_id
      WHERE a.instance_id = $1 AND a.assignee_id = $2 AND a.is_active = TRUE AND a.entry_epoch IS NOT NULL`,
    [engineInstanceId, recipient.userId],
  )
  expect(seat.rows).toHaveLength(1)
  expect(seat.rows[0].node_key).toBe(seat.rows[0].current_node_key)
  const row = await deliveries.insertDingTalkApprovalCardDelivery(q, {
    instanceId: engineInstanceId,
    nodeKey: seat.rows[0].node_key as string,
    recipientUserId: recipient.userId,
    // Only the approver is linked as a card operator (the stream callback resolves the caller by it).
    recipientDingTalkUserId: recipient === approver ? CARD_OPERATOR : `${CARD_OPERATOR}_${recipient.userId.slice(0, 8)}`,
    deliveryKind: kind,
    integrationId: kind === 'interactive_card' ? INTEGRATION : null,
    entryEpoch: seat.rows[0].entry_epoch as number,
  })
  await deliveries.markDingTalkApprovalCardDeliverySent(q, row.id, `carrier_${row.id.slice(0, 8)}`)
  deliveryIds.add(row.id)
  return row.id
}

const linkTokenFor = (deliveryId: string) => createHmac('sha256', CARD_LINK_SECRET).update(deliveryId).digest('hex').slice(0, 32)

const cardDecide = (deliveryId: string, decision: 'approve' | 'reject', caller: FixtureUser = approver) =>
  http('POST', `/api/approval-card-deliveries/${deliveryId}/actions`, caller.token, {
    decision,
    t: linkTokenFor(deliveryId),
    comment: 'from the card',
  })

async function cardState(deliveryId: string) {
  const result = await q('SELECT card_state FROM dingtalk_approval_card_deliveries WHERE id = $1', [deliveryId])
  return result.rows[0]?.card_state as string
}

async function cardCallback(deliveryId: string) {
  const updates: CardUpdate[] = []
  const result = await callback.executeDingTalkApprovalCardCallback(
    {
      query: q,
      transaction: (work) => pools.poolManager.get().transaction(work),
      approvals: new product.ApprovalProductService(),
      cardUpdateSender: async (update) => {
        updates.push(update)
      },
    },
    {
      outTrackId: deliveryId,
      userId: CARD_OPERATOR,
      userIdType: 1,
      corpId: CORP,
      content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'], params: {} } }),
    },
  )
  return { result, updates }
}

/** The legacy approve / reject routes and the inbox decision, asked by the seated approver. */
async function closedDoors(round: Round) {
  const instance = await q(
    'SELECT version, published_definition_id, current_node_key FROM approval_instances WHERE id = $1',
    [round.engineInstanceId],
  )
  const seat = await q(
    'SELECT id, entry_epoch::int AS entry_epoch FROM approval_assignments WHERE instance_id = $1 AND is_active = TRUE',
    [round.engineInstanceId],
  )
  const version = Number(instance.rows[0].version)
  const legacyApprove = await http('POST', `/api/approvals/${round.engineInstanceId}/approve`, approver.token, { version })
  const legacyReject = await http('POST', `/api/approvals/${round.engineInstanceId}/reject`, approver.token, { version, comment: 'no' })
  const inbox = await http('POST', `/api/approvals/${round.engineInstanceId}/inbox-decision`, approver.token, {
    action: 'approve',
    expected: {
      version,
      definitionId: instance.rows[0].published_definition_id,
      nodeKey: instance.rows[0].current_node_key,
      entryEpoch: seat.rows[0].entry_epoch,
      assignmentId: seat.rows[0].id,
    },
  })
  const answers: Record<string, [number, unknown]> = {
    legacyApprove: [legacyApprove.status, legacyApprove.body?.error?.code],
    legacyReject: [legacyReject.status, legacyReject.body?.error?.code],
    inbox: [inbox.status, inbox.body?.error?.code],
  }
  return answers
}

const CLOSED_DOORS: Record<string, [number, unknown]> = {
  legacyApprove: [409, 'CANCEL_ROUND_OUTLET_FORBIDDEN'],
  legacyReject: [409, 'CANCEL_ROUND_OUTLET_FORBIDDEN'],
  // 404, not 403: the caller passes the inbox access check, and the instance is not an inbox document.
  inbox: [404, 'APPROVAL_DECISION_UNAVAILABLE'],
}

/**
 * Records every statement each connection sends while `work` runs: a call-through wrapper on the
 * driver's client, removed in `finally`.
 */
async function recordStatements<T>(work: () => Promise<T>): Promise<{ result: T; byClient: Recorded[][] }> {
  const lists = new Map<object, Recorded[]>()
  const prototype = Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const realQuery = prototype.query
  prototype.query = function recordingQuery(this: object, ...args: unknown[]) {
    const first = args[0]
    const config = typeof first === 'object' && first !== null ? (first as { text?: unknown; values?: unknown }) : null
    const text = typeof first === 'string' ? first : typeof config?.text === 'string' ? config.text : ''
    const values = Array.isArray(args[1]) ? args[1] : Array.isArray(config?.values) ? config.values : []
    const list = lists.get(this) ?? []
    lists.set(this, list)
    list.push({ text: text.replace(/\s+/g, ' ').trim(), values })
    return realQuery.apply(this, args)
  }
  try {
    const result = await work()
    return { result, byClient: [...lists.values()] }
  } finally {
    prototype.query = realQuery
  }
}

/** The one transaction that took the instance row lock of `engineInstanceId`: BEGIN .. COMMIT | ROLLBACK. */
function dispatchTransaction(byClient: Recorded[][], engineInstanceId: string): string[] {
  const isRowLock = (statement: Recorded) => statement.text === ROW_LOCK && statement.values[0] === engineInstanceId
  const holders = byClient.filter((list) => list.some(isRowLock))
  expect(holders, 'exactly one connection takes the instance row lock').toHaveLength(1)
  const list = holders[0]
  expect(list.filter(isRowLock), 'the row lock is taken once').toHaveLength(1)
  const lockAt = list.findIndex(isRowLock)
  let start = lockAt
  while (start >= 0 && !/^BEGIN\b/.test(list[start].text)) start -= 1
  let end = lockAt
  while (end < list.length && !/^(COMMIT|ROLLBACK)$/.test(list[end].text)) end += 1
  expect(start, 'the transaction start was recorded').toBeGreaterThanOrEqual(0)
  expect(end, 'the transaction end was recorded').toBeLessThan(list.length)
  return list.slice(start, end + 1).map((statement) => statement.text)
}

/** A cancel round over a document of the approval product (not an attendance request). */
async function platformRound() {
  const service = new product.ApprovalProductService()
  const document = await service.createApproval(
    { templateId, formData: { summary: 'cancel-round control' } },
    { userId: employee.userId, userName: 'requester' },
  )
  approvalIds.add(document.id)
  await service.dispatchAction(document.id, { action: 'approve' }, { userId: approver.userId, userName: 'approver' })
  const round = await service.createCancelRoundInstance(document.id, { userId: employee.userId })
  approvalIds.add(round.id)
  return { documentId: document.id, engineInstanceId: round.id }
}

/**
 * The smallest rows the gate reads: an original instance, optionally its attendance request, the
 * round's own pending instance and the round row. No definition, so a dispatch that passes the gate
 * stops at the service's next check (409 APPROVAL_RUNTIME_UNSUPPORTED) without writing anything.
 */
async function minimalRound(originalWorkflowKey: string, withRequestRow: boolean) {
  const originalId = `aoi12-original-${randomUUID()}`
  await q(`INSERT INTO approval_instances (id, status, workflow_key, org_id) VALUES ($1, 'approved', $2, $3)`, [
    originalId,
    originalWorkflowKey,
    orgId,
  ])
  approvalIds.add(originalId)
  if (withRequestRow) {
    const requestId = randomUUID()
    await q(
      `INSERT INTO attendance_requests
         (id, user_id, work_date, request_type, status, org_id, approval_instance_id, approval_workflow_key)
       VALUES ($1, $2, CURRENT_DATE, 'leave', 'approved', $3, $4, $5)`,
      [requestId, employee.userId, orgId, originalId, originalWorkflowKey],
    )
    requestIds.add(requestId)
  }
  const engineInstanceId = `aoi12-round-${randomUUID()}`
  await q(
    `INSERT INTO approval_instances (id, status, workflow_key, business_key, org_id) VALUES ($1, 'pending', $2, $3, $4)`,
    [engineInstanceId, APPROVAL_CANCEL_ROUND_WORKFLOW_KEY, originalId, orgId],
  )
  approvalIds.add(engineInstanceId)
  await q(
    `INSERT INTO approval_rounds
       (id, document_id, kind, engine_instance_id, requested_by, outcome, policy_snapshot_at_create)
     VALUES ($1, $2, 'cancel', $3, $4, 'pending', '{}'::jsonb)`,
    [`aoi12-roundrow-${randomUUID()}`, originalId, engineInstanceId, employee.userId],
  )
  return engineInstanceId
}

// AOI-14: a second named approver and a two-step flow, made on first use, for rounds with two seats.
let secondApprover: FixtureUser | null = null
let twoStepFlowId = ''

/**
 * A pending cancel round with two seats (AOI-14): the leave is approved in two steps, by the approver
 * and then the second approver, and the round seats both of them (approval mode all), so a first
 * approve is not final.
 */
async function twoSeatRound(): Promise<Round & { seated: FixtureUser[] }> {
  if (!secondApprover) {
    const second = await fixture.user()
    await q(
      'INSERT INTO user_permissions (user_id, permission_code) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
      [second.userId, ['approvals:read', 'approvals:act']],
    )
    const flow = await http('POST', attendanceRoute('approval-flows'), admin.token, {
      orgId,
      name: `AOI-14 two named approvers ${RUN}`,
      requestType: 'leave',
      steps: [{ approverUserIds: [approver.userId] }, { approverUserIds: [second.userId] }],
    })
    expect(flow.status, flow.raw).toBe(201)
    twoStepFlowId = flow.body.data.id as string
    secondApprover = second
  }
  const seated = [approver, secondApprover]
  const create = await http('POST', attendanceRoute('requests'), employee.token, {
    workDate: nextWorkDate(),
    requestType: 'leave',
    leaveTypeId,
    minutes: 120,
    approvalFlowId: twoStepFlowId,
  })
  expect(create.status, create.raw).toBe(201)
  const requestId = create.body.data.request.id as string
  requestIds.add(requestId)
  for (const decider of seated) {
    const step = await http('POST', attendanceRoute(`requests/${requestId}/approve`), decider.token, { comment: 'ok' })
    expect(step.status, step.raw).toBe(200)
  }
  const row = await q('SELECT status, approval_instance_id FROM attendance_requests WHERE id = $1', [requestId])
  expect(row.rows[0]?.status).toBe('approved')
  const documentId = row.rows[0].approval_instance_id as string
  approvalIds.add(documentId)
  const launch = await http('POST', attendanceRoute(`requests/${requestId}/cancel-round`), employee.token, {})
  expect(launch.status, launch.raw).toBe(201)
  const round = launch.body.data.round as { roundId: string; engineInstanceId: string }
  approvalIds.add(round.engineInstanceId)
  const seats = await q('SELECT assignee_id FROM approval_assignments WHERE instance_id = $1 AND is_active = TRUE', [round.engineInstanceId])
  expect(seats.rows.map((seat) => seat.assignee_id as string).sort()).toEqual(seated.map((member) => member.userId).sort())
  return { requestId, documentId, roundId: round.roundId, engineInstanceId: round.engineInstanceId, seated }
}

/**
 * Runs `work` while the round row names no engine instance (AOI-14), a state the application never
 * writes: only this SQL makes it. The link is put back afterwards.
 */
async function withUnlinkedRound<T>(round: Round, work: () => Promise<T>): Promise<T> {
  const unlinked = await q('UPDATE approval_rounds SET engine_instance_id = NULL WHERE id = $1 AND engine_instance_id = $2', [
    round.roundId,
    round.engineInstanceId,
  ])
  expect(unlinked.rowCount).toBe(1)
  try {
    return await work()
  } finally {
    await q('UPDATE approval_rounds SET engine_instance_id = $2 WHERE id = $1', [round.roundId, round.engineInstanceId])
  }
}

/** What a decision could change on a round, read by the round row's own id (AOI-14). */
async function roundRowState(round: Round) {
  const result = await q(
    `SELECT (SELECT json_build_object('outcome', outcome, 'engine', engine_instance_id, 'endedAt', ended_at,
                                      'decisionSnapshot', policy_snapshot_at_decision)
               FROM approval_rounds WHERE id = $2) AS round_row,
            (SELECT json_build_object('status', status, 'version', version, 'node', current_node_key, 'updatedAt', updated_at)
               FROM approval_instances WHERE id = $1) AS engine,
            (SELECT COUNT(*)::int FROM approval_records WHERE instance_id = $1) AS records,
            (SELECT COALESCE(json_agg(json_build_object('assignee', assignee_id, 'active', is_active)), '[]'::json)
               FROM approval_assignments WHERE instance_id = $1) AS seats,
            (SELECT status FROM attendance_requests WHERE id::text = $3) AS request_status`,
    [round.engineInstanceId, round.roundId, round.requestId],
  )
  const state = result.rows[0] as {
    round_row: { outcome: string; engine: string | null; endedAt: string | null; decisionSnapshot: unknown }
    engine: { status: string; version: number; node: string | null; updatedAt: string }
    records: number
    seats: Array<{ assignee: string; active: boolean }>
    request_status: string | null
  }
  state.seats.sort((a, b) => (a.assignee < b.assignee ? -1 : a.assignee > b.assignee ? 1 : 0))
  return state
}

const seatsOf = (entries: Array<[FixtureUser, boolean]>) =>
  entries
    .map(([member, active]) => ({ assignee: member.userId, active }))
    .sort((a, b) => (a.assignee < b.assignee ? -1 : a.assignee > b.assignee ? 1 : 0))

/** A direct service dispatch of `request`; resolves to the refusal's status and code. */
async function directReject(engineInstanceId: string, request: Record<string, unknown> = { action: 'reject', comment: 'no' }) {
  const service = new product.ApprovalProductService()
  try {
    await service.dispatchAction(engineInstanceId, request as never, { userId: outsider.userId, userName: 'actor' })
    return 'dispatched'
  } catch (error) {
    const refusal = error as { name?: string; statusCode?: number; code?: string }
    if (refusal?.name !== 'ServiceError') throw error
    return `${refusal.statusCode} ${refusal.code}`
  }
}

describe('AOI-12 cancel-round decisions and the session org (real HTTP and PostgreSQL)', () => {
  beforeAll(async () => {
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    vi.stubEnv('ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED', 'true')
    vi.stubEnv('APPROVAL_CARD_LINK_SECRET', CARD_LINK_SECRET)
    // The fixture's pool uses ATTENDANCE_TEST_DATABASE_URL. Point the server at the same database.
    vi.stubEnv('DATABASE_URL', process.env.ATTENDANCE_TEST_DATABASE_URL)
    admin = await fixture.start()
    product = await import('../../src/services/ApprovalProductService')
    callback = await import('../../src/integrations/dingtalk/interactive-card-callback')
    deliveries = await import('../../src/integrations/dingtalk/approval-card-deliveries')
    pools = await import('../../src/integration/db/connection-pool')
    secrets = await import('../../src/security/encrypted-secrets')
    const sameDatabase = await Promise.all([
      q('SELECT current_database() AS name'),
      pools.poolManager.get().query('SELECT current_database() AS name'),
    ])
    expect(sameDatabase[1].rows[0].name).toBe(sameDatabase[0].rows[0].name)

    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [admin.userId])
    employee = await fixture.user(false)
    await q("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:write')", [employee.userId])
    approver = await fixture.user()
    outsider = await fixture.user()
    // The central routes sit behind the approval permissions. Granted in the database, so every door
    // below is reached by a caller the route admits.
    await q(
      `INSERT INTO permissions (code, name, description)
       VALUES ('approvals:read','r','t'),('approvals:write','w','t'),('approvals:act','a','t') ON CONFLICT (code) DO NOTHING`,
    )
    for (const member of [employee, approver, outsider]) {
      await q(
        'INSERT INTO user_permissions (user_id, permission_code) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
        [member.userId, ['approvals:read', 'approvals:act']],
      )
    }
    // The employee also starts the non-attendance control document.
    await q("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'approvals:write') ON CONFLICT DO NOTHING", [employee.userId])

    const leaveType = await http('POST', attendanceRoute('leave-types'), admin.token, {
      code: `aoi12${RUN}`,
      name: `AOI-12 unpaid leave ${RUN}`,
      paid: false,
      requiresApproval: true,
    })
    expect(leaveType.status, leaveType.raw).toBe(201)
    leaveTypeId = leaveType.body.data.id as string
    const flow = await http('POST', attendanceRoute('approval-flows'), admin.token, {
      orgId,
      name: `AOI-12 one named approver ${RUN}`,
      requestType: 'leave',
      steps: [{ approverUserIds: [approver.userId] }],
    })
    expect(flow.status, flow.raw).toBe(201)
    flowId = flow.body.data.id as string
    const adminFlow = await http('POST', attendanceRoute('approval-flows'), admin.token, {
      orgId,
      name: `AOI-12 the admin as the named approver ${RUN}`,
      requestType: 'leave',
      steps: [{ approverUserIds: [admin.userId] }],
    })
    expect(adminFlow.status, adminFlow.raw).toBe(201)
    adminFlowId = adminFlow.body.data.id as string

    // Card fixtures: one directory connection, the approver linked as its card operator.
    await q(
      `INSERT INTO directory_integrations (id, name, provider, status, corp_id, config, updated_at)
       VALUES ($1, $2, 'dingtalk', 'active', $3, $4::jsonb, now())`,
      [
        INTEGRATION,
        `aoi12-connection-${RUN}`,
        CORP,
        JSON.stringify({ approvalCardLinkSecret: secrets.normalizeStoredSecretValue(STORED_CARD_LINK_SECRET) }),
      ],
    )
    await q(
      `INSERT INTO directory_accounts (id, integration_id, provider, corp_id, external_user_id, external_key, name, is_active)
       VALUES ($1, $2, 'dingtalk', $3, $4, $5, 'AOI-12 card fixture', TRUE)`,
      [DIRECTORY_ACCOUNT, INTEGRATION, CORP, CARD_OPERATOR, `${CARD_OPERATOR}#${DIRECTORY_ACCOUNT.slice(0, 8)}`],
    )
    await q(
      `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1, $2, 'linked')`,
      [DIRECTORY_ACCOUNT, approver.userId],
    )

    // A document of the approval product with the same approver, for the non-attendance control.
    const service = new product.ApprovalProductService()
    const template = await service.createTemplate({
      key: `aoi12-${RUN}`,
      name: 'AOI-12 non-attendance control',
      formSchema: { fields: [{ id: 'summary', type: 'text', label: 'Summary', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: 'Start', config: {} },
          {
            key: 'approval_1',
            type: 'approval',
            name: 'First',
            config: { mode: 'any', assigneeSources: [{ kind: 'static_user', userIds: [approver.userId] }] },
          },
          { key: 'end', type: 'end', name: 'End', config: {} },
        ],
        edges: [
          { key: 'edge-start-approval_1', source: 'start', target: 'approval_1' },
          { key: 'edge-approval_1-end', source: 'approval_1', target: 'end' },
        ],
      },
    } as never)
    templateId = (template as { id: string }).id
    await service.publishTemplate(templateId, { policy: { allowRevoke: true } } as never)
  }, 180_000)

  afterAll(async () => {
    try {
      const ids = [...approvalIds]
      const engines = await q(
        'SELECT engine_instance_id FROM approval_rounds WHERE document_id = ANY($1::text[]) AND engine_instance_id IS NOT NULL',
        [ids],
      )
      for (const row of engines.rows) ids.push(row.engine_instance_id as string)
      // Every org row and identity here belongs to this file. Dependent rows go first, in the order
      // the cancel-round entry suite uses; the operation registry keeps its audit receipts.
      await q('DELETE FROM attendance_requests WHERE id = ANY($1::uuid[]) OR org_id = $2', [[...requestIds], orgId])
      await q('DELETE FROM dingtalk_todo_mirrors WHERE instance_id = ANY($1::text[])', [ids])
      await q('DELETE FROM dingtalk_approval_card_deliveries WHERE instance_id = ANY($1::text[]) OR id = ANY($2::text[])', [
        ids,
        [...deliveryIds],
      ])
      await q('DELETE FROM approval_rounds WHERE document_id = ANY($1::text[]) OR engine_instance_id = ANY($1::text[])', [ids])
      await q('DELETE FROM approval_records WHERE instance_id = ANY($1::text[])', [ids])
      await q('DELETE FROM approval_assignments WHERE instance_id = ANY($1::text[])', [ids])
      await q('DELETE FROM approval_metrics WHERE instance_id = ANY($1::text[])', [ids])
      await q('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [ids])
      if (templateId) {
        await q('DELETE FROM approval_published_definitions WHERE template_id = $1::uuid', [templateId])
        await q('DELETE FROM approval_template_versions WHERE template_id = $1::uuid', [templateId])
        await q('DELETE FROM approval_templates WHERE id = $1::uuid', [templateId])
      }
      await q('DELETE FROM directory_account_links WHERE directory_account_id = $1', [DIRECTORY_ACCOUNT])
      await q('DELETE FROM directory_accounts WHERE id = $1', [DIRECTORY_ACCOUNT])
      await q('DELETE FROM directory_integrations WHERE id = $1', [INTEGRATION])
    } finally {
      try {
        await fixture.stop()
      } finally {
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        vi.unstubAllEnvs()
      }
    }
  }, 120_000)

  describe('enforcement on', () => {
    it('A0 positive control (G1): the attendance routes reject, withdraw and approve a cancel round', async () => {
      const rejected = await pendingRound()
      const reject = await portDecide(rejected, approver.token, 'reject', 'not now')
      expect(reject.status, reject.raw).toBe(200)
      expect(await roundState(rejected)).toMatchObject({ outcome: 'rejected', request_status: 'approved' })

      const withdrawn = await pendingRound()
      const withdraw = await portWithdraw(withdrawn, employee.token)
      expect(withdraw.status, withdraw.raw).toBe(200)
      expect(await roundState(withdrawn)).toMatchObject({ outcome: 'withdrawn', request_status: 'approved' })

      const applied = await pendingRound()
      const approve = await portDecide(applied, approver.token, 'approve')
      expect(approve.status, approve.raw).toBe(200)
      expect(approve.body.data).toEqual({
        requestId: applied.requestId,
        roundId: applied.roundId,
        outcome: 'applied',
        status: 'leave_cancelled',
      })
      expect(await roundState(applied)).toMatchObject({ outcome: 'applied', request_status: 'cancelled' })
    }, 120_000)

    it('A1 (G2): the central actions route refuses approve, reject and revoke, and writes nothing', async () => {
      for (const [action, caller] of [
        ['approve', approver],
        ['reject', approver],
        ['revoke', employee],
      ] as const) {
        const round = await pendingRound()
        const before = await roundState(round)
        expect(before).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved', seats: 1 })
        const reply = await central(round.engineInstanceId, caller.token, { action, comment: 'central' })
        expectRefused(reply)
        expect(await roundState(round), `${action} left the round as it was`).toEqual(before)
      }
    }, 120_000)

    it('A1b (G2, G3): a caller holding the admin role is refused like anyone else, with the seat or without it', async () => {
      // The central doors hand the caller's stored roles to the dispatch, and this caller holds the
      // platform admin role. The refusal has no exception for it.
      const held = await q('SELECT role_id FROM user_roles WHERE user_id = $1', [admin.userId])
      expect(held.rows.map((row) => row.role_id)).toContain('admin')

      // Holding the round's only seat: nothing but the gate stands between this caller and the decision.
      for (const action of ['approve', 'reject'] as const) {
        const round = await pendingRound({ decider: admin, flow: adminFlowId })
        const before = await roundState(round)
        expect(before).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved', seats: 1 })
        expectRefused(await central(round.engineInstanceId, admin.token, { action, comment: 'central' }))
        expect(await roundState(round), `${action} by the seated admin left the round as it was`).toEqual(before)
      }

      // As the round's own requester: the withdrawal.
      const own = await pendingRound({ requester: admin })
      const ownBefore = await roundState(own)
      expect(ownBefore).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved', seats: 1 })
      expectRefused(await central(own.engineInstanceId, admin.token, { action: 'revoke' }))
      expect(await roundState(own), 'revoke by the admin requester left the round as it was').toEqual(ownBefore)

      // On somebody else's round, without a seat: the same answer, not the seat's or the requester's.
      const other = await pendingRound()
      const otherBefore = await roundState(other)
      for (const action of ['approve', 'reject', 'revoke'] as const) {
        expectRefused(await central(other.engineInstanceId, admin.token, { action, comment: 'central' }))
      }
      expect(await roundState(other)).toEqual(otherBefore)

      // G3: the card delivery route hands the caller's roles over as well.
      const carded = await pendingRound({ decider: admin, flow: adminFlowId })
      const deliveryId = await sentDelivery(carded.engineInstanceId, 'work_notice_action_card', admin)
      const cardedBefore = await roundState(carded)
      const reply = await cardDecide(deliveryId, 'approve', admin)
      expectRefused(reply)
      expect(reply.body.data?.deliveryId).toBe(deliveryId)
      expect(await cardState(deliveryId)).toBe('sent')
      expect(await roundState(carded), 'approve from the card of the seated admin left the round as it was').toEqual(cardedBefore)
    }, 180_000)

    it('A2 (G2): nothing a client sends stands in for the entry port (body fields and headers)', async () => {
      const round = await pendingRound()
      const before = await roundState(round)
      // The gate reads the verb and nothing else of the request. First, the fields the central route
      // forwards to the dispatch that a reject does not otherwise look at, each filled with something
      // that looks like a credential, next to fields the route does not forward at all. The caller
      // holds the seat, so a gate that let any of them through would apply the reject.
      const forged = {
        action: 'reject',
        comment: `port:${round.engineInstanceId}`,
        targetUserId: round.engineInstanceId,
        targetNodeKey: round.engineInstanceId,
        targetUserIds: [round.engineInstanceId],
        targetAssignmentUserId: round.engineInstanceId,
        addSignMode: 'parallel',
        addSignAggregation: 'any',
        entryPortDispatch: round.engineInstanceId,
        cancelRoundEntryPortDispatch: round.engineInstanceId,
        entryPort: { engineInstanceId: round.engineInstanceId },
        portCredential: round.engineInstanceId,
        grantedFor: round.engineInstanceId,
        engineInstanceId: round.engineInstanceId,
        channelOrigin: { channel: 'attendance_entry_port' },
        settlementCoordinationHandover: { rolloutLock: { kind: 'none' } },
        roles: ['attendance_approver'],
      }
      expectRefused(await central(round.engineInstanceId, approver.token, forged))
      expect(await roundState(round), 'the forged reject left the round as it was').toEqual(before)
      // Then the two riders the route forwards by key presence, and headers. The refusal comes before
      // the service's own answer to a rider on the wrong verb.
      expectRefused(
        await central(
          round.engineInstanceId,
          approver.token,
          {
            action: 'approve',
            fieldWrites: { entryPortDispatch: round.engineInstanceId },
            attachmentIds: [round.engineInstanceId],
          },
          {
            'x-cancel-round-entry-port': round.engineInstanceId,
            'x-attendance-entry-port': '1',
            'x-org-id': orgId,
          },
        ),
      )
      expect(await roundState(round)).toEqual(before)
    }, 60_000)

    it('A3: the capability is the identity of the request the port built, not its shape', async () => {
      const first = await pendingRound()
      const second = await pendingRound()
      const spy = vi.spyOn(product.ApprovalProductService.prototype, 'dispatchAction')
      let captured: object
      try {
        const reject = await portDecide(first, approver.token, 'reject', 'not now')
        expect(reject.status, reject.raw).toBe(200)
        const calls = spy.mock.calls.filter((call) => call[0] === first.engineInstanceId)
        expect(calls).toHaveLength(1)
        captured = calls[0][1] as object
      } finally {
        spy.mockRestore()
      }
      // Nothing on the object marks it: no extra key, string or symbol.
      expect(Reflect.ownKeys(captured).every((key) => key === 'action' || key === 'comment')).toBe(true)
      expect(isCancelRoundEntryPortDispatchV1(captured, first.engineInstanceId)).toBe(true)
      expect(isCancelRoundEntryPortDispatchV1(captured, second.engineInstanceId)).toBe(false)

      const service = new product.ApprovalProductService()
      const actor = { userId: approver.userId, userName: 'approver' }
      const before = await roundState(second)
      // A copy with the same prototype and the same property descriptors is not the port's request.
      const copy = Object.create(Object.getPrototypeOf(captured), Object.getOwnPropertyDescriptors(captured))
      await expect(service.dispatchAction(second.engineInstanceId, copy, actor)).rejects.toMatchObject({
        name: 'ServiceError',
        statusCode: 409,
        code: REFUSED_CODE,
      })
      // The port's own request, replayed on another round, is refused too: it was granted for the first.
      await expect(service.dispatchAction(second.engineInstanceId, captured as never, actor)).rejects.toMatchObject({
        statusCode: 409,
        code: REFUSED_CODE,
      })
      expect(await roundState(second)).toEqual(before)

      // The same on the round the request WAS granted for. A credential bound to an instance but
      // carried by the object's shape would refuse the two dispatches above and still pass here.
      // The copy is refused by the gate; the port's own request passes it and gets the next answer
      // of a round that is already finished (no active seat), so the two can be told apart.
      const firstBefore = await roundState(first)
      expect(firstBefore).toMatchObject({ outcome: 'rejected', seats: 0 })
      const sameRoundCopy = Object.create(Object.getPrototypeOf(captured), Object.getOwnPropertyDescriptors(captured))
      await expect(service.dispatchAction(first.engineInstanceId, sameRoundCopy, actor)).rejects.toMatchObject({
        name: 'ServiceError',
        statusCode: 409,
        code: REFUSED_CODE,
      })
      await expect(service.dispatchAction(first.engineInstanceId, captured as never, actor)).rejects.toMatchObject({
        name: 'ServiceError',
        statusCode: 403,
        code: 'APPROVAL_ASSIGNMENT_REQUIRED',
      })
      expect(await roundState(first)).toEqual(firstBefore)
    }, 120_000)

    it('A4 order: after the version precondition and the verb gate, before the requester and seat answers', async () => {
      const round = await pendingRound()
      const before = await roundState(round)
      // An actor without a seat is told the same thing as a seated one (not 403).
      expectRefused(await central(round.engineInstanceId, outsider.token, { action: 'reject', comment: 'no seat' }))
      // The requester deciding their own round is told the same thing (not the requester's 403).
      expectRefused(await central(round.engineInstanceId, employee.token, { action: 'approve' }))
      // A verb outside the cancel-round set keeps the verb gate's answer.
      const transfer = await central(round.engineInstanceId, approver.token, { action: 'transfer', targetUserId: outsider.userId })
      expect([transfer.status, transfer.body?.error?.code]).toEqual([409, 'CANCEL_ROUND_OUTLET_FORBIDDEN'])
      // A stale version keeps the precondition's answer.
      expect(await directReject(round.engineInstanceId, { action: 'reject', comment: 'no', expectedVersion: Number(before.engine_version) + 7 }))
        .toBe('409 APPROVAL_VERSION_CONFLICT')
      expect(await roundState(round)).toEqual(before)
    }, 60_000)

    it('A5 (G3): the card delivery route refuses approve and reject, and the card stays as sent', async () => {
      for (const decision of ['approve', 'reject'] as const) {
        const round = await pendingRound()
        const deliveryId = await sentDelivery(round.engineInstanceId, 'work_notice_action_card')
        const before = await roundState(round)
        const reply = await cardDecide(deliveryId, decision)
        expectRefused(reply)
        expect(reply.body.data?.deliveryId).toBe(deliveryId)
        expect(await cardState(deliveryId)).toBe('sent')
        expect(await roundState(round), `${decision} left the round as it was`).toEqual(before)
      }
    }, 120_000)

    it('A6 (G4): the card stream callback is refused and the card is told to handle it in the application', async () => {
      const round = await pendingRound()
      const deliveryId = await sentDelivery(round.engineInstanceId, 'interactive_card')
      const before = await roundState(round)
      const { result, updates } = await cardCallback(deliveryId)
      expect(result).toMatchObject({ outcome: 'engine_rejected', deliveryId, code: REFUSED_CODE, httpStatus: 409 })
      expect(updates).toEqual([{ outTrackId: deliveryId, statusText: IN_APP_TEXT, actionsVisible: false }])
      expect(await cardState(deliveryId)).toBe('sent')
      expect(await roundState(round)).toEqual(before)
    }, 60_000)

    it('A7: a comment on the central route stays open', async () => {
      const round = await pendingRound()
      const reply = await central(round.engineInstanceId, approver.token, { action: 'comment', comment: 'a note for the record' })
      expect(reply.status, reply.raw).toBe(200)
      expect(await roundState(round)).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved' })
    }, 60_000)

    it('A8: a cancel round over a document that is not an attendance request is decided centrally as before', async () => {
      const round = await platformRound()
      expect(await roundState(round)).toMatchObject({ outcome: 'pending', engine_status: 'pending' })
      const reply = await central(round.engineInstanceId, approver.token, { action: 'reject', comment: 'no' })
      expect(reply.status, reply.raw).toBe(200)
      expect(await roundState(round)).toMatchObject({ outcome: 'rejected' })
    }, 60_000)

    it('A9 closed controls: the legacy approve / reject routes and the inbox decision answer as they always did', async () => {
      const round = await pendingRound()
      const before = await roundState(round)
      const answers = await closedDoors(round)
      expect(answers).toEqual(CLOSED_DOORS)
      expect(await roundState(round)).toEqual(before)
      enforcedClosedDoors = answers
    }, 60_000)

    it('A10 isolation: a port reject opens a plain transaction, a port approve a serializable one; the lock choice is by action', async () => {
      const rejectRound = await pendingRound()
      const rejected = await recordStatements(() => portDecide(rejectRound, approver.token, 'reject', 'not now'))
      expect(rejected.result.status, rejected.result.raw).toBe(200)
      const rejectStatements = dispatchTransaction(rejected.byClient, rejectRound.engineInstanceId)
      expect(rejectStatements[0]).toBe('BEGIN')
      expect(rejectStatements.at(-1)).toBe('COMMIT')
      expect(rejectStatements.filter((text) => /SERIALIZABLE|advisory/i.test(text))).toEqual([])
      // The port's request carries the capability, so the gate reads nothing for it.
      expect(rejectStatements).not.toContain(IDENTIFICATION)
      enforcedPortRejectStatements = rejectStatements

      const approveRound = await pendingRound()
      const approved = await recordStatements(() => portDecide(approveRound, approver.token, 'approve'))
      expect(approved.result.status, approved.result.raw).toBe(200)
      const approveStatements = dispatchTransaction(approved.byClient, approveRound.engineInstanceId)
      expect(approveStatements[0]).toBe('BEGIN ISOLATION LEVEL SERIALIZABLE')
      expect(approveStatements.at(-1)).toBe('COMMIT')
      expect(approveStatements.some((text) => /advisory/i.test(text))).toBe(true)
      expect(approveStatements).not.toContain(IDENTIFICATION)

      const resolverRound = await pendingRound()
      const resolve = (action: string) =>
        product.resolveCancelRoundRolloutLockRequirementV1(pool as never, resolverRound.engineInstanceId, action as never)
      expect(await resolve('approve')).toMatchObject({ kind: 'required', orgId, requestId: resolverRound.requestId })
      for (const action of ['reject', 'revoke', 'comment']) expect(await resolve(action), action).toEqual({ kind: 'none' })
    }, 120_000)

    it('A11: a refused dispatch is exactly the row lock, the identification, one unlocked request read and a rollback', async () => {
      const round = await pendingRound()
      const refused = await recordStatements(() => central(round.engineInstanceId, approver.token, { action: 'reject', comment: 'no' }))
      expectRefused(refused.result)
      const statements = dispatchTransaction(refused.byClient, round.engineInstanceId)
      expect(statements).toHaveLength(5)
      expect(statements[0]).toBe('BEGIN')
      expect(statements[1]).toBe(ROW_LOCK)
      expect(statements[2]).toBe(IDENTIFICATION)
      expect(statements[3]).toMatch(/^SELECT .* FROM attendance_requests WHERE /)
      expect(statements[4]).toBe('ROLLBACK')
      // The identification takes no row lock of its own: the instance row lock above is the only one.
      expect(statements.filter((text) => ROW_LOCK_CLAUSE.test(text))).toEqual([ROW_LOCK])
      expect(statements.filter((text) => /\b(INSERT|UPDATE|DELETE)\b/.test(text.replace(ROW_LOCK_CLAUSE, '')))).toEqual([])
    }, 60_000)

    it('A12: a round that is already finished is refused the same way', async () => {
      const round = await pendingRound()
      const reject = await portDecide(round, approver.token, 'reject', 'not now')
      expect(reject.status, reject.raw).toBe(200)
      const before = await roundState(round)
      expect(before).toMatchObject({ outcome: 'rejected' })
      expectRefused(await central(round.engineInstanceId, approver.token, { action: 'reject', comment: 'again' }))
      expectRefused(await central(round.engineInstanceId, approver.token, { action: 'approve' }))
      expectRefused(await central(round.engineInstanceId, employee.token, { action: 'revoke' }))
      expect(await roundState(round)).toEqual(before)
    }, 60_000)

    it('A13 direct service table: classification, the capability and the exact switch literal', async () => {
      const REFUSED = `409 ${REFUSED_CODE}`
      const PASSED = '409 APPROVAL_RUNTIME_UNSUPPORTED'
      const withRequest = await minimalRound(ATTENDANCE_APPROVAL_WORKFLOW_KEY, true)
      const withoutRequest = await minimalRound(ATTENDANCE_APPROVAL_WORKFLOW_KEY, false)
      const notAttendance = await minimalRound('approval-product-template', false)

      expect(await directReject(withRequest), 'attendance original with a request row').toBe(REFUSED)
      expect(await directReject(withoutRequest), 'attendance original without a request row').toBe(REFUSED)
      expect(await directReject(notAttendance), 'non-attendance original').toBe(PASSED)

      const granted = { action: 'reject', comment: 'no' }
      grantCancelRoundEntryPortDispatchV1(granted, withRequest)
      expect(await directReject(withRequest, granted), 'granted for this instance').toBe(PASSED)
      expect(await directReject(withoutRequest, granted), 'granted for another instance id').toBe(REFUSED)
      expect(await directReject(withRequest, { ...granted }), 'a spread copy of the granted request').toBe(REFUSED)
      expect(await directReject(withRequest, Object.create(granted)), 'an object whose prototype is the granted request').toBe(REFUSED)

      // The switch is the exact literal. These rows change only the text the core reads; the call
      // never enters the plugin, and the literal is put back before anything else runs.
      for (const literal of [' true', 'TRUE', 'true ', '1']) {
        vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', literal)
        try {
          expect(await directReject(withRequest), `switch text ${JSON.stringify(literal)}`).toBe(PASSED)
        } finally {
          vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
        }
      }
      // An unset switch is off as well: the variable deleted from the environment (not ''), and a real
      // round of the kind A1 refuses, rejected on the central route. The core reads the switch per
      // dispatch, so the reject is decided the way it is with the switch off (B1). The plugin keeps the
      // state it was activated with, and the literal is put back before anything else runs.
      const unsetRound = await pendingRound()
      delete process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1
      try {
        expect('ATTENDANCE_SESSION_ORG_ENFORCE_V1' in process.env, 'the switch variable is deleted, not empty').toBe(false)
        const reply = await central(unsetRound.engineInstanceId, approver.token, { action: 'reject', comment: 'switch unset' })
        expect(reply.status, `switch unset: ${reply.raw}`).toBe(200)
        expect(await roundState(unsetRound), 'switch unset: the round is settled').toMatchObject({
          outcome: 'rejected',
          request_status: 'approved',
        })
      } finally {
        vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
      }
      expect(await directReject(withRequest), 'the literal is back').toBe(REFUSED)
      for (const id of [withRequest, withoutRequest, notAttendance]) {
        expect(await roundState({ engineInstanceId: id })).toMatchObject({ outcome: 'pending', engine_status: 'pending', records: 0 })
      }
    }, 60_000)

    it('A14 (G1): the attendance routes look the request up in the session org only, and refuse a session without one', async () => {
      // The other half of the guarantee: the one door left open is bound to the session org. The two
      // callers are the two people who can end this round, its seated approver and its requester, so
      // a route that found the row from another org's session would end it.
      const round = await pendingRound()
      const before = await roundState(round)
      const otherOrg = randomUUID()
      const answer = (reply: Reply) => [reply.status, reply.body?.error?.code, reply.body?.error?.message]
      const REQUEST_NOT_FOUND = [404, 'NOT_FOUND', 'Request not found']
      const ORG_NOT_FOUND = [404, 'NOT_FOUND', 'Organization not found']
      const ORG_REQUIRED = [403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required']
      const decide = (token: string, query = '', headers: Record<string, string> = {}) =>
        http(
          'POST',
          `/api/attendance/requests/${round.requestId}/cancel-round/actions${query}`,
          token,
          { action: 'reject', expectedRoundId: round.roundId, comment: 'from another session' },
          headers,
        )
      const withdraw = (token: string, query = '', headers: Record<string, string> = {}) =>
        http('POST', `/api/attendance/requests/${round.requestId}/cancel-round/withdraw${query}`, token, { expectedRoundId: round.roundId }, headers)
      // A session of `member` whose org claim is `claim`, or one with no org claim at all.
      const session = async (member: FixtureUser, claim: string | null) => {
        const minted = await fixture.request(
          `/api/auth/dev-token?userId=${member.userId}${claim ? `&tenantId=${claim}` : ''}&roles=viewer&perms=attendance:read,attendance:write,attendance:admin`,
          undefined,
          undefined,
          'GET',
        )
        expect(minted.status).toBe(200)
        if (claim) expect(minted.body.payload.tenantId).toBe(claim)
        else expect(minted.body.payload).not.toHaveProperty('tenantId')
        return minted.body.token as string
      }

      // Both are members of a second org for the length of this case only.
      for (const member of [approver, employee]) {
        await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [member.userId, otherOrg])
      }
      try {
        const approverElsewhere = await session(approver, otherOrg)
        const employeeElsewhere = await session(employee, otherOrg)
        // No selector, or the session's own org named: the row is looked up in that org and is not there.
        for (const query of ['', `?orgId=${otherOrg}`]) {
          expect(answer(await decide(approverElsewhere, query)), `decide from the other org ${query}`).toEqual(REQUEST_NOT_FOUND)
          expect(answer(await withdraw(employeeElsewhere, query)), `withdraw from the other org ${query}`).toEqual(REQUEST_NOT_FOUND)
        }
        // Naming the request's own org does not move the session there.
        expect(answer(await decide(approverElsewhere, `?orgId=${orgId}`))).toEqual(ORG_NOT_FOUND)
        expect(answer(await withdraw(employeeElsewhere, `?orgId=${orgId}`))).toEqual(ORG_NOT_FOUND)

        // No org claim: refused before any lookup, whatever org the request names and however it names it.
        const approverUnbound = await session(approver, null)
        const employeeUnbound = await session(employee, null)
        const namings: Array<[string, Record<string, string>]> = [
          ['', {}],
          [`?orgId=${orgId}`, {}],
          ['', { 'x-org-id': orgId }],
        ]
        for (const [query, headers] of namings) {
          expect(answer(await decide(approverUnbound, query, headers)), `decide without an org claim ${query}`).toEqual(ORG_REQUIRED)
          expect(answer(await withdraw(employeeUnbound, query, headers)), `withdraw without an org claim ${query}`).toEqual(ORG_REQUIRED)
        }
        expect(await roundState(round), 'none of the refused calls touched the round').toEqual(before)
      } finally {
        await q('DELETE FROM user_orgs WHERE org_id = $1', [otherOrg])
      }

      // Positive control: the same round and the same approver, from a session in the request's own org.
      const reject = await portDecide(round, approver.token, 'reject', 'not now')
      expect(reject.status, reject.raw).toBe(200)
      expect(await roundState(round)).toMatchObject({ outcome: 'rejected', request_status: 'approved' })
    }, 120_000)

    it('A15 known limit: on a request whose org is neither a UUID nor default, an approve sends neither the instance row lock nor the gate read, is not decided and writes nothing; a reject is refused', async () => {
      // Pinned as it stands, at the central door and at the card door: an approve sends neither the
      // instance row lock nor the gate's identification read for this round (the gate runs under that
      // row lock), is not decided, and writes nothing. Its status is not pinned, and neither is where it
      // stops; today that is the rollout lock, which an approve resolves before the row lock and which an
      // org that is neither a UUID nor 'default' does not name. A reject takes no rollout lock, reaches
      // the gate, and is refused whatever the org looks like.
      const legacyOrg = `aoi12-legacy-org-${RUN}`
      const approveRound = await pendingRound()
      const rejectRound = await pendingRound()
      const deliveryId = await sentDelivery(approveRound.engineInstanceId, 'work_notice_action_card')
      const moved = [approveRound.requestId, rejectRound.requestId]
      const notDecided = (reply: Reply, door: string) =>
        expect(reply.status >= 200 && reply.status < 300, `${door} was not decided: ${reply.status} ${reply.raw}`).toBe(false)
      // This round's instance row lock and the gate's identification read, sent on any connection while
      // the approve runs. Matched by text and first value, the way dispatchTransaction() matches the row lock.
      const rowLockOrGateRead = ({ byClient }: { byClient: Recorded[][] }) =>
        byClient
          .flat()
          .filter((statement) => (statement.text === ROW_LOCK || statement.text === IDENTIFICATION) && statement.values[0] === approveRound.engineInstanceId)
          .map((statement) => (statement.text === ROW_LOCK ? 'ROW_LOCK' : 'IDENTIFICATION'))
      const renamed = await q('UPDATE attendance_requests SET org_id = $1 WHERE id = ANY($2::uuid[])', [legacyOrg, moved])
      try {
        expect(renamed.rowCount).toBe(2)
        const before = await roundState(approveRound)
        expect(before).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved', seats: 1 })
        const centralApprove = await recordStatements(() => central(approveRound.engineInstanceId, approver.token, { action: 'approve' }))
        notDecided(centralApprove.result, 'the central approve')
        expect(await roundState(approveRound), 'the central approve wrote nothing').toEqual(before)
        expect(await cardState(deliveryId)).toBe('sent')
        const cardApprove = await recordStatements(() => cardDecide(deliveryId, 'approve'))
        notDecided(cardApprove.result, 'the card approve')
        expect(await roundState(approveRound), 'the card approve wrote nothing').toEqual(before)
        expect(await cardState(deliveryId)).toBe('sent')
        // One expect over both doors, so that a red names every door that sent either statement.
        expect(
          { central: rowLockOrGateRead(centralApprove), card: rowLockOrGateRead(cardApprove) },
          'neither approve took the instance row lock or sent the gate read',
        ).toEqual({ central: [], card: [] })

        const rejectBefore = await roundState(rejectRound)
        expect(rejectBefore).toMatchObject({ outcome: 'pending', engine_status: 'pending', request_status: 'approved', seats: 1 })
        expectRefused(await central(rejectRound.engineInstanceId, approver.token, { action: 'reject', comment: 'central' }))
        expect(await roundState(rejectRound), 'the refused reject wrote nothing').toEqual(rejectBefore)
      } finally {
        await q('UPDATE attendance_requests SET org_id = $1 WHERE id = ANY($2::uuid[])', [orgId, moved])
      }
    }, 120_000)

    it('A16 (G2, AOI-14): a round whose row names no engine instance is refused, and nothing is committed', async () => {
      // Two seats, so an approve that got through would be a non-final approve and would commit. The
      // round row is unlinked by SQL: the gate's identification finds no original and refuses there.
      const round = await twoSeatRound()
      await withUnlinkedRound(round, async () => {
        const before = await roundRowState(round)
        expect(before).toMatchObject({
          round_row: { outcome: 'pending', engine: null, endedAt: null },
          engine: { status: 'pending' },
          request_status: 'approved',
        })
        expect(before.seats).toEqual(seatsOf(round.seated.map((member) => [member, true])))

        const refused = await recordStatements(() => central(round.engineInstanceId, approver.token, { action: 'approve', comment: 'central' }))
        expectRefused(refused.result)
        // After the approve's own re-check of the rollout-lock requirement under the row lock (two
        // reads, unchanged by AOI-14), the identification is the last read: no classification, no
        // write, rolled back.
        expect(dispatchTransaction(refused.byClient, round.engineInstanceId)).toEqual([
          'BEGIN',
          ROW_LOCK,
          "SELECT id, workflow_key FROM approval_instances WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform'",
          "SELECT document_id FROM approval_rounds WHERE engine_instance_id = $1 AND outcome = 'pending'",
          IDENTIFICATION,
          'ROLLBACK',
        ])
        expect(await roundRowState(round), 'the refused approve left the round as it was').toEqual(before)

        // Reject and revoke get the same answer in this state.
        expectRefused(await central(round.engineInstanceId, approver.token, { action: 'reject', comment: 'central' }))
        expectRefused(await central(round.engineInstanceId, employee.token, { action: 'revoke' }))
        expect(await roundRowState(round), 'the refused reject and revoke left the round as it was').toEqual(before)
      })
    }, 120_000)
  })

  describe('enforcement off', () => {
    const rounds = {} as Record<'centralReject' | 'centralRevoke' | 'centralApprove' | 'card' | 'stream' | 'port' | 'recorded' | 'doors', Round>
    let cardDelivery = ''
    let streamDelivery = ''
    let twoSeats: Awaited<ReturnType<typeof twoSeatRound>>

    beforeAll(async () => {
      // Every round is created while enforcement is on; only the decisions below run with it off.
      for (const key of ['centralReject', 'centralRevoke', 'centralApprove', 'card', 'stream', 'port', 'recorded', 'doors'] as const) {
        rounds[key] = await pendingRound()
      }
      twoSeats = await twoSeatRound()
      cardDelivery = await sentDelivery(rounds.card.engineInstanceId, 'work_notice_action_card')
      streamDelivery = await sentDelivery(rounds.stream.engineInstanceId, 'interactive_card')
      await activateAttendance(false)
    }, 180_000)

    afterAll(async () => {
      await activateAttendance(true)
    }, 60_000)

    it('B1 (G2): the central actions route rejects, revokes and approves as it does today', async () => {
      const reject = await central(rounds.centralReject.engineInstanceId, approver.token, { action: 'reject', comment: 'no' })
      expect(reject.status, reject.raw).toBe(200)
      expect(await roundState(rounds.centralReject)).toMatchObject({ outcome: 'rejected', request_status: 'approved' })

      const revoke = await central(rounds.centralRevoke.engineInstanceId, employee.token, { action: 'revoke' })
      expect(revoke.status, revoke.raw).toBe(200)
      expect(await roundState(rounds.centralRevoke)).toMatchObject({ outcome: 'withdrawn', request_status: 'approved' })

      const approve = await central(rounds.centralApprove.engineInstanceId, approver.token, { action: 'approve' })
      expect(approve.status, approve.raw).toBe(200)
      expect(await roundState(rounds.centralApprove)).toMatchObject({ outcome: 'applied', request_status: 'cancelled' })
    }, 120_000)

    it('B2 (G3): the card delivery route approves', async () => {
      const reply = await cardDecide(cardDelivery, 'approve')
      expect(reply.status, reply.raw).toBe(200)
      expect(await cardState(cardDelivery)).toBe('acted')
      expect(await roundState(rounds.card)).toMatchObject({ outcome: 'applied', request_status: 'cancelled' })
    }, 60_000)

    it('B3 (G4): the card stream callback approves', async () => {
      const { result, updates } = await cardCallback(streamDelivery)
      expect(result).toMatchObject({ outcome: 'executed', deliveryId: streamDelivery })
      expect(updates).toHaveLength(1)
      expect(updates[0].statusText).not.toBe(IN_APP_TEXT)
      expect(await cardState(streamDelivery)).toBe('acted')
      expect(await roundState(rounds.stream)).toMatchObject({ outcome: 'applied', request_status: 'cancelled' })
    }, 60_000)

    it('B4 (G1): a port reject sends the same statements with the switch off as with it on', async () => {
      const rejected = await recordStatements(() => portDecide(rounds.port, approver.token, 'reject', 'not now'))
      expect(rejected.result.status, rejected.result.raw).toBe(200)
      expect(await roundState(rounds.port)).toMatchObject({ outcome: 'rejected', request_status: 'approved' })
      const statements = dispatchTransaction(rejected.byClient, rounds.port.engineInstanceId)
      expect(enforcedPortRejectStatements, 'A10 recorded the enforced list').not.toBeNull()
      expect(statements).toEqual(enforcedPortRejectStatements)
    }, 60_000)

    it('B5 (G2): a central dispatch reads no identification with the switch off', async () => {
      const rejected = await recordStatements(() =>
        central(rounds.recorded.engineInstanceId, approver.token, { action: 'reject', comment: 'no' }),
      )
      expect(rejected.result.status, rejected.result.raw).toBe(200)
      const statements = dispatchTransaction(rejected.byClient, rounds.recorded.engineInstanceId)
      expect(statements[0]).toBe('BEGIN')
      expect(statements[1]).toBe(ROW_LOCK)
      expect(statements.at(-1)).toBe('COMMIT')
      expect(statements).not.toContain(IDENTIFICATION)
      expect(statements.filter((text) => /JOIN approval_instances o ON o\.id = r\.document_id/.test(text))).toEqual([])
    }, 60_000)

    it('B6 closed controls: the same answers as under enforcement', async () => {
      const before = await roundState(rounds.doors)
      const answers = await closedDoors(rounds.doors)
      expect(answers).toEqual(CLOSED_DOORS)
      expect(enforcedClosedDoors, 'A9 recorded the enforced answers').not.toBeNull()
      expect(answers).toEqual(enforcedClosedDoors)
      expect(await roundState(rounds.doors)).toEqual(before)
    }, 60_000)

    it('B7 (G2, AOI-14 control): a round whose row names no engine instance is decided as before: the seat check applies and a non-final approve commits', async () => {
      // The state A16 refuses, with the switch off: the gate returns before its read, so the dispatch
      // runs as it does without the AOI-14 refusal.
      const round = twoSeats
      await withUnlinkedRound(round, async () => {
        const before = await roundRowState(round)
        expect(before).toMatchObject({ round_row: { outcome: 'pending', engine: null }, engine: { status: 'pending' }, request_status: 'approved' })
        expect(before.seats).toEqual(seatsOf(round.seated.map((member) => [member, true])))

        // Without a seat: the seat check's answer, and nothing written.
        const unseated = await recordStatements(() => central(round.engineInstanceId, outsider.token, { action: 'approve' }))
        expect([unseated.result.status, unseated.result.body?.error?.code], unseated.result.raw).toEqual([403, 'APPROVAL_ASSIGNMENT_REQUIRED'])
        expect(dispatchTransaction(unseated.byClient, round.engineInstanceId)).not.toContain(IDENTIFICATION)
        expect(await roundRowState(round), 'the unseated approve left the round as it was').toEqual(before)

        // The first of the two seats approves: committed, and the round is still pending and still unlinked.
        const [first, second] = round.seated
        const approved = await recordStatements(() => central(round.engineInstanceId, first.token, { action: 'approve' }))
        expect(approved.result.status, approved.result.raw).toBe(200)
        const statements = dispatchTransaction(approved.byClient, round.engineInstanceId)
        expect(statements.at(-1)).toBe('COMMIT')
        expect(statements).not.toContain(IDENTIFICATION)
        const after = await roundRowState(round)
        expect(after.round_row).toEqual(before.round_row)
        expect(after.request_status).toBe('approved')
        expect(after.engine.status).toBe('pending')
        expect(after.engine.version).toBeGreaterThan(before.engine.version)
        expect(after.records).toBeGreaterThan(before.records)
        expect(after.seats).toEqual(seatsOf([[first, false], [second, true]]))
      })
    }, 120_000)
  })
})
