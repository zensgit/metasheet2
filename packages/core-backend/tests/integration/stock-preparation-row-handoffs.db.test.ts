import express from 'express'
import request from 'supertest'
import { Client } from 'pg'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, afterAll, it, expect, describe, vi } from 'vitest'
import { recoverHandoffNotices } from '../../src/multitable/stock-preparation-row-handoff'
import { DingTalkTaskDeliveryChannel } from '../../src/services/task-notification-dingtalk'
import { usePinnedServer } from '../utils/pinned-server'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { poolManager } from '../../src/integration/db/connection-pool'
import { RecordWriteService } from '../../src/multitable/record-write-service'
import {
  ensureView, getObjectFieldId, getObjectViewId, type MultitableProvisioningViewDescriptor,
} from '../../src/multitable/provisioning'
import { MANUAL_ROW_KEY_V1_PREFIX } from '../../src/multitable/stock-preparation-manual-rows'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { reconcileHandoffFlows } from '../../src/multitable/stock-preparation-handoff-flow'
import { ApprovalBridgeService } from '../../src/services/ApprovalBridgeService'
import { createStockPreparationHandoffFlowDependencies } from '../../src/routes/stock-preparation-row-handoffs'
import { defineStockPreparationFillHistoryCases } from './stock-preparation-fill-history-realdb.cases'

const requirePlugin = createRequire(import.meta.url)
const { buildStockPreparationTodoViewDescriptor } = requirePlugin(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-target-provisioning.cjs',
)
const { pickDefaultViewName } = requirePlugin('../../../../plugins/plugin-integration-core/lib/stock-preparation-templates.cjs')

const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip
defineStockPreparationFillHistoryCases()

