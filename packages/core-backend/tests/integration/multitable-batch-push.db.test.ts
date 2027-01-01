import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Client } from 'pg'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { db } from '../../src/db/db'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalBridgeService } from '../../src/services/ApprovalBridgeService'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { approvalPendingSource } from '../../src/services/approval-pending-source'
import { RecordWriteService } from '../../src/multitable/record-write-service'
import { down as downResults } from '../../src/db/migrations/zzzz20261213080000_multitable_batch_results'
import { down as downWorkflow } from '../../src/db/migrations/zzzz20261213090000_multitable_batch_workflow_config'
import { down as downHandlerResults } from '../../src/db/migrations/zzzz20261213100000_multitable_batch_handler_results'
import { BATCH_OWNER_FIELD } from '../../src/multitable/batch-workflow'
import { pendingBatchOverlaps } from '../../src/multitable/batch-push'
import { down as rollbackBatchPush } from '../../src/db/migrations/zzzz20261213070000_multitable_batch_push'
import type { Kysely } from 'kysely'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip
suite('generic batch push with real approvals and PostgreSQL', () => {
  const suffix = randomUUID().slice(0, 10)
  const sheet = 'batch-sheet-' + suffix
  const sender = 'batch-sender-' + suffix; const handler = 'batch-handler-' + suffix; const stranger = 'batch-other-' + suffix
  const records = [1, 2, 3, 4].map(i => `batch-${suffix}-${i}`)
  const projectField = 'project-' + suffix; const titleField = 'title-' + suffix
  const resultField = 'result-' + suffix; const countField = 'count-' + suffix; const flagField = 'flag-' + suffix
  let templateId = ''
  let ownerTemplateId = ''
  let approvalTemplateId = ''
  const ownerField = 'owner-' + suffix
  const product = new ApprovalProductService()
  const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
  const api = express()
  api.use(express.json())
  api.use((req, _res, next) => { req.user = { id: String(req.headers['x-test-user'] ?? sender), role: 'user' } as express.Request['user']; next() })
  api.use('/api/multitable', createMultitableBatchPushRoutes())
  api.use('/api/multitable', univerMetaRouter())
  // One explicit loopback listener avoids ephemeral all-interface listeners for every request.
  const app = createServer(api)
  const root = '/api/multitable'
  const body = () => ({ templateId, formData: { request_details: 'Synthetic batch' } })
  async function preview(groupFieldIds: string[] = [], ids = records) {
    const result = await request(app).post(`${root}/sheets/${sheet}/batch-pushes/preview`).send({ operationId: randomUUID(), recordIds: ids, groupFieldIds })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    return result.body.data
  }
  async function withDefinition(payload: unknown) {
    const value = payload as { templateId?: string; definitionId?: string }
    if (!value.templateId || value.definitionId) return payload
    const current = await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${value.templateId}`)
    return { ...value, definitionId: current.body.data?.definitionId }
  }
  const send = async (planId: string, groupId: string, payload: unknown = body()) => request(app).post(`${root}/batch-pushes/${planId}/groups/${groupId}/send`).send(await withDefinition(payload))

  beforeAll(async () => {
    await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve))
    vi.stubEnv('RBAC_BYPASS', 'false'); vi.stubEnv('RBAC_TOKEN_TRUST', 'false'); vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
    for (const userId of [sender, handler, stranger]) {
      await q("INSERT INTO users(id,email,name,password_hash,role,is_active) VALUES($1,$2,$1,'test','user',true)", [userId, userId + '@example.invalid'])
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [userId, 'batch-org-' + suffix])
      for (const permission of ['multitable:read', 'multitable:write', 'multitable:submit-approval', 'approvals:read', 'approvals:write', 'approvals:act']) await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [userId, permission])
    }
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [sheet])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$1,$1)', [sheet])
    for (const [index, id] of [titleField, projectField].entries()) await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$1,\'string\',$3)', [id, sheet, index])
    for (const [id, type] of [[resultField, 'longText'], [countField, 'number'], [flagField, 'boolean']]) await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$1,$3,10)', [id, sheet, type])
    await q("INSERT INTO permissions(code,name) VALUES('workflow:write','Workflow write') ON CONFLICT DO NOTHING")
    await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,\'workflow:write\')', [sender])
    for (const [index, record] of records.entries()) await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3::jsonb,$4)', [record, sheet, JSON.stringify({ [titleField]: 'Item ' + index, [projectField]: index < 2 ? 'A' : 'B' }), sender])
    const template = await product.createTemplate({ key: 'batch-test-' + suffix, name: 'Batch test', visibilityScope: { type: 'all', ids: [] }, formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }] }, approvalGraph: {
      nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, { key: 'handle', type: 'handler', name: 'Handle batch', config: { assigneeSources: [{ kind: 'static_user', userIds: [handler] }], handlerMode: 'all' } }, { key: 'end', type: 'end', name: 'End', config: {} }],
      edges: [{ key: 'begin', source: 'start', target: 'handle' }, { key: 'finish', source: 'handle', target: 'end' }],
    } })
    templateId = template.id
    await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$1,\'person\',20)', [ownerField, sheet])
    const owners = await product.createTemplate({ key: 'batch-owners-' + suffix, name: 'Batch owner workflow', visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }, { id: BATCH_OWNER_FIELD, type: 'user', label: 'Owners', required: true, props: { selection: 'multi', maxSelections: 50 } }] },
      approvalGraph: { nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, { key: 'handle', type: 'handler', name: 'Handle own batch',
        config: { assigneeSources: [{ kind: 'form_field_user', fieldId: BATCH_OWNER_FIELD }], handlerMode: 'all', fieldPermissions: [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' }] } }, { key: 'end', type: 'end', name: 'End', config: {} }],
      edges: [{ key: 'begin', source: 'start', target: 'handle' }, { key: 'finish', source: 'handle', target: 'end' }] } })
    ownerTemplateId = owners.id
    await product.publishTemplate(ownerTemplateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
  }, 30000)
  afterAll(async () => {
    try {
      await q('DELETE FROM multitable_batch_results WHERE group_id IN (SELECT g.id FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id WHERE p.sheet_id=$1)', [sheet])
      await q('DELETE FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheet])
      await q('DELETE FROM multitable_batch_push_groups WHERE push_id IN (SELECT id FROM multitable_batch_pushes WHERE sheet_id=$1)', [sheet])
      await q('DELETE FROM multitable_batch_pushes WHERE sheet_id=$1', [sheet])
      for (const id of [templateId, ownerTemplateId, approvalTemplateId].filter(Boolean)) {
        for (const table of ['approval_records', 'approval_assignments']) await q(`DELETE FROM ${table} WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)`, [id])
        await q('DELETE FROM approval_instances WHERE template_id=$1', [id])
        await q('DELETE FROM approval_templates WHERE id=$1', [id])
      }
      await q('DELETE FROM meta_sheets WHERE id=$1', [sheet]); await q('DELETE FROM meta_bases WHERE id=$1', [sheet])
      for (const table of ['meta_record_subscription_notifications', 'user_permissions', 'user_orgs']) await q(`DELETE FROM ${table} WHERE user_id=ANY($1::text[])`, [[sender, handler, stranger]])
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [[sender, handler, stranger]])
    // Kysely uses this same underlying pool; close its owner once.
    } finally {
      await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()))
      vi.unstubAllEnvs(); await poolManager.close()
    }
  })

  it('creates one instance for all selected rows; concurrent retry and lost response cannot duplicate it', async () => {
    const plan = await preview()
    expect(plan.groups).toHaveLength(1)
    expect(plan.groups[0].records.map((row: { id: string }) => row.id)).toEqual(records)
    const responses = await Promise.all([send(plan.id, plan.groups[0].id), send(plan.id, plan.groups[0].id)])
    for (const response of responses) expect(response.status, JSON.stringify(response.body)).toBe(200)
    const instance = responses[0].body.data.groups[0].instanceId
    expect(responses[1].body.data.groups[0].instanceId).toBe(instance)
    const retry = await send(plan.id, plan.groups[0].id, {})
    expect(retry.body.data.groups[0].instanceId).toBe(instance)
    expect((await send(plan.id, plan.groups[0].id, [])).status).toBe(400)
    const count = await q("SELECT count(*)::int AS total FROM approval_instances WHERE metadata->>'multitableBatchGroupId'=$1", [plan.groups[0].id])
    expect(count.rows[0].total).toBe(1)
    const context = await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
    expect(context.status, JSON.stringify(context.body)).toBe(200)
    expect(context.body.data.rows.map((row: { id: string }) => row.id)).toEqual(records)
    expect((await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', stranger)).status).toBe(404)
    expect((await product.getApproval(instance, handler))?.multitableBatchGroupId).toBe(plan.groups[0].id)
  })

  it('marks an approval step of a batch as details only in the to-do list', async () => {
    const template = await product.createTemplate({ key: 'batch-approve-' + suffix, name: 'Batch approval', visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }] }, approvalGraph: {
        nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, { key: 'approve', type: 'approval', name: 'Approve batch', config: { assigneeType: 'user', assigneeIds: [handler], approvalMode: 'single' } }, { key: 'end', type: 'end', name: 'End', config: {} }],
        edges: [{ key: 'begin', source: 'start', target: 'approve' }, { key: 'finish', source: 'approve', target: 'end' }],
      } })
    approvalTemplateId = template.id
    await product.publishTemplate(approvalTemplateId, { policy: { allowRevoke: true } })
    const plan = await preview()
    const sent = await send(plan.id, plan.groups[0].id, { ...body(), templateId: approvalTemplateId })
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    const instance = sent.body.data.groups[0].instanceId
    const items = await approvalPendingSource.listPendingForUser({ actorId: handler, roles: [], permissions: ['approvals:read'] })
    expect(items.find(item => item.id === instance)).toMatchObject({ detailsOnly: true, href: `/approvals/${instance}` })
    const context = await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
    expect(context.status, JSON.stringify(context.body)).toBe(200)
    expect(context.body.data).toMatchObject({ approvalStep: true, handling: null })
  })

  const batchRead = (path: string, params: Record<string, string>, actorId = sender) => request(app).get(root + path).query(params).set('x-test-user', actorId)
  const BATCH_REFUSAL = { ok: false, error: { code: 'BATCH_ROWS_UNAVAILABLE', message: '这批记录不存在，或当前不能查看' } }

  it('opens the source table narrowed to one batch, under the view filter and row rules, and never without a refusal', async () => {
    const plan = await preview([], records.slice(1, 4))
    const instance = (await send(plan.id, plan.groups[0].id)).body.data.groups[0].instanceId as string
    const [all, onlyB] = ['all', 'only-b'].map(kind => `view-${kind}-${suffix}`)
    const otherSheet = 'batch-elsewhere-' + suffix
    const grid = async (params: Record<string, string>, actorId = sender) => {
      const read = await batchRead('/view', { sheetId: sheet, viewId: all, limit: '50', offset: '0', ...params }, actorId)
      expect(read.status, JSON.stringify(read.body)).toBe(200)
      return { ids: read.body.data.rows.map((row: { id: string }) => row.id).sort(), total: read.body.data.page.total, batch: read.body.data.meta?.batchRows }
    }
    const footer = async (params: Record<string, string>, actorId = sender) => {
      const read = await batchRead(`/sheets/${sheet}/view-aggregate`, { viewId: all, ...params }, actorId)
      expect(read.status, JSON.stringify(read.body)).toBe(200)
      return read.body.data.total
    }
    const batchRows = instance
    try {
      await q("INSERT INTO meta_views(id,sheet_id,name,type,config) VALUES($1,$2,$1,'grid','{}'::jsonb)", [all, sheet])
      await q("INSERT INTO meta_views(id,sheet_id,name,type,config,filter_info) VALUES($1,$2,$1,'grid','{}'::jsonb,$3::jsonb)",
        [onlyB, sheet, JSON.stringify({ conjunction: 'and', conditions: [{ fieldId: projectField, operator: 'is', value: 'B' }] })])
      await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$1)', [otherSheet, sheet])
      await q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,1,$3::jsonb,$4)', [otherSheet, otherSheet, '{}', sender])

      expect(await grid({})).toEqual({ ids: records, total: 4, batch: undefined })
      expect(await grid({ batchRows })).toEqual({ ids: records.slice(1), total: 3, batch: { total: 3 } })
      expect(await grid({ batchRows }, handler)).toEqual({ ids: records.slice(1), total: 3, batch: { total: 3 } })
      expect(await footer({ batchRows })).toBe(3)
      // A second page is a page of the batch, not of the table.
      expect(await grid({ batchRows, limit: '2', offset: '2' })).toMatchObject({ total: 3 })
      expect((await grid({ batchRows, limit: '2', offset: '2' })).ids).toHaveLength(1)
      // The view filter and the search still apply inside the batch.
      expect(await grid({ batchRows, viewId: onlyB })).toEqual({ ids: records.slice(2), total: 2, batch: { total: 3 } })
      expect(await footer({ batchRows, viewId: onlyB })).toBe(2)
      expect((await grid({ batchRows, search: 'item 1' })).ids).toEqual([records[1]])
      expect((await grid({ batchRows, search: 'item 0' })).ids).toEqual([])

      // Every refusal has the same status and the same body, also for a batch that never existed.
      const refused = async (params: Record<string, string>, actorId = sender, sheetId = sheet) => {
        for (const read of [await batchRead('/view', { sheetId, limit: '50', offset: '0', ...params }, actorId), await batchRead(`/sheets/${sheetId}/view-aggregate`, params, actorId)]) {
          expect(read.status, JSON.stringify(read.body)).toBe(404)
          expect(read.body).toEqual(BATCH_REFUSAL)
        }
      }
      await refused({ batchRows }, stranger)
      await refused({ batchRows }, sender, otherSheet)
      await refused({ batchRows: randomUUID() })
      await refused({ batchRows: '' })
      await refused({ batchRows: "x' OR '1'='1" })
      await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='approvals:read'", [handler])
      try { await refused({ batchRows }, handler) }
      finally { await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:read')", [handler]) }

      // Without posts, one hidden record refuses the batch here as on its own page. The sender, who sees all, is not affected.
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, records[3], handler])
      try {
        expect((await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)).status).toBe(403)
        await refused({ batchRows }, handler)
        expect(await grid({ batchRows })).toEqual({ ids: records.slice(1), total: 3, batch: { total: 3 } })
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheet])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      // Nothing of this is kept: the next ordinary read has every row.
      expect((await grid({})).ids).toEqual(records)
    } finally {
      await q('DELETE FROM meta_views WHERE sheet_id=$1', [sheet])
      await q('DELETE FROM meta_records WHERE sheet_id=$1', [otherSheet])
      await q('DELETE FROM meta_sheets WHERE id=$1', [otherSheet])
    }
  })

  it('opens only the recipient’s live delivery rows on both reads while approvals keep their stricter policy', async () => {
    await withRecords(['Hidden', 'A', 'B'], async ids => {
      const { instance } = await stageBatch(ids)
      const batch = randomUUID()
      const delivery = randomUUID()
      const viewId = 'delivery-view-' + suffix
      const otherView = 'second-view-' + suffix
      const otherSheet = 'delivery-elsewhere-' + suffix
      const query = { viewId, batchRows: 'a.' + delivery }
      const readBoth = (params: Record<string, string>, actor = handler, sheetId = sheet) => Promise.all([
        batchRead('/view', { sheetId, limit: '50', offset: '0', ...params }, actor),
        batchRead(`/sheets/${sheetId}/view-aggregate`, params, actor),
      ])
      const refused = async (params = query, actor = handler, sheetId = sheet) => {
        for (const read of await readBoth(params, actor, sheetId)) {
          expect([read.status, read.body]).toEqual([404, BATCH_REFUSAL])
        }
      }
      const visible = async (expected: string[]) => {
        const [grid, footer] = await readBoth(query)
        expect([grid.status, footer.status]).toEqual([200, 200])
        expect(grid.body.data.rows.map((row: { id: string }) => row.id).sort()).toEqual([...expected].sort())
        expect([grid.body.data.page.total, footer.body.data.total]).toEqual([expected.length, expected.length])
        const partial = expected.length !== ids.length
        expect(grid.body.data.meta.batchRows).toEqual({ total: expected.length, ...(partial ? { partial: true } : {}) })
        expect(footer.body.data.meta?.batchRows).toEqual(partial ? { partial: true } : undefined)
        for (const id of ids.filter(id => !expected.includes(id))) expect(grid.text).not.toContain(id)
      }
      try {
        await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$1)', [otherSheet, sheet])
        for (const id of [viewId, otherView]) {
          await q("INSERT INTO meta_views(id,sheet_id,name,type,config) VALUES($1,$2,$1,'grid','{}'::jsonb)", [id, sheet])
        }
        await q(`INSERT INTO meta_automation_batches
          (id,sheet_id,rule_id,action_key,action_type,status,due_at,row_count)
          VALUES($1,$2,$3,'0','send_notification','sent',now(),3)`, [batch, sheet, randomUUID()])
        await q(`INSERT INTO meta_automation_batch_deliveries(id,batch_id,recipient_id,view_id,status)
          VALUES($1,$2,$3,$4,'sent')`, [delivery, batch, handler, viewId])
        await q(`INSERT INTO meta_automation_batch_delivery_rows(delivery_id,record_id,live_record_id)
          SELECT $1,id,id FROM meta_records WHERE id=ANY($2::text[])`, [delivery, ids])
        await visible(ids)
        await refused(query, sender)
        await refused(query, handler, otherSheet)
        await refused({ ...query, viewId: otherView })
        await refused({ ...query, batchRows: delivery }) // no prefix means approval, even for a real delivery UUID
        const approval = { viewId, batchRows: instance }
        for (const response of await readBoth(approval)) expect(response.status).toBe(200)
        await q("INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission) VALUES($1,'user',$2,'read')", [viewId, sender])
        await refused()
        await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [viewId])
        await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code IN ('multitable:read','multitable:write')", [handler])
        try {
          await refused()
        } finally {
          await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:read'),($1,'multitable:write')", [handler])
        }
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1',
          [sheet, JSON.stringify(hideProject)])
        await visible(ids.slice(1))
        await refused(approval)
        await q('DELETE FROM meta_records WHERE id=$1', [ids[1]])
        await insertRecord(ids[1], 'Restored') // reusing an id must not revive the old link
        await visible([ids[2]])
        await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",
          [sheet, ids[2], handler])
        await visible([])
        await q("UPDATE meta_automation_batch_deliveries SET expires_at=now()-interval '1 second' WHERE id=$1", [delivery])
        await refused()
      } finally {
        await q('DELETE FROM meta_automation_batches WHERE id=$1', [batch])
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=ANY($2::text[])', [sheet, ids])
        await q("UPDATE meta_sheets SET row_level_read_permissions_enabled=false,conditional_read_rules='[]'::jsonb WHERE id=$1", [sheet])
        await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [viewId])
        await q('DELETE FROM meta_views WHERE id=ANY($1::text[])', [[viewId, otherView]])
        await q('DELETE FROM meta_sheets WHERE id=$1', [otherSheet])
      }
    })
  }, 30000)

  it('keeps the source table strict when the approval leaves out a deleted record', async () => {
    await withRecords(['A', 'B'], async ids => {
      const plan = await preview([], ids)
      const batchRows = (await send(plan.id, plan.groups[0].id)).body.data.groups[0].instanceId as string
      await q('DELETE FROM meta_records WHERE id=$1', [ids[0]])
      expect(await stageContext(batchRows, sender)).toMatchObject({ deletedCount: 1, rows: [{ id: ids[1] }] })
      for (const read of [await batchRead('/view', { sheetId: sheet, limit: '50', offset: '0', batchRows }), await batchRead(`/sheets/${sheet}/view-aggregate`, { batchRows })]) {
        expect([read.status, read.body]).toEqual([404, BATCH_REFUSAL])
      }
    })
  })

  it('links the source table to a view the reader may open', async () => {
    const plan = await preview()
    const instance = (await send(plan.id, plan.groups[0].id)).body.data.groups[0].instanceId
    const [grid, fill, form] = ['grid', 'fill', 'form'].map(kind => `view-${kind}-${suffix}`)
    const viewId = async () => {
      const context = await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
      expect(context.status, JSON.stringify(context.body)).toBe(200)
      return context.body.data.viewId
    }
    try {
      expect(await viewId()).toBeUndefined()
      const add = (id: string, type: string, day: number, config = {}) => q(`INSERT INTO meta_views(id,sheet_id,name,type,config,created_at)
        VALUES($1,$2,$1,$3,$4::jsonb,$5::timestamptz)`, [id, sheet, type, JSON.stringify(config), `2026-01-0${day}T00:00:00Z`])
      await add(form, 'form', 1)
      expect(await viewId()).toBeUndefined()
      await add(grid, 'grid', 2)
      expect(await viewId()).toBe(grid)
      await add(fill, 'grid', 3, { stockPreparation: { fillView: { logicalId: 'prep-fill' } } })
      expect(await viewId()).toBe(fill)
      await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=ANY($1::text[])', [[grid, fill], JSON.stringify([titleField, 'gone'])])
      const columns = async () => {
        const { hiddenFieldIds, groupFieldIds, approvalStep } = (await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)).body.data
        return { hiddenFieldIds, groupFieldIds, approvalStep }
      }
      expect(await columns()).toEqual({ hiddenFieldIds: [titleField], groupFieldIds: undefined, approvalStep: undefined })
      await q("INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission) VALUES($1,'user',$2,'read')", [fill, stranger])
      expect(await viewId()).toBe(grid)
      expect(await columns()).toMatchObject({ hiddenFieldIds: undefined })
    } finally {
      await q('DELETE FROM meta_view_permissions WHERE view_id=ANY($1::text[])', [[grid, fill, form]])
      await q('DELETE FROM meta_views WHERE sheet_id=$1', [sheet])
    }
  })

  it('sends project groups separately; changed rows require explicit refresh and never regroup', async () => {
    const plan = await preview([projectField])
    expect(plan.groups.map((group: { records: unknown[] }) => group.records.length)).toEqual([2, 2])
    const a = plan.groups[0]; const b = plan.groups[1]
    const first = await send(plan.id, a.id)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    await q('UPDATE meta_records SET version=version+1,data=jsonb_set(data,ARRAY[$2],\'"A"\') WHERE id=$1', [records[2], projectField])
    const conflict = await send(plan.id, b.id)
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('BATCH_SOURCE_CHANGED')
    const refresh = await request(app).post(`${root}/batch-pushes/${plan.id}/groups/${b.id}/refresh`).send({})
    expect(refresh.status).toBe(200)
    expect(refresh.body.data.groups[1].records.map((row: { id: string }) => row.id)).toEqual(records.slice(2))
    expect(refresh.body.data.groups[1].values).toEqual(['B'])
    const second = await send(plan.id, b.id, {})
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(second.body.data.groups[0].instanceId).toBe(first.body.data.groups[0].instanceId)
    expect(second.body.data.groups[1].instanceId).not.toBe(second.body.data.groups[0].instanceId)
    const changedRequest = await send(plan.id, b.id, { templateId, formData: { request_details: 'Changed after send' } })
    expect(changedRequest.status).toBe(409)
  })

  const getPlan = (planId: string) => request(app).get(`${root}/batch-pushes/${planId}`)
  const refreshGroup = (planId: string, groupId: string) => request(app).post(`${root}/batch-pushes/${planId}/groups/${groupId}/refresh`).send({})
  const storedGroup = async (groupId: string) => (await q('SELECT records,request,instance_id,error_code FROM multitable_batch_push_groups WHERE id=$1', [groupId])).rows[0]
  async function withRecords(projects: string[], run: (ids: string[]) => Promise<void>) {
    const ids = projects.map(() => 'batch-extra-' + randomUUID())
    for (const [index, id] of ids.entries()) await insertRecord(id, projects[index])
    try { await run(ids) }
    finally { await q('DELETE FROM meta_records WHERE id=ANY($1::text[])', [ids]) }
  }
  const insertRecord = (id: string, project: string, version = 1) => q('INSERT INTO meta_records(id,sheet_id,version,data,created_by) VALUES($1,$2,$3,$4::jsonb,$5)',
    [id, sheet, version, JSON.stringify({ [titleField]: 'Extra ' + project, [projectField]: project }), sender])

  it('counts distinct rows in other pending approvals per preview group, including other senders', async () => {
    await withRecords(['A', 'A', 'B', 'C'], async ids => {
      const url = `${root}/sheets/${sheet}/batch-pushes/preview`
      const plan = await request(app).post(url).set('x-test-user', handler).send({ operationId: randomUUID(), recordIds: ids, groupFieldIds: [projectField] })
      expect(plan.status, plan.text).toBe(200)
      const groupIds = plan.body.data.groups.map((group: { id: string }) => group.id)
      const payload = { ...await withDefinition(body()) as object, groupIds }
      const review = async () => {
        const result = await request(app).post(`${root}/batch-pushes/${plan.body.data.id}/route-preview`).set('x-test-user', handler).send(payload)
        expect(result.status, result.text).toBe(200)
        return result.body.data
      }
      const first = await stageBatch([ids[0], ids[2]])
      expect(await pendingBatchOverlaps(q, sheet, [first.plan.groups[0].id])).toEqual(new Map())
      const second = await stageBatch(ids.slice(0, 2))
      const sentAt = async (id: string) => (await q('SELECT created_at FROM approval_instances WHERE id=$1', [id])).rows[0].created_at.toISOString()
      const [a, b, c] = await review()
      expect(a.pendingOverlap).toEqual({ count: 2, latestSentAt: await sentAt(second.instance) })
      expect(b.pendingOverlap).toEqual({ count: 1, latestSentAt: await sentAt(first.instance) })
      expect(c).not.toHaveProperty('pendingOverlap')

      await q('UPDATE multitable_batch_pushes SET sheet_id=$2 WHERE id=$1', [first.plan.id, sheet + '-other'])
      try {
        expect((await review())[1]).not.toHaveProperty('pendingOverlap')
      } finally {
        await q('UPDATE multitable_batch_pushes SET sheet_id=$2 WHERE id=$1', [first.plan.id, sheet])
      }
      for (const status of ['approved', 'rejected', 'revoked']) {
        await q('UPDATE approval_instances SET status=$1 WHERE id=ANY($2::text[])', [status, [first.instance, second.instance]])
        for (const group of await review()) expect(group).not.toHaveProperty('pendingOverlap')
      }
    })
  })

  it('keeps a batch usable after a record is deleted and refuses only the group that contains it', async () => {
    await withRecords(['A', 'B', 'C', 'C'], async ids => {
      const plan = await preview([projectField], ids)
      const [a, b, c] = plan.groups
      const sent = await send(plan.id, a.id)
      expect(sent.status, JSON.stringify(sent.body)).toBe(200)
      const instance = sent.body.data.groups[0].instanceId
      const failing = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockRejectedValueOnce(new Error('Synthetic failure'))
      try { expect((await send(plan.id, c.id)).status).toBe(500) } finally { failing.mockRestore() }
      const prepared = await storedGroup(c.id)
      expect(prepared.request.templateId).toBe(templateId)

      await q('DELETE FROM meta_records WHERE id=$1', [ids[2]])
      const opened = await getPlan(plan.id)
      expect(opened.status, JSON.stringify(opened.body)).toBe(200)
      expect(opened.body.data.groups[0].instanceId).toBe(instance)
      type Row = { id: string; data: unknown; changed: boolean; missing: boolean }
      const states = opened.body.data.groups.map((group: { records: Row[] }) => group.records.map(row => [row.id, row.changed, row.missing]))
      expect(states).toEqual([[[ids[0], false, false]], [[ids[1], false, false]], [[ids[2], true, true], [ids[3], false, false]]])
      expect(opened.body.data.groups[2].records[0].data).toEqual({})

      const template = await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${templateId}`)
      const route = (groupIds: string[]) => request(app).post(`${root}/batch-pushes/${plan.id}/route-preview`).send({ ...body(), definitionId: template.body.data.definitionId, groupIds })
      expect((await route([b.id])).status).toBe(200)
      for (const refused of [await route([b.id, c.id]), await refreshGroup(plan.id, c.id), await send(plan.id, c.id, {}), await send(plan.id, c.id)]) {
        expect([refused.status, refused.body.error.code]).toEqual([409, 'BATCH_RECORD_DELETED'])
        expect(refused.body.error.message).toContain('已被删除')
      }
      expect(await storedGroup(c.id)).toEqual(prepared)

      expect((await refreshGroup(plan.id, b.id)).status).toBe(200)
      const second = await send(plan.id, b.id)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      expect(second.body.data.groups[1].instanceId).toBeTruthy()

      // A sent group stays sent, and its retry still answers with the same approval.
      await q('DELETE FROM meta_records WHERE id=$1', [ids[0]])
      const replay = await send(plan.id, a.id, {})
      expect(replay.status, JSON.stringify(replay.body)).toBe(200)
      expect(replay.body.data.groups[0]).toMatchObject({ instanceId: instance, records: [{ missing: true }] })

      // The recycle bin puts the same record back one version higher.
      await insertRecord(ids[2], 'C', 2)
      expect((await getPlan(plan.id)).body.data.groups[2].records[0]).toMatchObject({ missing: false, changed: true })
      expect((await send(plan.id, c.id, {})).body.error.code).toBe('BATCH_SOURCE_CHANGED')
      expect((await refreshGroup(plan.id, c.id)).status).toBe(200)
      expect((await storedGroup(c.id)).records).toEqual([{ id: ids[2], version: 2 }, { id: ids[3], version: 1 }])
      expect((await send(plan.id, c.id, {})).body.data.groups[2].instanceId).toBeTruthy()
    })
  })

  it('refuses a batch with an unreadable record instead of reporting that record as deleted', async () => {
    await withRecords(['A', 'B', 'C'], async ids => {
      const plan = await preview([projectField], ids)
      await q('DELETE FROM meta_records WHERE id=$1', [ids[1]])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, ids[2], sender])
      try {
        for (const refused of [await getPlan(plan.id), await refreshGroup(plan.id, plan.groups[0].id), await send(plan.id, plan.groups[0].id)]) {
          expect([refused.status, refused.body.error.code]).toEqual([403, 'FORBIDDEN'])
          expect(refused.body).not.toHaveProperty('data')
        }
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheet])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      const groups = (await getPlan(plan.id)).body.data.groups as Array<{ records: Array<{ missing: boolean }> }>
      expect(groups.map(group => group.records[0].missing)).toEqual([false, true, false])
    })
  })

  it('refuses a send or retry that was reviewed before another window refreshed the group', async () => {
    await withRecords(['A'], async ids => {
      const plan = await preview([], ids)
      const group = plan.groups[0]; const reviewed = group.revision
      expect(reviewed).toEqual(expect.any(String))
      expect((await getPlan(plan.id)).body.data.groups[0].revision).toBe(reviewed)
      const change = () => q('UPDATE meta_records SET version=version+1 WHERE id=$1', [ids[0]])
      const code = async (payload: unknown) => { const result = await send(plan.id, group.id, payload); return [result.status, result.body.error?.code] }

      await change()
      const refreshed = (await refreshGroup(plan.id, group.id)).body.data.groups[0].revision
      expect(refreshed).not.toBe(reviewed)
      const untouched = await storedGroup(group.id)
      expect(await code({ ...body(), revision: reviewed })).toEqual([409, 'BATCH_SOURCE_CHANGED'])
      // The refused form is not saved, so it can still be corrected after the review.
      expect(await storedGroup(group.id)).toEqual(untouched)
      for (const revision of ['', null, 1]) expect((await code({ ...body(), revision }))[0]).toBe(400)

      // The other window refreshes after the first check: the check under the group lock refuses.
      const original = ApprovalProductService.prototype.createApproval
      const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
        await change()
        expect((await refreshGroup(plan.id, group.id)).status).toBe(200)
        return original.apply(this, args)
      })
      try {
        expect(await code({ ...body(), revision: refreshed })).toEqual([409, 'BATCH_SOURCE_CHANGED'])
        expect(spy).toHaveBeenCalledTimes(1)
      } finally { spy.mockRestore() }
      // That form was filled in for other contents. It is not kept, so the group still takes a corrected one.
      const released = await storedGroup(group.id)
      expect([released.instance_id, released.request]).toEqual([null, null])

      expect(await code({ revision: refreshed })).toEqual([409, 'BATCH_SOURCE_CHANGED'])
      const current = (await getPlan(plan.id)).body.data.groups[0].revision
      expect(await code({ revision: current })).toEqual([400, 'BATCH_REQUEST_REQUIRED'])
      const corrected = { templateId, formData: { request_details: 'Corrected after the review' } }
      const accepted = await send(plan.id, group.id, { ...corrected, revision: current })
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
      const instance = accepted.body.data.groups[0].instanceId
      expect(instance).toBeTruthy()
      const sent = (await storedGroup(group.id)).request
      expect(sent).toMatchObject(corrected)
      expect(sent).not.toHaveProperty('revision')
      // Once sent, an older window learns the existing approval.
      expect((await send(plan.id, group.id, { revision: reviewed })).body.data.groups[0].instanceId).toBe(instance)
    })
  })

  it('accepts a request without a revision from a page opened before the upgrade', async () => {
    await withRecords(['A'], async ids => {
      const plan = await preview([], ids)
      await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [ids[0]])
      expect((await refreshGroup(plan.id, plan.groups[0].id)).status).toBe(200)
      expect((await send(plan.id, plan.groups[0].id)).status).toBe(200)
    })
  })

  it('refuses a send when a shown value changed without a new record version', async () => {
    await withRecords(['A', 'B'], async ids => {
      const plan = await preview([], [ids[0]])
      const group = plan.groups[0]; const reviewed = group.revision
      const shown = async () => (await getPlan(plan.id)).body.data.groups[0]
      const code = async (payload: unknown) => { const result = await send(plan.id, group.id, payload); return [result.status, result.body.error?.code] }
      // A recalculated formula writes its value and leaves the record version alone.
      const recalculate = (id: string, value: string) => q('UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2],to_jsonb($3::text)) WHERE id=$1', [id, titleField, value])

      // Unchanged data keeps its revision, also when the same values are written again in another order.
      await q('UPDATE meta_records SET data=$2::jsonb WHERE id=$1', [ids[0], JSON.stringify({ [projectField]: 'A', [titleField]: 'Extra A' })])
      expect((await shown()).revision).toBe(reviewed)

      await recalculate(ids[0], 'Recalculated')
      const next = await shown()
      expect(next.records[0]).toMatchObject({ changed: false, data: { [titleField]: 'Recalculated' } })
      expect(next.revision).not.toBe(reviewed)
      expect(await code({ ...body(), revision: reviewed })).toEqual([409, 'BATCH_SOURCE_CHANGED'])
      expect((await storedGroup(group.id)).request).toBeNull()

      // The value changes after the first check: the locked rows are compared again and the form is not kept.
      const original = ApprovalProductService.prototype.createApproval
      const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
        await recalculate(ids[0], 'Recalculated again')
        return original.apply(this, args)
      })
      try {
        expect(await code({ ...body(), revision: next.revision })).toEqual([409, 'BATCH_SOURCE_CHANGED'])
        expect(spy).toHaveBeenCalledTimes(1)
      } finally { spy.mockRestore() }
      const released = await storedGroup(group.id)
      expect([released.instance_id, released.request]).toEqual([null, null])
      expect((await q("SELECT count(*)::int AS total FROM approval_instances WHERE metadata->>'multitableBatchGroupId'=$1", [group.id])).rows[0].total).toBe(0)

      const current = await shown()
      expect(current.records[0].data[titleField]).toBe('Recalculated again')
      const accepted = await send(plan.id, group.id, { ...body(), revision: current.revision })
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
      expect(accepted.body.data.groups[0].instanceId).toBeTruthy()

      // A page from before revisions sends none. It is checked by record version, as before.
      const legacy = await preview([], [ids[1]])
      await recalculate(ids[1], 'Recalculated')
      expect((await send(legacy.id, legacy.groups[0].id)).status).toBe(200)
    })
  })

  it('answers 409 and keeps a prepared request when a record is deleted while the group is retried', async () => {
    await withRecords(['A', 'A', 'B'], async ids => {
      const plan = await preview([], ids.slice(0, 2))
      const group = plan.groups[0]
      const instances = async (groupId: string) => (await q("SELECT count(*)::int AS total FROM approval_instances WHERE metadata->>'multitableBatchGroupId'=$1", [groupId])).rows[0].total
      const original = ApprovalProductService.prototype.createApproval
      // The record is deleted after the first check and before the creation transaction.
      async function deletedMeanwhile(id: string, sending: () => ReturnType<typeof send>) {
        const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
          await q('DELETE FROM meta_records WHERE id=$1', [id])
          return original.apply(this, args)
        })
        try {
          const refused = await sending()
          expect(spy).toHaveBeenCalledTimes(1)
          return refused
        } finally { spy.mockRestore() }
      }

      const failing = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockRejectedValueOnce(new Error('Synthetic failure'))
      try { expect((await send(plan.id, group.id, { ...body(), revision: group.revision })).status).toBe(500) } finally { failing.mockRestore() }
      const prepared = await storedGroup(group.id)
      expect(prepared.request.templateId).toBe(templateId)

      const refused = await deletedMeanwhile(ids[1], () => send(plan.id, group.id, { revision: group.revision }))
      expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([409, 'BATCH_RECORD_DELETED'])
      expect(await storedGroup(group.id)).toMatchObject({ request: prepared.request, instance_id: null, error_code: 'BATCH_RECORD_DELETED' })
      expect(await instances(group.id)).toBe(0)

      // The recycle bin puts the record back one version higher. After a reload the exact retry is sent, once.
      await insertRecord(ids[1], 'A', 2)
      expect((await send(plan.id, group.id, {})).body.error?.code).toBe('BATCH_SOURCE_CHANGED')
      const reloaded = await refreshGroup(plan.id, group.id)
      expect(reloaded.status, JSON.stringify(reloaded.body)).toBe(200)
      const retried = await send(plan.id, group.id, { revision: reloaded.body.data.groups[0].revision })
      expect(retried.status, JSON.stringify(retried.body)).toBe(200)
      const instance = retried.body.data.groups[0].instanceId
      expect(instance).toBeTruthy()
      // Its answer is lost and the record is deleted again: the same retry still learns the one approval.
      await q('DELETE FROM meta_records WHERE id=$1', [ids[1]])
      for (const payload of [{ revision: reloaded.body.data.groups[0].revision }, {}, { ...body(), revision: group.revision }]) {
        const again = await send(plan.id, group.id, payload)
        expect(again.status, JSON.stringify(again.body)).toBe(200)
        expect(again.body.data.groups[0].instanceId).toBe(instance)
      }
      expect(await instances(group.id)).toBe(1)

      // A first send had nothing prepared. Its form was filled in for the deleted record and is not kept.
      const fresh = await preview([], [ids[2]])
      const first = await deletedMeanwhile(ids[2], () => send(fresh.id, fresh.groups[0].id, { ...body(), revision: fresh.groups[0].revision }))
      expect([first.status, first.body.error?.code], JSON.stringify(first.body)).toEqual([409, 'BATCH_RECORD_DELETED'])
      expect(await storedGroup(fresh.groups[0].id)).toMatchObject({ request: null, instance_id: null })
      expect(await instances(fresh.groups[0].id)).toBe(0)
    })
  })

  it('returns the saved plan when a preview is repeated after a record was deleted, and keeps a new preview strict', async () => {
    await withRecords(['A', 'B'], async ids => {
      const input = { operationId: randomUUID(), recordIds: ids, groupFieldIds: [projectField] }
      const post = (payload: unknown, user = sender) => request(app).post(`${root}/sheets/${sheet}/batch-pushes/preview`).set('x-test-user', user).send(payload)
      const first = await post(input)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      // The answer is lost. One record is deleted before the page asks again.
      await q('DELETE FROM meta_records WHERE id=$1', [ids[1]])
      const repeated = await post(input)
      expect(repeated.status, JSON.stringify(repeated.body)).toBe(200)
      expect(repeated.body.data.id).toBe(first.body.data.id)
      type Row = { id: string; missing: boolean }
      expect(repeated.body.data.groups.map((group: { id: string; records: Row[] }) => [group.id, group.records.map(row => [row.id, row.missing])]))
        .toEqual([[first.body.data.groups[0].id, [[ids[0], false]]], [first.body.data.groups[1].id, [[ids[1], true]]]])

      // Another operation, selection, grouping or owner is a new preview. It needs every record.
      for (const other of [{ ...input, operationId: randomUUID() }, { ...input, recordIds: [...ids].reverse() }, { ...input, groupFieldIds: [] }]) {
        const refused = await post(other)
        expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([404, 'NOT_FOUND'])
      }
      const foreign = await post(input, stranger)
      expect([foreign.status, foreign.body.error?.code]).toEqual([404, 'NOT_FOUND'])
      expect((await q('SELECT count(*)::int AS total FROM multitable_batch_push_groups WHERE push_id=$1', [input.operationId])).rows[0].total).toBe(2)
    })
  })

  const hideProject = [{ id: 'hide', fieldId: projectField, operator: 'eq', value: 'Hidden', effect: 'deny_read' }]
  async function recycle(id: string) {
    await q(`INSERT INTO meta_records_trash(record_id,sheet_id,base_id,data,original_version,created_by,deleted_by)
      SELECT id,sheet_id,sheet_id,data,version,created_by,created_by FROM meta_records WHERE id=$1`, [id])
    await q('DELETE FROM meta_records WHERE id=$1', [id])
  }

  it('keeps refusing sender operations after a record hidden by a read rule is deleted', async () => {
    await withRecords(['A', 'Hidden', 'B'], async ids => {
      const plan = await preview([projectField], ids)
      const others = await preview([projectField], [ids[0], ids[2]])
      const refused = async (step: string) => {
        for (const result of [await getPlan(plan.id), await refreshGroup(plan.id, plan.groups[0].id), await send(plan.id, plan.groups[0].id)]) {
          expect([result.status, result.body.error?.code], step + ' ' + JSON.stringify(result.body)).toEqual([403, 'FORBIDDEN'])
          expect(result.body).not.toHaveProperty('data')
        }
      }
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1', [sheet, JSON.stringify(hideProject)])
      try {
        await refused('hidden')
        await recycle(ids[1])
        await refused('hidden and deleted')
        // With no values left to evaluate the rule on, the record is not assumed readable.
        await q('DELETE FROM meta_records_trash WHERE record_id=$1', [ids[1]])
        await refused('hidden and purged')

        // A deleted record the rule does not hide is still reported as deleted.
        await recycle(ids[2])
        const opened = await getPlan(others.id)
        expect(opened.status, JSON.stringify(opened.body)).toBe(200)
        expect(opened.body.data.groups.map((group: { records: Array<{ missing: boolean }> }) => group.records[0].missing)).toEqual([false, true])
      } finally {
        await q("UPDATE meta_sheets SET row_level_read_permissions_enabled=false,conditional_read_rules='[]'::jsonb WHERE id=$1", [sheet])
        await q('DELETE FROM meta_records_trash WHERE sheet_id=$1', [sheet])
      }
      const groups = (await getPlan(plan.id)).body.data.groups as Array<{ records: Array<{ missing: boolean }> }>
      expect(groups.map(group => group.records[0].missing)).toEqual([false, true, true])
    })
  })

  it('keeps refusing a batch when a hidden record is restored while its recycle bin values are read', async () => {
    await withRecords(['A', 'Hidden'], async ids => {
      const plan = await preview([projectField], ids)
      const pool = poolManager.get(); const original = pool.query.bind(pool)
      const recycle = async () => {
        await original(`INSERT INTO meta_records_trash(record_id,sheet_id,base_id,data,original_version,created_by,deleted_by)
          SELECT id,sheet_id,sheet_id,data,version,created_by,created_by FROM meta_records WHERE id=$1`, [ids[1]])
        await original('DELETE FROM meta_records WHERE id=$1', [ids[1]])
      }
      // The recycle bin puts the record back one version higher and drops its own row.
      const restore = async () => {
        await original(`INSERT INTO meta_records(id,sheet_id,version,data,created_by)
          SELECT record_id,sheet_id,original_version+1,data,created_by FROM meta_records_trash WHERE record_id=$1`, [ids[1]])
        await original('DELETE FROM meta_records_trash WHERE record_id=$1', [ids[1]])
      }
      const liveRead = /^SELECT id,version,data FROM meta_records\b/; const binRead = /^\s*SELECT\b.*\bFROM meta_records_trash\b/is
      // Sends the group of the hidden record. Each step runs right after the next read of that kind by the request.
      async function sendDuring(...steps: Array<[RegExp, () => Promise<void>]>) {
        const spy = vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
          const result = await original(sql, params)
          if (steps[0]?.[0].test(sql)) await steps.shift()![1]()
          return result
        }) as typeof pool.query)
        try {
          const result = await send(plan.id, plan.groups[1].id)
          expect(steps, 'every step ran').toEqual([])
          return [result.status, result.body.error?.code]
        } finally { spy.mockRestore() }
      }
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1',
        [sheet, JSON.stringify([{ id: 'hide', fieldId: projectField, operator: 'eq', value: 'Hidden', effect: 'deny_read' }])])
      try {
        await recycle()
        expect(await sendDuring()).toEqual([403, 'FORBIDDEN'])
        // An administrator restores the record between two reads. It was hidden all the time, so it is not reported as deleted.
        expect(await sendDuring([binRead, restore])).toEqual([403, 'FORBIDDEN'])
        await recycle()
        // Restored and deleted again, around the reads: a recycle bin row the rules were not evaluated on does not count.
        expect(await sendDuring([binRead, restore], [binRead, recycle])).toEqual([403, 'FORBIDDEN'])
        expect(await sendDuring([liveRead, restore], [binRead, recycle])).toEqual([403, 'FORBIDDEN'])
        expect((await storedGroup(plan.groups[1].id)).request).toBeNull()
      } finally {
        await q("UPDATE meta_sheets SET row_level_read_permissions_enabled=false,conditional_read_rules='[]'::jsonb WHERE id=$1", [sheet])
        await q('DELETE FROM meta_records_trash WHERE sheet_id=$1', [sheet])
      }
    })
  })

  it('releases the form of a send with a revision when a record has another version and the same values', async () => {
    await withRecords(['A', 'A', 'A'], async ids => {
      const stored = async (groupId: string) => (await storedGroup(groupId)).request
      const corrected = { templateId, formData: { request_details: 'Corrected after the review' } }

      // Deleted and restored unchanged: one version higher, the same values, so the same revision.
      const plan = await preview([], [ids[0]])
      const group = plan.groups[0]
      await q('DELETE FROM meta_records WHERE id=$1', [ids[0]])
      await insertRecord(ids[0], 'A', 2)
      const shown = (await getPlan(plan.id)).body.data.groups[0]
      expect([shown.revision, shown.records[0].changed]).toEqual([group.revision, true])
      const refused = await send(plan.id, group.id, { ...body(), revision: group.revision })
      expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([409, 'BATCH_SOURCE_CHANGED'])
      expect(await stored(group.id)).toBeNull()
      const reloaded = await refreshGroup(plan.id, group.id)
      expect(reloaded.status, JSON.stringify(reloaded.body)).toBe(200)
      const accepted = await send(plan.id, group.id, { ...corrected, revision: reloaded.body.data.groups[0].revision })
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
      expect(await stored(group.id)).toMatchObject(corrected)

      // The version changes after the first check: the locked rows are compared again and the form is not kept.
      const late = await preview([], [ids[1]])
      const original = ApprovalProductService.prototype.createApproval
      const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
        await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [ids[1]])
        return original.apply(this, args)
      })
      try {
        const locked = await send(late.id, late.groups[0].id, { ...body(), revision: late.groups[0].revision })
        expect([locked.status, locked.body.error?.code], JSON.stringify(locked.body)).toEqual([409, 'BATCH_SOURCE_CHANGED'])
        expect(spy).toHaveBeenCalledTimes(1)
      } finally { spy.mockRestore() }
      expect(await storedGroup(late.groups[0].id)).toMatchObject({ request: null, instance_id: null })

      // A page from before revisions sends none. Its form stays for the retry after a reload, as before.
      const legacy = await preview([], [ids[2]])
      await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [ids[2]])
      const old = await send(legacy.id, legacy.groups[0].id)
      expect([old.status, old.body.error?.code]).toEqual([409, 'BATCH_SOURCE_CHANGED'])
      expect(await stored(legacy.groups[0].id)).toMatchObject(body())
      expect((await refreshGroup(legacy.id, legacy.groups[0].id)).status).toBe(200)
      expect((await send(legacy.id, legacy.groups[0].id, {})).status).toBe(200)
    })
  })

  it('sends a retry without content only with the request its sender had read', async () => {
    await withRecords(['A'], async ids => {
      const plan = await preview([], ids)
      const group = plan.groups[0]
      const instances = async () => (await q("SELECT count(*)::int AS total FROM approval_instances WHERE metadata->>'multitableBatchGroupId'=$1", [group.id])).rows[0].total
      const failing = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockRejectedValueOnce(new Error('Synthetic failure'))
      try { expect((await send(plan.id, group.id, { ...body(), revision: group.revision })).status).toBe(500) } finally { failing.mockRestore() }
      const prepared = (await storedGroup(group.id)).request
      expect(prepared.formData).toEqual(body().formData)

      // After the retry has read the prepared request, another send puts its own form in its place
      // (the prepared one was released as stale, and the other form was saved).
      const other = { ...prepared, formData: { request_details: 'Another form' } }
      const pool = poolManager.get(); const original = pool.query.bind(pool)
      let reads = 0
      const spy = vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        if (/FROM multitable_batch_push_groups g\b/.test(sql) && ++reads === 2) await original('UPDATE multitable_batch_push_groups SET request=$2::jsonb WHERE id=$1', [group.id, JSON.stringify(other)])
        return original(sql, params)
      }) as typeof pool.query)
      try {
        const retried = await send(plan.id, group.id, { revision: group.revision })
        expect(reads).toBeGreaterThanOrEqual(2)
        expect([retried.status, retried.body.error?.code], JSON.stringify(retried.body)).toEqual([409, 'BATCH_REQUEST_CHANGED'])
      } finally { spy.mockRestore() }
      expect(await storedGroup(group.id)).toMatchObject({ request: other, instance_id: null })
      expect(await instances()).toBe(0)

      // A retry that reads the other form sends that one. Its lost answer is learned by every exact retry.
      const sent = await send(plan.id, group.id, { revision: group.revision })
      expect(sent.status, JSON.stringify(sent.body)).toBe(200)
      const instance = sent.body.data.groups[0].instanceId
      expect(instance).toBeTruthy()
      expect((await q('SELECT form_snapshot FROM approval_instances WHERE id=$1', [instance])).rows[0].form_snapshot).toMatchObject(other.formData)
      for (const payload of [{}, { revision: group.revision }, other]) {
        const again = await send(plan.id, group.id, payload)
        expect([again.status, again.body.data?.groups[0].instanceId], JSON.stringify(again.body)).toEqual([200, instance])
      }
      expect(await instances()).toBe(1)
    })
  })

  it('rechecks current submit permission and refuses another actor’s saved plan', async () => {
    const plan = await preview()
    expect((await request(app).get(`${root}/batch-pushes/${plan.id}`).set('x-test-user', stranger)).status).toBe(404)
    await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:submit-approval'", [sender])
    try { expect((await send(plan.id, plan.groups[0].id)).status).toBe(403) }
    finally { await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:submit-approval')", [sender]) }
    expect((await q('SELECT instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0].instance_id).toBeNull()
  })

  it('does not leak hidden field values into grouping or source context', async () => {
    await q('UPDATE meta_fields SET property=\'{"hidden":true}\'::jsonb WHERE id=$1', [projectField])
    try {
      const invalid = await request(app).post(`${root}/sheets/${sheet}/batch-pushes/preview`).send({ operationId: randomUUID(), recordIds: records, groupFieldIds: [projectField] })
      expect(invalid.status).toBe(400)
      const plan = await preview()
      expect(plan.fields.map((field: { id: string }) => field.id)).not.toContain(projectField)
      expect(plan.groups[0].records[0].data).not.toHaveProperty(projectField)
    } finally { await q('UPDATE meta_fields SET property=\'{}\'::jsonb WHERE id=$1', [projectField]) }
  })

  it('recovers an approval commit even if its post-commit callback loses the response', async () => {
    const plan = await preview([], [records[0]])
    const original = ApprovalProductService.prototype.createApproval
    const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
      await original.apply(this, args)
      throw new Error('Synthetic response lost after commit')
    })
    try {
      const first = await send(plan.id, plan.groups[0].id)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      const retry = await send(plan.id, plan.groups[0].id, {})
      expect(retry.body.data.groups[0].instanceId).toBe(first.body.data.groups[0].instanceId)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
  })

  it('allows a permanently invalid form to be corrected on the same unsent group', async () => {
    const plan = await preview([], [records[0]])
    const invalid = await send(plan.id, plan.groups[0].id, { templateId, formData: {} })
    expect([400, 422]).toContain(invalid.status)
    const stored = (await q('SELECT request,instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0]
    expect(stored).toEqual({ request: null, instance_id: null })
    const corrected = await send(plan.id, plan.groups[0].id)
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200)
    expect(corrected.body.data.groups[0].instanceId).toBeTruthy()
  })

  it('rechecks permission inside the creation transaction after the request precheck', async () => {
    const plan = await preview([], [records[0]])
    const original = ApprovalProductService.prototype.createApproval
    const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
      await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:submit-approval'", [sender])
      return original.apply(this, args)
    })
    try {
      expect((await send(plan.id, plan.groups[0].id)).status).toBe(403)
      expect(spy).toHaveBeenCalledTimes(1)
      expect((await q('SELECT instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0].instance_id).toBeNull()
    } finally {
      spy.mockRestore()
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:submit-approval') ON CONFLICT DO NOTHING", [sender])
    }
  })

  const configUrl = () => `${root}/sheets/${sheet}/batch-result-config`
  async function configure(fields = [resultField, countField, flagField].map(id => ({ id, required: true }))) {
    const current = await request(app).get(configUrl())
    expect(current.status).toBe(200)
    const result = await request(app).put(configUrl()).send({ version: current.body.data.version, fields })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    return result.body.data
  }
  async function resultBatch(ids = records) {
    await configure()
    const plan = await preview([], ids)
    const sent = await send(plan.id, plan.groups[0].id)
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    const instance = sent.body.data.groups[0].instanceId as string
    const context = await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
    expect(context.status, JSON.stringify(context.body)).toBe(200)
    return { instance, groupId: plan.groups[0].id, context: context.body.data }
  }
  const saveResults = (instance: string, payload: unknown, actor = handler) => request(app).post(`${root}/batch-push-context/${instance}/results`).set('x-test-user', actor).send(payload)
  const values = (text = 'Done') => ({ [resultField]: text, [countField]: 0, [flagField]: false })
  const versions = async (ids = records) => (await q('SELECT id,version,data FROM meta_records WHERE id=ANY($1::text[]) ORDER BY id', [ids])).rows as Array<{ id: string; version: number; data: Record<string, unknown> }>

  it('rejects non-managers before reading or locking the batch configuration', async () => {
    const pool = poolManager.get()
    const original = pool.transaction.bind(pool)
    const configQueries: string[] = []
    const spy = vi.spyOn(pool, 'transaction').mockImplementation((async work => original(async client => work({ ...client,
      query: async (sql: string, params?: unknown[]) => {
        if (/multitable_batch_result_configs|pg_advisory_xact_lock/i.test(sql)) configQueries.push(sql)
        return client.query(sql, params)
      },
    }))) as typeof pool.transaction)
    try {
      const response = await request(app).put(configUrl()).set('x-test-user', handler).send({ version: 0, fields: [] })
      expect(response.status).toBe(403)
      expect(configQueries).toEqual([])
    } finally { spy.mockRestore() }
  })

  it('refuses to save result columns on a default workflow without a handler, but lets a bad setting be cleared', async () => {
    const approvalOnly = await product.createTemplate({ key: 'batch-no-handler-' + suffix, name: 'No handler', visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }] }, approvalGraph: {
        nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, { key: 'approve', type: 'approval', name: 'Approve', config: { assigneeType: 'user', assigneeIds: [handler], approvalMode: 'single' } }, { key: 'end', type: 'end', name: 'End', config: {} }],
        edges: [{ key: 'begin', source: 'start', target: 'approve' }, { key: 'finish', source: 'approve', target: 'end' }],
      } })
    const none = { templateId: null, ownerFieldId: null, groupFieldIds: [] }
    const put = async (body: Record<string, unknown>) => {
      const { version } = (await request(app).get(configUrl())).body.data
      return request(app).put(configUrl()).send({ version, ...body })
    }
    try {
      await product.publishTemplate(approvalOnly.id, { policy: { allowRevoke: true } })
      const workflow = { ...none, templateId: approvalOnly.id }
      const fields = [{ id: resultField, required: true }]
      const before = (await request(app).get(configUrl())).body.data
      const refused = await put({ fields, workflow, handlerResults: null })
      expect(refused.status).toBe(400)
      expect(refused.body.error.code).toBe('BATCH_HANDLER_REQUIRED')
      expect((await request(app).get(configUrl())).body.data).toEqual(before)
      expect((await put({ fields, workflow: none, handlerResults: null })).status).toBe(200)
      // A setting saved before this check existed can still be read and cleared, with or without its workflow in the body.
      await q('UPDATE multitable_batch_result_configs SET workflow=$2::jsonb WHERE sheet_id=$1', [sheet, JSON.stringify(workflow)])
      expect((await put({ fields })).body.error.code).toBe('BATCH_HANDLER_REQUIRED')
      const cleared = await put({ fields: [] })
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
      expect(cleared.body.data.workflow.templateId).toBe(approvalOnly.id)
    } finally {
      expect((await put({ fields: [], workflow: none, handlerResults: null })).status).toBe(200)
      await q('DELETE FROM approval_templates WHERE id=$1', [approvalOnly.id])
    }
  })

  it('roundtrips manager configuration, rejects stale edits and freezes fields on submitted groups', async () => {
    expect((await request(app).get(configUrl()).set('x-test-user', handler)).status).toBe(403)
    const first = await configure()
    expect((await request(app).put(configUrl()).send({ version: first.version - 1, fields: [] })).status).toBe(409)
    const batch = await resultBatch([records[0]])
    await configure([])
    const saved = (await q('SELECT result_fields FROM multitable_batch_push_groups WHERE id=$1', [batch.groupId])).rows[0]
    expect(saved.result_fields).toHaveLength(3)
    const temporary = 'removed-result-' + suffix
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$1,\'string\',20)', [temporary, sheet])
    await configure([{ id: temporary, required: false }])
    await q('DELETE FROM meta_fields WHERE id=$1', [temporary])
    // Removing a source column must leave its future-batch configuration repairable.
    expect((await request(app).get(configUrl())).status).toBe(200)
    await configure([])
    await expect(db!.transaction().execute(trx => downResults(trx as unknown as Kysely<unknown>))).rejects.toThrow('Cannot downgrade after batch result configuration or handling')
  })

  it('requires results for live rows only, even if an unsaved row is hidden or a deleted row returns', async () => {
    await withRecords(['A', 'B', 'C'], async ([saved, removed, remaining]) => {
      const { instance, context } = await resultBatch([saved, removed, remaining])
      const finish = () => product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })
      const save = (id: string, version: number) => saveResults(instance, { operationId: randomUUID(), ...context.handling.round, rows: [{ id, version, data: values() }] })
      try {
        expect((await save(saved, 1)).body.data.updated).toEqual([saved])
        await q('DELETE FROM meta_records WHERE id=ANY($1::text[])', [[saved, removed]])
        await q('UPDATE meta_records SET version=2 WHERE id=$1', [remaining])
        expect(await stageContext(instance)).toMatchObject({
          deletedCount: 2, rows: [{ id: remaining }], handling: { savedRecordIds: [], editableRecordIds: [remaining], blockedReason: null },
        })
        expect((await save(remaining, 1)).body.data.failed[0].code).toBe('VERSION_CONFLICT')
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
        await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, remaining, handler])
        try {
          expect((await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)).status).toBe(403)
          await expect(finish()).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        } finally {
          await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2', [sheet, remaining])
          await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
        }
        expect((await save(remaining, 2)).body.data.updated).toEqual([remaining])
        await insertRecord(removed, 'B', 2)
        await expect(finish()).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        await q('DELETE FROM meta_records WHERE id=$1', [removed])
        expect((await finish()).status).toBe('approved')
      } finally { await configure([]) }
    })
  })

  it('lets a handler finish an empty batch without any receipts', async () => {
    await withRecords(['A'], async ids => {
      const { instance } = await resultBatch(ids)
      try {
        await q('DELETE FROM meta_records WHERE id=$1', [ids[0]])
        expect(await stageContext(instance)).toMatchObject({ deletedCount: 1, rows: [], handling: { blockedReason: null } })
        expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('approved')
      } finally { await configure([]) }
    })
  })

  it('writes differing results per row, preserves zero/false, retries only failures and gates completion', async () => {
    const { instance, context } = await resultBatch()
    await expect(product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
    const before = await versions()
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: before.map((row, i) => ({ id: row.id, version: row.version, data: values(i === 1 ? ' ' : 'Result ' + i) })) }
    await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [records[3]])
    const denied = await saveResults(instance, { ...payload, rows: [payload.rows[0]] }, stranger)
    expect(denied.body.data.updated).toEqual([])
    const first = await saveResults(instance, payload)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body.data.updated).toEqual([records[0], records[2]])
    expect(first.body.data.failed.map((row: { code: string }) => row.code)).toEqual(['BATCH_RESULT_REQUIRED', 'VERSION_CONFLICT'])
    const after = await versions()
    expect(after[0].data).toMatchObject(values('Result 0'))
    expect(after[2].data).toMatchObject(values('Result 2'))
    expect(after[1].version).toBe(before[1].version)
    const retry = await saveResults(instance, payload)
    expect(retry.body.data.updated).toEqual([records[0], records[2]])
    expect((await versions()).map(row => row.version)).toEqual(after.map(row => row.version))
    expect((await saveResults(instance, { ...payload, rows: [{ ...payload.rows[0], data: values('Changed same operation') }] })).status).toBe(409)
    await expect(product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
    const corrected = { ...payload, operationId: randomUUID(), rows: after.filter(row => [records[1], records[3]].includes(row.id)).map(row => ({ id: row.id, version: row.version, data: values('Corrected') })) }
    const last = await saveResults(instance, corrected)
    expect(last.body.data.failed, JSON.stringify(last.body)).toEqual([])
    expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('approved')
    expect((await saveResults(instance, corrected)).body.data.updated).toEqual(corrected.rows.map(row => row.id))
    const closed = await saveResults(instance, { ...corrected, operationId: randomUUID() })
    expect(closed.body.data.updated).toEqual([])
    await configure([])
  }, 30000)

  it('keeps receipts atomic with source writes and recovers a post-commit delivery failure', async () => {
    const { instance, context, groupId } = await resultBatch([records[0]])
    const row = (await versions([records[0]]))[0]
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values() }] }
    const original = RecordWriteService.prototype.patchRecords
    const spy = vi.spyOn(RecordWriteService.prototype, 'patchRecords').mockImplementationOnce(async function (input) {
      const preWriteGuard = input.preWriteGuard!
      return original.call(this, { ...input, preWriteGuard: async query => { await preWriteGuard(query); throw new Error('synthetic rollback after receipt') } })
    })
    try {
      expect((await saveResults(instance, payload)).body.data.updated).toEqual([])
      expect((await q('SELECT * FROM multitable_batch_results WHERE group_id=$1', [groupId])).rows).toHaveLength(0)
      expect((await versions([row.id]))[0].version).toBe(row.version)
    } finally { spy.mockRestore() }
    const lost = vi.spyOn(RecordWriteService.prototype, 'patchRecords').mockImplementationOnce(async function (input) {
      await original.call(this, input); throw new Error('synthetic lost response after commit')
    })
    try {
      expect((await saveResults(instance, payload)).body.data.updated).toEqual([row.id])
      expect((await versions([row.id]))[0].version).toBe(row.version + 1)
    } finally { lost.mockRestore(); await configure([]) }
  })

  it('enforces current table write authority and rejects results from a previous handler round', async () => {
    const { instance, context } = await resultBatch([records[0]])
    const row = (await versions([records[0]]))[0]
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values() }] }
    await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:write'", [handler])
    try { expect((await saveResults(instance, payload)).body.data.updated).toEqual([]) }
    finally { await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:write')", [handler]) }
    expect((await saveResults(instance, payload)).body.data.updated).toEqual([row.id])
    await q('UPDATE approval_assignments SET entry_epoch=entry_epoch+1 WHERE instance_id=$1 AND is_active=TRUE', [instance])
    await expect(product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
    const stale = await saveResults(instance, { ...payload, operationId: randomUUID() })
    expect(stale.body.data.failed[0].code).toBe('BATCH_HANDLER_CHANGED')
    expect((await versions([row.id]))[0].version).toBe(row.version + 1)
    await configure([])
  })

  it.each(['permission', 'account'])('holds %s authority through the handler wait and source commit', async kind => {
    const { instance, context } = await resultBatch([records[0]])
    const row = (await versions([records[0]]))[0]
    let entered!: () => void; let release!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const original = ApprovalProductService.prototype.batchResultHandler
    const spy = vi.spyOn(ApprovalProductService.prototype, 'batchResultHandler').mockImplementation(async function (...args) {
      if (args[1] === instance && args[3]) { entered(); await gate }
      return original.apply(this, args)
    })
    const revoker = new Client({ connectionString: process.env.DATABASE_URL })
    await revoker.connect()
    const pid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const saving = saveResults(instance, { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values('Authority locked') }] }).then(value => value)
    let revoke: Promise<unknown> | undefined
    try {
      await Promise.race([reached, new Promise((_, reject) => setTimeout(() => reject(new Error('handler guard not reached')), 5000))])
      revoke = revoker.query(kind === 'permission' ? "DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='approvals:act'" : 'UPDATE users SET is_active=FALSE WHERE id=$1', [handler])
      await vi.waitFor(async () => expect((await q('SELECT cardinality(pg_blocking_pids($1)) AS blocked', [pid])).rows[0].blocked).toBeGreaterThan(0))
      release()
      expect((await saving).body.data.updated).toEqual([row.id])
      await revoke
      const after = (await versions([row.id]))[0]
      const refused = await saveResults(instance, { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: after.version, data: values('After revocation') }] })
      expect(refused.body.data?.updated ?? []).toEqual([])
      expect((await versions([row.id]))[0].version).toBe(row.version + 1)
    } finally {
      release(); await saving; await revoke; spy.mockRestore(); await revoker.end()
      await q('UPDATE users SET is_active=TRUE WHERE id=$1', [handler])
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'approvals:act') ON CONFLICT DO NOTHING", [handler])
      await configure([])
    }
  }, 15000)

  it('returns editable IDs and saved IDs in the selected batch order even after reverse-order writes', async () => {
    try {
      for (const ids of [[records[1], records[0]], [records[0], records[1]]]) {
        const { instance, context } = await resultBatch(ids)
        expect(context.rows.map((row: { id: string }) => row.id)).toEqual(ids)
        expect(context.handling.editableRecordIds).toEqual(ids)
        const rows = context.rows.slice().reverse().map(({ id, version }: { id: string; version: number }) => ({ id, version, data: values() }))
        const saved = await saveResults(instance, { operationId: randomUUID(), ...context.handling.round, rows })
        expect(saved.body.data.failed).toEqual([])
        expect((await stageContext(instance)).handling.savedRecordIds).toEqual(ids)
      }
    } finally { await configure([]) }
  })

  it('honors explicit row write grants for own-only handlers and rechecks revocation transactionally', async () => {
    const { instance, context } = await resultBatch([records[0], records[1]])
    await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='multitable:write'", [handler])
    await q("INSERT INTO spreadsheet_permissions(sheet_id,subject_type,subject_id,perm_code) VALUES($1,'user',$2,'spreadsheet:write-own')", [sheet, handler])
    for (const recordId of records.slice(0, 2)) await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'write')", [sheet, recordId, handler])
    try {
      expect((await stageContext(instance)).handling.editableRecordIds).toEqual(records.slice(0, 2))
      const rows = await versions(records.slice(0, 2))
      const payload = (row: typeof rows[number]) => ({ operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values('Explicit grant') }] })
      const granted = await saveResults(instance, payload(rows[0]))
      expect(granted.body.data, JSON.stringify(granted.body)).toEqual({ updated: [rows[0].id], failed: [] })
      const original = RecordWriteService.prototype.patchRecords
      const spy = vi.spyOn(RecordWriteService.prototype, 'patchRecords').mockImplementationOnce(async function (input) {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2', [sheet, rows[1].id])
        return original.call(this, input)
      })
      try {
        expect((await saveResults(instance, payload(rows[1]))).body.data.updated).toEqual([])
        expect((await versions([rows[1].id]))[0].version).toBe(rows[1].version)
      } finally { spy.mockRestore() }
    } finally {
      await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheet])
      await q('DELETE FROM spreadsheet_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet, handler])
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'multitable:write') ON CONFLICT DO NOTHING", [handler])
      await configure([])
    }
  })

  it('honors source record locks, hidden fields and the frozen writable column set', async () => {
    const { instance, context, groupId } = await resultBatch([records[0]])
    const row = (await versions([records[0]]))[0]
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values() }] }
    const outside = await saveResults(instance, { ...payload, rows: [{ ...payload.rows[0], data: { ...values(), [titleField]: 'Not a result column' } }] })
    expect(outside.body.data.failed[0].code).toBe('BATCH_RESULT_SCOPE')
    expect((await saveResults(instance, { ...payload, rows: [{ ...payload.rows[0], id: records[1] }] })).status).toBe(400)
    await q('UPDATE meta_records SET locked=TRUE,locked_by=$2 WHERE id=$1', [row.id, sender])
    try { expect((await saveResults(instance, payload)).body.data.updated).toEqual([]) }
    finally { await q('UPDATE meta_records SET locked=FALSE,locked_by=NULL WHERE id=$1', [row.id]) }
    await q('UPDATE meta_fields SET property=\'{"hidden":true}\'::jsonb WHERE id=$1', [resultField])
    try {
      expect((await saveResults(instance, payload)).body.data.updated).toEqual([])
      const hidden = await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
      expect(hidden.body.data.handling.fields.map((field: { id: string }) => field.id)).not.toContain(resultField)
      expect(hidden.body.data.handling.editableRecordIds).toEqual([])
      expect(hidden.body.data.rows[0].data).not.toHaveProperty(resultField)
    } finally { await q('UPDATE meta_fields SET property=\'{}\'::jsonb WHERE id=$1', [resultField]); await configure([]) }
    expect((await versions([row.id]))[0].version).toBe(row.version)
    expect((await q('SELECT * FROM multitable_batch_results WHERE group_id=$1', [groupId])).rows).toEqual([])
  })

  it('serializes concurrent saves of the same row without duplicate writes', async () => {
    const { instance, context } = await resultBatch([records[0]])
    const row = (await versions([records[0]]))[0]
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: [{ id: row.id, version: row.version, data: values() }] }
    const responses = await Promise.all([saveResults(instance, payload), saveResults(instance, payload)])
    for (const response of responses) expect(response.body.data.updated, JSON.stringify(response.body)).toEqual([row.id])
    expect((await versions([row.id]))[0].version).toBe(row.version + 1)
    await configure([])
  })

  const ownerBody = () => ({ templateId: ownerTemplateId, formData: { request_details: 'Different owners per batch' } })
  async function ownerConfig(enabled = true) {
    const current = (await request(app).get(configUrl())).body.data
    const response = await request(app).put(configUrl()).send({ version: current.version, fields: [], workflow: enabled
      ? { templateId: ownerTemplateId, ownerFieldId: ownerField, groupFieldIds: [ownerField] }
      : { templateId: null, ownerFieldId: null, groupFieldIds: [] } })
    expect(response.status, JSON.stringify(response.body)).toBe(200)
  }
  async function seedOwners(values = [[handler], [handler], [stranger], [stranger]]) {
    for (const [i, owners] of values.entries()) await q('UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2],$3::jsonb),version=version+1 WHERE id=$1', [records[i], ownerField, JSON.stringify(owners)])
  }
  const routePreview = async (plan: { id: string; groups: Array<{ id: string }> }, groupIds = plan.groups.map(group => group.id)) => request(app).post(`${root}/batch-pushes/${plan.id}/route-preview`).send({ ...await withDefinition(ownerBody()) as object, groupIds })

  it('configures owner routing, previews each group and creates different real handler seats', async () => {
    await seedOwners(); await ownerConfig()
    const settings = await request(app).get(`${root}/sheets/${sheet}/batch-push-settings`).set('x-test-user', handler)
    expect(settings.body.data).toMatchObject({ templateId: ownerTemplateId, ownerFieldId: ownerField, groupFieldIds: [ownerField] })
    const plan = await preview([ownerField])
    expect(plan.groups.map((group: { ownerIds: string[] }) => group.ownerIds)).toEqual([[handler], [stranger]])
    const routes = await routePreview(plan)
    expect(routes.status, JSON.stringify(routes.body)).toBe(200)
    expect(routes.body.data.map((item: { preview: { route: Array<{ assignees: Array<{ id: string }> }> } }) => item.preview.route[0].assignees.map(actor => actor.id))).toEqual([[handler], [stranger]])
    // Changing table defaults after preview cannot redirect the existing plan.
    await ownerConfig(false)
    const instances: string[] = []
    for (const [index, group] of plan.groups.entries()) {
      const response = await send(plan.id, group.id, ownerBody())
      expect(response.status, JSON.stringify(response.body)).toBe(200)
      const instance = response.body.data.groups[index].instanceId; instances.push(instance)
      const seats = await q('SELECT assignee_id FROM approval_assignments WHERE instance_id=$1 AND is_active=TRUE', [instance])
      expect(seats.rows.map(row => row.assignee_id)).toEqual([index === 0 ? handler : stranger])
      expect((await q('SELECT form_snapshot FROM approval_instances WHERE id=$1', [instance])).rows[0].form_snapshot[BATCH_OWNER_FIELD]).toEqual(index === 0 ? [handler] : [stranger])
    }
    await expect(product.dispatchAction(instances[0], { action: 'handle' }, { userId: stranger, roles: ['user'] })).rejects.toMatchObject({ statusCode: 403 })
    await expect(product.dispatchAction(instances[0], { action: 'handle', fieldWrites: { [BATCH_OWNER_FIELD]: [stranger] } }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ statusCode: 403 })
    expect((await product.dispatchAction(instances[0], { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('approved')
    expect((await product.dispatchAction(instances[1], { action: 'handle' }, { userId: stranger, roles: ['user'] })).status).toBe('approved')
    await expect(db!.transaction().execute(trx => downWorkflow(trx as unknown as Kysely<unknown>))).rejects.toThrow('Cannot downgrade after batch workflow configuration or owner snapshots')
  })

  it('rejects owner overrides, empty or mixed owner groups, inactive owners and changed ownership', async () => {
    await seedOwners(); await ownerConfig()
    try {
      const together = await preview()
      expect((await routePreview(together)).body.error.code).toBe('BATCH_OWNER_REQUIRED')
      const plan = await preview([ownerField])
      const forged = await send(plan.id, plan.groups[0].id, { ...ownerBody(), formData: { request_details: 'forged', [BATCH_OWNER_FIELD]: [sender] } })
      expect(forged.body.error.code).toBe('BATCH_OWNER_SERVER_MANAGED')
      expect((await send(plan.id, plan.groups[0].id, body())).body.error.code).toBe('BATCH_OWNER_TEMPLATE')
      await q('UPDATE users SET is_active=FALSE WHERE id=$1', [handler])
      try { expect((await routePreview(plan, [plan.groups[0].id])).body.error.code).toBe('BATCH_OWNER_UNAVAILABLE') }
      finally { await q('UPDATE users SET is_active=TRUE WHERE id=$1', [handler]) }
      await q('UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2],$3::jsonb),version=version+1 WHERE id=$1', [records[0], ownerField, JSON.stringify([stranger])])
      expect((await send(plan.id, plan.groups[0].id, ownerBody())).body.error.code).toBe('BATCH_OWNER_CHANGED')
      expect((await request(app).post(`${root}/batch-pushes/${plan.id}/groups/${plan.groups[0].id}/refresh`).send({})).body.error.code).toBe('BATCH_OWNER_CHANGED')
      expect((await send(plan.id, plan.groups[1].id, ownerBody())).status).toBe(200)
      await seedOwners([[], [], [stranger], [stranger]])
      const empty = await preview([ownerField])
      expect((await routePreview(empty, [empty.groups[0].id])).body.error.code).toBe('BATCH_OWNER_REQUIRED')
      expect((await routePreview(empty, [empty.groups[1].id])).status).toBe(200)
    } finally { await ownerConfig(false) }
  })

  it('requires a compatible published workflow and freezes its definition through instance binding', async () => {
    await seedOwners(); await ownerConfig()
    try {
      const current = (await request(app).get(configUrl())).body.data
      const invalid = await request(app).put(configUrl()).send({ version: current.version, fields: [], workflow: { templateId, ownerFieldId: ownerField, groupFieldIds: [ownerField] } })
      expect(invalid.body.error.code).toBe('BATCH_OWNER_CONFIG_INVALID')
      const plan = await preview([ownerField])
      const original = ApprovalProductService.prototype.createApproval
      const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
        await product.updateTemplate(ownerTemplateId, { name: 'Republished owner workflow' })
        await product.publishTemplate(ownerTemplateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
        return original.apply(this, args)
      })
      try {
        expect((await send(plan.id, plan.groups[0].id, ownerBody())).body.error.code).toBe('BATCH_WORKFLOW_CHANGED')
        expect((await q('SELECT instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0].instance_id).toBeNull()
      } finally { spy.mockRestore() }
      const fresh = await preview([ownerField])
      expect((await send(fresh.id, fresh.groups[0].id, ownerBody())).status).toBe(200)
    } finally { await ownerConfig(false) }
  })

  it('keeps a multi-person owner set together and requires all of its handler seats', async () => {
    await seedOwners([[handler, stranger], [stranger, handler], [handler], [handler]]); await ownerConfig()
    try {
      const plan = await preview([ownerField])
      expect(plan.groups.map((group: { records: unknown[] }) => group.records.length)).toEqual([2, 2])
      const response = await send(plan.id, plan.groups[0].id, ownerBody())
      expect(response.status, JSON.stringify(response.body)).toBe(200)
      const instance = response.body.data.groups[0].instanceId
      expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('pending')
      expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: stranger, roles: ['user'] })).status).toBe('approved')
    } finally { await ownerConfig(false) }
  })

  const dryUrl = () => `${root}/sheets/${sheet}/batch-workflow-dry-run`
  async function dryBody(useOwners = false) {
    const config = (await request(app).get(configUrl())).body.data
    const selected = useOwners ? ownerTemplateId : templateId
    const form = await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${selected}`)
    expect(form.status).toBe(200)
    return { templateId: selected, formData: { request_details: 'Read-only rehearsal' }, configVersion: config.version, definitionId: form.body.data.definitionId, recordIds: records }
  }
  async function dryFootprint() {
    return {
      records: (await q('SELECT id,version,data,updated_at FROM meta_records WHERE sheet_id=$1 ORDER BY id', [sheet])).rows,
      config: (await q('SELECT * FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheet])).rows,
      plans: (await q('SELECT * FROM multitable_batch_pushes WHERE sheet_id=$1 ORDER BY id', [sheet])).rows,
      groups: (await q('SELECT g.* FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id WHERE p.sheet_id=$1 ORDER BY g.id', [sheet])).rows,
      instances: (await q('SELECT id,status,version,updated_at FROM approval_instances WHERE template_id=ANY($1::uuid[]) ORDER BY id', [[templateId, ownerTemplateId]])).rows,
    }
  }

  it('rehearses one combined batch or owner groups without creating any batch, instance or source write', async () => {
    await ownerConfig(false); await configure()
    const create = vi.spyOn(ApprovalProductService.prototype, 'createApproval')
    try {
      const input = await dryBody(); const before = await dryFootprint()
      const together = await request(app).post(dryUrl()).send(input)
      expect(together.status, JSON.stringify(together.body)).toBe(200)
      expect(together.body.data.groups).toHaveLength(1)
      expect(together.body.data.groups[0].recordIds).toEqual(records)
      expect(together.body.data.groups[0].preview.route[0].assignees.map((person: { id: string }) => person.id)).toContain(handler)
      expect(together.body.data.resultFields.map((field: { id: string }) => field.id)).toEqual([resultField, countField, flagField])
      expect(await dryFootprint()).toEqual(before)
      await seedOwners(); await ownerConfig()
      const groupedInput = await dryBody(true); const groupedBefore = await dryFootprint()
      for (let repeat = 0; repeat < 2; repeat++) {
        const grouped = await request(app).post(dryUrl()).send(groupedInput)
        expect(grouped.status, JSON.stringify(grouped.body)).toBe(200)
        expect(grouped.body.data.groups.map((group: { recordIds: string[] }) => group.recordIds)).toEqual([records.slice(0, 2), records.slice(2)])
        expect(grouped.body.data.groups.map((group: { preview: { route: Array<{ assignees: Array<{ id: string }> }> } }) => group.preview.route[0].assignees[0].id)).toEqual([handler, stranger])
      }
      expect(await dryFootprint()).toEqual(groupedBefore)
      expect(create).not.toHaveBeenCalled()
    } finally { create.mockRestore(); await ownerConfig(false) }
  })

  it('reports invalid owner groups alongside valid previews without filling missing owners', async () => {
    await seedOwners([[], [handler], [stranger], [stranger]]); await ownerConfig()
    try {
      const input = await dryBody(true); const before = await dryFootprint()
      const result = await request(app).post(dryUrl()).send(input)
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(result.body.data.groups).toHaveLength(3)
      expect(result.body.data.groups[0]).toMatchObject({ recordIds: [records[0]], preview: null, error: { code: 'BATCH_OWNER_REQUIRED' } })
      expect(result.body.data.groups.slice(1).every((group: { error: unknown; preview: unknown }) => !group.error && group.preview)).toBe(true)
      expect(await dryFootprint()).toEqual(before)
    } finally { await ownerConfig(false) }
  })

  it('fences rehearsal configuration, source scope, owner overrides and automation-management authority', async () => {
    await seedOwners(); await ownerConfig()
    try {
      const input = await dryBody(true)
      expect((await request(app).post(dryUrl()).send({ ...input, recordIds: [records[0], records[0]] })).status).toBe(400)
      expect((await request(app).post(dryUrl()).send({ ...input, recordIds: Array.from({ length: 21 }, (_, i) => 'sample-' + i) })).status).toBe(400)
      expect((await request(app).post(dryUrl()).send({ ...input, recordIds: ['not-in-this-sheet'] })).status).toBe(404)
      expect((await request(app).post(dryUrl()).send({ ...input, configVersion: input.configVersion - 1 })).body.error.code).toBe('BATCH_CONFIG_CHANGED')
      expect((await request(app).post(dryUrl()).send({ ...input, definitionId: randomUUID() })).body.error.code).toBe('BATCH_WORKFLOW_CHANGED')
      expect((await request(app).post(dryUrl()).send({ ...input, templateId })).status).toBe(400)
      expect((await request(app).post(dryUrl()).send({ ...input, formData: { ...input.formData, [BATCH_OWNER_FIELD]: [sender] } })).body.error.code).toBe('BATCH_OWNER_SERVER_MANAGED')
      expect((await request(app).post(dryUrl()).set('x-test-user', stranger).send(input)).status).toBe(403)
      await q('UPDATE meta_fields SET property=\'{"hidden":true}\'::jsonb WHERE id=$1', [ownerField])
      expect((await request(app).post(dryUrl()).send(input)).body.error.code).toBe('BATCH_WORKFLOW_FIELD_UNAVAILABLE')
    } finally { await q('UPDATE meta_fields SET property=\'{}\'::jsonb WHERE id=$1', [ownerField]); await ownerConfig(false) }
  })

  it('uses the published form while a newer draft exists, and rejects a republish during the rehearsal', async () => {
    await ownerConfig(false)
    const original = await product.getTemplate(templateId)
    await product.updateTemplate(templateId, { formSchema: { fields: [{ id: 'draft_only', type: 'text', label: 'Unpublished field', required: true }] } })
    try {
      const form = await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${templateId}`)
      expect(form.body.data.template.servedVersionId).toBe(original!.activeVersionId)
      expect(form.body.data.template.latestVersionId).not.toBe(original!.activeVersionId)
      expect(form.body.data.template.formSchema.fields[0].id).toBe('request_details')
      const input = await dryBody()
      expect((await request(app).post(dryUrl()).send(input)).status).toBe(200)
    } finally { await product.updateTemplate(templateId, { formSchema: original!.formSchema }) }
    const input = await dryBody()
    const native = ApprovalProductService.prototype.previewApprovalRoute
    const spy = vi.spyOn(ApprovalProductService.prototype, 'previewApprovalRoute').mockImplementationOnce(async function (...args) {
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
      return native.apply(this, args)
    })
    try { expect((await request(app).post(dryUrl()).send(input)).body.error.code).toBe('BATCH_WORKFLOW_CHANGED') }
    finally { spy.mockRestore() }
  })

  it('rejects source changes during preview and returns readable per-group validation failures', async () => {
    await ownerConfig(false)
    const input = await dryBody()
    const invalid = await request(app).post(dryUrl()).send({ ...input, formData: {} })
    expect(invalid.status).toBe(200)
    expect(invalid.body.data.groups[0]).toMatchObject({ preview: null, error: { code: 'BATCH_DRY_RUN_ROUTE_FAILED' } })
    const native = ApprovalProductService.prototype.previewApprovalRoute
    const spy = vi.spyOn(ApprovalProductService.prototype, 'previewApprovalRoute').mockImplementationOnce(async function (...args) {
      await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [records[0]])
      return native.apply(this, args)
    })
    try { expect((await request(app).post(dryUrl()).send(input)).body.error.code).toBe('BATCH_DRY_RUN_SOURCE_CHANGED') }
    finally { spy.mockRestore() }
  })

  async function stagedWorkflow(run: (configureStage: (byNode: Record<string, Array<{ id: string; required: boolean }>>, fields?: Array<{ id: string; required: boolean }>) => Promise<unknown>) => Promise<void>, joint = false) {
    const original = await product.getTemplate(templateId)
    const nodes = ['handle', 'inspect', 'finish-results'].map(key => ({ key, type: 'handler' as const, name: key, config: { handlerMode: 'all' as const, assigneeSources: [{ kind: 'static_user' as const, userIds: joint ? [handler, stranger] : [handler] }] } }))
    await product.updateTemplate(templateId, { approvalGraph: { nodes: [{ key: 'start', type: 'start', name: 'Start', config: {} }, ...nodes, { key: 'end', type: 'end', name: 'End', config: {} }],
      edges: ['start', 'handle', 'inspect', 'finish-results'].map((source, i) => ({ key: 'step-' + i, source, target: ['handle', 'inspect', 'finish-results', 'end'][i] })) } })
    await product.publishTemplate(templateId, { policy: { allowRevoke: true, handlerDedup: joint ? 'none' : 'adjacent' } })
    const form = (await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${templateId}`)).body.data
    try {
      await run(async (byNode, fields = [{ id: resultField, required: true }]) => {
        const current = (await request(app).get(configUrl())).body.data
        const saved = await request(app).put(configUrl()).send({ version: current.version, fields,
          workflow: { templateId, ownerFieldId: null, groupFieldIds: [] }, handlerResults: { definitionId: form.definitionId, byNode } })
        expect(saved.status, JSON.stringify(saved.body)).toBe(200)
        return saved.body.data
      })
    } finally {
      const current = (await request(app).get(configUrl())).body.data
      const cleared = await request(app).put(configUrl()).send({ version: current.version, fields: [], workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] }, handlerResults: null })
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
      await product.updateTemplate(templateId, { approvalGraph: original!.approvalGraph })
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    }
  }
  async function stageBatch(ids = records.slice(0, 2)) {
    const plan = await preview([], ids)
    const response = await send(plan.id, plan.groups[0].id)
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    return { instance: response.body.data.groups[0].instanceId as string, plan }
  }
  it('previews one coherent configuration revision while a manager saves another', async () => {
    await stagedWorkflow(async configureStage => {
      await configureStage({ inspect: [{ id: countField, required: false }] })
      const prior = (await request(app).get(configUrl())).body.data
      let entered!: () => void; let release!: () => void
      const reached = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const pool = poolManager.get(); const original = pool.transaction.bind(pool)
      const spy = vi.spyOn(pool, 'transaction').mockImplementation((async handler => original(async client => handler({ ...client,
        query: async (sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params)
          if (sql === 'SELECT workflow FROM multitable_batch_result_configs WHERE sheet_id=$1' && params?.[0] === sheet) { entered(); await gate }
          return result
        },
      }))) as typeof pool.transaction)
      const editor = new Client({ connectionString: process.env.DATABASE_URL })
      await editor.connect(); await editor.query('BEGIN')
      const pid = (await editor.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const pending = preview()
      let mutation: Promise<unknown> | undefined
      try {
        await Promise.race([reached, new Promise((_, reject) => setTimeout(() => reject(new Error('configuration read not reached')), 5000))])
        mutation = (async () => {
          await editor.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-result-config:' + sheet])
          await editor.query("UPDATE multitable_batch_result_configs SET workflow=jsonb_set(workflow,'{groupFieldIds}',$2::jsonb),version=version+1 WHERE sheet_id=$1", [sheet, JSON.stringify([projectField])])
          await editor.query('COMMIT')
        })()
        await vi.waitFor(async () => expect((await q('SELECT cardinality(pg_blocking_pids($1)) AS blocked', [pid])).rows[0].blocked).toBeGreaterThan(0))
        release()
        const plan = await pending
        expect(plan.workflow).toMatchObject({ groupFieldIds: [], resultConfigVersion: prior.version })
        await mutation
        const next = await preview()
        expect(next.workflow).toMatchObject({ groupFieldIds: [projectField], resultConfigVersion: prior.version + 1 })
      } finally { release(); await pending; await mutation; await editor.query('ROLLBACK'); await editor.end(); spy.mockRestore() }
    })
  }, 15000)
  const stageContext = async (instance: string, actorId = handler) => (await request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', actorId)).body.data
  async function stageSave(instance: string, data: Record<string, unknown>, ids = records.slice(0, 2), actorId = handler) {
    const context = await stageContext(instance, actorId)
    const rows = await versions(ids)
    const payload = { operationId: randomUUID(), ...context.handling.round, rows: rows.map(row => ({ id: row.id, version: row.version, data })) }
    const saved = await request(app).post(`${root}/batch-push-context/${instance}/results`).set('x-test-user', actorId).send(payload)
    expect(saved.status, saved.text).toBe(200)
    expect(saved.body.data.updated, JSON.stringify(saved.body)).toEqual(ids)
    return payload
  }

  it('uses inherited, per-handler and empty result lists; dedup never skips a fresh optional-result round', async () => {
    await stagedWorkflow(async configureStage => {
      await configureStage({ inspect: [{ id: countField, required: false }], 'finish-results': [] })
      const dry = await request(app).post(dryUrl()).send(await dryBody())
      expect(dry.body.data.handlerResultSteps.map((step: { fields: Array<{ id: string }> }) => step.fields.map(field => field.id))).toEqual([[resultField], [countField], []])
      const { instance } = await stageBatch()
      const first = await stageContext(instance)
      expect(first.handling.fields.map((field: { id: string }) => field.id)).toEqual([resultField])
      const old = await stageSave(instance, { [resultField]: 'First stage complete' })
      expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('pending')
      const second = await stageContext(instance)
      expect(second.handling.round.nodeKey).toBe('inspect')
      expect(second.handling.savedRecordIds).toEqual([])
      expect(second.handling.fields.map((field: { id: string }) => field.id)).toEqual([countField])
      await expect(product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
      const stale = await saveResults(instance, { ...old, operationId: randomUUID() })
      expect(stale.body.data.updated).toEqual([])
      expect(stale.body.data.failed[0].code).toBe('BATCH_HANDLER_CHANGED')
      const sibling = await saveResults(instance, { operationId: randomUUID(), ...second.handling.round, rows: (await versions(records.slice(0, 2))).map(row => ({ ...row, data: { [resultField]: 'Wrong stage column' } })) })
      expect(sibling.body.data.failed[0].code).toBe('BATCH_RESULT_SCOPE')
      await stageSave(instance, { [countField]: null })
      expect((await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).status).toBe('approved')
      const auto = (await q("SELECT metadata FROM approval_records WHERE instance_id=$1 AND action='handle'", [instance])).rows
      expect(auto.some(row => row.metadata.nodeKey === 'finish-results' && row.metadata.autoHandled === true)).toBe(true)
      expect(auto.some(row => row.metadata.nodeKey === 'inspect' && row.metadata.autoHandled === true)).toBe(false)
      await expect(db!.transaction().execute(trx => downHandlerResults(trx as unknown as Kysely<unknown>))).rejects.toThrow('Cannot downgrade after per-handler batch result configuration or snapshots')
    })
  })

  it('shares receipts between joint handlers but requires fresh per-node saves and every native seat', async () => {
    await stagedWorkflow(async configureStage => {
      await configureStage({ inspect: [{ id: countField, required: true }], 'finish-results': [] })
      const { instance } = await stageBatch()
      await stageSave(instance, { [resultField]: 'Owner one' }, [records[0]])
      await expect(product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
      await stageSave(instance, { [resultField]: 'Owner two' }, [records[1]], stranger)
      await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })
      expect((await stageContext(instance, stranger)).handling.round.nodeKey).toBe('handle')
      await product.dispatchAction(instance, { action: 'handle' }, { userId: stranger, roles: ['user'] })
      expect((await stageContext(instance)).handling.savedRecordIds).toEqual([])
      await stageSave(instance, { [countField]: 0 })
      for (const actorId of [handler, stranger]) await product.dispatchAction(instance, { action: 'handle' }, { userId: actorId, roles: ['user'] })
      expect((await stageContext(instance)).handling).toBeNull()
      for (const actorId of [handler, stranger]) await product.dispatchAction(instance, { action: 'handle' }, { userId: actorId, roles: ['user'] })
      expect((await q('SELECT status FROM approval_instances WHERE id=$1', [instance])).rows[0].status).toBe('approved')
    }, true)
  })

  async function independentWorkflow(run: () => Promise<void>) {
    const original = await product.getTemplate(templateId)
    const graph = {
      nodes: [
        { key: 'start', type: 'start' as const, config: {} },
        { key: 'handle', type: 'handler' as const, name: 'Independent review', config: {
          assigneeSources: [{ kind: 'static_user' as const, userIds: [handler, stranger] }],
          handlerMode: 'all' as const, handlerWorkMode: 'independent' as const,
          fieldPermissions: [{ fieldId: 'request_details', access: 'required' as const }],
        } },
        { key: 'end', type: 'end' as const, config: {} },
      ],
      edges: [{ key: 'begin', source: 'start', target: 'handle' }, { key: 'finish', source: 'handle', target: 'end' }],
    }
    try {
      await product.updateTemplate(templateId, { approvalGraph: graph })
      await expect(product.publishTemplate(templateId, { policy: { allowRevoke: true, handlerDedup: 'historical' } }))
        .rejects.toMatchObject({ code: 'APPROVAL_HANDLER_CONFIG_INVALID' })
      await product.publishTemplate(templateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
      await run()
    } finally {
      await configure([])
      await product.updateTemplate(templateId, { approvalGraph: original!.approvalGraph })
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    }
  }

  it('gives both independent handlers the original list, isolates drafts and skips, and accepts simultaneous submissions once', async () => {
    await independentWorkflow(async () => {
      const ids = records.slice(0, 3)
      const source = await versions(ids)
      await configure([{ id: resultField, required: true }])
      const { instance } = await stageBatch(ids)
      const bridge = new ApprovalBridgeService()
      const participants = [handler, stranger]
      const actor = (userId: string) => ({ userId, roles: ['user'] })
      const [b, c] = await Promise.all(participants.map(id => stageContext(instance, id)))
      expect(b.rows).toHaveLength(3)
      expect(c.rows).toEqual(b.rows)
      expect(b.handling).toMatchObject({ independent: true, savedRecordIds: [], skippedRecordIds: [] })
      expect(c.handling).toEqual(b.handling)
      const original = await bridge.getApproval(instance, handler)
      expect(original?.handlerWorkMode).toBe('independent')
      expect(original?.version).toEqual(expect.any(Number))
      const expectedVersion = original!.version!
      await expect(product.dispatchAction(instance, { action: 'transfer', targetUserId: stranger }, actor(handler)))
        .rejects.toMatchObject({ code: 'APPROVAL_HANDLER_DUPLICATE_PARTICIPANT' })
      const personal = (name: string, skipIndex: number) => ({
        operationId: randomUUID(), ...b.handling.round,
        rows: source.map(({ id, version }, i) => i === skipIndex
          ? { id, version, data: {}, skip: true } : { id, version, data: { [resultField]: name } }),
      })
      const first = personal('Review B', 1)
      const saved = await saveResults(instance, first)
      expect(saved.body.data.updated, saved.text).toEqual(ids)
      expect((await saveResults(instance, first)).body.data.updated).toEqual(ids)
      const loaded = await stageContext(instance)
      expect(loaded.handling).toMatchObject({ savedRecordIds: [ids[0], ids[2]], skippedRecordIds: [ids[1]],
        personalResults: { [ids[0]]: { [resultField]: 'Review B' } } })
      expect((await stageContext(instance, stranger))).toEqual(c)
      await expect(product.dispatchAction(instance, { action: 'handle' }, actor(stranger))).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
      await expect(product.dispatchAction(instance, { action: 'handle' }, actor(handler))).rejects.toMatchObject({ code: 'APPROVAL_HANDLER_REQUIRED_FIELD_EMPTY' })
      const edit = { operationId: randomUUID(), ...b.handling.round,
        rows: [{ ...first.rows[0], data: { [resultField]: 'Revised B' }, previousOperationId: first.operationId }] }
      expect((await saveResults(instance, edit)).body.data.updated).toEqual([ids[0]])
      const stale = await saveResults(instance, { ...edit, operationId: randomUUID() })
      expect(stale.text).toContain('BATCH_PERSONAL_RESULT_CHANGED')
      expect((await saveResults(instance, personal('Review C', 0), stranger)).body.data.updated).toEqual(ids)
      expect((await stageContext(instance, stranger)).handling.skippedRecordIds).toEqual([ids[0]])
      const complete = (id: string) => product.dispatchAction(instance,
        { action: 'handle', handlerVersion: expectedVersion, fieldWrites: { request_details: id === handler ? 'B reply' : 'C reply' } }, actor(id))
      await expect(product.dispatchAction(instance, { action: 'handle', handlerVersion: expectedVersion + 1 }, actor(handler)))
        .rejects.toMatchObject({ code: 'APPROVAL_VERSION_CONFLICT' })
      await Promise.all(participants.map(complete))
      await expect(complete(handler)).rejects.toMatchObject({ code: 'APPROVAL_VERSION_CONFLICT' })
      const detail = await bridge.getApproval(instance, sender)
      expect(detail?.status).toBe('approved')
      expect(detail?.formSnapshot).toMatchObject({ request_details: 'Synthetic batch' })
      expect(detail?.independentHandlerResults).toHaveLength(2)
      expect(detail?.independentHandlerResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ actorId: handler, values: { request_details: 'B reply' } }),
        expect.objectContaining({ actorId: stranger, values: { request_details: 'C reply' } }),
      ]))
      const summary = (await stageContext(instance, sender)).independentResults
      expect(summary).toHaveLength(2)
      expect(summary.find((item: { actorId: string }) => item.actorId === handler).rows).toEqual([
        { id: ids[0], data: { [resultField]: 'Revised B' } }, { id: ids[1], data: {}, skip: true },
        { id: ids[2], data: { [resultField]: 'Review B' } },
      ])
      expect(summary.find((item: { actorId: string }) => item.actorId === stranger).rows[0]).toMatchObject({ skip: true })
      expect(await versions(ids)).toEqual(source)
      await q('UPDATE meta_fields SET property=$2::jsonb WHERE id=$1', [resultField, JSON.stringify({ hidden: true })])
      try {
        const redacted = (await stageContext(instance, sender)).independentResults
        expect(redacted).toHaveLength(2)
        expect(JSON.stringify(redacted)).not.toContain(resultField)
      } finally { await q("UPDATE meta_fields SET property='{}'::jsonb WHERE id=$1", [resultField]) }
      const events = await q("SELECT metadata->'aggregateComplete' AS done FROM approval_records WHERE instance_id=$1 AND action='handle' ORDER BY id", [instance])
      expect(events.rows).toEqual([{ done: false }, { done: true }])
    })
  }, 20000)

  it('requires an explicit check or skip per person even with no result columns, allowing either person to finish first', async () => {
    await independentWorkflow(async () => {
      await configure([])
      const { instance } = await stageBatch()
      const source = await versions(records.slice(0, 2))
      const finish = (userId: string) => product.dispatchAction(instance, { action: 'handle', fieldWrites: { request_details: 'Reviewed' } }, { userId, roles: ['user'] })
      for (const userId of [stranger, handler]) {
        const context = await stageContext(instance, userId)
        expect(context.handling.savedRecordIds).toEqual([])
        await expect(finish(userId)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        const saved = await saveResults(instance, { operationId: randomUUID(), ...context.handling.round,
          rows: source.map(({ id, version }, i) => ({ id, version, data: {}, ...(i ? { skip: true } : {}) })) }, userId)
        expect(saved.body.data.updated, saved.text).toHaveLength(2)
        await finish(userId)
        const detail = await new ApprovalBridgeService().getApproval(instance, sender)
        expect(detail?.status).toBe(userId === stranger ? 'pending' : 'approved')
      }
      expect(await versions(records.slice(0, 2))).toEqual(source)
    })
  })

  it('preserves scoped mappings for old config clients, rejects invalid scopes and fences config drift before binding', async () => {
    await stagedWorkflow(async configureStage => {
      await configureStage({ inspect: [{ id: countField, required: true }] })
      const current = (await request(app).get(configUrl())).body.data
      for (const byNode of [{ start: [] }, { inspect: [{ id: countField, required: true }, { id: countField, required: false }] }, { inspect: [{ id: ownerField, required: true }] }]) {
        const invalid = await request(app).put(configUrl()).send({ version: current.version, fields: current.fields.map(({ id, required }: { id: string; required: boolean }) => ({ id, required })), handlerResults: { definitionId: current.handlerResults.definitionId, byNode } })
        expect(invalid.status, JSON.stringify(invalid.body)).toBe(400)
      }
      const plan = await preview([], [records[0]])
      const legacy = await request(app).put(configUrl()).send({ version: current.version, fields: [{ id: flagField, required: false }] })
      expect(legacy.status).toBe(200)
      expect(legacy.body.data.handlerResults).toEqual(current.handlerResults)
      const stale = await send(plan.id, plan.groups[0].id)
      expect(stale.body.error.code).toBe('BATCH_RESULT_CONFIG_CHANGED')
      expect((await q('SELECT instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0].instance_id).toBeNull()
      const { instance } = await stageBatch([records[0]])
      await configureStage({ inspect: [] }, [])
      expect((await stageContext(instance)).handling.fields.map((field: { id: string }) => field.id)).toEqual([flagField])
      await stageSave(instance, { [flagField]: false }, [records[0]])
      await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })
      expect((await stageContext(instance)).handling.fields.map((field: { id: string }) => field.id)).toEqual([countField])
      await product.publishTemplate(templateId, { policy: { allowRevoke: true, handlerDedup: 'adjacent' } })
      const oldConfig = await request(app).post(`${root}/sheets/${sheet}/batch-pushes/preview`).send({ operationId: randomUUID(), recordIds: [records[0]], groupFieldIds: [] })
      expect(oldConfig.body.error.code).toBe('BATCH_HANDLER_CONFIG_CHANGED')
    })
  })

  it('restricts field authority to the active handler and never grants write access from the flow configuration', async () => {
    await stagedWorkflow(async configureStage => {
      await configureStage({ inspect: [{ id: countField, required: true }], 'finish-results': [] })
      const { instance } = await stageBatch([records[0]])
      await q('UPDATE meta_fields SET property=\'{"hidden":true}\'::jsonb WHERE id=$1', [countField])
      try {
        expect((await stageContext(instance)).handling.editableRecordIds).toEqual([records[0]])
        await stageSave(instance, { [resultField]: 'Readable first stage' }, [records[0]])
        await product.dispatchAction(instance, { action: 'handle' }, { userId: handler, roles: ['user'] })
        const blocked = await stageContext(instance)
        expect(blocked.handling).toMatchObject({ fields: [], requiredFieldIds: [], editableRecordIds: [], blockedReason: 'result_fields_unavailable' })
        const row = (await versions([records[0]]))[0]
        const saved = await saveResults(instance, { operationId: randomUUID(), ...blocked.handling.round, rows: [{ id: row.id, version: row.version, data: { [countField]: 1 } }] })
        expect(saved.body.data.updated).toEqual([])
        expect((await q("SELECT count(*)::int AS total FROM multitable_batch_results WHERE group_id=$1 AND node_key='inspect'", [blocked.groupId])).rows[0].total).toBe(0)
      } finally { await q("UPDATE meta_fields SET property='{}'::jsonb WHERE id=$1", [countField]) }
    })
  })

  it('paginates older batch history with stable timestamp ties and validates cursors without leaking another actor', async () => {
    for (let i = 0; i < 22; i++) await preview([], [records[0]])
    await q("UPDATE multitable_batch_pushes SET created_at='2026-12-13 01:02:03.123456+00' WHERE sheet_id=$1", [sheet])
    const expected = (await q('SELECT id FROM multitable_batch_pushes WHERE sheet_id=$1 AND actor_id=$2 ORDER BY created_at DESC,id DESC', [sheet, sender])).rows.map(row => row.id)
    const ids: string[] = []; let cursor: string | null = null
    do {
      const page = await request(app).get(`${root}/sheets/${sheet}/batch-pushes`).query({ limit: 7, ...(cursor ? { cursor } : {}) })
      expect(page.status, JSON.stringify(page.body)).toBe(200)
      expect(page.body.data.items.every((item: object) => !('cursorTime' in item))).toBe(true)
      ids.push(...page.body.data.items.map((item: { id: string }) => item.id))
      cursor = page.body.data.nextCursor
      expect(ids.length).toBeLessThanOrEqual(expected.length)
    } while (cursor)
    expect(ids).toEqual(expected)
    expect(new Set(ids).size).toBe(ids.length)
    expect((await request(app).get(`${root}/sheets/${sheet}/batch-pushes`)).body.data).toHaveLength(20)
    expect((await request(app).get(`${root}/sheets/${sheet}/batch-pushes`).query({ limit: 51 })).status).toBe(400)
    expect((await request(app).get(`${root}/sheets/${sheet}/batch-pushes`).query({ cursor: 'bad-cursor' })).status).toBe(400)
    expect((await request(app).get(`${root}/sheets/${sheet}/batch-pushes`).set('x-test-user', stranger).query({ limit: 7 })).body.data.items).toEqual([])
  })

  it('serves the published batch form to ordinary submitters and ignores a newer draft at formal submission', async () => {
    const original = await product.getTemplate(templateId)
    await product.updateTemplate(templateId, { formSchema: { fields: [{ id: 'draft_only', type: 'text', label: 'Unpublished', required: true }] } })
    try {
      expect((await request(app).get(configUrl()).set('x-test-user', handler)).status).toBe(403)
      const form = await request(app).get(`${root}/sheets/${sheet}/batch-workflow-template/${templateId}`).set('x-test-user', handler)
      expect(form.status, JSON.stringify(form.body)).toBe(200)
      expect(form.body.data.template.formSchema.fields.map((field: { id: string }) => field.id)).toEqual(['request_details'])
      expect(form.body.data.template.servedVersionId).toBe(form.body.data.template.activeVersionId)
      expect(form.body.data.template.latestVersionId).not.toBe(form.body.data.template.activeVersionId)
      const plan = await preview([], [records[0]])
      const payload = { ...body(), definitionId: form.body.data.definitionId }
      const route = await request(app).post(`${root}/batch-pushes/${plan.id}/route-preview`).send({ ...payload, groupIds: [plan.groups[0].id] })
      expect(route.status, JSON.stringify(route.body)).toBe(200)
      expect((await send(plan.id, plan.groups[0].id, payload)).status).toBe(200)
      const unversioned = await request(app).post(`${root}/batch-pushes/${plan.id}/route-preview`).send({ ...body(), groupIds: [plan.groups[0].id] })
      expect(unversioned.status).toBe(400)
    } finally { await product.updateTemplate(templateId, { formSchema: original!.formSchema }) }
  })

  it('rejects a fixed-recipient republish after preview, then re-previews only unsent groups without duplicating successes', async () => {
    const original = await product.getTemplate(templateId)
    const plan = await preview([projectField])
    const payload = await withDefinition(body()) as ReturnType<typeof body> & { definitionId: string }
    const first = await send(plan.id, plan.groups[0].id, payload)
    const firstInstance = first.body.data.groups[0].instanceId
    const previewUrl = `${root}/batch-pushes/${plan.id}/route-preview`
    const groups = { groupIds: [plan.groups[1].id] }
    const before = await request(app).post(previewUrl).send({ ...payload, ...groups })
    expect(before.body.data[0].preview.route[0].assignees.map((user: { id: string }) => user.id)).toEqual([handler])
    const graph = structuredClone(original!.approvalGraph)
    graph.nodes.find(node => node.key === 'handle')!.config = { assigneeSources: [{ kind: 'static_user', userIds: [stranger] }], handlerMode: 'all' }
    await product.updateTemplate(templateId, { approvalGraph: graph })
    await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    try {
      expect((await request(app).post(previewUrl).send({ ...payload, ...groups })).body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
      const stale = await send(plan.id, plan.groups[1].id, payload)
      expect(stale.status).toBe(409)
      expect(stale.body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
      const after = (await request(app).get(`${root}/batch-pushes/${plan.id}`)).body.data
      expect(after.groups[1]).toMatchObject({ instanceId: null, hasRequest: false })
      expect((await send(plan.id, plan.groups[0].id, {})).body.data.groups[0].instanceId).toBe(firstInstance)
      const fresh = await withDefinition(body()) as object
      const confirmed = await request(app).post(previewUrl).send({ ...fresh, ...groups })
      expect(confirmed.body.data[0].preview.route[0].assignees.map((user: { id: string }) => user.id)).toEqual([stranger])
      const sent = await send(plan.id, plan.groups[1].id, fresh)
      expect(sent.status, JSON.stringify(sent.body)).toBe(200)
      const seats = await q('SELECT assignee_id FROM approval_assignments WHERE instance_id=$1 AND is_active=TRUE', [sent.body.data.groups[1].instanceId])
      expect(seats.rows.map(row => row.assignee_id)).toEqual([stranger])
      expect((await q("SELECT count(*)::int AS total FROM approval_instances WHERE metadata->>'multitableBatchGroupId'=ANY($1::text[])", [plan.groups.map((group: { id: string }) => group.id)])).rows[0].total).toBe(2)
    } finally { await product.updateTemplate(templateId, { approvalGraph: original!.approvalGraph }); await product.publishTemplate(templateId, { policy: { allowRevoke: true } }) }
  })

  it('fences same-version policy publication during native creation and explicitly upgrades legacy prepared requests', async () => {
    const plan = await preview([], [records[0]])
    const payload = await withDefinition(body()) as ReturnType<typeof body> & { definitionId: string }
    const original = ApprovalProductService.prototype.createApproval
    const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(async function (...args) {
      await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
      return original.apply(this, args)
    })
    try {
      const result = await send(plan.id, plan.groups[0].id, payload)
      expect(result.body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
      expect((await q('SELECT instance_id FROM multitable_batch_push_groups WHERE id=$1', [plan.groups[0].id])).rows[0].instance_id).toBeNull()
    } finally { spy.mockRestore() }
    await q('UPDATE multitable_batch_push_groups SET request=$2::jsonb WHERE id=$1', [plan.groups[0].id, JSON.stringify(body())])
    expect((await request(app).get(`${root}/batch-pushes/${plan.id}`)).body.data.groups[0].hasRequest).toBe(false)
    expect((await send(plan.id, plan.groups[0].id, {})).body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
    const fresh = await send(plan.id, plan.groups[0].id)
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(fresh.body.data.groups[0].instanceId).toBeTruthy()
  })

  it('refuses a destructive downgrade once a plan exists and preserves its groups', async () => {
    const plan = await preview([], [records[0]])
    await expect(db!.transaction().execute(trx => rollbackBatchPush(trx as unknown as Kysely<unknown>))).rejects.toThrow('Cannot downgrade after batch push plans have been created')
    const stored = await q('SELECT id FROM multitable_batch_push_groups WHERE push_id=$1', [plan.id])
    expect(stored.rows.map(row => row.id)).toEqual([plan.groups[0].id])
  })

  const posts = [
    { nodeKey: 'handle', label: '采购', userId: handler, fields: [{ id: resultField, required: true }] },
    { nodeKey: 'handle', label: '仓库', userId: stranger, fields: [{ id: countField, required: true }] },
  ]
  it('linked posts keep separate columns, receipts and submission times across concurrent batches and template publications', async () => {
    await independentWorkflow(async () => {
      const links = root + '/sheets/' + sheet + '/batch-workflow-links'
      const options = root + '/sheets/' + sheet + '/batch-workflow-options'
      const template = async (id: string) => (await request(app).get(root + '/sheets/' + sheet + '/batch-workflow-template/' + id)).body.data
      const definitionId = (await template(templateId)).definitionId
      const secondLink = { templateId: ownerTemplateId, definitionId: (await template(ownerTemplateId)).definitionId }
      const setup = { version: 0, links: [{ templateId, definitionId, posts }, secondLink] }
      expect((await request(app).put(links).set('x-test-user', handler).send(setup)).status).toBe(403)
      const saved = await request(app).put(links).send(setup)
      expect(saved.status, saved.text).toBe(200)
      const available = await request(app).get(options)
      expect(available.status, available.text).toBe(200)
      expect(available.body.data.links.map((link: {templateId: string}) => link.templateId)).toEqual([templateId,ownerTemplateId])
      expect(available.body.data.links[0]).not.toHaveProperty('posts')
      expect((await request(app).put(links).send(setup)).status).toBe(409)
      const previewUrl = root + '/sheets/' + sheet + '/batch-pushes/preview'
      const first = records.slice(0, 3)
      const second = records.slice(3)
      const launch = async (recordIds: string[], published: string) => {
        const input = { operationId: randomUUID(), recordIds, templateLink: { templateId, definitionId: published, version: 1 } }
        const response = await request(app).post(previewUrl).send(input)
        expect(response.status, response.text).toBe(200)
        const plan = response.body.data
        expect(plan.groups).toHaveLength(1)
        expect(plan.groups[0].records.map((row: {id:string}) => row.id)).toEqual(recordIds)
        const fire = () => send(plan.id, plan.groups[0].id, { ...body(), definitionId: published })
        const result = await fire()
        expect(result.status, result.text).toBe(200)
        const instance = result.body.data.groups[0].instanceId as string
        expect(instance).toBeTruthy()
        expect((await fire()).body.data.groups[0].instanceId).toBe(instance)
        expect((await request(app).post(previewUrl).send(input)).body.data.groups[0].instanceId).toBe(instance)
        return instance
      }
      // A linked preview is repeated in the same way after one of its records was deleted. Another link is a new preview.
      await withRecords(['A', 'A'], async extra => {
        const input = { operationId: randomUUID(), recordIds: extra, templateLink: { templateId, definitionId, version: 1 } }
        const plan = (await request(app).post(previewUrl).send(input)).body.data
        const review = await request(app).post(`${root}/batch-pushes/${plan.id}/route-preview`).send({ ...body(), definitionId, groupIds: [plan.groups[0].id] })
        expect(review.status, review.text).toBe(200)
        const labels = review.body.data[0].labelFieldIds
        expect(labels).toContain(titleField)
        expect(labels).not.toContain(resultField)
        expect(labels).not.toContain(countField)
        await q('DELETE FROM meta_records WHERE id=$1', [extra[0]])
        const repeated = await request(app).post(previewUrl).send(input)
        expect(repeated.status, repeated.text).toBe(200)
        expect(repeated.body.data.groups[0].records.map((row: { missing: boolean }) => row.missing)).toEqual([true, false])
        expect((await request(app).post(previewUrl).send({ ...input, templateLink: { ...input.templateLink, version: 2 } })).status).toBe(404)
      })
      const instance = await launch(first, definitionId)
      const bridge = new ApprovalBridgeService()
      const progress = async (id: string) => (await bridge.getApproval(id, sender))!.batchPost!.postProgress
      const narrowed = (actorId: string, id = instance) => batchRead('/view', { sheetId: sheet, limit: '50', offset: '0', batchRows: id }, actorId)
      // A person who fills a post works on their own page only, before and after submitting. The sender may review.
      // The details offer the link to exactly those who may follow it. Without a view nobody would be offered one.
      const postsStayOut = async (actors: string[]) => {
        const grid = 'batch-posts-grid-' + suffix
        await q("INSERT INTO meta_views(id,sheet_id,name,type,config) VALUES($1,$2,$1,'grid','{}'::jsonb)", [grid, sheet])
        try {
          for (const actorId of actors) {
            const refused = await narrowed(actorId)
            expect([refused.status, refused.body]).toEqual([404, BATCH_REFUSAL])
            const context = await stageContext(instance, actorId)
            expect(context.sheetId).toBe(sheet)
            expect(context).not.toHaveProperty('viewId')
          }
          expect((await stageContext(instance, sender)).viewId).toBe(grid)
          const review = await narrowed(sender)
          expect(review.status, review.text).toBe(200)
          expect(review.body.data.rows.map((row: { id: string }) => row.id).sort()).toEqual(first)
        } finally {
          await q('DELETE FROM meta_views WHERE id=$1', [grid])
        }
      }
      await postsStayOut([handler, stranger])
      // A record hidden from the reviewer is left out of both pages, and neither says so.
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, first[1], sender])
      try {
        const seen = [first[0], first[2]]
        const page = await request(app).get(`${root}/batch-push-context/${instance}`)
        expect(page.status, page.text).toBe(200)
        expect(page.body.data.rows.map((row: { id: string }) => row.id)).toEqual(seen)
        expect(page.body.data.deletedCount ?? 0).toBe(0)
        const review = await narrowed(sender)
        expect(review.status, review.text).toBe(200)
        expect(review.body.data.rows.map((row: { id: string }) => row.id).sort()).toEqual(seen)
        expect([review.body.data.page.total, review.body.data.meta.batchRows]).toEqual([2, { total: 2 }])
        expect(review.text).not.toContain(first[1])
      } finally {
        await q("DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3 AND access_level='none'", [sheet, first[1], sender])
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
      }
      const submit = (id: string, userId: string) => product.dispatchAction(id,
        { action: 'handle', fieldWrites: { request_details: userId === handler ? 'procurement' : 'warehouse' } }, { userId, roles: ['user'] })
      await withRecords(['A', 'A'], async extra => {
        const gone = await launch(extra, definitionId)
        expect((await narrowed(sender, gone)).status).toBe(200)
        await q('DELETE FROM meta_records WHERE id=$1', [extra[0]])
        expect(await stageContext(gone, sender)).toMatchObject({ deletedCount: 1, rows: [{ id: extra[1] }] })
        const refused = await narrowed(sender, gone)
        expect([refused.status, refused.body]).toEqual([404, BATCH_REFUSAL])
        expect(await stageContext(gone)).toMatchObject({
          deletedCount: 1, handling: { blockedReason: null, missingRecordIds: [extra[1]], editableRecordIds: [extra[1]] },
        })
        await expect(submit(gone, handler)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        await stageSave(gone, { [resultField]: 'Ready' }, [extra[1]])
        expect((await submit(gone, handler)).status).toBe('pending')
        await q('DELETE FROM meta_records WHERE id=$1', [extra[1]])
        expect(await stageContext(gone, stranger)).toMatchObject({
          deletedCount: 2, rows: [], handling: { blockedReason: null, missingRecordIds: [] },
        })
        expect((await submit(gone, stranger)).status).toBe('approved')
      })
      // A record hidden from the handler blocks the post while it exists, and no longer once it is deleted.
      await withRecords(['A', 'A'], async extra => {
        const hiding = await launch(extra, definitionId)
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
        await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, extra[0], handler])
        try {
          await stageSave(hiding, { [resultField]: 'Ready' }, [extra[1]])
          const blocked = await stageContext(hiding)
          expect(blocked).toMatchObject({ rows: [{ id: extra[1] }], handling: { blockedReason: 'source_write_denied' } })
          expect(blocked.deletedCount ?? 0).toBe(0)
          await expect(submit(hiding, handler)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
          await q('DELETE FROM meta_records WHERE id=$1', [extra[0]])
          const free = await stageContext(hiding)
          expect(free.handling).toMatchObject({ blockedReason: null, missingRecordIds: [] })
          // The page does not say that a record this person could not see is gone.
          expect(free.deletedCount ?? 0).toBe(0)
          expect((await submit(hiding, handler)).status).toBe('pending')
        } finally {
          await q("DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3", [sheet, extra[0], handler])
          await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=false WHERE id=$1', [sheet])
        }
      })
      const inTab = async (user: string, tab: 'cc' | 'pending' | 'mine', id: string) =>
        (await bridge.listApprovals({ actorId: user, tab, templateId })).data.find(item => item.id === id)
      const notices = async (id: string) => (await q(`SELECT user_id, message FROM meta_record_subscription_notifications
        WHERE user_id=ANY($1::text[]) AND message LIKE $2`, [[sender, handler, stranger], '%' + id])).rows
      expect((await inTab(handler, 'pending', instance))?.batchPost?.postLabel).toBe('采购')
      expect((await inTab(stranger, 'pending', instance))?.batchPost?.postLabel).toBe('仓库')
      expect(await notices(instance)).toHaveLength(2)
      for (const notice of await notices(instance)) {
        expect(notice.message).toContain('/multitable/' + sheet + '/batch?batchInstance=' + instance)
      }
      await expect(product.dispatchAction(instance, { action: 'transfer', targetUserId: sender }, { userId: handler, roles: ['user'] }))
        .rejects.toMatchObject({ code: 'BATCH_POST_FIXED' })
      const reassigned = await product.bulkReassignApprovals({
        fromUserId: handler, toUserId: stranger, instanceIds: [instance], reason: 'cannot change a fixed post',
      }, { userId: sender, roles: ['admin'] })
      expect(reassigned.skipped).toEqual([{ id: instance, reason: 'batch-post-fixed' }])
      const initial = await versions(first)
      const procurement = await stageContext(instance)
      const warehouse = await stageContext(instance, stranger)
      expect(procurement.handling.postLabel).toBe('采购')
      expect(warehouse.handling.postLabel).toBe('仓库')
      expect(warehouse.handling.missingRecordIds).toEqual(first)
      expect((await bridge.getApproval(instance, stranger))?.batchPost?.postLabel).toBe('仓库')
      const draft = (rows: Array<{id: string; version: number}>, field: string, value: string | number, previous?: string) => ({
        operationId: randomUUID(), ...procurement.handling.round, rows: rows.map(({id,version}) => ({
          id, version, data: { [field]: value }, ...(previous ? {previousOperationId: previous} : {}),
        })),
      })
      const wrong = await saveResults(instance, draft(initial.slice(0,1), countField, 123))
      expect(wrong.body.data.failed[0].code).toBe('BATCH_RESULT_SCOPE')
      const b = draft(initial.slice(0, 2), resultField, 'in progress')
      const c = draft(initial, countField, 0)
      const [p1, p2] = await Promise.all([saveResults(instance, b), saveResults(instance, c, stranger)])
      expect(p1.body.data.failed, p1.text).toEqual([])
      expect(p2.body.data.failed, p2.text).toEqual([])
      expect((await saveResults(instance, b)).body.data.updated).toEqual(first.slice(0,2))
      const left = (await versions(first)).slice(2)
      const partial = draft(left, resultField, '')
      expect((await saveResults(instance, partial)).body.data.failed).toEqual([])
      expect((await stageContext(instance)).handling.missingRecordIds).toEqual([first[2]])
      await expect(submit(instance, handler)).rejects.toMatchObject({code:'BATCH_RESULTS_INCOMPLETE'})
      expect((await progress(instance)).map(item => item.submittedAt)).toEqual([null,null])
      const correction = draft((await versions(first)).slice(2),resultField,'in progress',partial.operationId)
      expect((await saveResults(instance, correction)).body.data.failed).toEqual([])
      for (const row of await versions(first)) expect(row.data).toMatchObject({[resultField]:'in progress',[countField]:0})
      const privateFields = await stageContext(instance)
      expect(privateFields.fields.map((field: { id: string }) => field.id)).toEqual([resultField])
      expect(privateFields.rows[0].data).toEqual({ [resultField]: 'in progress' })
      await q(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
        VALUES($1,$2,'user',$3,true,true)`, [sheet, resultField, handler])
      try {
        await expect(submit(instance, handler)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
      } finally {
        await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheet, resultField, handler])
      }
      await q("UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1", [first[0], JSON.stringify({ [resultField]: 'changed' })])
      expect((await stageContext(instance)).handling.missingRecordIds).toEqual([first[0]])
      await expect(submit(instance, handler)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
      await q("UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1", [first[0], JSON.stringify({ [resultField]: 'in progress' })])
      await submit(instance, handler)
      expect(await progress(instance)).toEqual([
        { label:'采购',nodeKey:'handle',userId:handler,submittedAt:expect.any(String) },
        { label:'仓库',nodeKey:'handle',userId:stranger,submittedAt:null },
      ])
      expect((await stageContext(instance)).rows[0].data).toEqual({ [resultField]: 'in progress' })
      await postsStayOut([handler, stranger])
      expect(await stageContext(instance, stranger)).not.toHaveProperty('independentResults')
      // The same person at a later step without posts: the page shows the whole batch but offers no link it would refuse.
      const frozen = (await q('SELECT handler_results FROM multitable_batch_push_groups WHERE instance_id=$1', [instance])).rows[0].handler_results
      try {
        await q('UPDATE multitable_batch_push_groups SET handler_results=$2::jsonb WHERE instance_id=$1', [instance,
          JSON.stringify({ ...frozen, posts: frozen.posts.map((post: object) => ({ ...post, nodeKey: 'earlier' })) })])
        const later = await stageContext(instance, stranger)
        expect(later.rows.map((row: { id: string }) => row.id)).toEqual(first)
        expect(later.fields.length).toBeGreaterThan(1)
        await postsStayOut([stranger])
      } finally {
        await q('UPDATE multitable_batch_push_groups SET handler_results=$2::jsonb WHERE instance_id=$1', [instance, JSON.stringify(frozen)])
      }
      expect((await bridge.getApproval(instance, stranger))?.independentHandlerResults).toBeUndefined()
      expect(await inTab(handler, 'pending', instance)).toBeUndefined()
      expect((await inTab(sender, 'mine', instance))?.batchPost?.postProgress[0].submittedAt).toBeTruthy()
      expect(await notices(instance)).toHaveLength(2)
      const original = await product.getTemplate(templateId)
      await product.updateTemplate(templateId, { approvalGraph:original!.approvalGraph, name:'New edition ' + suffix })
      await product.publishTemplate(templateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
      const nextDefinition = (await template(templateId)).definitionId
      expect(nextDefinition).not.toBe(definitionId)
      const other = await launch(second,nextDefinition)
      expect(other).not.toBe(instance)
      const removed = await request(app).put(links).send({version:1,links:[secondLink]})
      expect(removed.status,removed.text).toBe(200)
      expect((await request(app).get(options)).body.data.links).toHaveLength(1)
      for(const [uid,field,value] of [[stranger,countField,8],[handler,resultField,'other']] as const) {
        const input = { ...draft(await versions(second),field,value), ...(await stageContext(other, uid)).handling.round }
        expect((await saveResults(other,input,uid)).body.data.failed).toEqual([])
        await submit(other,uid)
        if(uid===stranger) expect((await progress(other)).map(item=>item.submittedAt)).toEqual([null,expect.any(String)])
      }
      expect((await progress(instance))[1].submittedAt).toBeNull()
      await submit(instance, stranger)
      await expect(submit(instance,stranger)).rejects.toThrow()
      for (const id of [instance, other]) {
        expect((await progress(id)).every(item=>!!item.submittedAt)).toBe(true)
        expect((await product.getApproval(id,sender))?.status).toBe('approved')
        expect((await inTab(sender, 'cc', id))?.status).toBe('approved')
        const inbox = await notices(id)
        expect(inbox).toHaveLength(3)
        expect(inbox.filter(item => item.user_id === sender)).toEqual([
          { user_id: sender, message: expect.stringContaining('/approvals/' + id) },
        ])
        const actions = await q("SELECT action,metadata FROM approval_records WHERE instance_id=$1 AND action IN ('handle','cc') ORDER BY id",[id])
        expect(actions.rows.map(row=>row.action)).toEqual(['handle','handle','cc'])
        expect(actions.rows[2].metadata).toMatchObject({targetId:sender,batchReceipt:true})
      }
    })
  })

  async function postBatch(recordIds: string[]) {
    const url = `${root}/sheets/${sheet}`
    const links = url + '/batch-workflow-links'
    const { definitionId } = (await request(app).get(url + '/batch-workflow-template/' + templateId)).body.data
    const saved = await request(app).put(links).send({ version: 0, links: [{ templateId, definitionId, posts }] })
    expect(saved.status, saved.text).toBe(200)
    const templateLink = { templateId, definitionId, version: saved.body.data.version }
    const response = await request(app).post(url + '/batch-pushes/preview').send({ operationId: randomUUID(), recordIds, templateLink })
    expect(response.status, response.text).toBe(200)
    const plan = response.body.data
    const sent = await send(plan.id, plan.groups[0].id, { ...body(), definitionId })
    expect(sent.status, sent.text).toBe(200)
    return { instance: sent.body.data.groups[0].instanceId as string, plan }
  }

  it.each([
    ['ordinary', 'none'], ['ordinary', 'conditional'], ['ordinary', 'purged'],
    ['post', 'conditional'], ['post', 'purged'],
  ])('allows completion in the %s flow after a hidden record is deleted (%s)', async (flow, denial) => {
    await q('DELETE FROM multitable_batch_workflow_links WHERE sheet_id=$1', [sheet])
    const post = flow === 'post'
    const explicit = denial === 'none'
    const run = () => withRecords(explicit ? ['Hidden', 'A'] : ['Hidden', 'A', 'B'], async ids => {
      const [hidden, remaining, readable] = ids
      const { instance, plan } = post ? await postBatch(ids) : await stageBatch(ids)
      const round = (await stageContext(instance)).handling.round
      const context = () => request(app).get(`${root}/batch-push-context/${instance}`).set('x-test-user', handler)
      const save = (id: string) => saveResults(instance, { operationId: randomUUID(), ...round, rows: [{ id, version: 1, data: { [resultField]: 'Ready' } }] })
      const finish = () => product.dispatchAction(instance, { action: 'handle', ...(post ? { fieldWrites: { request_details: 'Ready' } } : {}) }, { userId: handler, roles: ['user'] })
      const concealed = (response: { text: string }) => {
        expect(response.text).not.toContain(hidden)
        expect(response.text).not.toContain('Hidden')
      }
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1', [sheet, JSON.stringify(explicit ? [] : hideProject)])
      try {
        if (explicit) await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, hidden, handler])
        const live = await context()
        concealed(live)
        if (post) {
          expect(live.body.data.handling.blockedReason).toBe('source_write_denied')
          expect(live.body.data.deletedCount ?? 0).toBe(0)
        } else {
          expect(live.status).toBe(403)
          expect((await save(remaining)).status).toBe(403)
        }
        await expect(finish()).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        await recycle(hidden)
        if (denial === 'purged') await q('DELETE FROM meta_records_trash WHERE record_id=$1', [hidden])
        const source = await batchRead('/view', { sheetId: sheet, batchRows: instance }, post ? sender : handler)
        concealed(source)
        expect.soft(source.status, source.text).toBe(200)
        expect.soft(source.body.data?.meta.batchRows).toEqual({ total: ids.length - 1 })
        if (readable) await recycle(readable)
        const history = await getPlan(plan.id)
        if (explicit) {
          expect(history.body.data.groups[0].records).toMatchObject([{ id: hidden, missing: true, data: {} }, { id: remaining, missing: false }])
        } else {
          expect(history.status).toBe(403)
          concealed(history)
        }
        const page = await context()
        concealed(page)
        await expect(finish()).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
        const refused = await save(hidden)
        expect(refused.status).toBe(403)
        concealed(refused)
        const saved = await save(remaining)
        concealed(saved)
        expect.soft(saved.status, saved.text).toBe(200)
        expect(page.status, page.text).toBe(200)
        expect(saved.body.data).toEqual({ updated: [remaining], failed: [] })
        expect(page.body.data.deletedCount ?? 0).toBe(readable ? 1 : 0)
        expect(page.body.data).toMatchObject({ rows: [{ id: remaining }], handling: { blockedReason: null, editableRecordIds: [remaining] } })
        expect((await finish()).status).toBe(post ? 'pending' : 'approved')
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2', [sheet, hidden])
        await q("UPDATE meta_sheets SET row_level_read_permissions_enabled=false,conditional_read_rules='[]'::jsonb WHERE id=$1", [sheet])
        await q('DELETE FROM meta_records_trash WHERE sheet_id=$1', [sheet])
      }
    })
    if (post) await independentWorkflow(run)
    else {
      await configure([{ id: resultField, required: true }])
      try { await run() } finally { await configure([]) }
    }
  })
})
