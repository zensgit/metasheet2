/**
 * #7094 S1a — sheet ↔ approval-flow links and the idempotent batch launch, against real PostgreSQL.
 *
 * Harness: the multitable-record-approval-realdb shape — an express app with a fake session in front of
 * the REAL router, every actor a NON-admin resolved from the DATABASE (no `admin` / `*:*` tokens, which
 * would make every refusal below vacuous), the REAL ApprovalProductService for templates and instances.
 * Every user's grants are seeded BEFORE its first request and never changed, so the 60s RBAC memo
 * cannot launder a refusal.
 *
 * WHAT IS PROVEN (each needs real Postgres):
 *   F1  links: GET/PUT refuse an actor missing EITHER half of canManageAutomation && canManageSheetAccess;
 *   F2  PUT refuses an unpublished template, F3 a template the admin cannot read, F4 a required field
 *       of another sheet, F5 a position naming no handler seat — each 422 with nothing stored;
 *   F6  PUT is a full replace in array order, upserted so a kept link keeps its id; F7 a template
 *       linked twice / more than 20 positions → 400 before anything is read;
 *   L1  launch without sheet read → 403 FORBIDDEN; L2 without approvals:write → 403
 *       SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED (before any claim); L3 sheet read held only as a token
 *       claim → the DB-only locked re-read refuses (403 ROWS_FORBIDDEN); L4 a row-level-denied row and
 *       L5 a row of no such record → 403 ROWS_FORBIDDEN — every refusal leaves ZERO launch rows;
 *   L6  a template not linked to the sheet → 422 FLOW_NOT_LINKED;
 *   L7  success → one launch bound to a REAL instance, rows in order, positions frozen to the seats;
 *   L8  the same clientRequestId again → 200 replay, same launch + instance, still ONE launch/instance;
 *   L9  two concurrent requests with one key → the unique index rules: one 201, one 200 replay,
 *       exactly one launch row and exactly one approval instance;
 *   L10 a reused key with another initiator / row set / template → 409 KEY_CONFLICT;
 *   L11 createApproval refusing → the claim is released (no residue) and the SAME key succeeds later;
 *   L12 publishing a new template version leaves the launch's frozen version alone, while a new launch
 *       freezes the new one;
 *   L13 launch read: rows the viewer may not read are omitted, no read → 403, other sheet → 404;
 *   L14 unlinking keeps launch history readable (flowId null) and stops new launches;
 *   L16 createApproval failing AFTER its commit (no 4xx) keeps the claim: 502 CREATE_UNVERIFIED, and the same
 *       key then answers IN_FLIGHT instead of minting a second instance.
 *
 * Runs only with DATABASE_URL — excluded from the no-DB vitest config (it cannot skip-green there). Lane:
 * .github/workflows/sheet-approval-launch-realdb.yml.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { db } from '../../src/db/db'
import { up as createSheetApprovalFlows } from '../../src/db/migrations/zzzz20261205113000_create_sheet_approval_flows'
import { up as createSheetApprovalLaunches } from '../../src/db/migrations/zzzz20261205113100_create_sheet_approval_launches'
import { createSheetApprovalLaunchRoutes } from '../../src/routes/sheet-approval-launch'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { ensureApprovalSchemaReady } from '../helpers/approval-schema-bootstrap'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const INIT = `u_sal_init_${TS}`
const SEAT_B = `u_sal_seat_b_${TS}`
const SEAT_C = `u_sal_seat_c_${TS}`
const SHEET_ADMIN = `u_sal_admin_${TS}`
const NO_SHARE = `u_sal_noshare_${TS}`
const NO_WORKFLOW = `u_sal_noworkflow_${TS}`
const NO_WRITE = `u_sal_nowrite_${TS}`
const NO_READ = `u_sal_noread_${TS}`
const TOKEN_ONLY = `u_sal_tokenonly_${TS}`
const DENIED = `u_sal_denied_${TS}`
const OTHER_INIT = `u_sal_other_${TS}`
const ALL_USERS = [INIT, SEAT_B, SEAT_C, SHEET_ADMIN, NO_SHARE, NO_WORKFLOW, NO_WRITE, NO_READ, TOKEN_ONLY, DENIED, OTHER_INIT]

const GRANTS: Record<string, string[]> = {
  [INIT]: ['multitable:read', 'approvals:read', 'approvals:write'],
  [SHEET_ADMIN]: ['multitable:read', 'multitable:share', 'workflow:write', 'approvals:read'],
  [NO_SHARE]: ['multitable:read', 'workflow:write', 'approvals:read'],
  [NO_WORKFLOW]: ['multitable:read', 'multitable:share', 'approvals:read'],
  [NO_WRITE]: ['multitable:read', 'approvals:read'],
  [NO_READ]: ['approvals:read', 'approvals:write'],
  // TOKEN_ONLY holds sheet read ONLY as a token claim (the fake session's `perms`), never in the database.
  [TOKEN_ONLY]: ['approvals:read', 'approvals:write'],
  [DENIED]: ['multitable:read', 'approvals:read', 'approvals:write'],
  [OTHER_INIT]: ['multitable:read', 'approvals:read', 'approvals:write'],
}
const TOKEN_PERMS: Record<string, string[]> = { [TOKEN_ONLY]: ['multitable:read'] }

const BASE = `base_sal_${TS}`
const SHEET = `sheet_sal_${TS}`
const SHEET_2 = `sheet_sal2_${TS}`
const F_QTY = `fld_sal_qty_${TS}`
const F_SUPPLIER = `fld_sal_supplier_${TS}`
const F_LOC = `fld_sal_loc_${TS}`
const F_FOREIGN = `fld_sal_foreign_${TS}`
const ROW_1 = `rec_sal_1_${TS}`
const ROW_2 = `rec_sal_2_${TS}`
const ROW_3 = `rec_sal_3_${TS}`
const ROW_4 = `rec_sal_4_${TS}`

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

let app: Express
let currentUserId = INIT
let parallelTid = ''
let otherTid = ''
let draftTid = ''
let hiddenTid = ''
let unlinkedTid = ''
const templateIds: string[] = []

const FORM_SCHEMA = { fields: [{ id: 'note', type: 'text', label: 'Note', required: false }] }

/** 「采购与仓库并行填写」: ONE handler node, two seats (one assignee source each), 会签 (all). */
function parallelFillGraph(handlerName = '采购与仓库并行填写') {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 'Start', config: {} },
      {
        key: 'handler_fill',
        type: 'handler',
        name: handlerName,
        config: {
          assigneeSources: [
            { kind: 'static_user', userIds: [SEAT_B] },
            { kind: 'static_user', userIds: [SEAT_C] },
          ],
          handlerMode: 'all',
        },
      },
      { key: 'end', type: 'end', name: 'End', config: {} },
    ],
    edges: [
      { key: 'e-start-handler', source: 'start', target: 'handler_fill' },
      { key: 'e-handler-end', source: 'handler_fill', target: 'end' },
    ],
  }
}

