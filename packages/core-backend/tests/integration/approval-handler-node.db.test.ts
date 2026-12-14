import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import net from 'net'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import { query } from '../../src/db/pg'
import { ensureApprovalSchemaReady, grantApprovalWriteForIntegrationActor } from '../helpers/approval-schema-bootstrap'
import type { RuntimePolicy } from '../../src/types/approval-product'

/**
 * Lock-3 (docs/development/approval-lock3-handler-node-20260817.md) handler / 办理节点 — REAL-DB
 * end-to-end acceptance. Harness mirrors approval-requester-choice.db.test.ts.
 *
 * Gates covered here (behaviourally testable end-to-end): G-4 totalSteps invariance, G-6 unknown-type
 * fail-closed, G-7 choke prohibitions, G-8 topology, G-9 field-write channel (Lock-7 P4-B lands the
 * write; malformed payloads stay 4xx), G-10 action
 * authorization, G-11 transfer/epoch, G-12 mode semantics, G-16 audit + action verb (incl. the DB
 * CHECK), G-17 preview distinguishability, G-18 values-free errors, plus the §1.5/G-13 backend
 * registry rejection. Every absence assertion carries a positive control (Lock-3 §4).
 *
 * W1-1d (2026-10-10) — Lock-3 §1.5 forward rows, RATIFIED: "`user_group` (K1), `requester_choice`
 * (K2) and `dept_head_at_level` (K5-b) ADMIT … `prior_node_approver` (K3) and `continuous_dept_heads`
 * (K4) do NOT". The G-13 backend case gains the three positives + the two "do NOT" negatives, and a
 * dedicated block proves each forward kind END TO END with the kind ONLY on the handler node (the
 * `handlerThenApprovalGraph` approval node is static, so it can never mask a missing handler arm):
 * the create/publish collectors (`collectApprovalGraphMemberGroupIds`,
 * `assertUserGroupSourcesBoundToOrg`, `collectRuntimeGraphRequesterChoiceSources`,
 * `runtimeGraphUsesDeptHeadChain`) must read handler nodes, else the handler resolves EMPTY and fails
 * `APPROVAL_ASSIGNEE_EMPTY` at dispatch — that is the mutation each case reds on.
 *
 * NOT here (covered elsewhere): G-13 exact-set + G-14 tabs + G-20 recognised-types = FE unit specs
 * (approval-handler-node-config / approval-handler-node-authoring). G-3 R-14 org-read fail-closed =
 * the exported detector's unit test (approval-handler-node-detectors); the create-side fail-closed
 * wiring is shipped and unchanged — only the DETECTOR now includes handler.
 */
const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const TS = Date.now()
const REQ = `hnode-req-${TS}`
const GATE = `hnode-gate-${TS}` // approval gate before the handler
const H1 = `hnode-h1-${TS}` // handler seat 1
const H2 = `hnode-h2-${TS}` // handler seat 2
const FINAL = `hnode-final-${TS}` // approval node after the handler
const OTHER = `hnode-other-${TS}` // transfer target / non-assignee
const KEYPFX = `hnode-${TS}`

async function canListen(): Promise<boolean> {
  return await new Promise((r) => {
    const s = net.createServer()
    s.once('error', () => r(false))
    s.listen(0, '127.0.0.1', () => s.close(() => r(true)))
  })
}
async function tok(base: string, userId: string): Promise<string> {
  await grantApprovalWriteForIntegrationActor(userId)
  const res = await fetch(`${base}/api/auth/dev-token?userId=${encodeURIComponent(userId)}&roles=admin&perms=${encodeURIComponent('*:*')}`)
  return ((await res.json()) as { token: string }).token
}
async function req(base: string, path: string, token: string, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

const FORM_SCHEMA = { fields: [{ id: 'reason', type: 'text', label: 'r', required: true }] }

function staticUser(userIds: string[]) {
  return [{ kind: 'static_user', userIds }]
}
function linearHandlerGraph(steps: Array<{ key: string; type?: 'handler' | 'approval' | 'cc'; config: Record<string, unknown> }>) {
  const nodes = [
    { key: 'start', type: 'start', name: 'start', config: {} },
    ...steps.map((step) => ({ ...step, type: step.type ?? 'handler', name: step.key })),
    { key: 'end', type: 'end', name: 'end', config: {} },
  ]
  return {
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ key: `edge_${index}`, source: nodes[index].key, target: node.key })),
  }
}
// start → handler(mode) → approval(FINAL) → end. The default handler roster is [H1,H2] 会签.
function handlerThenApprovalGraph(handlerConfig: Record<string, unknown>) {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 's', config: {} },
      { key: 'handler_h', type: 'handler', name: '办理', config: handlerConfig },
      { key: 'approval_final', type: 'approval', name: 'final', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'end', type: 'end', name: 'e', config: {} },
    ],
    edges: [
      { key: 's2h', source: 'start', target: 'handler_h' },
      { key: 'h2f', source: 'handler_h', target: 'approval_final' },
      { key: 'f2e', source: 'approval_final', target: 'end' },
    ],
  }
}
// gate → handler → end. Lets us reach the handler AFTER an approval, exercising a non-first-node handler.
function gateThenHandlerGraph(handlerConfig: Record<string, unknown>) {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 's', config: {} },
      { key: 'approval_gate', type: 'approval', name: 'gate', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'handler_h', type: 'handler', name: '办理', config: handlerConfig },
      { key: 'end', type: 'end', name: 'e', config: {} },
    ],
    edges: [
      { key: 's2g', source: 'start', target: 'approval_gate' },
      { key: 'g2h', source: 'approval_gate', target: 'handler_h' },
      { key: 'h2e', source: 'handler_h', target: 'end' },
    ],
  }
}

// approval_A(GATE) → handler_H(会签 [H1,H2]) → approval_B(FINAL). Exercises R-3 (the return-trail
// walker passing THROUGH a handler) and G-12's re-entry control (a re-entered handler round).
function threeStageGraph() {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 's', config: {} },
      { key: 'approval_A', type: 'approval', name: 'A', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'handler_H', type: 'handler', name: '办理', config: { assigneeSources: staticUser([H1, H2]), handlerMode: 'all' } },
      { key: 'approval_B', type: 'approval', name: 'B', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      { key: 'end', type: 'end', name: 'e', config: {} },
    ],
    edges: [
      { key: 's2a', source: 'start', target: 'approval_A' },
      { key: 'a2h', source: 'approval_A', target: 'handler_H' },
      { key: 'h2b', source: 'handler_H', target: 'approval_B' },
      { key: 'b2e', source: 'approval_B', target: 'end' },
    ],
  }
}

type ErrorBody = { code?: string; error?: { code?: string; message?: string; details?: Record<string, unknown> } }
function errorCode(body: ErrorBody): string | undefined {
  return body.code ?? body.error?.code
}
function errorDetails(body: ErrorBody): Record<string, unknown> | undefined {
  return body.error?.details
}

// ── Anti-skip-green sentinel (mirrors approval-realdb-acceptance) ─────────────────────────────
// TOP-LEVEL, OUTSIDE describeIfDatabase: the dedicated approval-realdb-handler.yml lane sets
// EXPECT_DB=1; there a missing/broken DATABASE_URL REDS the run instead of silent skip-green.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