suite('Registered stock-preparation row handoffs over HTTP and PostgreSQL', () => {
  const seed = randomUUID().slice(0, 8)
  const project = 'synthetic-' + seed,
    sheet = 'handoff-' + seed,
    base = 'base-' + seed
  const object = 'plm_stock_preparation_sandbox_p_' + seed.repeat(3)
  const tenant = 'default',
    authors = ['A', 'B', 'C', 'X'].map((a) => a + '-' + seed),
    [a, b, c, x] = authors
  const fields = Object.fromEntries(
    ['material', 'plm', 'hidden', 'active', 'idempotencyKey'].map((k) => [
      k,
      getObjectFieldId(project, object, k),
    ]),
  )
  const records = Array.from({ length: 10 }, (_, i) => sheet + '-' + (i + 1))
  const path = '/api/multitable/sheets/' + sheet + '/stock-prep-handoffs'
  const server = usePinnedServer()
  const get = (route: string, actor: string) => request(server.url()).get(route).set('x-test-actor', actor)
  const post = (route: string, actor: string, data: Record<string, unknown>) =>
    request(server.url()).post(route).set('x-test-actor', actor).send(data)
  const q = (s: string, p: unknown[] = []) => poolManager.get().query(s, p)
  const root = mkdtempSync(join(tmpdir(), 'stock-prep-handoff-test-'))
  const conf = join(root, 'chain.json')
  const flowTemplateIds: string[] = []
  const row = (h: any, rid: string) => h.rows.find((r: any) => r.recordId === rid)
  const mutate = (
    id: string,
    rid: string,
    actor: string,
    expectedVersion: number,
    action: string,
    extra: Record<string, unknown> = {},
  ) =>
    post(path + '/' + id + '/rows/' + rid, actor, {
      operationId: randomUUID(),
      action,
      expectedVersion,
      ...(action === 'withdraw' || action === 'void' ? {} : { recordVersion: 1 }),
      ...extra,
    })
  beforeAll(async () => {
    writeFileSync(
      conf,
      JSON.stringify({
        tenantId: tenant,
        steps: [
          { key: 'prep_entry', handlerUserIds: [a] },
          { key: 'process', handlerUserIds: [b], editableFieldKeys: ['material', 'hidden', 'plm'] },
          { key: 'planning', handlerUserIds: [c], editableFieldKeys: ['material'] },
        ],
      }),
    )
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', conf)
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    vi.stubEnv('PUBLIC_APP_URL', '')
    vi.stubEnv('APP_BASE_URL', '')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const id = req.header('x-test-actor')!
      req.user = {
        id,
        perms: [
          'multitable:read',
          'multitable:write',
          'approvals:read',
          ...(req.header('x-test-sheet-only') ? [] : ['stock-prep:read']),
          ...(req.header('x-test-readonly') ? [] : ['stock-prep:operate']),
        ],
      } as typeof req.user
      req.authenticatedTenantId = tenant
      next()
    })
    app.use('/api/multitable', univerMetaRouter())
    server.setApp(app)
    for (const id of authors) {
      await q(
        "INSERT INTO users (id,email,name,password_hash,role,is_active) VALUES ($1,$2,$1,'test','user',true)",
        [id, id + '@example.invalid'],
      )
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [id, tenant])
      const storedPermissions = id === x
        ? ['multitable:read', 'approvals:read', 'approvals:act']
        : ['multitable:read', 'multitable:write', 'stock-prep:read', 'stock-prep:operate', 'approvals:read', 'approvals:write', 'approvals:act']
      for (const code of storedPermissions)
        await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [id, code])
    }
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [base])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$1)', [sheet, base])
    await q("INSERT INTO meta_views(id,sheet_id,name,type) VALUES($1,$2,$3,'grid')", [
      getObjectViewId(project, object, 'default'),
      sheet,
      pickDefaultViewName('records', { locale: 'zh' }),
    ])
    await q(
      "INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name) VALUES($1,$2,$3,'plugin-integration-core')",
      [sheet, project, object],
    )
    await q(
      'INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id) VALUES($1,$2,$3,$4,$5)',
      [seed, tenant, project, sheet, object],
    )
    for (const [logical, physical] of Object.entries(fields)) {
      const property =
        logical === 'hidden'
          ? { hidden: true }
          : ['plm', 'idempotencyKey', 'active'].includes(logical)
            ? { humanWriteLock: 'plm_system' }
            : {}
      await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [
        physical,
        sheet,
        logical,
        logical === 'active' ? 'boolean' : 'string',
        JSON.stringify(property),
      ])
    }
    for (const [i, id] of records.entries()) {
      const manual = i < 8
      await q('INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)', [
        id,
        sheet,
        JSON.stringify({
          [fields.material]: 'original',
          [fields.hidden]: 'private',
          [fields.active]: true,
          [fields.idempotencyKey]: manual ? MANUAL_ROW_KEY_V1_PREFIX + id : 'plm-' + id,
        }),
        manual ? a : null,
      ])
    }
  })
  afterAll(async () => {
    await q('DELETE FROM stock_prep_row_handoff_flows WHERE batch_id IN (SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1)', [sheet])
    for (const table of ['notices', 'events', 'items']) {
      const where =
        table === 'notices'
          ? 'operation_id IN (SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id IN (SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1))'
          : 'batch_id IN (SELECT id FROM stock_prep_row_handoffs WHERE sheet_id=$1)'
      await q('DELETE FROM stock_prep_row_handoff_' + table + ' WHERE ' + where, [sheet])
    }
    await q('DELETE FROM stock_prep_row_handoffs WHERE sheet_id=$1', [sheet])
    for (const templateId of flowTemplateIds) {
      await q('DELETE FROM approval_records WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)', [templateId])
      await q('DELETE FROM approval_instances WHERE template_id=$1', [templateId])
      await q('DELETE FROM approval_templates WHERE id=$1', [templateId])
    }
    await q('DELETE FROM multitable_record_approval_submissions WHERE sheet_id=$1', [sheet])
    await q('DELETE FROM integration_stock_prep_project_target WHERE sheet_id=$1', [sheet])
    await q('DELETE FROM meta_bases WHERE id=$1', [base])
    await q('DELETE FROM user_orgs WHERE user_id=ANY($1::text[])', [authors])
    await q('DELETE FROM user_permissions WHERE user_id=ANY($1::text[])', [authors])
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [authors])
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  it('opens the exact increment in the to-fill context and preserves the completed model through ordinary role edits', async () => {
    const fillPath = '/api/multitable/sheets/' + sheet + '/stock-prep-fill-progress'
    const draftId = sheet + '-new-increment'
    const laterId = sheet + '-second-increment'
    const completedId = sheet + '-old-completed'
    const inactiveId = sheet + '-inactive'
    const todo: MultitableProvisioningViewDescriptor = buildStockPreparationTodoViewDescriptor({
      provisioning: { getFieldId: getObjectFieldId }, projectId: project, objectId: object, locale: 'zh',
    })
    const allViewId = getObjectViewId(project, object, 'default')
    const todoViewId = getObjectViewId(project, object, todo.id)
    const types: Record<string, string> = {
      projectNo: 'string', leadTimeDays: 'number', notes: 'string', componentSpec: 'string', totalQuantity: 'number',
      procurementDone: 'boolean', warehouseDone: 'boolean', parentComponentCode: 'string', componentCode: 'string',
    }
    const physical = Object.fromEntries(Object.keys(types).map(key => [key, getObjectFieldId(project, object, key)]))
    const initialConfig = readFileSync(conf, 'utf8')
    const transport = vi.spyOn(DingTalkTaskDeliveryChannel.prototype, 'prepare').mockImplementation(async () => {
      throw new Error('Ordinary edits must not dispatch a handoff notice')
    })
    const selected = [completedId, draftId]
    const eligibleRows = (version: number) => [{ id: completedId, version: 1 }, { id: draftId, version }]
    const inspect = (actor: string) => post(fillPath, actor, { recordIds: selected }).expect(200)
    const openPendingRecord = (actor: string, recordId = draftId, viewId = todoViewId) =>
      get('/api/multitable/records/' + recordId, actor).query({ sheetId: sheet, viewId })
    type GridRow = { id: string; version: number; data: Record<string, unknown> }
    const readGrid = async (actor: string, todoOnly: boolean): Promise<GridRow[]> => {
      const viewId = todoOnly ? todoViewId : allViewId
      const { body } = await get('/api/multitable/view', actor).query({ sheetId: sheet, viewId }).expect(200)
      expect(body.data.view).toMatchObject({ id: viewId, name: todoOnly ? '待填写' : '全部记录' })
      expect(body.data.meta?.ignoredFilterFieldIds ?? []).toEqual([])
      return body.data.rows.filter((item: GridRow) => selected.includes(item.id) || item.id === inactiveId)
    }
    const patch = (actor: string, field: string, value: string | number | boolean, expectedVersion: number) =>
      request(server.url()).patch('/api/multitable/records/' + draftId).set('x-test-actor', actor)
        .send({ sheetId: sheet, data: { [field]: value }, expectedVersion })
    const ledger = async () => (await q(
      `SELECT
        (SELECT count(*)::int FROM stock_prep_row_handoffs WHERE sheet_id=$1) AS handoffs,
        (SELECT count(*)::int FROM multitable_record_approval_submissions WHERE sheet_id=$1) AS approvals,
        (SELECT count(*)::int FROM stock_prep_row_handoff_notices n
          JOIN stock_prep_row_handoff_events e ON e.operation_id=n.operation_id
          JOIN stock_prep_row_handoffs h ON h.id=e.batch_id WHERE h.sheet_id=$1) AS notices`, [sheet],
    )).rows[0]
    try {
      writeFileSync(conf, JSON.stringify({ tenantId: tenant, steps: [
        { key: 'prep_entry', handlerUserIds: [a] },
        { key: 'process', handlerUserIds: [b], editableFieldKeys: ['leadTimeDays'] },
        { key: 'planning', handlerUserIds: [c], editableFieldKeys: ['notes'] },
      ] }))
      for (const [key, id] of Object.entries(physical)) {
        const human = ['notes', 'leadTimeDays', 'procurementDone', 'warehouseDone'].includes(key)
        await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)',
          [id, sheet, key, types[key], JSON.stringify(human ? {} : { humanWriteLock: 'plm_system' })])
      }
      for (const [actor, otherField] of [[b, physical.notes], [c, physical.leadTimeDays]]) {
        await q(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
          VALUES($1,$2,'user',$3,true,true)`, [sheet, otherField, actor])
      }
      const provisioned = await ensureView({ query: q, projectId: project, sheetId: sheet, descriptor: todo })
      expect(provisioned.id).toBe(todoViewId)
      for (const id of [...selected, inactiveId]) {
        await q('INSERT INTO meta_records(id,sheet_id,data,version) VALUES($1,$2,$3::jsonb,1)', [id, sheet, JSON.stringify({
          [physical.projectNo]: project, [fields.active]: id !== inactiveId,
          [fields.idempotencyKey]: id === draftId ? 'split:v1:' + 'a'.repeat(64) : 'prior-' + id,
          [physical.parentComponentCode]: 'assembly', [physical.componentCode]: 'part',
          [physical.componentSpec]: id === draftId ? 'M2' : 'M1', [physical.totalQuantity]: id === draftId ? 2 : 4,
          ...(id === completedId ? {
            [physical.leadTimeDays]: 4, [physical.notes]: 'Synthetic prior entry',
            [physical.procurementDone]: true, [physical.warehouseDone]: true,
          } : {}),
        })])
      }
      const noFlow = { handoffs: 0, approvals: 0, notices: 0 }
      expect(await ledger()).toEqual(noFlow)
      const allRows = await readGrid(a, false)
      expect(allRows.map(item => item.id).sort()).toEqual([...selected, inactiveId].sort())
      const prior = allRows.find(item => item.id === completedId)
      expect(prior).toMatchObject({ id: completedId, version: 1, data: {
        [physical.componentSpec]: 'M1', [physical.totalQuantity]: 4,
        [physical.procurementDone]: true, [physical.warehouseDone]: true,
      } })
      const pending = await readGrid(b, true)
      expect(pending).toHaveLength(1)
      expect(pending[0]).toMatchObject({ id: draftId, version: 1, data: {
        [physical.componentSpec]: 'M2', [physical.totalQuantity]: 2,
      } })
      expect(pending[0].data).not.toHaveProperty(physical.procurementDone)
      expect(pending[0].data).not.toHaveProperty(physical.warehouseDone)
      const opened = await openPendingRecord(b).expect(200)
      expect(opened.body.data).toMatchObject({
        sheet: { id: sheet }, view: { id: todoViewId, name: '待填写' },
        record: { id: draftId, version: 1, data: { [physical.componentSpec]: 'M2', [physical.totalQuantity]: 2 } },
        fieldPermissions: { [physical.leadTimeDays]: { readOnly: false }, [physical.notes]: { readOnly: true } },
      })
      expect((await openPendingRecord(c).expect(200)).body.data).toMatchObject({
        record: { id: draftId },
        fieldPermissions: { [physical.leadTimeDays]: { readOnly: true }, [physical.notes]: { readOnly: false } },
      })
      await openPendingRecord(b, draftId + '-missing').expect(404)
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      try {
        await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
          [sheet, draftId, x])
        const denied = await openPendingRecord(x).expect(403)
        expect(denied.body.data).toBeUndefined()
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheet, draftId, x])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      const role = (stepKey: string, mine: boolean, fieldId: string, pendingIds: string[]) =>
        ({ stepKey, mine, fieldIds: [fieldId], pendingIds })
      expect((await inspect(b)).body.data).toMatchObject({ available: true, rows: eligibleRows(1), roles: [
        role('process', true, physical.leadTimeDays, [draftId]), role('planning', false, physical.notes, [draftId]),
      ] })
      expect((await inspect(c)).body.data.roles).toEqual([
        role('process', false, physical.leadTimeDays, [draftId]), role('planning', true, physical.notes, [draftId]),
      ])
      const noRole = await post(fillPath, x, { recordIds: selected }).set('x-test-sheet-only', 'true').set('x-test-readonly', 'true')
      expect(noRole.body.data).toEqual({ available: false })

      await patch(b, physical.totalQuantity, 6, 1).expect(403)
      await patch(c, physical.componentSpec, 'M1', 1).expect(403)
      await patch(b, physical.notes, 'Synthetic out-of-role attempt', 1).expect(403)
      await patch(c, physical.leadTimeDays, 6, 1).expect(403)
      await patch(c, physical.notes, 'Synthetic planning entry', 1).expect(200)
      expect((await inspect(a)).body.data).toMatchObject({ available: true, rows: eligibleRows(2), roles: [
        role('process', false, physical.leadTimeDays, [draftId]), role('planning', false, physical.notes, []),
      ] })
      await patch(b, physical.leadTimeDays, 0, 1).expect(409)
      await patch(b, physical.leadTimeDays, 0, 2).expect(200)
      expect((await inspect(a)).body.data).toMatchObject({ available: true, rows: eligibleRows(3), roles: [
        role('process', false, physical.leadTimeDays, []), role('planning', false, physical.notes, []),
      ] })
      // Completed role fields are distinct from the department checkboxes used by the saved view.
      expect((await readGrid(c, true)).map(item => item.id)).toEqual([draftId])
      await patch(b, physical.procurementDone, true, 3).expect(200)
      expect((await readGrid(c, true)).map(item => item.id)).toEqual([draftId])
      await patch(c, physical.warehouseDone, true, 3).expect(409)
      await patch(c, physical.warehouseDone, true, 4).expect(200)
      expect(await readGrid(a, true)).toEqual([])
      await patch(b, physical.procurementDone, false, 5).expect(200)
      expect((await readGrid(b, true)).map(item => item.id)).toEqual([draftId])
      await patch(b, physical.procurementDone, true, 6).expect(200)
      expect(await readGrid(c, true)).toEqual([])
      const finalRows = await readGrid(a, false)
      expect(finalRows.find(item => item.id === completedId)).toEqual(prior)
      expect(finalRows.find(item => item.id === draftId)).toMatchObject({ version: 7, data: {
        [physical.componentSpec]: 'M2', [physical.totalQuantity]: 2,
        [physical.notes]: 'Synthetic planning entry', [physical.leadTimeDays]: 0,
        [physical.procurementDone]: true, [physical.warehouseDone]: true,
      } })
      const reopened = await openPendingRecord(a).expect(200)
      expect(reopened.body.data.record).toMatchObject({ id: draftId, version: 7, data: {
        [physical.componentSpec]: 'M2', [physical.totalQuantity]: 2,
      } })
      await q('INSERT INTO meta_records(id,sheet_id,data,version) VALUES($1,$2,$3::jsonb,1)', [laterId, sheet, JSON.stringify({
        [physical.projectNo]: project, [fields.active]: true,
        [fields.idempotencyKey]: 'split:v1:' + 'b'.repeat(64),
        [physical.componentSpec]: 'M2', [physical.totalQuantity]: 1, [physical.notes]: 'Synthetic existing role entry',
      })])
      const receiptRows = [draftId, laterId]
      const visibleReceipts = await post(fillPath, a, { recordIds: receiptRows }).expect(200)
      expect(visibleReceipts.headers['cache-control']).toBe('private, no-store')
      expect(visibleReceipts.body.data).toEqual({
        available: true, sheetId: sheet, rows: [{ id: draftId, version: 7 }, { id: laterId, version: 1 }],
        roles: [role('process', false, physical.leadTimeDays, [laterId]), role('planning', false, physical.notes, [])],
      })
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      try {
        await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
          [sheet, laterId, a])
        expect((await post(fillPath, a, { recordIds: receiptRows }).expect(200)).body.data).toEqual({
          available: true, sheetId: sheet, rows: [{ id: draftId, version: 7 }],
          roles: [role('process', false, physical.leadTimeDays, []), role('planning', false, physical.notes, [])],
        })
        expect((await post(fillPath, a, { recordIds: [laterId] }).expect(200)).body.data).toEqual({ available: false })
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheet, laterId, a])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      await post(fillPath, a, { recordIds: Array.from({ length: 201 }, (_, index) => 'synthetic-' + index) }).expect(400)
      expect(await ledger()).toEqual(noFlow)
      expect(transport).not.toHaveBeenCalled()
    } finally {
      transport.mockRestore()
      writeFileSync(conf, initialConfig)
      await q('DELETE FROM meta_views WHERE sheet_id=$1 AND id=$2', [sheet, todoViewId])
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, [...selected, inactiveId, laterId]])
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=ANY($2::text[])', [sheet, Object.values(physical)])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, Object.values(physical)])
    }
  })
  it('reads demand dates across pages from the committed project tree and respects hidden input fields', async () => {
    const dateFields = Object.fromEntries(['projectNo', 'path', 'demandDate', 'leadTimeDays'].map(key =>
      [key, getObjectFieldId(project, object, key)]))
    for (const [key, id] of Object.entries(dateFields)) {
      await q('INSERT INTO meta_fields(id,sheet_id,name,type) VALUES($1,$2,$3,$4)',
        [id, sheet, key, key === 'demandDate' ? 'date' : key === 'leadTimeDays' ? 'number' : 'string'])
    }
    const childId = sheet + '-date-leaf'
    const rootId = sheet + '-date-root'
    const parentId = sheet + '-date-parent'
    for (const [id, pathTokens, inputs] of [
      [rootId, ['assembly'], { [dateFields.demandDate]: '2026-12-20' }],
      [parentId, ['assembly', 'parent'], { [dateFields.leadTimeDays]: 3 }],
      [childId, ['assembly', 'parent', 'leaf'], { [dateFields.leadTimeDays]: 2 }],
    ] as const) {
      await q('INSERT INTO meta_records(id,sheet_id,data,version) VALUES($1,$2,$3::jsonb,1)', [id, sheet, JSON.stringify({
        [dateFields.projectNo]: project, [fields.active]: true, [fields.idempotencyKey]: 'plm-' + id,
        [dateFields.path]: JSON.stringify(pathTokens), ...inputs,
      })])
    }
    const read = async () => {
      const response = await post('/api/multitable/sheets/' + sheet + '/stock-prep-effective-demand-dates', a, { recordIds: [childId] })
      expect(response.status).toBe(200)
      return response.body.data
    }
    try {
      const projected = (effectiveDemandDate: string) => ({ available: true, manualDateFieldId: dateFields.demandDate,
        dates: [{ recordId: childId, effectiveDemandDate, status: 'calculated', valid: true }] })
      const sheetOnly = await post('/api/multitable/sheets/' + sheet + '/stock-prep-effective-demand-dates', x, { recordIds: [childId] })
        .set('x-test-sheet-only', 'true').set('x-test-readonly', 'true')
      expect(sheetOnly.status).toBe(200)
      expect(sheetOnly.body.data).toEqual(projected('2026-12-15'))
      expect((await get(path, x).set('x-test-sheet-only', 'true').set('x-test-readonly', 'true')).status).toBe(403)
      expect(await read()).toEqual(projected('2026-12-15'))
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1', [parentId, JSON.stringify({ [dateFields.demandDate]: '2026-12-18' })])
      expect(await read()).toEqual(projected('2026-12-16'))
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1', [childId, JSON.stringify({ [dateFields.path]: JSON.stringify(['assembly', 'leaf']) })])
      expect(await read()).toEqual(projected('2026-12-18'))
      const editLead = (expectedVersion: number, days: number | null) =>
        request(server.url()).patch('/api/multitable/records/' + childId).set('x-test-actor', a)
          .send({ sheetId: sheet, expectedVersion, data: { [dateFields.leadTimeDays]: days } }).expect(200)
      // Zero follows the current parent, not the former parent's manual date. Clearing it requires review.
      await editLead(1, 0)
      expect(await read()).toEqual(projected('2026-12-20'))
      await editLead(2, null)
      expect((await read()).dates).toEqual([{ recordId: childId, effectiveDemandDate: null, status: 'needs_review', valid: false }])
      await editLead(3, 0)
      expect(await read()).toEqual(projected('2026-12-20'))
      // The former parent now claims the same PLM position with a different date.
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1', [parentId, JSON.stringify({ [dateFields.path]: JSON.stringify(['assembly']) })])
      expect((await read()).dates).toEqual([{ recordId: childId, effectiveDemandDate: null, status: 'needs_review', valid: false }])
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1', [parentId, JSON.stringify({ [fields.active]: false })])
      expect(await read()).toEqual(projected('2026-12-20'))
      const noManualWrite = await q('SELECT data ? $2 as overridden FROM meta_records WHERE id=$1', [childId, dateFields.demandDate])
      expect(noManualWrite.rows[0].overridden).toBe(false)
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, rootId, a])
      expect((await read()).dates).toEqual([{ recordId: childId, effectiveDemandDate: null, status: 'needs_review', valid: false }])
      await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheet, rootId, a])
      await q('UPDATE meta_fields SET property=$2::jsonb WHERE id=$1', [dateFields.demandDate, JSON.stringify({ hidden: true })])
      expect(await read()).toEqual({ available: false, manualDateFieldId: null, dates: [] })
    } finally {
      await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheet, rootId, a])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, [childId, parentId, rootId]])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, Object.values(dateFields)])
    }
  })
  it('dates a manual row whose parent text is the unsplit name its PLM siblings carry, and only when that names one component', async () => {
    const cols = Object.fromEntries(['projectNo', 'path', 'demandDate', 'leadTimeDays', 'componentCode', 'componentName',
      'parentComponentCode', 'parentComponentName'].map(key => [key, getObjectFieldId(project, object, key)]))
    for (const [key, id] of Object.entries(cols)) {
      await q('INSERT INTO meta_fields(id,sheet_id,name,type) VALUES($1,$2,$3,$4)',
        [id, sheet, key, key === 'demandDate' ? 'date' : key === 'leadTimeDays' ? 'number' : 'string'])
    }
    const ids: string[] = []
    const insert = async (id: string, key: string, creator: string | null, active: boolean, cells: Record<string, unknown>) => {
      ids.push(id)
      await q('INSERT INTO meta_records(id,sheet_id,data,version,created_by) VALUES($1,$2,$3::jsonb,1,$4)', [id, sheet, JSON.stringify({
        [cols.projectNo]: project, [fields.active]: active, [fields.idempotencyKey]: key,
        ...Object.fromEntries(Object.entries(cells).map(([name, value]) => [cols[name], value])),
      }), creator])
    }
    // A PLM component keeps the first segment of its name; its children carry the unsplit text (`carried`, one child each).
    type Part = { own: string; carried?: string[]; at?: string; source?: string; date?: string; childActive?: boolean }
    const code = (label: string) => 'SYN ' + label
    const partId = (label: string, index: number) => [sheet, label, index].join('-')
    const childId = (label: string, index: number, child: number) => [sheet, label, index, 'child', child].join('-')
    const manualId = (label: string) => sheet + '-' + label + '-manual'
    const scene = async (label: string, parts: Part[], parentName: string, ownDate?: string) => {
      for (const [index, part] of parts.entries()) {
        const path = [part.at ?? 'assembly', part.source ?? label + index]
        await insert(partId(label, index), 'plm-' + partId(label, index), null, true, {
          path: JSON.stringify(path), componentCode: code(label), componentName: part.own, demandDate: part.date ?? '2027-03-31' })
        for (const [child, name] of (part.carried ?? []).entries()) {
          const id = childId(label, index, child)
          await insert(id, 'plm-' + id, null, part.childActive ?? true, { path: JSON.stringify([...path, 'leaf' + child]), leadTimeDays: 5,
            parentComponentCode: code(label), parentComponentName: name })
        }
      }
      await insert(manualId(label), MANUAL_ROW_KEY_V1_PREFIX + manualId(label), a, true,
        { leadTimeDays: 5, parentComponentCode: code(label), parentComponentName: parentName, ...(ownDate ? { demandDate: ownDate } : {}) })
    }
    const other = '2027-06-30'
    const dated: Record<string, [Part[], string]> = {
      unsplit: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90', 'MOTOR Y2-90'] }], 'MOTOR Y2-90'],
      spaces: [[{ own: 'MOTOR', carried: ['MOTOR  Y2-90 B5 380V'] }], 'MOTOR  Y2-90 B5 380V'],
      // Only an ordinary space splits a PLM name.
      wide: [[{ own: '电机　Y2', carried: ['电机　Y2 90'] }], '电机　Y2 90'],
      widewhole: [[{ own: '电机　Y2', carried: ['电机　Y2'] }], '电机　Y2'],
      trailing: [[{ own: 'PUMP', carried: ['PUMP X  '] }], 'PUMP X'],
      trailingonly: [[{ own: 'PUMP', carried: ['PUMP '] }], 'PUMP '],
      plain: [[{ own: 'FRAME', carried: ['FRAME'] }], 'FRAME'],
      split: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90'] }], 'MOTOR'],
      samecode: [[{ own: 'COVER', carried: ['COVER B'], date: other }, { own: 'SHAFT', carried: ['SHAFT A'] }], 'SHAFT A'],
      oldchild: [[{ own: 'VALVE', carried: ['VALVE DN50'] }, { own: 'SEAL', carried: ['VALVE DN50'], childActive: false, date: other }], 'VALVE DN50'],
    }
    const review: Record<string, [Part[], string]> = {
      codeonly: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90'] }], 'MOTOR Y2-100'],
      inactive: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90'], childActive: false }], 'MOTOR Y2-90'],
      twoplaces: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90'], source: 'same' }, { own: 'MOTOR', carried: ['MOTOR Y2-90'], source: 'same', at: 'second', date: other }], 'MOTOR Y2-90'],
      onechild: [[{ own: 'MOTOR', carried: ['MOTOR Y2-90'], source: 'one' }, { own: 'MOTOR', source: 'one', at: 'second', date: other }], 'MOTOR Y2-90'],
      twoparents: [[{ own: 'VALVE', carried: ['VALVE DN50'] }, { own: 'SEAL', carried: ['VALVE DN50'], date: other }], 'VALVE DN50'],
      // One component is stored under the text that another component's children carry.
      ownother: [[{ own: 'GEAR', carried: ['GEAR Z20'] }, { own: 'GEAR Z20', date: other }], 'GEAR Z20'],
      // Two parts that differ only after the first space: the picker lists one name for their 图号.
      samefirst: [[{ own: 'PLATE', carried: ['PLATE 5mm'] }, { own: 'PLATE', carried: ['PLATE 8mm'], date: other }], 'PLATE 5mm'],
      // Two active rows on the parent's path: the child's text names neither, nor the unrelated component stored under it.
      sharedpath: [[{ own: 'RING', carried: ['RING R8'], source: 'dup' }, { own: 'BAND', source: 'dup' }, { own: 'RING R8', date: other }], 'RING R8'],
      // Rows of the reserved key namespace that are no manual rows are no PLM rows either: no child, no parent by path.
      reservedchild: [[{ own: 'SHAFT' }], 'SHAFT S1'],
      reservedparent: [[], 'CASE BIG'],
    }
    // Its own date keeps a row valid whatever its parent text names: more than one component, or nothing.
    const own = '2027-01-15'
    const manual: Record<string, [Part[], string]> = {
      owntwoparents: review.twoparents, owncodeonly: review.codeonly, ownunsplit: dated.unsplit, ownplain: dated.plain,
    }
    const labels = [...Object.keys(dated), ...Object.keys(review), ...Object.keys(manual)]
    const read = async (recordIds: string[]) => {
      const response = await post('/api/multitable/sheets/' + sheet + '/stock-prep-effective-demand-dates', a, { recordIds })
      expect(response.status).toBe(200)
      return Object.fromEntries(response.body.data.dates.map((row: { recordId: string; effectiveDemandDate: string | null; status: string }) =>
        [row.recordId, [row.effectiveDemandDate, row.status]])) as Record<string, [string | null, string]>
    }
    const calculated = ['2027-03-26', 'calculated']
    const needsReview = [null, 'needs_review']
    const deny = (recordId: string) => q(
      "INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, recordId, a])
    const allow = () => q('DELETE FROM record_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, a])
    try {
      for (const [label, [parts, name]] of Object.entries({ ...dated, ...review })) await scene(label, parts, name)
      for (const [label, [parts, name]] of Object.entries(manual)) await scene(label, parts, name, own)
      const reserved = (label: string, path: string[], cells: Record<string, unknown>) =>
        insert(sheet + '-' + label + '-reserved', 'manual:v1:' + sheet + '-' + label + '-elsewhere', null, true, { path: JSON.stringify(path), ...cells })
      await reserved('reservedchild', ['assembly', 'reservedchild0', 'leaf'], { parentComponentCode: code('reservedchild'), parentComponentName: 'SHAFT S1' })
      await reserved('reservedparent', ['assembly', 'held'], { componentCode: code('reservedparent'), componentName: 'CASE', demandDate: '2027-03-31' })
      await insert(childId('reservedparent', 0, 0), 'plm-' + childId('reservedparent', 0, 0), null, true, {
        path: JSON.stringify(['assembly', 'held', 'leaf']), leadTimeDays: 5, parentComponentCode: code('reservedparent'), parentComponentName: 'CASE BIG' })
      const stored = () => q('SELECT id,version,data FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheet]).then(result => result.rows)
      const before = await stored()
      const dates = await read(labels.map(manualId))
      expect(Object.fromEntries(labels.map(label => [label, dates[manualId(label)]]))).toEqual({
        ...Object.fromEntries(Object.keys(dated).map(label => [label, calculated])),
        ...Object.fromEntries(Object.keys(review).map(label => [label, needsReview])),
        ...Object.fromEntries(Object.keys(manual).map(label => [label, [own, 'manual']])),
      })
      expect((await read([childId('unsplit', 0, 0)]))[childId('unsplit', 0, 0)], 'the PLM sibling it was copied from').toEqual(calculated)
      expect(await stored(), 'read-only').toEqual(before)

      // Rows the actor may not read: a sibling supplies no parent, but still makes the text ambiguous.
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      const unsplit = async () => (await read([manualId('unsplit')]))[manualId('unsplit')]
      await deny(childId('unsplit', 0, 0))
      expect(await unsplit()).toEqual(calculated)
      await deny(childId('unsplit', 0, 1))
      expect(await unsplit()).toEqual(needsReview)
      await allow()
      await deny(partId('unsplit', 0))
      expect(await unsplit()).toEqual(needsReview)
      // A parent the actor may not read is named by its own pair only: its children's text leaves a row as it was
      // without that text, so a row with its own date stays valid. Neither answer tells the two apart from no parent.
      await deny(partId('ownunsplit', 0))
      await deny(partId('ownplain', 0))
      const denied = await read(['ownunsplit', 'ownplain', 'owncodeonly'].map(manualId))
      expect(['ownunsplit', 'ownplain', 'owncodeonly'].map(label => denied[manualId(label)])).toEqual([[own, 'manual'], needsReview, [own, 'manual']])
      await allow()
      await deny(childId('twoparents', 1, 0))
      expect((await read([manualId('twoparents')]))[manualId('twoparents')]).toEqual(needsReview)
    } finally {
      await allow()
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, ids])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheet, Object.values(cols)])
    }
  })
  it('refuses a queued handoff after the sheet is soft-deleted and keeps its ledger empty', async () => {
    const operationId = randomUUID()
    const deletion = new Client({ connectionString: process.env.DATABASE_URL })
    await deletion.connect()
    try {
      await deletion.query('BEGIN')
      const { rows: [owner] } = await deletion.query('SELECT pg_backend_pid() AS pid')
      await deletion.query('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [sheet])
      const pending = post(path, a, { operationId, recordIds: [records[0]] }).then(r => r)
      await waitForSheetLock(owner.pid)
      await deletion.query('COMMIT')
      const response = await pending
      expect(response.status).toBe(404)
      expect(response.body.error.code).toBe('SHEET_DELETED')
      expect((await q('SELECT 1 FROM stock_prep_row_handoff_events WHERE operation_id=$1', [operationId])).rows).toHaveLength(0)
    } finally {
      await deletion.query('ROLLBACK')
      await deletion.end()
      await q('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheet])
    }
  }, 20000)

  async function waitForSheetLock(pid: number) {
    const end = Date.now() + 8000
    do {
      const result = await q(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))
          AND query LIKE 'SELECT deleted_at FROM meta_sheets WHERE id = $1 FOR UPDATE%'`, [pid])
      if (result.rows.length) return
      await new Promise(resolve => setTimeout(resolve, 25))
    } while (Date.now() < end)
    throw new Error('The handoff did not wait for the sheet liveness lock')
  }

  it.each([['permission', 403], ['type', 422], ['archive', 409]] as const)('rechecks %s during handoff and rolls back its result', async (change, status) => {
    const recordId = sheet + '-field-race-' + change
    await q('INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)', [
      recordId, sheet, JSON.stringify({[fields.active]:true,[fields.material]:'before',[fields.idempotencyKey]:MANUAL_ROW_KEY_V1_PREFIX+recordId}), a,
    ])
    const create = await post(path, a, { operationId:randomUUID(), recordIds:[recordId] })
    expect(create.status).toBe(200)
    const batch = create.body.data
    const permission = new Client({ connectionString:process.env.DATABASE_URL })
    await permission.connect()
    try {
      await permission.query('BEGIN')
      if (change === 'archive') {
        await permission.query('SELECT id FROM integration_stock_prep_project_target WHERE sheet_id=$1 FOR UPDATE', [sheet])
        const result = await mutate(batch.id, recordId, b, row(batch, recordId).version, 'save', {
          recordVersion: 1, data: { [fields.material]: 'after' },
        }).timeout({ deadline: 5000 })
        expect(result.status).toBe(status)
        expect(result.body.error.code).toBe('STOCK_PREP_HANDOFF_CONFLICT')
        expect((await q('SELECT version FROM meta_records WHERE id=$1', [recordId])).rows[0].version).toBe(1)
        expect((await q('SELECT outcomes FROM stock_prep_row_handoff_items WHERE batch_id=$1', [batch.id])).rows[0].outcomes).toEqual({})
        return
      }
      const { rows:[owner] } = await permission.query('SELECT pg_backend_pid() AS pid')
      await permission.query('SELECT id FROM meta_sheets WHERE id=$1 FOR UPDATE', [sheet])
      const pending = mutate(batch.id, recordId, b, row(batch, recordId).version, 'save', { recordVersion:1, data:{[fields.material]:'after'} }).then(r => r)
      await waitForSheetLock(owner.pid)
      if (change === 'permission') {
        await permission.query(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
          VALUES($1,$2,'user',$3,true,true)`, [sheet,fields.material,b])
      } else await permission.query("UPDATE meta_fields SET type='boolean' WHERE id=$1 AND sheet_id=$2", [fields.material,sheet])
      await permission.query('COMMIT')
      expect((await pending).status).toBe(status)
      expect((await q('SELECT data,version FROM meta_records WHERE id=$1', [recordId])).rows[0]).toMatchObject({data:{[fields.material]:'before'},version:1})
      expect((await q('SELECT outcomes FROM stock_prep_row_handoff_items WHERE batch_id=$1', [batch.id])).rows[0]).toMatchObject({outcomes:{}})
    } finally {
      await permission.query('ROLLBACK')
      await permission.end()
      await q("DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_type='user' AND subject_id=$3", [sheet,fields.material,b])
      if (change === 'type') await q("UPDATE meta_fields SET type='string' WHERE id=$1 AND sheet_id=$2", [fields.material,sheet])
      await q('DELETE FROM stock_prep_row_handoff_notices WHERE operation_id IN (SELECT operation_id FROM stock_prep_row_handoff_events WHERE batch_id=$1)', [batch.id])
      await q('DELETE FROM stock_prep_row_handoff_events WHERE batch_id=$1', [batch.id])
      await q('DELETE FROM stock_prep_row_handoff_items WHERE batch_id=$1', [batch.id])
      await q('DELETE FROM stock_prep_row_handoffs WHERE id=$1', [batch.id])
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=$2', [sheet,recordId])
    }
  }, 20000)

  it('pins 3 of 10 rows, records B results or skip, and opens an independent C step', async () => {
    const ids = [records[0], records[2], records[7]]
    const op = { operationId: randomUUID(), recordIds: ids }
    expect((await post(path, b, op)).status).toBe(403)
    const created = await post(path, a, op)
    expect(created.body.error).toBeUndefined()
    const batch = created.body.data
    const target = path + '/' + batch.id
    expect(batch.rows.map((r: any) => r.recordId)).toEqual(ids)
    expect((await post(path, a, op)).body.data.id).toBe(batch.id)
    expect((await post(path, a, { ...op, recordIds: ids.slice(1) })).status).toBe(409)
    expect((await get(target, x)).status).toBe(403)
    expect((await get(target, b).set('x-test-readonly', '1')).status).toBe(403)
    expect((await get(path, b).set('x-test-readonly', '1')).body.data.batches).toHaveLength(1)
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
    await q(
      "INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
      [sheet, ids[1], b],
    )
    const limited = (await get(target, b)).body.data
    expect(limited.rows.map((r: any) => r.recordId)).toEqual([ids[0], ids[2]])
    expect((await mutate(batch.id, ids[1], b, 1, 'skip')).status).toBe(403)
    await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, b])
    const forB = (await get(target, b)).body.data
    expect(row(forB, ids[0]).editableFields.map((f: any) => f.id)).toEqual([fields.material])
    expect(
      (
        await mutate(batch.id, ids[0], b, 1, 'save', {
          data: { [fields.hidden]: 'overwrite' },
          recordVersion: 1,
        })
      ).status,
    ).toBe(403)
    const save = {
      operationId: randomUUID(),
      data: { [fields.material]: '填写内容' },
      recordVersion: 1,
      result: '已核对',
    }
    let r = await mutate(batch.id, ids[0], b, 1, 'save', save)
    expect(r.body.error).toBeUndefined()
    expect(row(r.body.data, ids[0]).recordVersion).toBe(2)
    expect((await mutate(batch.id, ids[0], b, 1, 'save', save)).status).toBe(200)
    expect((await mutate(batch.id, ids[0], a, 1, 'withdraw')).status).toBe(409)
    const ordinary = await request(server.url())
      .patch('/api/multitable/records/' + ids[0])
      .set('x-test-actor', b)
      .send({ sheetId: sheet, data: { [fields.material]: 'erase' } })
    expect(ordinary.body.error?.code).toBe('STOCK_PREP_ROW_PROTECTED')
    expect(
      (
        await request(server.url())
          .delete('/api/multitable/records/' + ids[0])
          .set('x-test-actor', a)
      ).status,
    ).toBe(409)
    r = await mutate(batch.id, ids[1], b, 1, 'save', { result: '第二行' })
    expect(
      (
        await post(target + '/complete', b, {
          operationId: randomUUID(),
          expectedVersion: r.body.data.version,
        })
      ).status,
    ).toBe(409)
    expect(
      (await q('SELECT recipient FROM stock_prep_row_handoff_notices WHERE recipient=$1', [c])).rows,
    ).toHaveLength(0)
    r = await mutate(batch.id, ids[2], b, 1, 'skip')
    expect(r.body.data.canComplete).toBe(true)
    r = await post(target + '/complete', b, {
      operationId: randomUUID(),
      expectedVersion: r.body.data.version,
    })
    expect(r.body.data.stepKey).toBe('planning')
    expect(
      (await q('SELECT recipient FROM stock_prep_row_handoff_notices WHERE recipient=$1', [c])).rows,
    ).toHaveLength(1)
    const corrected = await mutate(batch.id, ids[0], b, row(r.body.data, ids[0]).version, 'correct', {
      reason: '复核处理结果',
      targetStepKey: 'process',
      result: '已更正',
      recordVersion: 2,
      data: { [fields.material]: '更正值' },
    })
    expect(corrected.body.error).toBeUndefined()
    expect(row(corrected.body.data, ids[0]).steps.map((s: any) => s.status)).toEqual(['saved', 'pending'])
    expect(row(corrected.body.data, ids[0]).steps[0].result).toBe('已更正')
    expect(row(corrected.body.data, ids[0]).audit.at(-1).changes).toEqual([
      { fieldId: fields.material, name: 'material', before: '填写内容', after: '更正值' },
    ])
    await q('UPDATE meta_fields SET property=\'{"hidden":true}\' WHERE id=$1', [fields.material])
    expect(row((await get(target, b)).body.data, ids[0]).audit.flatMap((e: any) => e.changes)).toEqual([])
    await q("UPDATE meta_fields SET property='{}' WHERE id=$1", [fields.material])
    const forC = (await get(target, c)).body.data
    expect(row(forC, ids[0]).correctableSteps).toEqual([])
    expect(row(forC, ids[0]).audit.flatMap((e: any) => e.changes)).toEqual([])
    expect(
      (
        await mutate(batch.id, ids[0], c, row(forC, ids[0]).version, 'correct', {
          recordVersion: row(forC, ids[0]).recordVersion,
          reason: '未办理',
          result: '越步',
        })
      ).status,
    ).toBe(403)
    expect(row(forC, ids[2]).steps.map((s: any) => s.status)).toEqual(['skipped', 'pending'])
    expect(row(forC, ids[2]).editableFields[0].value).toBe('original')
    const voided = await mutate(batch.id, ids[0], a, row(forC, ids[0]).version, 'void', {
      reason: '人工行已失效',
    })
    expect(row(voided.body.data, ids[0]).audit.map((e: any) => e.reason)).toContain('人工行已失效')
    expect(row(voided.body.data, ids[0]).steps[0].result).toBe('已更正')
    expect(row(voided.body.data, ids[0]).audit.map((e: any) => e.result)).toContain('已核对')
    expect(
      (await q('SELECT data->>$2 AS value FROM meta_records WHERE id=$1', [ids[0], fields.material])).rows[0],
    ).toEqual({ value: '更正值' })
    for (const rid of ids.slice(1)) r = await mutate(batch.id, rid, c, row(forC, rid).version, 'skip')
    expect(
      (
        await post(target + '/complete', c, {
          operationId: randomUUID(),
          expectedVersion: r.body.data.version,
        })
      ).body.data.status,
    ).toBe('completed')
  })
  it('saves and corrects a single choice on a material handed from A to B', async () => {
    const recordId = sheet + '-choice'
    await q('INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)', [
      recordId, sheet, JSON.stringify({ [fields.active]: true, [fields.idempotencyKey]: MANUAL_ROW_KEY_V1_PREFIX + recordId }), a,
    ])
    const patch = RecordWriteService.prototype.patchRecords
    const fieldLocks: string[] = []
    const probe = vi.spyOn(RecordWriteService.prototype, 'patchRecords').mockImplementation(function (this: RecordWriteService, input) {
      return patch.call(this, {
        ...input,
        async preWriteGuard(tx) {
          await input.preWriteGuard!(tx)
          // A separate connection tries the field update lock after validation, before commit.
          await expect(q('SELECT id FROM meta_fields WHERE id=$1 FOR NO KEY UPDATE NOWAIT', [fields.material]))
            .rejects.toMatchObject({ code: '55P03' })
          fieldLocks.push(fields.material)
        },
      })
    })
    try {
      await q("UPDATE meta_fields SET type='select',property=$2::jsonb WHERE id=$1", [
        fields.material, JSON.stringify({ options: [{ value: 'ready' }, { value: 'waiting' }] }),
      ])
      await q(`INSERT INTO spreadsheet_permissions(sheet_id,user_id,subject_type,subject_id,perm_code)
        VALUES($1,$2,'user',$2,'spreadsheet:write-own')`, [sheet, b])
      await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
        VALUES($1,$2,'user',$3,'write')`, [sheet, recordId, b])
      const batch = (await post(path, a, { operationId: randomUUID(), recordIds: [recordId] }).expect(200)).body.data
      const saved = await mutate(batch.id, recordId, b, 1, 'save', { data: { [fields.material]: 'ready' } }).expect(200)
      expect(row(saved.body.data, recordId)).toMatchObject({ recordVersion: 2, version: 2 })
      const corrected = await mutate(batch.id, recordId, b, 2, 'correct', {
        targetStepKey: 'process', reason: '复核', recordVersion: 2, data: { [fields.material]: 'waiting' },
      }).expect(200)
      expect(row(corrected.body.data, recordId).audit.at(-1).changes).toMatchObject([
        { fieldId: fields.material, before: 'ready', after: 'waiting' },
      ])
      expect((await q('SELECT version,data->>$2 AS value FROM meta_records WHERE id=$1', [recordId, fields.material])).rows)
        .toEqual([{ version: 3, value: 'waiting' }])
      expect(fieldLocks).toEqual([fields.material, fields.material])
    } finally {
      probe.mockRestore()
      await q("UPDATE meta_fields SET type='string',property='{}' WHERE id=$1", [fields.material])
      await q('DELETE FROM spreadsheet_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, b])
      await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2', [sheet, recordId])
    }
  })
  it('serializes save against withdrawal, preserves the winner and allows a fresh handoff after a withdrawal', async () => {
    const [first, second] = [records[1], records[3]]
    const h = (await post(path, a, { operationId: randomUUID(), recordIds: [first, second] })).body.data
    const [saved, withdrawn] = await Promise.all([
      mutate(h.id, first, b, 1, 'save', { result: '保留' }),
      mutate(h.id, first, a, 1, 'withdraw'),
    ])
    expect([saved.status, withdrawn.status].sort()).toEqual([200, 409])
    const item = row((await get(path + '/' + h.id, b)).body.data, first)
    expect(item.status === 'withdrawn' ? item.canHandle === false : item.steps[0].result === '保留').toBe(
      true,
    )
    expect((await mutate(h.id, second, a, 1, 'withdraw')).body.data.rows[1].status).toBe('withdrawn')
    expect((await mutate(h.id, second, b, 1, 'skip')).status).toBe(409)
    expect((await post(path, a, { operationId: randomUUID(), recordIds: [second] })).status).toBe(200)
    // A borrowed native write transaction attempting to update a family rolls back the earlier unrelated row.
    await expect(
      poolManager.get().transaction(async ({ query }) => {
        for (const id of [records[4], second])
          await query(
            'UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],\'"changed"\') WHERE id=$1',
            [id, fields.material],
          )
      }),
    ).rejects.toMatchObject({ code: 'SPH01' })
    expect(
      (await q('SELECT data->>$2 AS value FROM meta_records WHERE id=$1', [records[4], fields.material]))
        .rows[0],
    ).toEqual({ value: 'original' })
  })
  it.each(['save', 'skip', 'legacy'])('rechecks quantities at completion after %s and accepts the corrected result', async scenario => {
    const action = scenario === 'skip' ? 'skip' : 'save'
    const recordId = sheet + '-quantity-' + scenario
    await q('INSERT INTO meta_records(id,sheet_id,data,version) VALUES($1,$2,$3::jsonb,1)', [
      recordId, sheet, JSON.stringify({ [fields.active]: true, [fields.idempotencyKey]: 'plm-' + recordId, [fields.plm]: '4' }),
    ])
    const batch = (await post(path, a, { operationId: randomUUID(), recordIds: [recordId] }).expect(200)).body.data
    const saved = (await mutate(batch.id, recordId, b, 1, action, action === 'save' ? { result: '核对 4 件' } : {}).expect(200)).body.data
    const finish = (expectedVersion: number) => post(path + '/' + batch.id + '/complete', b, { operationId: randomUUID(), expectedVersion })
    if (scenario === 'legacy') {
      await q("UPDATE stock_prep_row_handoff_items SET outcomes=outcomes #- '{process,recordVersion}' WHERE batch_id=$1", [batch.id])
    } else {
      await q('UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],$3::jsonb),version=version+1 WHERE id=$1',
        [recordId, fields.plm, JSON.stringify('6')])
    }
    expect((await finish(saved.version).expect(409)).body.error.code).toBe('STOCK_PREP_HANDOFF_MATERIAL_CHANGED')
    const latest = (await get(path + '/' + batch.id, b)).body.data
    expect(latest.stepKey).toBe('process')
    const corrected = await mutate(batch.id, recordId, b, row(latest, recordId).version, 'correct', {
      recordVersion: row(latest, recordId).recordVersion, result: scenario === 'legacy' ? '核对 4 件' : '核对 6 件', reason: '重新核对',
    }).expect(200)
    expect((await finish(corrected.body.data.version).expect(200)).body.data.stepKey).toBe('planning')
  })

  it('keeps stable PLM row identity after refresh, and protects an approval-submitted manual row before handoff', async () => {
    const plm = records[8],
      untouched = records[9]
    const h = (await post(path, a, { operationId: randomUUID(), recordIds: [plm] })).body.data
    const opened = row(h, plm)
    const legacy = await post(path + '/' + h.id + '/rows/' + plm, b, {
      operationId: randomUUID(), action: 'save', expectedVersion: opened.version, result: '已核对',
    }).expect(400)
    expect(legacy.body.error.message).toContain('刷新')
    await q('UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],$3::jsonb),version=version+1 WHERE id=$1',
      [plm, fields.plm, JSON.stringify('updated')])
    const stale = await mutate(h.id, plm, b, opened.version, 'save', {
      recordVersion: opened.recordVersion, result: '已核对',
    }).expect(409)
    expect(stale.body.error.code).toBe('STOCK_PREP_HANDOFF_MATERIAL_CHANGED')
    expect((await q('SELECT outcomes FROM stock_prep_row_handoff_items WHERE batch_id=$1', [h.id])).rows[0].outcomes).toEqual({})
    await q("UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],'false') WHERE id=$1", [
      plm,
      fields.active,
    ])
    const open = (await get(path + '/' + h.id, b)).body.data
    expect(open.rows).toHaveLength(1)
    expect(row(open, plm)).toMatchObject({ recordId: plm, missing: true, canHandle: false })
    expect((await mutate(h.id, plm, b, 1, 'skip', { recordVersion: row(open, plm).recordVersion })).status).toBe(409)
    await q(
      `INSERT INTO multitable_record_approval_submissions (id,sheet_id,record_id,template_id,status,submitted_by,record_version_at_submit)
      VALUES($1,$2,$3,'template','pending',$4,1)`,
      [randomUUID(), sheet, records[5], a],
    )
    await expect(q('DELETE FROM meta_records WHERE id=$1', [records[5]])).rejects.toMatchObject({
      code: 'SPH01',
    })
    expect((await post(path, a, { operationId: randomUUID(), recordIds: [records[5]] })).status).toBe(409)
    expect((await q('DELETE FROM meta_records WHERE id=$1 RETURNING id', [untouched])).rows).toHaveLength(1)
  })
  it('delivers only to registered next handlers after commit, with the official view and no duplicate sends', async () => {
    vi.stubEnv('PUBLIC_APP_URL', 'https://handoff.example.invalid')
    const calls: { actor: string; text: string }[] = []
    const transport = vi
      .spyOn(DingTalkTaskDeliveryChannel.prototype, 'prepare')
      .mockImplementation(async (target) => {
        const visible = await q('SELECT 1 FROM stock_prep_row_handoff_events WHERE operation_id=$1', [
          target.deliveryId,
        ])
        expect(visible.rows).toHaveLength(1)
        expect(target.orgId).toBe(tenant)
        return {
          ok: true,
          send: async (message) => {
            calls.push({ actor: target.recipientUserId, text: message.content })
            return { ok: true }
          },
        }
      })
    try {
      const payload = { operationId: randomUUID(), recordIds: [records[6]] }
      const result = (await post(path, a, payload)).body.data
      expect(result.notification).toEqual({ status: 'sent', stepKey: 'process' })
      expect(calls).toEqual([
        {
          actor: b,
          text: `[打开本次物料](https://handoff.example.invalid/multitable/${sheet}/${getObjectViewId(project, object, 'default')}?stockPrepHandoff=${result.id})`,
        },
      ])
      expect((await post(path, a, payload)).status).toBe(200)
      expect(calls).toHaveLength(1)
      expect((await mutate(result.id, records[6], b, 1, 'skip')).status).toBe(200)
      const handled = (await get(path + '/' + result.id, b)).body.data
      transport.mockResolvedValue({
        ok: false,
        result: { ok: false, retryable: false, error: 'recipient_ambiguous' },
      })
      const advanced = (
        await post(path + '/' + result.id + '/complete', b, {
          operationId: randomUUID(),
          expectedVersion: handled.version,
        })
      ).body.data
      expect(advanced.notification).toEqual({ status: 'failed', stepKey: 'planning' })
      expect(advanced.stepKey).toBe('planning')
    } finally {
      transport.mockRestore()
      vi.stubEnv('PUBLIC_APP_URL', '')
    }
  })
  it('keeps mixed notice outcomes separate from a saved role result on replay', async () => {
    const previousConfig = readFileSync(conf, 'utf8')
    const recordId = sheet + '-mixed-notices'
    const payload = { operationId: randomUUID(), recordIds: [recordId] }
    const send = vi.fn(async () => ({ ok: true as const }))
    const transport = vi.spyOn(DingTalkTaskDeliveryChannel.prototype, 'prepare').mockImplementation(async target => {
      if (target.recipientUserId === c) {
        return { ok: false, result: { ok: false, retryable: false, skip: true, error: 'dingtalk_recipient_not_bound' } }
      }
      return { ok: true, send }
    })
    try {
      vi.stubEnv('PUBLIC_APP_URL', 'https://handoff.example.invalid')
      writeFileSync(conf, JSON.stringify({ tenantId: tenant, steps: [
        { key: 'prep_entry', handlerUserIds: [a] },
        { key: 'process', handlerUserIds: [b, c], editableFieldKeys: ['material'] },
      ] }))
      await q(
        'INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)',
        [recordId, sheet, JSON.stringify({ [fields.material]: 'original', [fields.active]: true,
          [fields.idempotencyKey]: MANUAL_ROW_KEY_V1_PREFIX + recordId }), a],
      )
      const notification = { status: 'not_configured', stepKey: 'process' }
      const created = (await post(path, a, payload).expect(200)).body.data
      expect(created).toMatchObject({ notification, rows: [{ recordId, recordVersion: 1,
        steps: [{ stepKey: 'process', status: 'pending', result: null }] }] })
      const notices = async () => (await q(
        'SELECT recipient,status FROM stock_prep_row_handoff_notices WHERE operation_id=$1 ORDER BY recipient',
        [payload.operationId],
      )).rows
      const outcomes = [{ recipient: b, status: 'sent' }, { recipient: c, status: 'not_configured' }]
      expect(await notices()).toEqual(outcomes)

      // C is still an assigned handler. The notification outcome grants or removes no editing right.
      const detail = path + '/' + created.id
      const forC = (await get(detail, c).expect(200)).body.data
      expect(forC).toMatchObject({ notification, rows: [{ recordId, canHandle: true }] })
      const save = { operationId: randomUUID(), result: '已核对', data: { [fields.material]: '已填写' }, recordVersion: 1 }
      await mutate(created.id, recordId, c, 1, 'save', save).expect(200)
      await mutate(created.id, recordId, c, 1, 'save', save).expect(200)
      const replay = (await post(path, a, payload).expect(200)).body.data
      const saved = { id: created.id, notification, rows: [{ recordId, recordVersion: 2,
        steps: [{ stepKey: 'process', status: 'saved', result: save.result }] }] }
      expect(replay).toMatchObject(saved)
      expect((await get(detail, b).expect(200)).body.data).toMatchObject(saved)
      expect((await q('SELECT version,data->>$2 AS value FROM meta_records WHERE id=$1', [recordId, fields.material])).rows)
        .toEqual([{ version: 2, value: '已填写' }])
      expect(await notices()).toEqual(outcomes)
      expect(transport).toHaveBeenCalledTimes(2)
      for (const recipientUserId of [b, c]) {
        expect(transport).toHaveBeenCalledWith({ deliveryId: payload.operationId, orgId: tenant, recipientUserId })
      }
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      transport.mockRestore()
      vi.stubEnv('PUBLIC_APP_URL', '')
      writeFileSync(conf, previousConfig)
    }
  })
  it('recovers a committed notice awaiting delivery and preserves an uncertain transport attempt', async () => {
    const operationId = randomUUID()
    const result = (await post(path, a, { operationId, recordIds: [records[4]] })).body.data
    expect(result.rows.map((record: any) => record.recordId)).toEqual([records[4]])
    await q(
      "UPDATE stock_prep_row_handoff_notices SET changed_at=now()-interval '30 seconds',status='pending' WHERE operation_id=$1",
      [operationId],
    )
    await recoverHandoffNotices(q)
    expect(
      (await q('SELECT status FROM stock_prep_row_handoff_notices WHERE operation_id=$1', [operationId]))
        .rows[0],
    ).toEqual({ status: 'not_configured' })
    await q(
      "UPDATE stock_prep_row_handoff_notices SET changed_at=now()-interval '3 minutes',status='sending' WHERE operation_id=$1",
      [operationId],
    )
    const send = vi.fn()
    await recoverHandoffNotices(q, send)
    expect(send).not.toHaveBeenCalled()
    expect(
      (await q('SELECT status FROM stock_prep_row_handoff_notices WHERE operation_id=$1', [operationId]))
        .rows[0],
    ).toEqual({ status: 'failed' })
  })

  it('gates handoff on a native decision, protects the material list, and recovers blocked entry and CC', async () => {
    const product = new ApprovalProductService()
    const makeTemplate = async (suffix: string, type: 'approval' | 'cc', automatic = false) => {
      const template = await product.createTemplate({
        key: `handoff-flow-${seed}-${suffix}`,
        name: `合成交接-${suffix}`,
        visibilityScope: { type: 'all', ids: [] },
        formSchema: { fields: [{ id: 'summary', label: '物料件数', type: 'text' }] },
        approvalGraph: {
          nodes: [
            { key: 'start', type: 'start', name: '开始', config: {} },
            { key: 'work', type, name: '办理', config: type === 'approval'
              ? { assigneeSources: [{ kind: 'static_user', userIds: [automatic ? a : x] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }
              : { targetType: 'user', targetIds: [x] } },
            { key: 'end', type: 'end', name: '结束', config: {} },
          ],
          edges: [{ key: 'begin', source: 'start', target: 'work' }, { key: 'finish', source: 'work', target: 'end' }],
        },
      })
      flowTemplateIds.push(template.id)
      await product.publishTemplate(template.id, { policy: {
        allowRevoke: true,
        ...(automatic ? { autoApproval: { mergeWithRequester: true, actorMode: 'original_approver' } } : {}),
      } })
      return template.id
    }
    const entryTemplate = await makeTemplate('entry', 'approval')
    const ccTemplate = await makeTemplate('cc', 'cc')
    const config = {
      tenantId: tenant,
      steps: [
        { key: 'prep_entry', handlerUserIds: [a] },
        { key: 'process', handlerUserIds: [b], editableFieldKeys: ['material'] },
      ],
      entryFlow: { templateId: entryTemplate, releaseOn: 'human_approved', nodeKey: 'work', formDataMapping: { summary: 'batch.summary' } },
      completionCc: { templateId: ccTemplate },
    }
    const previousConfig = await import('node:fs/promises').then(fs => fs.readFile(conf, 'utf8'))
    try {
      writeFileSync(conf, JSON.stringify(config))
      const selected = [1, 3, 8].map((n) => `${sheet}-flow-${n}`)
      for (const id of selected) await q(
        'INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)',
        [id, sheet, JSON.stringify({ [fields.material]: id, [fields.active]: true, [fields.idempotencyKey]: MANUAL_ROW_KEY_V1_PREFIX + id }), a],
      )
      const createOperation = { operationId: randomUUID(), recordIds: selected }
      const created = await post(path, a, createOperation).expect(200)
      let batch = created.body.data
      expect(batch.rows.map((item: { recordId: string }) => item.recordId)).toEqual(selected)
      expect(batch.flows.entry).toMatchObject({ status: 'pending', templateId: entryTemplate })
      expect(batch.rows.every((item: { canHandle: boolean }) => !item.canHandle)).toBe(true)
      expect((await post(path, a, createOperation).expect(200)).body.data.id).toBe(batch.id)
      expect((await mutate(batch.id, selected[0], b, 1, 'skip')).status).toBe(409)
      expect((await q(`SELECT n.recipient FROM stock_prep_row_handoff_notices n
        JOIN stock_prep_row_handoff_events e ON e.operation_id=n.operation_id WHERE e.batch_id=$1`, [batch.id])).rows).toEqual([])

      const instanceId = batch.flows.entry.instanceId
      const contextPath = '/api/multitable/stock-prep-flow-context/' + instanceId
      const approval = new ApprovalBridgeService()
      expect((await approval.getApproval(instanceId, x))?.formSnapshot).toEqual({ summary: '3 项物料' })
      const context = await get(contextPath, x).set('x-test-readonly', '1').set('x-test-sheet-only', '1').expect(200)
      expect(context.body.data.rows.map((item: { recordId: string }) => item.recordId)).toEqual(selected)
      expect(context.body.data).not.toHaveProperty('canHandle')
      expect(context.body.data.fields.map((field: { id: string }) => field.id)).not.toContain(fields.hidden)
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, selected[1], x])
      await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only) VALUES($1,$2,'user',$3,false,false)", [sheet, fields.material, x])
      try {
        const masked = (await get(contextPath, x).set('x-test-readonly', '1').set('x-test-sheet-only', '1').expect(200)).body.data
        expect(masked.rows.map((item: { recordId: string }) => item.recordId)).toEqual([selected[0], selected[2]])
        expect(masked.fields.map((field: { id: string }) => field.id)).not.toContain(fields.material)
        expect(masked.rows.every((item: { values: Record<string, unknown> }) => !(fields.material in item.values))).toBe(true)
        // A historical approval stored the identifier list before the repair. Its frozen inputs
        // remain available to execution but the list, detail and action echoes cannot render them.
        await q(`UPDATE approval_instances SET form_snapshot=$2::jsonb,
          metadata=metadata-'stockPreparationMaterialIdsExcluded' WHERE id=$1`, [instanceId, JSON.stringify({ summary: selected.join('\n') })])
        expect((await approval.getApproval(instanceId, x))?.formSnapshot).toEqual({})
        expect((await product.getApproval(instanceId, x))?.formSnapshot).toEqual({})
        const inbox = await approval.listApprovals({ actorId: x, tab: 'todo' })
        expect(inbox.data.find((item) => item.id === instanceId)?.formSnapshot).toEqual({})
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, x])
        await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, x])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      await get(contextPath, b).expect(404)
      await get('/api/multitable/stock-prep-flow-context/not-an-instance', x).expect(404)
      await product.dispatchAction(instanceId, { action: 'approve', comment: '已核对原始三行' }, { userId: x, roles: [] })
      await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), batch.flows.entry.id)
      batch = (await get(path + '/' + batch.id, b).expect(200)).body.data
      expect(batch.flows.entry.status).toBe('released')
      expect(batch.rows.every((item: { canHandle: boolean }) => item.canHandle)).toBe(true)
      expect(batch.rows.map((item: { recordId: string }) => item.recordId)).toEqual(selected)
      await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), batch.flows.entry.id)
      expect((await q(`SELECT n.recipient FROM stock_prep_row_handoff_notices n
        JOIN stock_prep_row_handoff_events e ON e.operation_id=n.operation_id WHERE e.batch_id=$1`, [batch.id])).rows).toEqual([{ recipient: b }])

      for (const id of selected) {
        const current = row(batch, id)
        batch = (await mutate(batch.id, id, b, current.version, 'skip').expect(200)).body.data
      }
      // A deploy-time edit cannot retarget an existing batch's completion notification.
      writeFileSync(conf, JSON.stringify({ ...config, completionCc: { templateId: entryTemplate } }))
      batch = (await post(path + '/' + batch.id + '/complete', b, {
        operationId: randomUUID(), expectedVersion: batch.version,
      }).expect(200)).body.data
      expect(batch.status).toBe('completed')
      expect(batch.flows.completionCc).toMatchObject({ status: 'completed', templateId: ccTemplate })
      expect((await q("SELECT COUNT(*)::int AS count FROM approval_records WHERE instance_id=$1 AND action='cc'", [batch.flows.completionCc.instanceId])).rows).toEqual([{ count: 1 }])
      await q('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [sheet])
      try {
        const unavailable = await get(contextPath, x)
        expect([403, 404, 410]).toContain(unavailable.status)
        expect(unavailable.body.data).toBeUndefined()
        expect(JSON.stringify(unavailable.body)).not.toContain(selected[0])
      } finally {
        await q('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheet])
      }

      writeFileSync(conf, JSON.stringify(config))
      const returnedId = `${sheet}-returned`
      await q('INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)',
        [returnedId, sheet, JSON.stringify({ [fields.material]: returnedId, [fields.active]: true, [fields.idempotencyKey]: MANUAL_ROW_KEY_V1_PREFIX + returnedId }), a])
      let returned = (await post(path, a, { operationId: randomUUID(), recordIds: [returnedId] }).expect(200)).body.data
      await product.dispatchAction(returned.flows.entry.instanceId, { action: 'reject', comment: '退回核对' }, { userId: x, roles: [] })
      await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), returned.flows.entry.id)
      returned = (await get(path + '/' + returned.id, a).expect(200)).body.data
      expect(returned.flows.entry.status).toBe('returned')
      expect(row(returned, returnedId).canWithdraw).toBe(true)
      returned = (await mutate(returned.id, returnedId, a, row(returned, returnedId).version, 'withdraw').expect(200)).body.data
      expect(returned.canRetryEntryFlow).toBe(false)
      expect((await post(path + '/' + returned.id + '/retry-flow', a, {
        operationId: randomUUID(), expectedVersion: returned.version, phase: 'entry', expectedFlowId: returned.flows.entry.id,
      })).status).toBe(409)

      const automaticTemplate = await makeTemplate('automatic', 'approval', true)
      writeFileSync(conf, JSON.stringify({ ...config, entryFlow: { ...config.entryFlow, templateId: automaticTemplate },
        completionCc: { templateId: randomUUID() } }))
      const blockedIds = ['z', 'y', 'x'].map((suffix) => `${sheet}-blocked-${suffix}`)
      for (const id of blockedIds) await q('INSERT INTO meta_records(id,sheet_id,data,created_by,version) VALUES($1,$2,$3::jsonb,$4,1)',
        [id, sheet, JSON.stringify({ [fields.material]: id, [fields.active]: true, [fields.idempotencyKey]: MANUAL_ROW_KEY_V1_PREFIX + id }), a])
      const createBlocked = async (ids: string[]) => {
        const result = (await post(path, a, { operationId: randomUUID(), recordIds: ids }).expect(200)).body.data
        await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), result.flows.entry.id)
        const blocked = (await get(path + '/' + result.id, a).expect(200)).body.data
        expect(blocked.flows.entry).toMatchObject({ status: 'blocked', errorCode: 'HANDOFF_FLOW_NO_NODE_EVIDENCE' })
        return blocked
      }
      const toWithdraw = await createBlocked(blockedIds.slice(0, 1))
      expect(toWithdraw.rows[0].canWithdraw).toBe(true)
      await mutate(toWithdraw.id, blockedIds[0], a, toWithdraw.rows[0].version, 'withdraw').expect(200)

      const blocked = await createBlocked(blockedIds)
      writeFileSync(conf, JSON.stringify(config))
      const retry = (current: typeof blocked, phase: 'entry' | 'completion_cc', actor: string) => post(path + '/' + current.id + '/retry-flow', actor, {
        operationId: randomUUID(), expectedVersion: current.version, phase, expectedFlowId: (phase === 'entry' ? current.flows.entry : current.flows.completionCc).id,
      })
      let corrected = (await retry(blocked, 'entry', a).expect(200)).body.data
      expect(corrected.flows.entry).toMatchObject({ templateId: entryTemplate, status: 'pending', attemptNo: 2 })
      expect(corrected.rows.map((item: { recordId: string }) => item.recordId)).toEqual(blockedIds)
      await product.dispatchAction(corrected.flows.entry.instanceId, { action: 'approve' }, { userId: x, roles: [] })
      await reconcileHandoffFlows(createStockPreparationHandoffFlowDependencies(), corrected.flows.entry.id)
      corrected = (await get(path + '/' + corrected.id, b).expect(200)).body.data
      for (const id of blockedIds) corrected = (await mutate(corrected.id, id, b, row(corrected, id).version, 'skip').expect(200)).body.data
      corrected = (await post(path + '/' + corrected.id + '/complete', b, {
        operationId: randomUUID(), expectedVersion: corrected.version,
      }).expect(200)).body.data
      expect(corrected.flows.completionCc).toMatchObject({ status: 'blocked', errorCode: 'HANDOFF_FLOW_TEMPLATE_UNAVAILABLE' })
      const recovered = (await retry(corrected, 'completion_cc', b).expect(200)).body.data
      expect(recovered.flows.completionCc).toMatchObject({ status: 'completed', templateId: ccTemplate, attemptNo: 2 })
      await retry(corrected, 'completion_cc', b).expect(409)
      expect((await q(`SELECT count(*)::int AS count FROM approval_records r
        JOIN stock_prep_row_handoff_flows f ON f.instance_id=r.instance_id
        WHERE f.batch_id=$1 AND f.phase='completion_cc' AND r.action='cc'`, [corrected.id])).rows).toEqual([{ count: 1 }])
    } finally {
      writeFileSync(conf, previousConfig)
    }
  })
})