function singleApprovalGraph() {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 'Start', config: {} },
      {
        key: 'approval_1',
        type: 'approval',
        name: 'Approver',
        config: { assigneeSources: [{ kind: 'static_user', userIds: [SEAT_B] }], approvalMode: 'single', emptyAssigneePolicy: 'error' },
      },
      { key: 'end', type: 'end', name: 'End', config: {} },
    ],
    edges: [
      { key: 'e-start-approval_1', source: 'start', target: 'approval_1' },
      { key: 'e-approval_1-end', source: 'approval_1', target: 'end' },
    ],
  }
}

const POSITIONS = {
  purchase: { seatLabel: '采购', nodeKey: 'handler_fill', sourceIndex: 0, requiredFieldIds: [F_QTY, F_SUPPLIER] },
  warehouse: { seatLabel: '仓库', nodeKey: 'handler_fill', sourceIndex: 1, requiredFieldIds: [F_LOC] },
}

const as = (userId: string) => {
  currentUserId = userId
}
const getFlows = (sheetId = SHEET) => request(app).get(`/api/multitable/sheets/${sheetId}/approval-flows`)
const putFlows = (flows: unknown[], sheetId = SHEET) => request(app).put(`/api/multitable/sheets/${sheetId}/approval-flows`).send({ flows })
const launch = (body: Record<string, unknown>, sheetId = SHEET) => request(app).post(`/api/multitable/sheets/${sheetId}/approval-launches`).send(body)
const readLaunch = (launchId: string, sheetId = SHEET) => request(app).get(`/api/multitable/sheets/${sheetId}/approval-launches/${launchId}`)

