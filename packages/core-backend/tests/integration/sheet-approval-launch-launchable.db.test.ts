/**
 * #7094 S1b — GET /api/multitable/sheets/:sheetId/approval-flows/launchable, against real PostgreSQL.
 *
 * Same harness as sheet-approval-launch.db.test.ts (fake session in front of the REAL router, every actor a
 * NON-admin resolved from the DATABASE, the REAL ApprovalProductService for templates). Links are seeded
 * straight into `sheet_approval_flows` on purpose: the states this endpoint must FILTER (a linked template
 * that was never published, archived after linking, or whose active published definition was retired)
 * cannot be reached through the PUT, which refuses unpublished templates.
 *
 * WHAT IS PROVEN (each needs real Postgres):
 *   G1 no session → 401; G2 no sheet read → 403 FORBIDDEN with no data; G3 a soft-deleted sheet → 404;
 *   P1 a reader sees exactly the linked + published + visible templates of THIS sheet, in link order, each
 *      with the active version / published definition createApproval would freeze, and a position summary
 *      that carries seat labels and counts but never node keys or field ids;
 *   P2 a linked template that was never published, a template linked only to another sheet, a published
 *      template linked nowhere, and a linked template hidden by its visibility scope are all left out;
 *   P3 archiving a linked template removes it; restoring brings it back;
 *   P4 retiring the active published definition (is_active = FALSE) removes it — createApproval's own gate;
 *   P5 the hidden template IS listed for the one user its visibility names (the filter is per viewer);
 *   P6 a reader without approvals:read still gets the list, but no template names.
 *
 * Runs only with DATABASE_URL — excluded from the no-DB vitest config. Lane:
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
const READER = `u_sall_reader_${TS}`
const NO_READ = `u_sall_noread_${TS}`
const NO_APPROVAL_READ = `u_sall_noapprread_${TS}`
const VISIBLE_TO = `u_sall_visible_${TS}`
const ALL_USERS = [READER, NO_READ, NO_APPROVAL_READ, VISIBLE_TO]

const GRANTS: Record<string, string[]> = {
  [READER]: ['multitable:read', 'approvals:read', 'approvals:write'],
  [NO_READ]: ['approvals:read', 'approvals:write'],
  [NO_APPROVAL_READ]: ['multitable:read', 'approvals:write'],
  [VISIBLE_TO]: ['multitable:read', 'approvals:read', 'approvals:write'],
}

const BASE = `base_sall_${TS}`
const SHEET = `sheet_sall_${TS}`
const SHEET_2 = `sheet_sall2_${TS}`
const SHEET_DEAD = `sheet_sall_dead_${TS}`
const F_QTY = `fld_sall_qty_${TS}`
const F_SUPPLIER = `fld_sall_supplier_${TS}`

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

let app: Express
let anonymousApp: Express
let currentUserId = READER
let firstTid = ''
let secondTid = ''
let draftTid = ''
let hiddenTid = ''
let otherSheetTid = ''
let unlinkedTid = ''
const templateIds: string[] = []

const FORM_SCHEMA = { fields: [{ id: 'note', type: 'text', label: 'Note', required: false }] }

function singleApprovalGraph() {
  return {
    nodes: [
      { key: 'start', type: 'start', name: 'Start', config: {} },
      {
        key: 'approval_1',
        type: 'approval',
        name: 'Approver',
        config: { assigneeSources: [{ kind: 'static_user', userIds: [VISIBLE_TO] }], approvalMode: 'single', emptyAssigneePolicy: 'error' },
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
  warehouse: { seatLabel: '仓库', nodeKey: 'approval_1', sourceIndex: 0, requiredFieldIds: [F_QTY] },
  purchase: { seatLabel: '采购', nodeKey: 'approval_1', sourceIndex: 0, requiredFieldIds: [F_QTY, F_SUPPLIER] },
}

const as = (userId: string) => {
  currentUserId = userId
}
const listLaunchable = (sheetId = SHEET, target: Express = app) =>
  request(target).get(`/api/multitable/sheets/${sheetId}/approval-flows/launchable`)

type LaunchableFlow = {
  flowId: string
  templateId: string
  templateName: string | null
  sortOrder: number
  publishedVersionId: string
  publishedDefinitionId: string
  positions: Array<{ positionKey: string; seatLabel: string; requiredFieldCount: number }>
}
const listedIds = (body: { data: { flows: LaunchableFlow[] } }) => body.data.flows.map((flow) => flow.templateId)

async function link(sheetId: string, templateId: string, sortOrder: number, positionFieldMap: unknown = {}): Promise<void> {
  await q(
    `INSERT INTO sheet_approval_flows (id, sheet_id, base_id, approval_template_id, position_field_map, sort_order, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [`saf_sall_${sortOrder}_${sheetId}_${TS}`, sheetId, BASE, templateId, JSON.stringify(positionFieldMap), sortOrder, READER],
  )
}

describeIfDatabase('#7094 S1b launchable approval flows (real DB)', () => {
  beforeAll(async () => {
    await ensureApprovalSchemaReady()
    await createSheetApprovalFlows(db as never)
    await createSheetApprovalLaunches(db as never)

    app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as { user?: unknown }).user = { id: currentUserId, roles: ['member'], perms: [] }
      next()
    })
    app.use('/api/multitable', createSheetApprovalLaunchRoutes())

    anonymousApp = express()
    anonymousApp.use(express.json())
    anonymousApp.use('/api/multitable', createSheetApprovalLaunchRoutes())

    for (const code of ['multitable:read', 'approvals:read', 'approvals:write']) {
      await q(`INSERT INTO permissions (code, name, description) VALUES ($1, $1, 'SALL test') ON CONFLICT (code) DO NOTHING`, [code])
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

    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $2)', [BASE, 'SALL Base'])
    for (const [sheetId, name] of [[SHEET, 'SALL Sheet'], [SHEET_2, 'SALL Sheet 2'], [SHEET_DEAD, 'SALL Dead']]) {
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [sheetId, BASE, name])
    }
    await q('UPDATE meta_sheets SET deleted_at = NOW() WHERE id = $1', [SHEET_DEAD])

    const approvals = new ApprovalProductService()
    const create = async (key: string, publish: boolean): Promise<string> => {
      const created = await approvals.createTemplate({
        key,
        name: key,
        visibilityScope: { type: 'all', ids: [] },
        formSchema: FORM_SCHEMA,
        approvalGraph: singleApprovalGraph(),
      } as never)
      templateIds.push(created.id)
      if (publish) await approvals.publishTemplate(created.id, { policy: { allowRevoke: true } } as never)
      return created.id
    }
    firstTid = await create(`sall-first-${TS}`, true)
    secondTid = await create(`sall-second-${TS}`, true)
    draftTid = await create(`sall-draft-${TS}`, false)
    hiddenTid = await create(`sall-hidden-${TS}`, true)
    otherSheetTid = await create(`sall-othersheet-${TS}`, true)
    unlinkedTid = await create(`sall-unlinked-${TS}`, true)
    await q('UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1::uuid', [hiddenTid, JSON.stringify({ type: 'user', ids: [VISIBLE_TO] })])

    // Link order deliberately differs from creation order: second, draft, first (with positions), hidden.
    await link(SHEET, secondTid, 0)
    await link(SHEET, draftTid, 1)
    await link(SHEET, firstTid.toUpperCase(), 2, POSITIONS)
    await link(SHEET, hiddenTid, 3)
    await link(SHEET_2, otherSheetTid, 0)
    await link(SHEET_DEAD, firstTid, 0)
  })

  afterAll(async () => {
    const sheets = [SHEET, SHEET_2, SHEET_DEAD]
    await q('DELETE FROM sheet_approval_flows WHERE sheet_id = ANY($1::text[])', [sheets]).catch(() => {})
    await q('DELETE FROM approval_published_definitions WHERE template_id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_template_versions WHERE template_id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM approval_templates WHERE id = ANY($1::uuid[])', [templateIds]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheets]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
    await q('DELETE FROM user_permissions WHERE user_id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
    await q('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [ALL_USERS]).catch(() => {})
  })

  test('sentinel: DATABASE_URL is set (this DB-backed lane must not silently skip)', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  test('G1 no session → 401, no data', async () => {
    const res = await listLaunchable(SHEET, anonymousApp)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('UNAUTHENTICATED')
    expect(res.body.data).toBeUndefined()
  })

  test('G2 no sheet read → 403 FORBIDDEN, no data', async () => {
    as(NO_READ)
    const res = await listLaunchable()
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('FORBIDDEN')
    expect(res.body.data).toBeUndefined()
  })

  test('G3 a soft-deleted sheet → 404, no data', async () => {
    as(READER)
    const res = await listLaunchable(SHEET_DEAD)
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('SHEET_DELETED')
    expect(res.body.data).toBeUndefined()
  })

  test('P1 + P2 a reader sees exactly the linked, published, visible templates of THIS sheet, in link order', async () => {
    as(READER)
    const res = await listLaunchable()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    // Not draftTid (never published), not hiddenTid (visibility), not otherSheetTid (another sheet), not unlinkedTid.
    expect(listedIds(res.body)).toEqual([secondTid, firstTid])

    const first = (res.body.data.flows as LaunchableFlow[]).find((flow) => flow.templateId === firstTid)!
    const template = (await q(
      `SELECT t.active_version_id::text AS v, pd.id::text AS pd
         FROM approval_templates t
         JOIN approval_published_definitions pd ON pd.template_version_id = t.active_version_id AND pd.is_active = TRUE
        WHERE t.id = $1::uuid`,
      [firstTid],
    )).rows[0] as { v: string; pd: string }
    expect(first.publishedVersionId).toBe(template.v)
    expect(first.publishedDefinitionId).toBe(template.pd)
    expect(first.templateName).toBe(`sall-first-${TS}`)
    expect(first.sortOrder).toBe(2)
    expect(first.flowId).toMatch(/^saf_sall_2_/)
    expect(first.positions).toEqual([
      { positionKey: 'purchase', seatLabel: '采购', requiredFieldCount: 2 },
      { positionKey: 'warehouse', seatLabel: '仓库', requiredFieldCount: 1 },
    ])
    // The position summary is values-minimal: no node keys, no field ids reach a plain reader.
    const raw = JSON.stringify(res.body)
    for (const hidden of ['approval_1', F_QTY, F_SUPPLIER, hiddenTid, draftTid, otherSheetTid, unlinkedTid]) {
      expect(raw).not.toContain(hidden)
    }
  })

  test('P3 archiving a linked template removes it from the list; restoring brings it back', async () => {
    as(READER)
    await q("UPDATE approval_templates SET status = 'archived' WHERE id = $1::uuid", [secondTid])
    try {
      const archived = await listLaunchable()
      expect(archived.status).toBe(200)
      expect(listedIds(archived.body)).toEqual([firstTid])
    } finally {
      await q("UPDATE approval_templates SET status = 'published' WHERE id = $1::uuid", [secondTid])
    }
    const restored = await listLaunchable()
    expect(listedIds(restored.body)).toEqual([secondTid, firstTid])
  })

  test('P4 retiring the active published definition (is_active = FALSE) removes it — createApproval\'s own gate', async () => {
    as(READER)
    const active = (await q(
      `SELECT pd.id::text AS id FROM approval_published_definitions pd
         JOIN approval_templates t ON t.active_version_id = pd.template_version_id
        WHERE t.id = $1::uuid AND pd.is_active = TRUE`,
      [secondTid],
    )).rows[0] as { id: string }
    expect(active?.id).toBeTruthy()
    await q('UPDATE approval_published_definitions SET is_active = FALSE WHERE id = $1::uuid', [active.id])
    try {
      const retired = await listLaunchable()
      expect(retired.status).toBe(200)
      expect(listedIds(retired.body)).toEqual([firstTid])
    } finally {
      await q('UPDATE approval_published_definitions SET is_active = TRUE WHERE id = $1::uuid', [active.id])
    }
    const restored = await listLaunchable()
    expect(listedIds(restored.body)).toEqual([secondTid, firstTid])
  })

  test('P5 the hidden template IS listed for the user its visibility names (the filter is per viewer)', async () => {
    as(VISIBLE_TO)
    const res = await listLaunchable()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(listedIds(res.body)).toEqual([secondTid, firstTid, hiddenTid])
  })

  test('P6 a reader without approvals:read gets the list but no template names', async () => {
    as(NO_APPROVAL_READ)
    const res = await listLaunchable()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(listedIds(res.body)).toEqual([secondTid, firstTid])
    expect((res.body.data.flows as LaunchableFlow[]).map((flow) => flow.templateName)).toEqual([null, null])
    expect(JSON.stringify(res.body)).not.toContain(`sall-first-${TS}`)
  })
})