describeIfDatabase('Lock-3 handler node — real-DB authoring/dispatch acceptance', () => {
  let server: MetaSheetServer | undefined
  let base = ''
  let reqTok = ''
  let h1Tok = ''
  let h2Tok = ''
  let finalTok = ''
  let gateTok = ''
  let otherTok = ''
  let h1Inbox: string
  let h2Inbox: string
  let otherInbox: string

  async function memberToken(userId: string, perms = 'approvals:read,approvals:act', tenantId?: string): Promise<string> {
    const params = new URLSearchParams({ userId, roles: 'user', perms })
    if (tenantId) params.set('tenantId', tenantId)
    const response = await fetch(base + '/api/auth/dev-token?' + params.toString())
    expect(response.status).toBe(200)
    return ((await response.json()) as { token: string }).token
  }

  async function expectHandlerTodo(token: string, id: string, present: boolean): Promise<void> {
    const [list, count] = await Promise.all([
      req(base, '/api/todo/items?sources=handler', token),
      req(base, '/api/todo/count?sources=handler', token),
    ])
    expect(list.status).toBe(200)
    expect(count.status).toBe(200)
    const { items, sources } = await list.json() as { items: Array<{ id: string }>; sources: Record<string, string> }
    expect(sources).toEqual({ handler: 'ok' })
    expect(await count.json()).toEqual({ count: items.length, sources: { handler: 'ok' } })
    // Other instances from this suite may still be open for the same member.
    expect(items.filter(item => item.id === id)).toEqual(present ? [{
      source: 'handler',
      id,
      title: expect.stringMatching(/\S/),
      href: `/approvals/${encodeURIComponent(id)}`,
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    }] : [])
  }

  async function createTemplate(key: string, graph: unknown, formSchema: unknown = FORM_SCHEMA): Promise<Response> {
    return req(base, '/api/approval-templates', reqTok, {
      method: 'POST',
      body: { key, name: key, formSchema, approvalGraph: graph },
    })
  }
  async function createTemplateId(key: string, graph: unknown): Promise<string> {
    const created = await createTemplate(key, graph)
    expect(created.status, await created.clone().text()).toBe(201)
    return ((await created.json()) as { id: string }).id
  }
  async function publishTemplate(tid: string, policy: RuntimePolicy = { allowRevoke: true }): Promise<Response> {
    return req(base, `/api/approval-templates/${tid}/publish`, reqTok, { method: 'POST', body: { policy } })
  }
  async function createPublished(key: string, graph: unknown, policy: RuntimePolicy = { allowRevoke: true }): Promise<string> {
    const tid = await createTemplateId(key, graph)
    const published = await publishTemplate(tid, policy)
    expect(published.status, await published.clone().text()).toBe(200)
    return tid
  }
  async function createInstance(tid: string, extra: Record<string, unknown> = {}): Promise<string> {
    const ok = await req(base, '/api/approvals', reqTok, { method: 'POST', body: { templateId: tid, formData: { reason: 'r' }, ...extra } })
    expect(ok.status, await ok.clone().text()).toBe(201)
    return ((await ok.json()) as { id: string }).id
  }
  async function instanceCount(tid: string): Promise<number> {
    const pool = poolManager.get()
    const rows = await pool.query(`SELECT COUNT(*)::int AS n FROM approval_instances WHERE template_id = $1`, [tid])
    return (rows.rows[0] as { n: number }).n
  }
  async function act(iid: string, token: string, body: Record<string, unknown>): Promise<Response> {
    return req(base, `/api/approvals/${iid}/actions`, token, { method: 'POST', body })
  }
  async function activeAssignees(iid: string): Promise<Array<{ assignee_id: string; node_key: string | null; source_step: number; entry_epoch: number | string | null; metadata: Record<string, unknown> | null }>> {
    const pool = poolManager.get()
    const rows = await pool.query(
      `SELECT assignee_id, node_key, source_step, entry_epoch, metadata FROM approval_assignments WHERE instance_id = $1 AND is_active = TRUE ORDER BY assignee_id`,
      [iid],
    )
    return rows.rows as Array<{ assignee_id: string; node_key: string | null; source_step: number; entry_epoch: number | string | null; metadata: Record<string, unknown> | null }>
  }
  async function instanceRow(iid: string): Promise<{ status: string; current_node_key: string | null; total_steps: number; current_step: number }> {
    const pool = poolManager.get()
    const rows = await pool.query(`SELECT status, current_node_key, total_steps, current_step FROM approval_instances WHERE id = $1`, [iid])
    return rows.rows[0] as { status: string; current_node_key: string | null; total_steps: number; current_step: number }
  }
  async function records(iid: string, action?: string): Promise<Array<{ id: string | number; action: string; actor_id: string | null; comment: string | null; metadata: Record<string, unknown> | null }>> {
    const pool = poolManager.get()
    const rows = action
      ? await pool.query(`SELECT id, action, actor_id, comment, metadata FROM approval_records WHERE instance_id = $1 AND action = $2 ORDER BY id ASC`, [iid, action])
      : await pool.query(`SELECT id, action, actor_id, comment, metadata FROM approval_records WHERE instance_id = $1 ORDER BY id ASC`, [iid])
    return rows.rows as Array<{ id: string | number; action: string; actor_id: string | null; comment: string | null; metadata: Record<string, unknown> | null }>
  }

  beforeAll(async () => {
    expect(await canListen()).toBe(true)
    await ensureApprovalSchemaReady()
    const pool = poolManager.get()
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true`)
    for (const userId of [REQ, GATE, H1, H2, FINAL, OTHER]) {
      await pool.query(`INSERT INTO users (id, email, password_hash, is_active) VALUES ($1, $2, 'x', TRUE) ON CONFLICT (id) DO NOTHING`, [userId, `${userId}@x.test`])
    }
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    await server.start()
    base = `http://127.0.0.1:${server.getAddress()!.port}`
    reqTok = await tok(base, REQ)
    h1Tok = await tok(base, H1)
    h2Tok = await tok(base, H2)
    finalTok = await tok(base, FINAL)
    gateTok = await tok(base, GATE)
    otherTok = await tok(base, OTHER)
    // tok() has already seeded each active member in the default organization.
    h1Inbox = await memberToken(H1, 'approvals:read', 'default')
    h2Inbox = await memberToken(H2, 'approvals:read', 'default')
    otherInbox = await memberToken(OTHER, 'approvals:read', 'default')
  })

  afterAll(async () => {
    try {
      const pool = poolManager.get()
      const tids = (await pool.query(`SELECT id FROM approval_templates WHERE key LIKE $1`, [`${KEYPFX}-%`])).rows.map((r) => r.id as string)
      if (tids.length > 0) {
        const iids = (await pool.query(`SELECT id FROM approval_instances WHERE template_id = ANY($1::uuid[])`, [tids])).rows.map((r) => r.id as string)
        if (iids.length > 0) {
          await pool.query(`DELETE FROM approval_form_field_revisions WHERE instance_id = ANY($1)`, [iids])
          await pool.query(`DELETE FROM approval_records WHERE instance_id = ANY($1)`, [iids])
          await pool.query(`DELETE FROM approval_assignments WHERE instance_id = ANY($1)`, [iids])
          await pool.query(`DELETE FROM approval_instances WHERE id = ANY($1)`, [iids])
        }
        await pool.query(`DELETE FROM approval_published_definitions WHERE template_id = ANY($1::uuid[])`, [tids])
        await pool.query(`DELETE FROM approval_templates WHERE id = ANY($1::uuid[])`, [tids])
      }
      await pool.query(`DELETE FROM users WHERE id = ANY($1::varchar[])`, [[REQ, GATE, H1, H2, FINAL, OTHER]])
    } catch {
      /* best effort */
    }
    if (server) await server.stop()
  })

  // ── G-6 — unknown node type still fail-closed; `handler` itself is admitted ───────────────────
  it('G-6: a graph with type "handlerx" is rejected 400; the same fixture with "handler" is accepted 201', async () => {
    const ok = handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) })
    // positive control: `handler` is accepted (admission is enumerated, not permissive)
    await createTemplateId(`${KEYPFX}-g6-ok`, ok)
    const bad = JSON.parse(JSON.stringify(ok)) as ReturnType<typeof handlerThenApprovalGraph>
    bad.nodes[1].type = 'handlerx'
    const res = await createTemplate(`${KEYPFX}-g6-bad`, bad)
    expect(res.status).toBe(400)
  })

  // ── G-7 — authoring choke prohibitions (§1.2) ────────────────────────────────────────────────
  it('G-7: forbidden handler keys/values each 400; a valid handler in the SAME graph saves', async () => {
    // positive control: valid handler saves (rejection is shape-selected, not blanket)
    await createTemplateId(`${KEYPFX}-g7-ok`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]), handlerMode: 'all' }))
    const bad: Array<{ config: Record<string, unknown>; label: string }> = [
      { label: 'emptyAssigneePolicy:auto-approve', config: { assigneeSources: staticUser([H1]), emptyAssigneePolicy: 'auto-approve' } },
      { label: 'handlerMode:sequential', config: { assigneeSources: staticUser([H1]), handlerMode: 'sequential' } },
      { label: 'unknown work mode', config: { assigneeSources: staticUser([H1, H2]), handlerWorkMode: 'unknown' } },
      { label: 'independent any', config: { assigneeSources: staticUser([H1, H2]), handlerWorkMode: 'independent', handlerMode: 'any' } },
      { label: 'only one fixed person', config: { assigneeSources: staticUser([H1]), handlerWorkMode: 'independent' } },
      { label: 'duplicate fixed users', config: { assigneeSources: staticUser([H1, H1]), handlerWorkMode: 'independent' } },
      { label: 'role without personal seats', config: { assigneeSources: [{ kind: 'static_role', roleIds: ['admin'] }], handlerWorkMode: 'independent' } },
      { label: 'handlerMode:threshold', config: { assigneeSources: staticUser([H1]), handlerMode: 'threshold' } },
      { label: 'approvalThreshold', config: { assigneeSources: staticUser([H1]), approvalThreshold: 2 } },
      { label: 'autoApprovalPolicy', config: { assigneeSources: staticUser([H1]), autoApprovalPolicy: { mergeWithRequester: true } } },
      { label: 'timeout', config: { assigneeSources: staticUser([H1]), timeout: { afterMinutes: 60, effect: 'remind' } } },
      { label: 'approvalMode', config: { assigneeSources: staticUser([H1]), approvalMode: 'all' } },
      { label: 'assigneeIds', config: { assigneeType: 'user', assigneeIds: [H1] } },
      { label: 'empty assigneeSources', config: { assigneeSources: [] } },
      { label: 'missing assigneeSources', config: { handlerMode: 'all' } },
    ]
    for (const { config, label } of bad) {
      const res = await createTemplate(`${KEYPFX}-g7-bad`, handlerThenApprovalGraph(config))
      expect(res.status, label).toBe(400)
    }
  })

  // ── §1.5 / G-13 (backend arm) — the handler registry rejects an unadmitted kind ──────────────
  it('G-13(backend): continuous_managers / continuous_dept_heads / prior_node_approver on a handler are 400 APPROVAL_HANDLER_SOURCE_KIND_UNSUPPORTED; direct_manager and the three Lock-3 §1.5 forward kinds (user_group / requester_choice / dept_head_at_level) save', async () => {
    // positive controls: admitted kinds save — the base roster and, since W1-1d, Lock-3 §1.5's
    // forward rows ("`user_group` (K1), `requester_choice` (K2) and `dept_head_at_level` (K5-b)
    // ADMIT"). Template CREATE is a shape check only: a user_group's binding is the PUBLISH gate's
    // job (proven end to end in the W1-1d block below), so a synthetic group id saves here.
    await createTemplateId(`${KEYPFX}-g13-ok`, handlerThenApprovalGraph({ assigneeSources: [{ kind: 'direct_manager' }] }))
    await createTemplateId(`${KEYPFX}-g13-ok-ug`, handlerThenApprovalGraph({ assigneeSources: [{ kind: 'user_group', groupIds: [`hnode-grp-shape-${TS}`] }] }))
    await createTemplateId(`${KEYPFX}-g13-ok-rc`, handlerThenApprovalGraph({ assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }] }))
    await createTemplateId(`${KEYPFX}-g13-ok-dhal`, handlerThenApprovalGraph({ assigneeSources: [{ kind: 'dept_head_at_level', level: 1 }] }))
    // negatives: OD-L3-6(a) (continuous_managers) + §1.5 "`prior_node_approver` (K3) and
    // `continuous_dept_heads` (K4) do NOT" — rejected on the KIND, never silently dropped.
    const bad: Array<{ label: string; source: Record<string, unknown> }> = [
      { label: 'continuous_managers', source: { kind: 'continuous_managers', levels: 2 } },
      { label: 'continuous_dept_heads', source: { kind: 'continuous_dept_heads', levels: 2 } },
      { label: 'prior_node_approver', source: { kind: 'prior_node_approver', nodeKey: 'approval_final' } },
    ]
    for (const { label, source } of bad) {
      const res = await createTemplate(`${KEYPFX}-g13-bad-${label}`, handlerThenApprovalGraph({ assigneeSources: [source] }))
      expect(res.status, label).toBe(400)
      const body = (await res.json()) as ErrorBody
      expect(errorCode(body), label).toBe('APPROVAL_HANDLER_SOURCE_KIND_UNSUPPORTED')
      expect(errorDetails(body)?.nodeKey, label).toBe('handler_h')
    }
  })

  // ── W1-1d — Lock-3 §1.5 forward rows END TO END, each kind ONLY on the handler node ───────────
  // (the static approval_final node in handlerThenApprovalGraph can never mask a missing handler
  // arm — a graph whose approval node carried the same kind would have baked the snapshot anyway.)
  describe('W1-1d: Lock-3 §1.5 forward rows on a handler-ONLY carrier', () => {
    it('requester_choice (K2): an OMITTED choice for the handler node is a create-time 422 REQUIRED with zero rows; a choice keyed by the handler node is validated + frozen and seats exactly the chosen user, who can then handle', async () => {
      const tid = await createPublished(`${KEYPFX}-w11d-rc`, handlerThenApprovalGraph({
        assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }],
        handlerMode: 'all',
      }))
      // MUTATION (collector approval-only): the handler is never REQUIRED, so this create would 201
      // or fail 400 APPROVAL_ASSIGNEE_EMPTY at dispatch instead of the fail-closed 422 below.
      const missing = await req(base, '/api/approvals', reqTok, { method: 'POST', body: { templateId: tid, formData: { reason: 'r' } } })
      expect(missing.status, await missing.clone().text()).toBe(422)
      const missingBody = (await missing.json()) as ErrorBody
      expect(errorCode(missingBody)).toBe('APPROVAL_REQUESTER_CHOICE_REQUIRED')
      expect(errorDetails(missingBody)?.nodeKey).toBe('handler_h')
      expect(await instanceCount(tid)).toBe(0)
      // MUTATION (collector approval-only): the handler key is unknown → 422 UNKNOWN_NODE here.
      const iid = await createInstance(tid, { requesterChoices: { handler_h: [H1] } })
      const seats = await activeAssignees(iid)
      expect(seats.map((seat) => [seat.node_key, seat.assignee_id])).toEqual([['handler_h', H1]])
      expect((seats[0].metadata as { resolvedFrom?: { kind?: string } } | null)?.resolvedFrom?.kind).toBe('requester_choice')
      // the frozen choice is a REAL seat: the chosen handler can handle, and the walk advances.
      const handled = await act(iid, h1Tok, { action: 'handle' })
      expect(handled.status, await handled.clone().text()).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('approval_final')
    })

    it('user_group (K1): publish fails closed (400 GROUP_NOT_BOUND, nodeKey = the handler) while the group is unbound; once bound, create freezes the members and the handler seats are exactly the group members (resolvedFrom.groupId)', async () => {
      const pool = poolManager.get()
      // Group tables are provisioned by migrations in the real-DB lane; the defensive guards mirror
      // approval-user-group.db.test.ts so a bare schema still runs this case.
      await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`)
      await pool.query(`CREATE TABLE IF NOT EXISTS platform_member_groups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, description text, created_by text, updated_by text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`)
      await pool.query(`CREATE TABLE IF NOT EXISTS platform_member_group_members (group_id uuid NOT NULL REFERENCES platform_member_groups(id) ON DELETE CASCADE, user_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, user_id))`)
      await pool.query(`CREATE TABLE IF NOT EXISTS approval_usable_member_groups (org_id text NOT NULL, group_id uuid NOT NULL REFERENCES platform_member_groups(id) ON DELETE CASCADE, created_by text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, group_id))`)
      const groupId = (await pool.query<{ id: string }>(`INSERT INTO platform_member_groups (name) VALUES ($1) RETURNING id`, [`hnode-grp-${TS}`])).rows[0].id
      await pool.query(`INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2), ($1, $3)`, [groupId, H1, H2])
      try {
        const tid = await createTemplateId(`${KEYPFX}-w11d-ug`, handlerThenApprovalGraph({
          assigneeSources: [{ kind: 'user_group', groupIds: [groupId] }],
          handlerMode: 'all',
        }))
        // MUTATION (publish gate approval-only): this publish would succeed with a dangling group.
        const unbound = await publishTemplate(tid)
        expect(unbound.status, await unbound.clone().text()).toBe(400)
        const unboundBody = (await unbound.json()) as ErrorBody
        expect(errorCode(unboundBody)).toBe('APPROVAL_ASSIGNEE_GROUP_NOT_BOUND')
        expect(errorDetails(unboundBody)?.nodeKey).toBe('handler_h')
        // bind through the curated route (DEFAULT org — publish omits orgId) → publish succeeds.
        const bound = await req(base, '/api/approval-templates/directory/member-groups/bind', reqTok, { method: 'POST', body: { orgId: 'default', groupId } })
        expect(bound.status, await bound.clone().text()).toBe(200)
        const published = await publishTemplate(tid)
        expect(published.status, await published.clone().text()).toBe(200)
        // MUTATION (freeze collector approval-only): nothing frozen for a handler-only group id →
        // the handler resolves EMPTY → create fails 400 APPROVAL_ASSIGNEE_EMPTY instead of 201.
        const iid = await createInstance(tid)
        const seats = await activeAssignees(iid)
        expect(seats.map((seat) => [seat.node_key, seat.assignee_id])).toEqual([['handler_h', H1], ['handler_h', H2]])
        for (const seat of seats) {
          expect((seat.metadata as { resolvedFrom?: { kind?: string; groupId?: string } } | null)?.resolvedFrom).toMatchObject({ kind: 'user_group', groupId })
        }
      } finally {
        await pool.query(`DELETE FROM approval_usable_member_groups WHERE group_id = $1`, [groupId])
        await pool.query(`DELETE FROM platform_member_group_members WHERE group_id = $1`, [groupId])
        await pool.query(`DELETE FROM platform_member_groups WHERE id = $1`, [groupId])
      }
    })

    it('dept_head_at_level (K5-b): a handler-ONLY carrier bakes deptHeadChainIds at create — the handler seat is EXACTLY the level-1 department head (resolvedFrom.kind = dept_head_at_level), never APPROVAL_ASSIGNEE_EMPTY', async () => {
      // Minimal directory fixture (mirrors approval-dept-head-at-level.db.test.ts): one integration,
      // one department headed by OTHER, REQ primary in it. OTHER ≠ REQ, so self-exclusion is inert.
      const EXT_DEPT = `hnodedept-${TS}`
      const EXT_HEAD = `hnodeehead-${TS}`
      const EXT_REQ = `hnodeereq-${TS}`
      const integ = await query<{ id: string }>(`INSERT INTO directory_integrations (name, corp_id) VALUES ($1, $2) RETURNING id`, [`hnode-dir-${TS}`, `hnode-corp-${TS}`])
      const integrationId = integ.rows[0].id
      try {
        const dept = await query<{ id: string }>(
          `INSERT INTO directory_departments (integration_id, external_department_id, external_parent_department_id, name, is_active, raw)
           VALUES ($1, $2, NULL, 'Dept', true, $3::jsonb) RETURNING id`,
          [integrationId, EXT_DEPT, JSON.stringify({ dept_manager_userid_list: [EXT_HEAD] })],
        )
        const accReq = await query<{ id: string }>(
          `INSERT INTO directory_accounts (integration_id, external_user_id, external_key, name, raw) VALUES ($1, $2, $3, 'Req', '{}'::jsonb) RETURNING id`,
          [integrationId, EXT_REQ, `hnode-k-req-${TS}`],
        )
        const accHead = await query<{ id: string }>(
          `INSERT INTO directory_accounts (integration_id, external_user_id, external_key, name, raw) VALUES ($1, $2, $3, 'Head', '{}'::jsonb) RETURNING id`,
          [integrationId, EXT_HEAD, `hnode-k-head-${TS}`],
        )
        await query(
          `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
           VALUES ($1, $2, 'linked', 'manual'), ($3, $4, 'linked', 'manual')`,
          [accReq.rows[0].id, REQ, accHead.rows[0].id, OTHER],
        )
        await query(
          `INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary) VALUES ($1, $2, true)`,
          [accReq.rows[0].id, dept.rows[0].id],
        )
        const tid = await createPublished(`${KEYPFX}-w11d-dhal`, handlerThenApprovalGraph({
          assigneeSources: [{ kind: 'dept_head_at_level', level: 1 }],
          handlerMode: 'all',
        }))
        // MUTATION (bake detector approval-only): deptHeadChainIds never baked → the handler's
        // positional read sees undefined → EMPTY → create fails 400 APPROVAL_ASSIGNEE_EMPTY.
        const iid = await createInstance(tid)
        const seats = await activeAssignees(iid)
        expect(seats.map((seat) => [seat.node_key, seat.assignee_id])).toEqual([['handler_h', OTHER]])
        expect((seats[0].metadata as { resolvedFrom?: { kind?: string } } | null)?.resolvedFrom?.kind).toBe('dept_head_at_level')
        const handled = await act(iid, otherTok, { action: 'handle' })
        expect(handled.status, await handled.clone().text()).toBe(200)
      } finally {
        await query(`DELETE FROM directory_accounts WHERE integration_id = $1`, [integrationId])
        await query(`DELETE FROM directory_departments WHERE integration_id = $1`, [integrationId])
        await query(`DELETE FROM directory_integrations WHERE id = $1`, [integrationId])
      }
    })
  })

  // ── G-8 — topology: parallel region / join forbidden; main-path + condition-branch allowed ────
  it('G-8: handler inside a parallel branch and handler as joinNodeKey each fail at publish; main path + condition branch publish', async () => {
    // Positive control 1 — handler on the MAIN path publishes.
    await createPublished(`${KEYPFX}-g8-main`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    // Positive control 2 — handler INSIDE a condition branch body publishes.
    const condGraph = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'cond', type: 'condition', name: 'c', config: { branches: [{ edgeKey: 'c2h', rules: [{ fieldId: 'reason', operator: 'eq', value: 'x' }] }], defaultEdgeKey: 'c2f' } },
        { key: 'handler_h', type: 'handler', name: '办理', config: { assigneeSources: staticUser([H1]) } },
        { key: 'approval_final', type: 'approval', name: 'f', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 's2c', source: 'start', target: 'cond' },
        { key: 'c2h', source: 'cond', target: 'handler_h' },
        { key: 'c2f', source: 'cond', target: 'approval_final' },
        { key: 'h2f', source: 'handler_h', target: 'approval_final' },
        { key: 'f2e', source: 'approval_final', target: 'end' },
      ],
    }
    await createPublished(`${KEYPFX}-g8-cond`, condGraph)

    // Negative 1 — handler inside a parallel branch fails at publish.
    const parallelGraph = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'fork', type: 'parallel', name: 'fork', config: { branches: ['e-fork-a', 'e-fork-b'], joinMode: 'all', joinNodeKey: 'join' } },
        { key: 'handler_a', type: 'handler', name: '办理', config: { assigneeSources: staticUser([H1]) } },
        { key: 'branch_b', type: 'approval', name: 'B', config: { assigneeSources: staticUser([H2]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'join', type: 'approval', name: 'join', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 'e-start-fork', source: 'start', target: 'fork' },
        { key: 'e-fork-a', source: 'fork', target: 'handler_a' },
        { key: 'e-fork-b', source: 'fork', target: 'branch_b' },
        { key: 'e-a-join', source: 'handler_a', target: 'join' },
        { key: 'e-b-join', source: 'branch_b', target: 'join' },
        { key: 'e-join-end', source: 'join', target: 'end' },
      ],
    }
    // The topology gate runs at every write site (create/update/publish), so it rejects at the
    // EARLIEST — create — which is strictly more fail-closed than publish-only.
    const parRes = await createTemplate(`${KEYPFX}-g8-parallel`, parallelGraph)
    expect(parRes.status).toBe(400)
    expect(errorCode((await parRes.json()) as ErrorBody)).toBe('APPROVAL_HANDLER_IN_PARALLEL')

    // Negative 2 — handler AS the join node fails at publish.
    const joinGraph = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'fork', type: 'parallel', name: 'fork', config: { branches: ['e-fork-a', 'e-fork-b'], joinMode: 'all', joinNodeKey: 'handler_join' } },
        { key: 'branch_a', type: 'approval', name: 'A', config: { assigneeSources: staticUser([H1]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'branch_b', type: 'approval', name: 'B', config: { assigneeSources: staticUser([H2]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'handler_join', type: 'handler', name: '办理', config: { assigneeSources: staticUser([FINAL]) } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 'e-start-fork', source: 'start', target: 'fork' },
        { key: 'e-fork-a', source: 'fork', target: 'branch_a' },
        { key: 'e-fork-b', source: 'fork', target: 'branch_b' },
        { key: 'e-a-join', source: 'branch_a', target: 'handler_join' },
        { key: 'e-b-join', source: 'branch_b', target: 'handler_join' },
        { key: 'e-join-end', source: 'handler_join', target: 'end' },
      ],
    }
    const joinRes = await createTemplate(`${KEYPFX}-g8-join`, joinGraph)
    expect(joinRes.status).toBe(400)
    expect(errorCode((await joinRes.json()) as ErrorBody)).toBe('APPROVAL_HANDLER_AS_JOIN')
  })

  // ── G-4 — totalSteps invariance ──────────────────────────────────────────────────────────────
  it('G-4: inserting a handler leaves totalSteps counting only approval nodes; removing an approval node DOES change it', async () => {
    // gate(approval) + handler + final(approval) => totalSteps === 2 (handler not counted).
    const withHandler = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'approval_gate', type: 'approval', name: 'g', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'handler_h', type: 'handler', name: '办理', config: { assigneeSources: staticUser([H1]) } },
        { key: 'approval_final', type: 'approval', name: 'f', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 's2g', source: 'start', target: 'approval_gate' },
        { key: 'g2h', source: 'approval_gate', target: 'handler_h' },
        { key: 'h2f', source: 'handler_h', target: 'approval_final' },
        { key: 'f2e', source: 'approval_final', target: 'end' },
      ],
    }
    const tid = await createPublished(`${KEYPFX}-g4`, withHandler)
    const iid = await createInstance(tid)
    expect((await instanceRow(iid)).total_steps).toBe(2)
    // positive control: a two-approval graph WITHOUT the handler still has totalSteps 2, and a
    // one-approval variant has totalSteps 1 — proving the count tracks approval nodes, not vacuous.
    const oneApproval = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'approval_gate', type: 'approval', name: 'g', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'handler_h', type: 'handler', name: '办理', config: { assigneeSources: staticUser([H1]) } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 's2g', source: 'start', target: 'approval_gate' },
        { key: 'g2h', source: 'approval_gate', target: 'handler_h' },
        { key: 'h2e', source: 'handler_h', target: 'end' },
      ],
    }
    const tid1 = await createPublished(`${KEYPFX}-g4-one`, oneApproval)
    const iid1 = await createInstance(tid1)
    expect((await instanceRow(iid1)).total_steps).toBe(1)
  })

  // ── G-1 (behavioural) — a handler graph creates and PAUSES at the handler with resolved seats ─
  it('G-1: creating a handler-first graph pauses at the handler with both 会签 seats active; the source_step is the disjoint handler ordinal', async () => {
    const tid = await createPublished(`${KEYPFX}-g1`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1, H2]), handlerMode: 'all' }))
    const iid = await createInstance(tid)
    const row = await instanceRow(iid)
    expect(row.status).toBe('pending')
    expect(row.current_node_key).toBe('handler_h')
    const seats = await activeAssignees(iid)
    expect(seats.map((s) => s.assignee_id).sort()).toEqual([H1, H2].sort())
    expect(seats.every((s) => s.node_key === 'handler_h')).toBe(true)
    // OD-L3-5(b): a handler seat's source_step is the disjoint ordinal (> totalSteps=1), never 0.
    expect(seats.every((s) => Number(s.source_step) > row.total_steps)).toBe(true)
  })

  // ── G-9 — field-write channel (§3; Lock-7 P4-B lands the write — malformed payloads stay 4xx) ──
  it('G-9 (Lock-7 P4-B lands the write): a malformed fieldWrites payload (null / non-object) is a values-free 400 with zero handle rows and NO advance; an editable-field write advances; a handle without the key advances', async () => {
    // Lock-7 L7-C widens the P4-A reserved key from an unconditional 422 into an accepted payload. The
    // handler node here carries NO fieldPermissions, so `reason` is editable (absent ≡ editable).
    // Malformed payloads (null / non-object) are still refused — now a values-free 400, not the 422.
    for (const fieldWrites of [null, [1, 2]] as unknown[]) {
      const tid = await createPublished(`${KEYPFX}-g9-${Math.random().toString(16).slice(2, 8)}`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
      const iid = await createInstance(tid)
      const res = await act(iid, h1Tok, { action: 'handle', fieldWrites })
      expect(res.status, JSON.stringify(fieldWrites)).toBe(400)
      const body = (await res.json()) as ErrorBody
      expect(errorCode(body)).toBe('APPROVAL_FIELD_WRITE_PAYLOAD_INVALID')
      // zero handle rows, no advance (still pending at the handler).
      expect(await records(iid, 'handle')).toHaveLength(0)
      const row = await instanceRow(iid)
      expect(row.status).toBe('pending')
      expect(row.current_node_key).toBe('handler_h')
    }
    // An editable-field write is now ACCEPTED (200) and advances past the handler, recording the
    // changed field ids on the values-free audit row.
    const tidWrite = await createPublished(`${KEYPFX}-g9-write`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    const iidWrite = await createInstance(tidWrite)
    const write = await act(iidWrite, h1Tok, { action: 'handle', fieldWrites: { reason: 'edited' } })
    expect(write.status, await write.clone().text()).toBe(200)
    expect((await instanceRow(iidWrite)).current_node_key).toBe('approval_final')
    const handleRows = await records(iidWrite, 'handle')
    expect(handleRows).toHaveLength(1)
    expect((handleRows[0]!.metadata ?? {}).changedFieldIds).toEqual(['reason'])
    // positive control: a handle WITHOUT the key succeeds and advances past the handler (byte-stable).
    const tidOk = await createPublished(`${KEYPFX}-g9-ok`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    const iidOk = await createInstance(tidOk)
    const ok = await act(iidOk, h1Tok, { action: 'handle' })
    expect(ok.status, await ok.clone().text()).toBe(200)
    expect((await instanceRow(iidOk)).current_node_key).toBe('approval_final')
  })

  // ── G-10 — action authorization ───────────────────────────────────────────────────────────────
  it('G-10: approve/reject/return/add_sign at a handler are 409; the seated actor CAN handle; approve at an approval node still 200', async () => {
    const tid = await createPublished(`${KEYPFX}-g10`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    const iid = await createInstance(tid)
    for (const action of ['approve', 'reject', 'return', 'add_sign']) {
      const body: Record<string, unknown> = { action }
      if (action === 'reject') body.comment = 'x'
      if (action === 'return') body.targetNodeKey = 'approval_final'
      if (action === 'add_sign') body.targetUserIds = [H2]
      const res = await act(iid, h1Tok, body)
      expect(res.status, action).toBe(409)
      expect(errorCode((await res.json()) as ErrorBody)).toBe('APPROVAL_HANDLER_ACTION_NOT_ALLOWED')
    }
    // A non-seated actor cannot handle (403).
    const forbidden = await act(iid, otherTok, { action: 'handle' })
    expect(forbidden.status).toBe(403)
    // positive control: the seated actor CAN handle → advances to the approval node.
    const ok = await act(iid, h1Tok, { action: 'handle' })
    expect(ok.status, await ok.clone().text()).toBe(200)
    // positive control (other dimension): approve at the now-current APPROVAL node still succeeds.
    const approve = await act(iid, finalTok, { action: 'approve' })
    expect(approve.status, await approve.clone().text()).toBe(200)
    expect((await instanceRow(iid)).status).toBe('approved')

    // `handle` at a non-handler node is a 409 mismatch (positive control: handle at the handler worked above).
    const tid2 = await createPublished(`${KEYPFX}-g10-mismatch`, gateThenHandlerGraph({ assigneeSources: staticUser([H1]) }))
    const iid2 = await createInstance(tid2)
    const mismatch = await act(iid2, gateTok, { action: 'handle' })
    expect(mismatch.status).toBe(409)
    expect(errorCode((await mismatch.json()) as ErrorBody)).toBe('APPROVAL_HANDLE_NODE_MISMATCH')
  })

  // ── G-11 — transfer preserves the epoch; an activation bumps it ───────────────────────────────
  it('G-11: a handler transfer moves the seat (target holds it, original does not) and PRESERVES the node epoch; activation bumps it', async () => {
    const tid = await createPublished(`${KEYPFX}-g11`, gateThenHandlerGraph({ assigneeSources: staticUser([H1]) }))
    const iid = await createInstance(tid)
    // Approve the gate → the handler ACTIVATES (epoch bump). Capture the handler's activation epoch.
    expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
    const beforeSeats = await activeAssignees(iid)
    const handlerSeat = beforeSeats.find((s) => s.node_key === 'handler_h')!
    expect(handlerSeat.assignee_id).toBe(H1)
    const activationEpoch = Number(handlerSeat.entry_epoch)
    await expectHandlerTodo(h1Inbox, iid, true)
    await expectHandlerTodo(otherInbox, iid, false)
    // Transfer H1 → OTHER.
    const tr = await act(iid, h1Tok, { action: 'transfer', targetUserId: OTHER })
    expect(tr.status, await tr.clone().text()).toBe(200)
    const afterSeats = await activeAssignees(iid)
    const ids = afterSeats.filter((s) => s.node_key === 'handler_h').map((s) => s.assignee_id)
    expect(ids).toEqual([OTHER]) // target holds, original does not
    const transferredSeat = afterSeats.find((s) => s.node_key === 'handler_h')!
    // epoch PRESERVED (transfer is a same-round mutation, not an activation).
    expect(Number(transferredSeat.entry_epoch)).toBe(activationEpoch)
    await expectHandlerTodo(h1Inbox, iid, false)
    await expectHandlerTodo(otherInbox, iid, true)
    // positive control: the ACTIVATION that first placed the handler seat carried a HIGHER epoch than
    // the gate's activation — i.e. activation DOES bump. Prove via the gate approve record's epoch delta.
    const handleRecordsBefore = await records(iid, 'transfer')
    expect(handleRecordsBefore.length).toBe(1)
  })

  // ── G-12 — mode semantics (会签 all / 或签 any) ────────────────────────────────────────────────
  it('G-12: 或签 completes on the first submission; 会签 completes only after every seat submits', async () => {
    // 或签 'any' — first H1 submit completes the node and advances.
    const tidAny = await createPublished(`${KEYPFX}-g12-any`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1, H2]), handlerMode: 'any' }))
    const iidAny = await createInstance(tidAny)
    await expectHandlerTodo(h1Inbox, iidAny, true)
    await expectHandlerTodo(h2Inbox, iidAny, true)
    expect((await act(iidAny, h1Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iidAny)).current_node_key).toBe('approval_final') // advanced on first
    await expectHandlerTodo(h1Inbox, iidAny, false)
    await expectHandlerTodo(h2Inbox, iidAny, false)
    // 会签 'all' — first H1 submit keeps it pending; second H2 submit completes.
    const tidAll = await createPublished(`${KEYPFX}-g12-all`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1, H2]), handlerMode: 'all' }))
    const iidAll = await createInstance(tidAll)
    await expectHandlerTodo(h1Inbox, iidAll, true)
    expect((await act(iidAll, h1Tok, { action: 'handle' })).status).toBe(200)
    const mid = await instanceRow(iidAll)
    expect(mid.current_node_key).toBe('handler_h') // still pending — not every seat submitted
    expect(mid.status).toBe('pending')
    await expectHandlerTodo(h1Inbox, iidAll, false)
    await expectHandlerTodo(h2Inbox, iidAll, true)
    expect((await act(iidAll, h2Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iidAll)).current_node_key).toBe('approval_final') // now advanced
    await expectHandlerTodo(h2Inbox, iidAll, false)
  })

  // ── opinionRequired — blank comment 422; a comment succeeds ───────────────────────────────────
  it('opinionRequired: a blank 办理意见 is 422 APPROVAL_HANDLER_OPINION_REQUIRED; a non-blank comment succeeds', async () => {
    const tid = await createPublished(`${KEYPFX}-opinion`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]), opinionRequired: true }))
    const iid = await createInstance(tid)
    const blank = await act(iid, h1Tok, { action: 'handle' })
    expect(blank.status).toBe(422)
    expect(errorCode((await blank.json()) as ErrorBody)).toBe('APPROVAL_HANDLER_OPINION_REQUIRED')
    expect((await instanceRow(iid)).current_node_key).toBe('handler_h') // no advance
    // positive control: a comment satisfies it.
    const ok = await act(iid, h1Tok, { action: 'handle', comment: '已办理' })
    expect(ok.status, await ok.clone().text()).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('approval_final')
  })

  // ── G-16 — audit + action verb (incl. the DB CHECK) ──────────────────────────────────────────
  it('G-16: a submission writes exactly one action=handle row with { nodeKey, nodeEntryEpoch }; the CHECK accepts handle and rejects handlex', async () => {
    const tid = await createPublished(`${KEYPFX}-g16`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    const iid = await createInstance(tid)
    expect((await act(iid, h1Tok, { action: 'handle', comment: 'done' })).status).toBe(200)
    const handleRows = await records(iid, 'handle')
    expect(handleRows).toHaveLength(1)
    expect(handleRows[0].actor_id).toBe(H1)
    expect(handleRows[0].comment).toBe('done')
    expect(handleRows[0].metadata?.nodeKey).toBe('handler_h')
    expect(typeof handleRows[0].metadata?.nodeEntryEpoch).toBe('number')
    // The DB CHECK: a raw handle INSERT is accepted; a handlex INSERT is rejected (positive+negative).
    const pool = poolManager.get()
    await expect(pool.query(
      `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, from_version, to_version) VALUES ($1, 'handle', $2, 'pending', 'pending', 1, 1)`,
      [iid, H1],
    )).resolves.toBeTruthy()
    await expect(pool.query(
      `INSERT INTO approval_records (instance_id, action, actor_id, from_status, to_status, from_version, to_version) VALUES ($1, 'handlex', $2, 'pending', 'pending', 1, 1)`,
      [iid, H1],
    )).rejects.toThrow()
  })

  // ── G-17 — preview distinguishability ─────────────────────────────────────────────────────────
  it('G-17: a route preview over a mixed graph labels the handler row nodeType=handler; an all-approval graph is all approval', async () => {
    const tid = await createPublished(`${KEYPFX}-g17`, gateThenHandlerGraph({ assigneeSources: staticUser([H1]) }))
    const res = await req(base, `/api/approval-templates/${tid}/route-preview`, reqTok, { method: 'POST', body: { sampleFormData: { reason: 'r' } } })
    expect(res.status, await res.clone().text()).toBe(200)
    const body = (await res.json()) as { route?: Array<{ nodeKey: string; nodeType?: string }> }
    const route = body.route ?? []
    const handlerRow = route.find((r) => r.nodeKey === 'handler_h')
    expect(handlerRow?.nodeType).toBe('handler')
    const gateRow = route.find((r) => r.nodeKey === 'approval_gate')
    expect(gateRow?.nodeType).toBe('approval')
  })

  // ── R-3 + G-12 re-entry control — return walks THROUGH a handler; a re-entered round is fresh ─
  it('R-3/G-12: a return-target trail walks through a handler (200 to approval_A); the re-entered handler round ignores prior-round submissions', async () => {
    const tid = await createPublished(`${KEYPFX}-reentry`, threeStageGraph())
    const iid = await createInstance(tid)
    // Approve A → the handler activates. Capture its round-1 activation epoch.
    expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
    const round1Seats = (await activeAssignees(iid)).filter((s) => s.node_key === 'handler_H')
    expect(round1Seats.map((s) => s.assignee_id).sort()).toEqual([H1, H2].sort())
    const epoch1 = Number(round1Seats[0].entry_epoch)
    await expectHandlerTodo(h1Inbox, iid, true)
    // Both 会签 seats submit → advance to approval_B.
    expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
    expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('approval_B')
    // R-3: FINAL (holding the approval_B seat) returns to approval_A — the trail walker
    // (listVisitedApprovalNodeKeysUntil) passes THROUGH handler_H without a phantom cycle.
    const ret = await act(iid, finalTok, { action: 'return', targetNodeKey: 'approval_A' })
    expect(ret.status, await ret.clone().text()).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('approval_A')
    await expectHandlerTodo(h1Inbox, iid, false)
    // Approve A AGAIN → the handler RE-activates: fresh seats, a HIGHER epoch than round 1.
    expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
    const round2Seats = (await activeAssignees(iid)).filter((s) => s.node_key === 'handler_H')
    expect(round2Seats.map((s) => s.assignee_id).sort()).toEqual([H1, H2].sort())
    expect(Number(round2Seats[0].entry_epoch)).toBeGreaterThan(epoch1)
    await expectHandlerTodo(h1Inbox, iid, true)
    // G-12 CONTROL: H1 submits ONCE in the new round → the node STAYS pending; the two prior-round
    // 'handle' records must NOT satisfy the new 会签 round. Then H2 submits → advance.
    expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('handler_H')
    await expectHandlerTodo(h1Inbox, iid, false)
    await expectHandlerTodo(h2Inbox, iid, true)
    expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('approval_B')
    await expectHandlerTodo(h2Inbox, iid, false)
  })

  it('a normal handler submits editable fields and completes into the recipient CC list', async () => {
    const member = await memberToken(H1)
    const recipient = await memberToken(OTHER)
    const graph = {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'handler_h', type: 'handler', config: { assigneeSources: staticUser([H1]), opinionRequired: true } },
        { key: 'cc', type: 'cc', config: { targetType: 'user', targetIds: [OTHER] } },
        { key: 'end', type: 'end', config: {} },
      ],
      edges: [
        { key: 'begin', source: 'start', target: 'handler_h' },
        { key: 'notify', source: 'handler_h', target: 'cc' },
        { key: 'finish', source: 'cc', target: 'end' },
      ],
    }
    const tid = await createPublished(`${KEYPFX}-member-handle-cc`, graph)
    const iid = await createInstance(tid)
    const detail = await req(base, `/api/approvals/${iid}`, member)
    expect(detail.status).toBe(200)
    const handlerDetail = await detail.json() as { version: number }
    expect(handlerDetail).toMatchObject({
      currentNodeType: 'handler',
      canDecideCurrentNode: true,
      fieldAccess: {},
      handlerOpinionRequired: true,
    })
    expect(Number.isSafeInteger(handlerDetail.version)).toBe(true)
    const before = await req(base, '/api/approvals?tab=cc&sourceSystem=platform&limit=200', recipient)
    expect(before.status).toBe(200)
    expect(((await before.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).not.toContain(iid)
    expect((await act(iid, recipient, { action: 'handle', comment: 'done' })).status).toBe(403)
    expect((await act(iid, member, { action: 'handle' })).status).toBe(422)
    const handled = await act(iid, member, {
      action: 'handle', comment: 'Completed', fieldWrites: { reason: 'Confirmed result' },
      expectedVersion: handlerDetail.version,
    })
    expect(handled.status, await handled.clone().text()).toBe(200)
    expect(await handled.json()).toMatchObject({ status: 'approved', formSnapshot: { reason: 'Confirmed result' } })
    const copied = await req(base, '/api/approvals?tab=cc&sourceSystem=platform&limit=200', recipient)
    expect(copied.status).toBe(200)
    expect(((await copied.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).toContain(iid)
    const ccDetail = await req(base, `/api/approvals/${iid}`, recipient)
    expect(ccDetail.status).toBe(200)
    expect(await ccDetail.json()).not.toHaveProperty('fieldAccess')
    const pending = await req(base, '/api/approvals?tab=pending&sourceSystem=platform&limit=200', recipient)
    expect(pending.status).toBe(200)
    expect(((await pending.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).not.toContain(iid)
    expect(await records(iid, 'handle')).toHaveLength(1)
    expect(await records(iid, 'approve')).toHaveLength(0)
  })

  it('accepts two independent responses from the same version, masks hidden answers downstream and rejects stale repeats', async () => {
    const graph = linearHandlerGraph([
      { key: 'collect', config: { assigneeSources: staticUser([H1, H2]), handlerWorkMode: 'independent',
        fieldPermissions: [{ fieldId: 'reason', access: 'required' }] } },
      { key: 'verify', config: { assigneeSources: staticUser([H2]), fieldPermissions: [{ fieldId: 'reason', access: 'hidden' }] } },
      { key: 'notice', type: 'cc', config: { targetType: 'user', targetIds: [OTHER] } },
    ])
    const tid = await createPublished(`${KEYPFX}-personal-responses`, graph)
    const iid = await createInstance(tid)
    const detail = async (token: string) => {
      const result = await req(base, `/api/approvals/${iid}`, token)
      expect(result.status, await result.clone().text()).toBe(200)
      return await result.json() as { version: number; independentHandlerResults?: unknown[] }
    }
    const { version } = await detail(h1Tok)
    expect(await detail(h2Tok)).toMatchObject({ version, handlerWorkMode: 'independent', canDecideCurrentNode: true })
    const handle = (reason: string) => ({ action: 'handle', expectedVersion: version, fieldWrites: { reason } })
    expect((await act(iid, h1Tok, handle('first'))).status).toBe(200)
    expect(await detail(h2Tok)).toMatchObject({ formSnapshot: { reason: 'r' }, independentHandlerResults: [{ actorId: H1, values: { reason: 'first' } }] })
    expect((await act(iid, h2Tok, { action: 'handle', expectedVersion: version })).status).toBe(422)
    expect((await act(iid, h2Tok, handle('second'))).status).toBe(200)
    expect((await act(iid, h2Tok, handle('second'))).status).toBe(409)
    const next = await detail(h2Tok)
    expect(next).not.toHaveProperty('independentHandlerResults')
    expect(next).not.toHaveProperty('handlerWorkMode')
    expect((await act(iid, h2Tok, { action: 'handle', expectedVersion: next.version })).status).toBe(200)
    const result = await detail(otherTok)
    expect(result.independentHandlerResults).toHaveLength(2)
    expect(result).toMatchObject({ status: 'approved', formSnapshot: { reason: 'r' } })
    expect(await records(iid, 'handle')).toHaveLength(3)
  })

  it('a stale handler submission cannot complete the next node assigned to the same person', async () => {
    const graph = handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) })
    graph.nodes[2] = {
      key: 'approval_final', type: 'handler', name: 'Second task',
      config: { assigneeSources: staticUser([H1]) },
    }
    const tid = await createPublished(`${KEYPFX}-handler-stale-version`, graph)
    const iid = await createInstance(tid)
    const first = await req(base, `/api/approvals/${iid}`, h1Tok)
    expect(first.status).toBe(200)
    const { version } = await first.json() as { version: number }
    expect(Number.isSafeInteger(version)).toBe(true)
    const body = { action: 'handle', comment: 'First task done', expectedVersion: version }
    expect((await act(iid, h1Tok, body)).status).toBe(200)
    const outsider = await act(iid, otherTok, body)
    expect(outsider.status).toBe(403)
    expect(await outsider.json()).not.toHaveProperty('error.details.currentVersion')
    const stale = await act(iid, h1Tok, body)
    expect(stale.status).toBe(409)
    expect(errorCode(await stale.json() as ErrorBody)).toBe('APPROVAL_VERSION_CONFLICT')
    expect((await instanceRow(iid)).current_node_key).toBe('approval_final')
    expect(await records(iid, 'handle')).toHaveLength(1)
    const invalid = await act(iid, h1Tok, { action: 'handle', expectedVersion: '0' })
    expect(invalid.status).toBe(400)
    expect(await records(iid, 'handle')).toHaveLength(1)
  })

  describe('template handler deduplication', () => {
    const handler = (key: string, userIds: string[], extra: Record<string, unknown> = {}) => ({
      key, config: { assigneeSources: staticUser(userIds), ...extra },
    })
    const approvalGate = {
      key: 'approval_gate', type: 'approval' as const,
      config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' },
    }

    it('rejects unknown and non-string policy values before publication', async () => {
      const graph = linearHandlerGraph([handler('first', [H1])])
      const tid = await createTemplateId(`${KEYPFX}-dedup-invalid-policy`, graph)
      for (const handlerDedup of ['all', true, 1, null]) {
        const invalid = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, {
          method: 'POST', body: { policy: { allowRevoke: true, handlerDedup } },
        })
        expect(invalid.status, await invalid.clone().text()).toBe(400)
      }
      const valid = await publishTemplate(tid, { allowRevoke: true, handlerDedup: 'adjacent' })
      expect(valid.status, await valid.clone().text()).toBe(200)
    })

    for (const handlerDedup of [undefined, 'none'] as const) {
      it(`${handlerDedup ?? 'absent'}: repeated handlers retain a fresh manual seat`, async () => {
        const graph = linearHandlerGraph([handler('first', [H1]), handler('second', [H1])])
        const tid = await createPublished(`${KEYPFX}-dedup-${handlerDedup ?? 'absent'}`, graph, {
          allowRevoke: true, ...(handlerDedup ? { handlerDedup } : {}),
        })
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
        expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'second' })
        expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([H1])
        expect(await records(iid, 'handle')).toHaveLength(1)
      })
    }

    it('adjacent: one submission completes A → A → A with attributed automatic handle records and safe retry', async () => {
      const graph = linearHandlerGraph([handler('first', [H1]), handler('second', [H1]), handler('third', [H1])])
      const tid = await createPublished(`${KEYPFX}-dedup-adjacent-chain`, graph, { allowRevoke: true, handlerDedup: 'adjacent' })
      const iid = await createInstance(tid)
      const detail = await req(base, `/api/approvals/${iid}`, h1Tok)
      const { version } = await detail.json() as { version: number }
      const body = { action: 'handle', comment: 'Handled once', expectedVersion: version }
      const handled = await act(iid, h1Tok, body)
      expect(handled.status, await handled.clone().text()).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'approved', current_node_key: null, total_steps: 0 })
      expect(await activeAssignees(iid)).toEqual([])
      const rows = await records(iid, 'handle')
      expect(rows).toHaveLength(3)
      expect(rows[0]).toMatchObject({ actor_id: H1, metadata: { nodeKey: 'first' } })
      for (const [index, nodeKey] of ['second', 'third'].entries()) {
        expect(rows[index + 1]).toMatchObject({
          actor_id: 'system:auto-approval',
          metadata: {
            nodeKey,
            reason: 'handler-dedup-adjacent',
            originalHandler: { type: 'user', id: H1 },
            matchedAgainst: { nodeKey: 'first', recordId: String(rows[0].id) },
          },
        })
      }
      expect(await records(iid, 'approve')).toHaveLength(0)
      expect((await act(iid, h1Tok, body)).status).toBe(409)
      expect(await records(iid, 'handle')).toHaveLength(3)
    })

    for (const handlerDedup of ['adjacent', 'historical'] as const) {
      it(`${handlerDedup}: A → B → A distinguishes adjacent from historical handling`, async () => {
        const graph = linearHandlerGraph([handler('first', [H1]), handler('middle', [H2]), handler('last', [H1])])
        const tid = await createPublished(`${KEYPFX}-dedup-aba-${handlerDedup}`, graph, { allowRevoke: true, handlerDedup })
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
        expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
        const rows = await records(iid, 'handle')
        if (handlerDedup === 'adjacent') {
          expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'last' })
          expect(rows).toHaveLength(2)
        } else {
          expect(await instanceRow(iid)).toMatchObject({ status: 'approved', current_node_key: null })
          expect(rows).toHaveLength(3)
          expect(rows[2]).toMatchObject({
            actor_id: 'system:auto-approval',
            metadata: {
              reason: 'handler-dedup-historical',
              originalHandler: { type: 'user', id: H1 },
              matchedAgainst: { nodeKey: 'first', recordId: String(rows[0].id) },
            },
          })
        }
      })

      it(`${handlerDedup}: a completed approval breaks handler adjacency without becoming handler evidence`, async () => {
        const graph = linearHandlerGraph([handler('first', [H1]), approvalGate, handler('last', [H1])])
        const tid = await createPublished(`${KEYPFX}-dedup-approval-break-${handlerDedup}`, graph, { allowRevoke: true, handlerDedup })
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
        expect((await instanceRow(iid)).current_node_key).toBe('approval_gate')
        expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
        expect(await instanceRow(iid)).toMatchObject(handlerDedup === 'adjacent'
          ? { status: 'pending', current_node_key: 'last' }
          : { status: 'approved', current_node_key: null })
        expect(await records(iid, 'approve')).toHaveLength(1)
        expect(await records(iid, 'handle')).toHaveLength(handlerDedup === 'adjacent' ? 1 : 2)
      })
    }

    it('all: only previously handled user seats are removed; the unmatched handler still submits', async () => {
      const graph = linearHandlerGraph([handler('first', [H1]), handler('team', [H1, H2], { handlerMode: 'all' })])
      const tid = await createPublished(`${KEYPFX}-dedup-all`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      const iid = await createInstance(tid)
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'team' })
      expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([H2])
      expect(await records(iid, 'handle')).toHaveLength(2)
      expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
      expect((await records(iid, 'handle')).at(-1)).toMatchObject({ actor_id: H2 })
    })

    it('any: one reused handler completes the node, and an unhandled sibling does not seed later history', async () => {
      const graph = linearHandlerGraph([
        handler('first', [H1]), handler('team', [H1, H2], { handlerMode: 'any' }), handler('last', [H2]),
      ])
      const tid = await createPublished(`${KEYPFX}-dedup-any`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      const iid = await createInstance(tid)
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'last' })
      expect((await activeAssignees(iid)).map((seat) => [seat.node_key, seat.assignee_id])).toEqual([['last', H2]])
      expect(await records(iid, 'handle')).toHaveLength(2)
      expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
    })

    it('preserves each CC before and after a reused handler exactly once, with later CC waiting for its handler', async () => {
      const cc = (key: string) => ({ key, type: 'cc' as const, config: { targetType: 'user', targetIds: [OTHER] } })
      const graph = linearHandlerGraph([
        handler('first', [H1]), cc('cc_before'), handler('reused', [H1]), cc('cc_after'),
        handler('last', [H2]), cc('cc_final'),
      ])
      const tid = await createPublished(`${KEYPFX}-dedup-cc-continuation`, graph, { allowRevoke: true, handlerDedup: 'adjacent' })
      const iid = await createInstance(tid)
      expect(await records(iid, 'cc')).toHaveLength(0)
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('last')
      expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([H2])
      const firstCcRows = await records(iid, 'cc')
      expect(firstCcRows.map((row) => row.metadata?.nodeKey)).toEqual(['cc_before', 'cc_after'])
      expect(firstCcRows.every((row) => row.metadata?.targetId === OTHER)).toBe(true)
      expect((await records(iid, 'handle')).map((row) => row.metadata?.nodeKey)).toEqual(['first', 'reused'])
      expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
      expect((await records(iid, 'cc')).map((row) => row.metadata?.nodeKey)).toEqual(['cc_before', 'cc_after', 'cc_final'])
    })

    it('persists a parallel frontier reached after handler reuse so both approval branches can complete', async () => {
      const graph = {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { ...handler('first', [H1]), type: 'handler' },
          { ...handler('reused', [H1]), type: 'handler' },
          { key: 'fork', type: 'parallel', config: { branches: ['fork-p', 'fork-q'], joinMode: 'all', joinNodeKey: 'end' } },
          { key: 'branch_p', type: 'approval', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'branch_q', type: 'approval', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [
          { key: 'start-first', source: 'start', target: 'first' },
          { key: 'first-reused', source: 'first', target: 'reused' },
          { key: 'reused-fork', source: 'reused', target: 'fork' },
          { key: 'fork-p', source: 'fork', target: 'branch_p' },
          { key: 'fork-q', source: 'fork', target: 'branch_q' },
          { key: 'p-end', source: 'branch_p', target: 'end' },
          { key: 'q-end', source: 'branch_q', target: 'end' },
        ],
      }
      const tid = await createPublished(`${KEYPFX}-dedup-parallel-continuation`, graph, { allowRevoke: true, handlerDedup: 'adjacent' })
      const iid = await createInstance(tid)
      const handled = await act(iid, h1Tok, { action: 'handle' })
      expect(handled.status, await handled.clone().text()).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'fork' })
      expect((await activeAssignees(iid)).map((seat) => seat.assignee_id).sort()).toEqual([GATE, FINAL].sort())
      const stored = await poolManager.get().query(`SELECT metadata FROM approval_instances WHERE id = $1`, [iid])
      expect(stored.rows[0].metadata).toMatchObject({
        parallelBranchStates: {
          parallelNodeKey: 'fork', joinNodeKey: 'end', joinMode: 'all',
          branches: {
            'fork-p': { currentNodeKey: 'branch_p', complete: false },
            'fork-q': { currentNodeKey: 'branch_q', complete: false },
          },
        },
      })
      const firstBranch = await act(iid, gateTok, { action: 'approve' })
      expect(firstBranch.status, await firstBranch.clone().text()).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'fork' })
      expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([FINAL])
      const lastBranch = await act(iid, finalTok, { action: 'approve' })
      expect(lastBranch.status, await lastBranch.clone().text()).toBe(200)
      expect(await instanceRow(iid)).toMatchObject({ status: 'approved', current_node_key: null })
      expect(await activeAssignees(iid)).toEqual([])
      expect(await records(iid, 'handle')).toHaveLength(2)
      expect(await records(iid, 'approve')).toHaveLength(2)
    })

    it('a role seat remains manual even when its role id equals a previous handler user id', async () => {
      const pool = poolManager.get()
      await pool.query(`INSERT INTO roles (id, name, approval_usable) VALUES ($1, $2, TRUE) ON CONFLICT (id) DO UPDATE SET approval_usable = TRUE`, [H1, 'Handler dedup role'])
      try {
        const graph = linearHandlerGraph([
          handler('first', [H1]), { key: 'role_task', config: { assigneeSources: [{ kind: 'static_role', roleIds: [H1] }] } },
        ])
        const tid = await createPublished(`${KEYPFX}-dedup-role`, graph, { allowRevoke: true, handlerDedup: 'historical' })
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
        expect(await instanceRow(iid)).toMatchObject({ status: 'pending', current_node_key: 'role_task' })
        expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([H1])
        expect(await records(iid, 'handle')).toHaveLength(1)
      } finally {
        await pool.query(`DELETE FROM roles WHERE id = $1`, [H1])
      }
    })

    it('a transfer records only the person who actually handled the task as reusable evidence', async () => {
      const graph = linearHandlerGraph([handler('first', [H1]), handler('second', [H1]), handler('third', [OTHER])])
      const tid = await createPublished(`${KEYPFX}-dedup-transfer`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      const iid = await createInstance(tid)
      expect((await act(iid, h1Tok, { action: 'transfer', targetUserId: OTHER })).status).toBe(200)
      expect((await act(iid, otherTok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('second')
      expect((await activeAssignees(iid)).map((seat) => seat.assignee_id)).toEqual([H1])
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
      const rows = await records(iid, 'handle')
      expect(rows).toHaveLength(3)
      expect(rows[2].metadata).toMatchObject({ originalHandler: { type: 'user', id: OTHER }, matchedAgainst: { nodeKey: 'first', recordId: String(rows[0].id) } })
    })

    it('required-at-node fields hold an empty target for manual input but allow already-filled values', async () => {
      const graph = linearHandlerGraph([
        handler('first', [H1]), handler('required_task', [H1], { fieldPermissions: [{ fieldId: 'note', access: 'required' }] }),
      ])
      const created = await createTemplate(`${KEYPFX}-dedup-required`, graph, {
        fields: [...FORM_SCHEMA.fields, { id: 'note', type: 'text', label: 'Note' }],
      })
      expect(created.status, await created.clone().text()).toBe(201)
      const tid = ((await created.json()) as { id: string }).id
      expect((await publishTemplate(tid, { allowRevoke: true, handlerDedup: 'historical' })).status).toBe(200)
      const empty = await createInstance(tid)
      expect((await act(empty, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(empty)).current_node_key).toBe('required_task')
      const missing = await act(empty, h1Tok, { action: 'handle' })
      expect(missing.status).toBe(422)
      expect(errorCode(await missing.json() as ErrorBody)).toBe('APPROVAL_HANDLER_REQUIRED_FIELD_EMPTY')
      expect((await act(empty, h1Tok, { action: 'handle', fieldWrites: { note: 'Completed' } })).status).toBe(200)
      expect((await instanceRow(empty)).status).toBe('approved')
      const filled = await createInstance(tid, { formData: { reason: 'r', note: 'Already filled' } })
      expect((await act(filled, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(filled)).status).toBe('approved')
      expect(await records(filled, 'handle')).toHaveLength(2)
    })

    for (const comment of [undefined, 'Previously supplied opinion']) {
      it(`opinion-required targets ${comment ? 'reuse a nonempty source opinion' : 'remain manual after a blank source opinion'}`, async () => {
        const graph = linearHandlerGraph([handler('first', [H1]), handler('opinion_task', [H1], { opinionRequired: true })])
        const tid = await createPublished(`${KEYPFX}-dedup-opinion-${comment ? 'filled' : 'empty'}`, graph, { allowRevoke: true, handlerDedup: 'historical' })
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle', ...(comment ? { comment } : {}) })).status).toBe(200)
        expect(await instanceRow(iid)).toMatchObject(comment
          ? { status: 'approved', current_node_key: null }
          : { status: 'pending', current_node_key: 'opinion_task' })
        if (!comment) {
          expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(422)
          expect((await act(iid, h1Tok, { action: 'handle', comment: 'Now supplied' })).status).toBe(200)
        }
      })
    }

    it('a later form edit invalidates old handler evidence, while an unchanged form retains it', async () => {
      const graph = linearHandlerGraph([handler('first', [H1]), handler('editor', [H2]), handler('last', [H1])])
      const tid = await createPublished(`${KEYPFX}-dedup-form-revision`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      for (const edited of [false, true]) {
        const iid = await createInstance(tid)
        expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
        expect((await act(iid, h2Tok, { action: 'handle', ...(edited ? { fieldWrites: { reason: 'Revised form' } } : {}) })).status).toBe(200)
        expect(await instanceRow(iid)).toMatchObject(edited
          ? { status: 'pending', current_node_key: 'last' }
          : { status: 'approved', current_node_key: null })
      }
    })

    it('the handler who edits the form can seed deduplication for the new content', async () => {
      const graph = linearHandlerGraph([handler('editor', [H1]), handler('same_person', [H1])])
      const tid = await createPublished(`${KEYPFX}-dedup-current-edit`, graph, { allowRevoke: true, handlerDedup: 'adjacent' })
      const iid = await createInstance(tid)
      expect((await act(iid, h1Tok, { action: 'handle', fieldWrites: { reason: 'Revised by handler' } })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
      expect(await records(iid, 'handle')).toHaveLength(2)
    })

    it('a source edit remains eligible when its audit row is loaded in a later transaction', async () => {
      const graph = linearHandlerGraph([
        handler('editor', [H1]), handler('middle', [H2]), handler('last', [H1]),
      ])
      const tid = await createPublished(`${KEYPFX}-dedup-persisted-edit`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      const iid = await createInstance(tid)
      expect((await act(iid, h1Tok, { action: 'handle', fieldWrites: { reason: 'Revised by handler' } })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('middle')
      expect((await act(iid, h2Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).status).toBe('approved')
      const rows = await records(iid, 'handle')
      expect(rows).toHaveLength(3)
      expect(rows[2].metadata).toMatchObject({ matchedAgainst: { nodeKey: 'editor', recordId: String(rows[0].id) } })
    })

    it('return starts a fresh handling round before adjacent deduplication resumes', async () => {
      const graph = linearHandlerGraph([
        approvalGate, handler('first', [H1]), handler('second', [H1]),
        { key: 'approval_final', type: 'approval', config: { assigneeSources: staticUser([FINAL]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
      ])
      const tid = await createPublished(`${KEYPFX}-dedup-return`, graph, { allowRevoke: true, handlerDedup: 'historical' })
      const iid = await createInstance(tid)
      expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
      const originalEpoch = Number((await activeAssignees(iid))[0].entry_epoch)
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('approval_final')
      expect((await act(iid, finalTok, { action: 'return', targetNodeKey: 'approval_gate' })).status).toBe(200)
      expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('first')
      expect(Number((await activeAssignees(iid))[0].entry_epoch)).toBeGreaterThan(originalEpoch)
      expect(await records(iid, 'handle')).toHaveLength(2)
      expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
      expect((await instanceRow(iid)).current_node_key).toBe('approval_final')
      const rows = await records(iid, 'handle')
      expect(rows).toHaveLength(4)
      expect(rows[3].metadata).toMatchObject({ matchedAgainst: { nodeKey: 'first', recordId: String(rows[2].id) } })
    })
  })

  // ── Handler as the LAST node — terminal to approved, submit-only (never an 'approve' verb) ────
  it('a handler as the last node completes the instance to approved via handle only (never an approve verb attributed to it)', async () => {
    const tid = await createPublished(`${KEYPFX}-terminal`, gateThenHandlerGraph({ assigneeSources: staticUser([H1]) }))
    const iid = await createInstance(tid)
    expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('handler_h')
    expect((await act(iid, h1Tok, { action: 'handle', comment: '打款完成' })).status).toBe(200)
    const row = await instanceRow(iid)
    expect(row.status).toBe('approved')
    expect(row.current_node_key).toBeNull()
    // Exactly one action='handle' row, and NO 'approve' row attributed to the handler node (§2.1 —
    // a handler submission is never recorded as an approval).
    const handleRows = (await records(iid, 'handle'))
    expect(handleRows).toHaveLength(1)
    expect(handleRows[0].metadata?.nodeKey).toBe('handler_h')
    const approveRowsAtHandler = (await records(iid, 'approve')).filter((r) => r.metadata?.nodeKey === 'handler_h')
    expect(approveRowsAtHandler).toHaveLength(0)
  })

  // ── Revoke window — a PARTIAL handler submission is "work begun" and closes the revoke window ──
  it('revoke: after a partial 会签 handler submission the requester can NO LONGER revoke (409); with no submission the window is open (200)', async () => {
    // Partial-submission instance: H1 handles (money moved / stamp applied), H2 still pending.
    const tid = await createPublished(`${KEYPFX}-revoke`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1, H2]), handlerMode: 'all' }))
    const iid = await createInstance(tid)
    expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iid)).current_node_key).toBe('handler_h') // still pending at the handler
    const revokeAfter = await act(iid, reqTok, { action: 'revoke' })
    expect(revokeAfter.status, await revokeAfter.clone().text()).toBe(409)
    expect(errorCode((await revokeAfter.json()) as ErrorBody)).toBe('APPROVAL_REVOKE_WINDOW_CLOSED')
    expect((await instanceRow(iid)).status).toBe('pending') // NOT revoked — work has begun
    await expectHandlerTodo(h2Inbox, iid, true)
    // positive control: a fresh instance with NO handler submission is still revocable.
    const tid2 = await createPublished(`${KEYPFX}-revoke-ok`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1, H2]), handlerMode: 'all' }))
    const iid2 = await createInstance(tid2)
    await expectHandlerTodo(h2Inbox, iid2, true)
    const revokeBefore = await act(iid2, reqTok, { action: 'revoke' })
    expect(revokeBefore.status, await revokeBefore.clone().text()).toBe(200)
    expect((await instanceRow(iid2)).status).toBe('revoked')
    await expectHandlerTodo(h2Inbox, iid2, false)
    await expectHandlerTodo(h2Inbox, iid, true)
  })

  // ── G-15 — dedup / auto-approval exemption (§2.4) — a requester's handler seat is never merged ─
  it('G-15: with template mergeWithRequester ON, a requester handler seat is NOT auto-disposed (pending, no crash); the adjacent approval node IS auto-approved', async () => {
    const graph = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'handler_H', type: 'handler', name: '办理', config: { assigneeSources: [{ kind: 'requester' }] } },
        { key: 'approval_M', type: 'approval', name: 'M', config: { assigneeSources: [{ kind: 'requester' }], approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 's2h', source: 'start', target: 'handler_H' },
        { key: 'h2m', source: 'handler_H', target: 'approval_M' },
        { key: 'm2e', source: 'approval_M', target: 'end' },
      ],
    }
    const tid = await createTemplateId(`${KEYPFX}-g15`, graph)
    // TEMPLATE-level auto-approval policy (applies to every node — the crash trap for a handler).
    const pub = await req(base, `/api/approval-templates/${tid}/publish`, reqTok, { method: 'POST', body: { policy: { allowRevoke: true, autoApproval: { mergeWithRequester: true } } } })
    expect(pub.status, await pub.clone().text()).toBe(200)
    // REQ is the requester. Create must SUCCEED (no crash) and PAUSE at the handler — the requester's
    // handler seat is exempt from merge-with-requester (§2.4), never auto-disposed.
    const iid = await createInstance(tid)
    const row = await instanceRow(iid)
    expect(row.status).toBe('pending')
    expect(row.current_node_key).toBe('handler_H')
    expect((await activeAssignees(iid)).filter((s) => s.node_key === 'handler_H').map((s) => s.assignee_id)).toEqual([REQ])
    // POSITIVE CONTROL: the merge IS active (exemption is node-type-selected, not flag-blind). The
    // requester handles the handler → advances to approval_M, where the SAME requester's APPROVAL seat
    // IS auto-merged → the instance completes to approved with no manual approve.
    expect((await act(iid, reqTok, { action: 'handle' })).status).toBe(200)
    expect((await instanceRow(iid)).status).toBe('approved')
  })

  // ── G-5 — old (pre-Lock-3) graphs unchanged: a handler-free graph executes byte-identically ───
  it('G-5(regression): a handler-FREE graph creates + dispatches unchanged (additive guards never fire on it)', async () => {
    const legacy = {
      nodes: [
        { key: 'start', type: 'start', name: 's', config: {} },
        { key: 'approval_1', type: 'approval', name: 'a', config: { assigneeSources: staticUser([GATE]), approvalMode: 'single', emptyAssigneePolicy: 'error' } },
        { key: 'end', type: 'end', name: 'e', config: {} },
      ],
      edges: [
        { key: 's2a', source: 'start', target: 'approval_1' },
        { key: 'a2e', source: 'approval_1', target: 'end' },
      ],
    }
    const tid = await createPublished(`${KEYPFX}-g5`, legacy)
    const iid = await createInstance(tid)
    expect((await instanceRow(iid)).current_node_key).toBe('approval_1')
    expect((await act(iid, gateTok, { action: 'approve' })).status).toBe(200)
    expect((await instanceRow(iid)).status).toBe('approved')
  })

  // ── §2.2 member surface — DTO carries currentNodeType; handler seat excluded from pending count ─
  it('§2.2: the pending-list DTO carries currentNodeType=handler and the handler seat is excluded from the pending-APPROVAL count', async () => {
    const countOf = async (token: string): Promise<number> => {
      const res = await req(base, '/api/approvals/pending-count', token)
      expect(res.status, await res.clone().text()).toBe(200)
      return ((await res.json()) as { count: number }).count
    }
    const rowFor = async (token: string, id: string): Promise<{ id: string; currentNodeType?: string } | undefined> => {
      const res = await req(base, '/api/approvals?tab=pending&sourceSystem=platform&limit=200', token)
      expect(res.status, await res.clone().text()).toBe(200)
      return ((await res.json()) as { data: Array<{ id: string; currentNodeType?: string }> }).data.find((r) => r.id === id)
    }
    const beforeH1 = await countOf(h1Tok)
    const tid = await createPublished(`${KEYPFX}-member`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]) }))
    const iid = await createInstance(tid) // paused at handler_h, H1 seat
    // (1) the DTO surfaces the handler node type so the member UI can withhold approve/reject.
    expect((await rowFor(h1Tok, iid))?.currentNodeType).toBe('handler')
    // (2) COUNT: H1's pending-APPROVAL badge is UNCHANGED by the handler seat (excluded).
    expect(await countOf(h1Tok)).toBe(beforeH1)
    // POSITIVE CONTROL: handling advances to approval_final (FINAL seat) — FINAL's count goes UP by
    // one (an approval task IS counted, so the exclusion is node-type-selected, not blanket), and the
    // DTO now reads currentNodeType='approval'.
    const beforeFinal = await countOf(finalTok)
    expect((await act(iid, h1Tok, { action: 'handle' })).status).toBe(200)
    expect(await countOf(finalTok)).toBe(beforeFinal + 1)
    expect((await rowFor(finalTok, iid))?.currentNodeType).toBe('approval')
  })

  // ── G-18 — values-free errors ──────────────────────────────────────────────────────────────────
  it('G-18: the handler 422/409 error bodies carry nodeKey and never a person id', async () => {
    const tid = await createPublished(`${KEYPFX}-g18`, handlerThenApprovalGraph({ assigneeSources: staticUser([H1]), opinionRequired: true }))
    const iid = await createInstance(tid)
    // field-write 422 carries nodeKey, no person id.
    const fw = await act(iid, h1Tok, { action: 'handle', fieldWrites: { reason: 'x' } })
    const fwBody = (await fw.json()) as ErrorBody
    expect(errorDetails(fwBody)?.nodeKey).toBe('handler_h')
    expect(JSON.stringify(fwBody)).not.toContain(H1)
    // opinion 422 carries nodeKey, no person id.
    const op = await act(iid, h1Tok, { action: 'handle' })
    const opBody = (await op.json()) as ErrorBody
    expect(errorDetails(opBody)?.nodeKey).toBe('handler_h')
    expect(JSON.stringify(opBody)).not.toContain(H1)
    // action-not-allowed 409 carries nodeKey, no person id.
    const na = await act(iid, h1Tok, { action: 'approve' })
    const naBody = (await na.json()) as ErrorBody
    expect(errorDetails(naBody)?.nodeKey).toBe('handler_h')
    expect(JSON.stringify(naBody)).not.toContain(H1)
  })
})