async function launchCount(where = 'TRUE', params: unknown[] = []): Promise<number> {
  const result = await q(`SELECT COUNT(*)::int AS n FROM sheet_approval_launches WHERE sheet_id = $1 AND ${where}`, [SHEET, ...params])
  return (result.rows[0] as { n: number }).n
}
async function launchRowCount(): Promise<number> {
  const result = await q(
    'SELECT COUNT(*)::int AS n FROM sheet_approval_launch_rows r JOIN sheet_approval_launches l ON l.id = r.launch_id WHERE l.sheet_id = $1',
    [SHEET],
  )
  return (result.rows[0] as { n: number }).n
}
async function instanceCount(templateId: string): Promise<number> {
  const result = await q('SELECT COUNT(*)::int AS n FROM approval_instances WHERE template_id = $1::uuid', [templateId])
  return (result.rows[0] as { n: number }).n
}
async function storedFlows(): Promise<Array<{ id: string; approval_template_id: string; sort_order: number }>> {
  return (await q('SELECT id, approval_template_id, sort_order FROM sheet_approval_flows WHERE sheet_id = $1 ORDER BY sort_order', [SHEET])).rows as
    Array<{ id: string; approval_template_id: string; sort_order: number }>
}

describeIfDatabase('#7094 S1a sheet approval flows + idempotent launch (real DB)', () => {
  beforeAll(async () => {
    await ensureApprovalSchemaReady()
    // The feature's own migrations, applied idempotently, so the DDL is also proven on a real server.
    await createSheetApprovalFlows(db as never)
    await createSheetApprovalLaunches(db as never)

    app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as { user?: unknown }).user = { id: currentUserId, roles: ['member'], perms: TOKEN_PERMS[currentUserId] ?? [] }
      next()
    })
    app.use('/api/multitable', createSheetApprovalLaunchRoutes())

    for (const code of ['multitable:read', 'multitable:share', 'workflow:write', 'approvals:read', 'approvals:write']) {
      await q(`INSERT INTO permissions (code, name, description) VALUES ($1, $1, 'SAL test') ON CONFLICT (code) DO NOTHING`, [code])
    }
    for (const id of ALL_USERS) {
      await q(
        `INSERT INTO users (id, email, name, password_hash, role, permissions, is_active, is_admin)
         VALUES ($1, $2, $1, 'x', 'user', '[]'::jsonb, TRUE, FALSE)
         ON CONFLICT (id) DO UPDATE SET is_active = TRUE, is_admin = FALSE, role = 'user'`,
        [id, `${id}@example.test`],
      )
      await q(
        `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', TRUE)
         ON CONFLICT (user_id, org_id) DO UPDATE SET is_active = TRUE`,
        [id],
      )
      for (const code of GRANTS[id] ?? []) {
        await q('INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, code])
      }
    }

    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE, 'SAL Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [SHEET, BASE, 'SAL Sheet'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [SHEET_2, BASE, 'SAL Sheet 2'])
    for (const [order, [fieldId, sheetId]] of [[F_QTY, SHEET], [F_SUPPLIER, SHEET], [F_LOC, SHEET], [F_FOREIGN, SHEET_2]].entries()) {
      await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [fieldId, sheetId, fieldId, 'string', '{}', order])
    }
    for (const recordId of [ROW_1, ROW_2, ROW_3, ROW_4]) {
      await q('INSERT INTO meta_records (id, sheet_id, data, version, created_by) VALUES ($1, $2, $3::jsonb, 1, $4)', [recordId, SHEET, '{}', INIT])
    }
    // Row-level read deny: DENIED may not read ROW_3.
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = TRUE WHERE id = $1', [SHEET])
    await q(
      `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1, $2, 'user', $3, 'none')`,
      [SHEET, ROW_3, DENIED],
    )

    const approvals = new ApprovalProductService()
    const create = async (key: string, graph: unknown, publish: boolean): Promise<string> => {
      const created = await approvals.createTemplate({
        key,
        name: key,
        visibilityScope: { type: 'all', ids: [] },
        formSchema: FORM_SCHEMA,
        approvalGraph: graph,
      } as never)
      templateIds.push(created.id)
      if (publish) await approvals.publishTemplate(created.id, { policy: { allowRevoke: true } } as never)
      return created.id
    }
    parallelTid = await create(`sal-parallel-${TS}`, parallelFillGraph(), true)
    otherTid = await create(`sal-other-${TS}`, singleApprovalGraph(), true)
    draftTid = await create(`sal-draft-${TS}`, parallelFillGraph(), false)
    hiddenTid = await create(`sal-hidden-${TS}`, parallelFillGraph(), true)
    unlinkedTid = await create(`sal-unlinked-${TS}`, singleApprovalGraph(), true)
    // SHEET_ADMIN may not read this one (visibility names SEAT_B only).
    await q('UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1::uuid', [hiddenTid, JSON.stringify({ type: 'user', ids: [SEAT_B] })])
  })

  afterAll(async () => {
    await q('DELETE FROM sheet_approval_launches WHERE sheet_id = ANY($1::text[])', [[SHEET, SHEET_2]]).catch(() => {})
    await q('DELETE FROM sheet_approval_flows WHERE sheet_id = ANY($1::text[])', [[SHEET, SHEET_2]]).catch(() => {})
    await q('DELETE FROM approval_records WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id = ANY($1::uuid[]))', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_assignments WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id = ANY($1::uuid[]))', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_instances WHERE template_id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_published_definitions WHERE template_id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_template_versions WHERE template_id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_templates WHERE id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM record_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [[SHEET, SHEET_2]]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [[SHEET, SHEET_2]]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [[SHEET, SHEET_2]]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
    await q('DELETE FROM user_permissions WHERE user_id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
    await q('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
  })

  test('sentinel: DATABASE_URL is set (this DB-backed lane must not silently skip)', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  test('F1 links need BOTH canManageAutomation and canManageSheetAccess (GET and PUT)', async () => {
    for (const user of [NO_SHARE, NO_WORKFLOW]) {
      as(user)
      const listed = await getFlows()
      expect(listed.status, user).toBe(403)
      expect(listed.body.error.code).toBe('FORBIDDEN')
      expect(listed.body.data).toBeUndefined()
      const saved = await putFlows([{ templateId: otherTid }])
      expect(saved.status, user).toBe(403)
      expect(saved.body.error.code).toBe('FORBIDDEN')
    }
    expect(await storedFlows()).toEqual([])
    // Non-vacuity: the administrator holding both halves is let through.
    as(SHEET_ADMIN)
    const listed = await getFlows()
    expect(listed.status).toBe(200)
    expect(listed.body.data.flows).toEqual([])
  })

  test('F2 an unpublished template → 422 TEMPLATE_NOT_PUBLISHED, nothing stored', async () => {
    as(SHEET_ADMIN)
    const res = await putFlows([{ templateId: otherTid }, { templateId: draftTid }])
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED')
    expect(res.body.error.details).toEqual({ flowIndex: 1 })
    expect(await storedFlows()).toEqual([])
  })

  test('F3 a template the administrator cannot read → 422 TEMPLATE_UNAVAILABLE, nothing stored', async () => {
    as(SHEET_ADMIN)
    const res = await putFlows([{ templateId: hiddenTid }])
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_FLOW_TEMPLATE_UNAVAILABLE')
    expect(await storedFlows()).toEqual([])
  })

  test('F4 a required field of another sheet → 422 FIELD_UNKNOWN, nothing stored', async () => {
    as(SHEET_ADMIN)
    const res = await putFlows([{
      templateId: parallelTid,
      positionFieldMap: { ...POSITIONS, warehouse: { ...POSITIONS.warehouse, requiredFieldIds: [F_LOC, F_FOREIGN] } },
    }])
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_FLOW_FIELD_UNKNOWN')
    expect(res.body.error.details).toEqual({ flowIndex: 0, positionKey: 'warehouse' })
    expect(await storedFlows()).toEqual([])
  })

  test('F5 a position naming no handler seat → 422 POSITION_UNRESOLVED, nothing stored', async () => {
    as(SHEET_ADMIN)
    for (const bad of [
      { ...POSITIONS.warehouse, sourceIndex: 2 },
      { ...POSITIONS.warehouse, nodeKey: 'start' },
    ]) {
      const res = await putFlows([{ templateId: parallelTid, positionFieldMap: { ...POSITIONS, warehouse: bad } }])
      expect(res.status).toBe(422)
      expect(res.body.error.code).toBe('SHEET_APPROVAL_FLOW_POSITION_UNRESOLVED')
    }
    expect(await storedFlows()).toEqual([])
  })

  test('F6 PUT is a full replace in array order; a kept link keeps its id', async () => {
    as(SHEET_ADMIN)
    const first = await putFlows([{ templateId: parallelTid, positionFieldMap: POSITIONS }, { templateId: otherTid }])
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const flows = first.body.data.flows as Array<{ id: string; templateId: string; sortOrder: number; templateName: string | null; positionFieldMap: unknown }>
    expect(flows.map((flow) => flow.templateId)).toEqual([parallelTid, otherTid])
    expect(flows[0].positionFieldMap).toEqual(POSITIONS)
    expect(flows[0].templateName).toBe(`sal-parallel-${TS}`)
    const reordered = await putFlows([{ templateId: otherTid }, { templateId: parallelTid, positionFieldMap: POSITIONS }])
    expect(reordered.status).toBe(200)
    const stored = await storedFlows()
    expect(stored.map((row) => row.approval_template_id)).toEqual([otherTid, parallelTid])
    expect(stored.find((row) => row.approval_template_id === parallelTid)?.id).toBe(flows[0].id)
    expect(stored.find((row) => row.approval_template_id === otherTid)?.id).toBe(flows[1].id)
  })

  test('F7 PUT body: a template linked twice or more than 20 positions → 400, links unchanged', async () => {
    as(SHEET_ADMIN)
    const before = await storedFlows()
    const twice = await putFlows([{ templateId: otherTid }, { templateId: otherTid.toUpperCase() }])
    expect(twice.status).toBe(400)
    expect(twice.body.error.code).toBe('VALIDATION_ERROR')
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}`, POSITIONS.purchase]))
    const tooMany = await putFlows([{ templateId: parallelTid, positionFieldMap: many }])
    expect(tooMany.status).toBe(400)
    expect(tooMany.body.error.code).toBe('VALIDATION_ERROR')
    expect(await storedFlows()).toEqual(before)
  })

  test('L1 no sheet read → 403 FORBIDDEN, zero launches', async () => {
    as(NO_READ)
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_1], clientRequestId: `k-l1-${TS}` })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('FORBIDDEN')
    expect(await launchCount()).toBe(0)
  })

  test('L2 no approvals:write → 403 SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED before any claim', async () => {
    as(NO_WRITE)
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_1], clientRequestId: `k-l2-${TS}` })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED')
    expect(await launchCount()).toBe(0)
    expect(await instanceCount(parallelTid)).toBe(0)
  })

  test('L3 sheet read held only as a token claim → the DB-only locked re-read refuses, zero launches', async () => {
    as(TOKEN_ONLY)
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_1], clientRequestId: `k-l3-${TS}` })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_ROWS_FORBIDDEN')
    expect(await launchCount()).toBe(0)
    expect(await instanceCount(parallelTid)).toBe(0)
  })

  test('L4 a row-level-denied row → 403 ROWS_FORBIDDEN with no residue; readable rows launch', async () => {
    as(DENIED)
    const res = await launch({ templateId: otherTid, rowIds: [ROW_1, ROW_3], clientRequestId: `k-l4-${TS}` })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_ROWS_FORBIDDEN')
    expect(JSON.stringify(res.body)).not.toContain(ROW_3)
    expect(await launchCount()).toBe(0)
    expect(await launchRowCount()).toBe(0)
    expect(await instanceCount(otherTid)).toBe(0)
    // Non-vacuity: the same user, the same template, rows it may read.
    const ok = await launch({ templateId: otherTid, rowIds: [ROW_1, ROW_2], clientRequestId: `k-l4-ok-${TS}` })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(await instanceCount(otherTid)).toBe(1)
  })

  test('L5 a row that is not a record of this sheet → 403 ROWS_FORBIDDEN, no residue', async () => {
    as(INIT)
    const before = await launchCount()
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_1, `rec_sal_missing_${TS}`], clientRequestId: `k-l5-${TS}` })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_ROWS_FORBIDDEN')
    expect(await launchCount()).toBe(before)
    expect(await instanceCount(parallelTid)).toBe(0)
  })

  test('L6 a template not linked to this sheet → 422 FLOW_NOT_LINKED, no residue', async () => {
    as(INIT)
    const before = await launchCount()
    const res = await launch({ templateId: unlinkedTid, rowIds: [ROW_1], clientRequestId: `k-l6-${TS}` })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('SHEET_APPROVAL_FLOW_NOT_LINKED')
    expect(await launchCount()).toBe(before)
    expect(await instanceCount(unlinkedTid)).toBe(0)
  })

  let firstLaunchId = ''
  let firstInstanceId = ''
  let firstFrozenVersionId = ''

  test('L7 success → one launch bound to a real instance, rows in order, positions frozen to the seats', async () => {
    as(INIT)
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_2, ROW_1, ROW_3, ROW_1], clientRequestId: `k-main-${TS}` })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.data.replayed).toBe(false)
    const created = res.body.data.launch
    expect(created.rowIds).toEqual([ROW_2, ROW_1, ROW_3])
    expect(created.initiatorId).toBe(INIT)
    expect(created.templateId).toBe(parallelTid)
    const instance = (await q('SELECT template_id::text AS template_id, template_version_id::text AS template_version_id, current_node_key FROM approval_instances WHERE id = $1', [created.approvalInstanceId])).rows[0] as
      { template_id: string; template_version_id: string; current_node_key: string }
    expect(instance.template_id).toBe(parallelTid)
    expect(instance.current_node_key).toBe('handler_fill')
    expect(created.frozenTemplateVersionId).toBe(instance.template_version_id)
    expect(created.frozenPositionAssignments.positions).toEqual([
      { positionKey: 'purchase', ...POSITIONS.purchase, resolved: true, assigneeIds: [SEAT_B] },
      { positionKey: 'warehouse', ...POSITIONS.warehouse, resolved: true, assigneeIds: [SEAT_C] },
    ])
    expect(await instanceCount(parallelTid)).toBe(1)
    firstLaunchId = created.id
    firstInstanceId = created.approvalInstanceId
    firstFrozenVersionId = created.frozenTemplateVersionId
  })

  test('L8 the same clientRequestId again → 200 replay of the SAME launch + instance, nothing new', async () => {
    as(INIT)
    const res = await launch({ templateId: parallelTid, rowIds: [ROW_3, ROW_2, ROW_1], clientRequestId: `k-main-${TS}` })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data.replayed).toBe(true)
    expect(res.body.data.launch.id).toBe(firstLaunchId)
    expect(res.body.data.launch.approvalInstanceId).toBe(firstInstanceId)
    expect(await launchCount('client_request_id = $2', [`k-main-${TS}`])).toBe(1)
    expect(await instanceCount(parallelTid)).toBe(1)
  })

  test('L9 two concurrent requests with one key → the unique index rules: one 201, one 200, ONE launch, ONE instance', async () => {
    as(INIT)
    const key = `k-race-${TS}`
    const body = { templateId: parallelTid, rowIds: [ROW_1, ROW_4], clientRequestId: key }
    const before = await instanceCount(parallelTid)
    const [a, b] = await Promise.all([launch(body), launch(body)])
    expect([a.status, b.status].sort(), JSON.stringify([a.body, b.body])).toEqual([200, 201])
    expect(a.body.data.launch.id).toBe(b.body.data.launch.id)
    expect(a.body.data.launch.approvalInstanceId).toBe(b.body.data.launch.approvalInstanceId)
    expect(await launchCount('client_request_id = $2', [key])).toBe(1)
    expect(await instanceCount(parallelTid)).toBe(before + 1)
  })

  test('L10 a reused key for another initiator / row set / template → 409 KEY_CONFLICT, nothing new', async () => {
    const key = `k-main-${TS}`
    const before = await instanceCount(parallelTid)
    as(OTHER_INIT)
    const otherUser = await launch({ templateId: parallelTid, rowIds: [ROW_2, ROW_1, ROW_3], clientRequestId: key })
    expect(otherUser.status).toBe(409)
    expect(otherUser.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_KEY_CONFLICT')
    expect(JSON.stringify(otherUser.body)).not.toContain(firstInstanceId)
    as(INIT)
    const otherRows = await launch({ templateId: parallelTid, rowIds: [ROW_1], clientRequestId: key })
    expect(otherRows.status).toBe(409)
    expect(otherRows.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_KEY_CONFLICT')
    const otherTemplate = await launch({ templateId: otherTid, rowIds: [ROW_2, ROW_1, ROW_3], clientRequestId: key })
    expect(otherTemplate.status).toBe(409)
    expect(otherTemplate.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_KEY_CONFLICT')
    expect(await launchCount('client_request_id = $2', [key])).toBe(1)
    expect(await instanceCount(parallelTid)).toBe(before)
  })

  let otherLaunchId = ''

  test('L11 createApproval refusing releases the claim; the SAME key succeeds once it can', async () => {
    as(INIT)
    const key = `k-release-${TS}`
    // INIT can no longer see the template: createApproval refuses at its own create boundary.
    await q('UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1::uuid', [otherTid, JSON.stringify({ type: 'user', ids: [SEAT_B] })])
    const refused = await launch({ templateId: otherTid, rowIds: [ROW_4], clientRequestId: key })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.status).toBeLessThan(500)
    expect(await launchCount('client_request_id = $2', [key])).toBe(0)
    await q('UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1::uuid', [otherTid, JSON.stringify({ type: 'all', ids: [] })])
    const retried = await launch({ templateId: otherTid, rowIds: [ROW_4], clientRequestId: key })
    expect(retried.status, JSON.stringify(retried.body)).toBe(201)
    expect(await launchCount('client_request_id = $2', [key])).toBe(1)
    otherLaunchId = retried.body.data.launch.id
  })

  test('L12 a newly published version does not move a launched batch; a new launch freezes the new version', async () => {
    const approvals = new ApprovalProductService()
    await approvals.updateTemplate(parallelTid, { approvalGraph: parallelFillGraph('采购与仓库并行填写 v2') } as never)
    await approvals.publishTemplate(parallelTid, { policy: { allowRevoke: true } } as never)
    const active = (await q('SELECT active_version_id::text AS v FROM approval_templates WHERE id = $1::uuid', [parallelTid])).rows[0] as { v: string }
    expect(active.v).not.toBe(firstFrozenVersionId)

    as(INIT)
    const old = await readLaunch(firstLaunchId)
    expect(old.status).toBe(200)
    expect(old.body.data.launch.frozenTemplateVersionId).toBe(firstFrozenVersionId)
    const pinned = (await q('SELECT template_version_id::text AS v FROM approval_instances WHERE id = $1', [firstInstanceId])).rows[0] as { v: string }
    expect(pinned.v).toBe(firstFrozenVersionId)

    const fresh = await launch({ templateId: parallelTid, rowIds: [ROW_2], clientRequestId: `k-v2-${TS}` })
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201)
    expect(fresh.body.data.launch.frozenTemplateVersionId).toBe(active.v)
  })

  test('L13 launch read: denied rows omitted, no read → 403, another sheet → 404', async () => {
    as(DENIED)
    const filtered = await readLaunch(firstLaunchId)
    expect(filtered.status).toBe(200)
    expect(filtered.body.data.launch.rowIds).toEqual([ROW_2, ROW_1])
    as(INIT)
    const full = await readLaunch(firstLaunchId)
    expect(full.body.data.launch.rowIds).toEqual([ROW_2, ROW_1, ROW_3])
    const wrongSheet = await readLaunch(firstLaunchId, SHEET_2)
    expect(wrongSheet.status).toBe(404)
    expect(wrongSheet.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_NOT_FOUND')
    as(NO_READ)
    const noRead = await readLaunch(firstLaunchId)
    expect(noRead.status).toBe(403)
    expect(noRead.body.data).toBeUndefined()
  })

  test('L14 unlinking keeps launch history readable and stops new launches of that template', async () => {
    as(SHEET_ADMIN)
    const unlinked = await putFlows([{ templateId: parallelTid, positionFieldMap: POSITIONS }])
    expect(unlinked.status).toBe(200)
    as(INIT)
    const history = await readLaunch(otherLaunchId)
    expect(history.status).toBe(200)
    expect(history.body.data.launch.flowId).toBeNull()
    expect(history.body.data.launch.templateId).toBe(otherTid)
    const blocked = await launch({ templateId: otherTid, rowIds: [ROW_4], clientRequestId: `k-after-unlink-${TS}` })
    expect(blocked.status).toBe(422)
    expect(blocked.body.error.code).toBe('SHEET_APPROVAL_FLOW_NOT_LINKED')
  })

  test('L16 createApproval failing AFTER its commit keeps the claim: 502, and a retry with the same key mints no second instance', async () => {
    // The route's own service seam: the REAL createApproval commits the instance, then the call fails the way a
    // post-commit step can (a plain error, no 4xx status).
    const real = new ApprovalProductService()
    const failingApp = express()
    failingApp.use(express.json())
    failingApp.use((req, _res, next) => {
      ;(req as { user?: unknown }).user = { id: INIT, roles: ['member'], perms: [] }
      next()
    })
    failingApp.use('/api/multitable', createSheetApprovalLaunchRoutes({
      approvalProductService: {
        createApproval: async (request, actor) => {
          await real.createApproval(request, actor)
          throw new Error('post-commit failure')
        },
      },
    }))
    const key = `k-unverified-${TS}`
    const body = { templateId: parallelTid, rowIds: [ROW_4], clientRequestId: key }
    const before = await instanceCount(parallelTid)
    const failed = await request(failingApp).post(`/api/multitable/sheets/${SHEET}/approval-launches`).send(body)
    expect(failed.status).toBe(502)
    expect(failed.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_CREATE_UNVERIFIED')
    expect(await instanceCount(parallelTid)).toBe(before + 1)
    expect(await launchCount('client_request_id = $2 AND approval_instance_id IS NULL', [key])).toBe(1)
    as(INIT)
    const retried = await launch(body)
    expect(retried.status).toBe(409)
    expect(retried.body.error.code).toBe('SHEET_APPROVAL_LAUNCH_IN_FLIGHT')
    expect(await instanceCount(parallelTid)).toBe(before + 1)
  })

  test('L15 body validation: empty rows / unknown keys / non-uuid template → 400', async () => {
    as(INIT)
    for (const body of [
      { templateId: parallelTid, rowIds: [], clientRequestId: `k-v-${TS}` },
      { templateId: parallelTid, rowIds: [ROW_1], clientRequestId: `k-v-${TS}`, formData: {} },
      { templateId: 'not-a-uuid', rowIds: [ROW_1], clientRequestId: `k-v-${TS}` },
    ]) {
      const res = await launch(body)
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VALIDATION_ERROR')
    }
  })
})
