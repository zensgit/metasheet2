import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { getObjectFieldId, getObjectViewId } from '../../src/multitable/provisioning'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { ApprovalBridgeService } from '../../src/services/ApprovalBridgeService'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'
import { usePinnedServer } from '../utils/pinned-server'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

suite('linked workflows on an actual registered stock-preparation sheet', () => {
  const seed = randomUUID().slice(0, 8)
  const project = 'synthetic-' + seed
  const sheet = 'links-' + seed
  const object = 'plm_stock_preparation_sandbox_p_' + seed.repeat(3)
  const tenant = 'default'
  const users = ['starter', 'buyer', 'store'].map(role => role + '-' + seed)
  const [starter, buyer, store] = users
  const fields = Object.fromEntries(['material', 'active', 'pullBatch', 'firstPullBatch', 'procurementReply', 'warehouseDone']
    .map(logical => [logical, getObjectFieldId(project, object, logical)]))
  const ids = Array.from({ length: 11 }, (_, i) => sheet + '-' + i)
  const first = ids.slice(0, 3)
  const band = { fieldId: fields.pullBatch, value: '第1批（2026-12-14）' }
  const second = { fieldId: fields.pullBatch, value: 'Batch 2' }
  const posts = [
    { nodeKey: 'collect', userId: buyer, label: '采购', fields: [{ id: fields.procurementReply, required: true }] },
    { nodeKey: 'collect', userId: store, label: '仓库', fields: [{ id: fields.warehouseDone, required: true }] },
  ]
  const q = (sql: string, params: unknown[] = []) => poolManager.get().query(sql, params)
  const server = usePinnedServer()
  const root = '/api/multitable'
  const path = root + '/sheets/' + sheet
  const api = () => request(server.url())
  const options = () => api().get(path + '/batch-workflow-options')
  let templateId: string
  let definitionId: string
  const link = () => ({ templateId, definitionId, version: 1 })
  const preview = (recordIds: string[], pullBatch?: typeof band, operationId = randomUUID()) =>
    api().post(path + '/batch-pushes/preview').send({ operationId, recordIds, templateLink: { ...link(), pullBatch } })
  const send = (plan: { id: string; groups: Array<{ id: string }> }) =>
    api().post(root + '/batch-pushes/' + plan.id + '/groups/' + plan.groups[0].id + '/send')
      .send({ templateId, definitionId, formData: { request_details: 'Synthetic selection' } })

  beforeAll(async () => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      req.user = { id: req.header('x-test-actor') || starter, role: 'user' } as typeof req.user
      req.authenticatedTenantId = req.header('x-test-org') || tenant
      next()
    })
    app.use(root, createMultitableBatchPushRoutes())
    server.setApp(app)
    for (const id of users) {
      await q("INSERT INTO users(id,email,name,password_hash,role,is_active) VALUES($1,$2,$1,'test','user',true)", [id, id + '@example.invalid'])
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [id, tenant])
      for (const code of ['multitable:read', 'multitable:write', 'multitable:submit-approval', 'approvals:read',
        'approvals:write', 'approvals:act', 'stock-prep:read', 'stock-prep:operate']) {
        await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [id, code])
      }
    }
    await q("INSERT INTO permissions(code,name) VALUES('workflow:write','Workflow write') ON CONFLICT DO NOTHING")
    await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'workflow:write')", [starter])
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [sheet])
    await q('INSERT INTO meta_sheets(id,base_id,name,row_level_read_permissions_enabled) VALUES($1,$1,$1,true)', [sheet])
    await q("INSERT INTO meta_views(id,sheet_id,name,type) VALUES($1,$2,$2,'grid')", [getObjectViewId(project, object, 'default'), sheet])
    await q("INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name) VALUES($1,$2,$3,'plugin-integration-core')",
      [sheet, project, object])
    await q('INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id) VALUES($1,$2,$3,$4,$5)',
      [seed, tenant, project, sheet, object])
    for (const [logical, physical] of Object.entries(fields)) {
      const property = ['pullBatch', 'firstPullBatch'].includes(logical)
        ? { humanWriteLock: 'plm_system', stockPreparationPullBatch: { band: 'v1', manualLabel: '人工补充' } }
        : logical === 'active' ? { humanWriteLock: 'plm_system' } : {}
      const type = ['active', 'warehouseDone'].includes(logical) ? 'boolean' : 'string'
      await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)',
        [physical, sheet, logical, type, JSON.stringify(property)])
    }
    for (const [index, id] of ids.entries()) {
      const value = index < 5 || index >= 8 ? band.value : index === 5 ? second.value : index === 6 ? '人工补充' : '未知'
      const active = index === 8 ? undefined : index === 9 ? null : index === 10 ? 'true' : index !== 3
      const data = { [fields.material]: id, [fields.active]: active, [fields.pullBatch]: value, [fields.firstPullBatch]: band.value }
      await q('INSERT INTO meta_records(id,sheet_id,data,version) VALUES($1,$2,$3::jsonb,1)', [id, sheet, JSON.stringify(data)])
    }
    await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheet, ids[4], starter])
    const product = new ApprovalProductService()
    const template = await product.createTemplate({
      key: 'linked-' + seed, name: 'Synthetic collection', visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: 'Start', config: {} },
          { key: 'collect', type: 'handler', name: 'Collect', config: {
            handlerMode: 'all', handlerWorkMode: 'independent', assigneeSources: [{ kind: 'static_user', userIds: [buyer, store] }],
          } },
          { key: 'end', type: 'end', name: 'End', config: {} },
        ],
        edges: [{ key: 'begin', source: 'start', target: 'collect' }, { key: 'finish', source: 'collect', target: 'end' }],
      },
    })
    templateId = template.id
    await product.publishTemplate(templateId, { policy: { handlerDedup: 'none', allowRevoke: true } })
    definitionId = (await api().get(path + '/batch-workflow-template/' + templateId).expect(200)).body.data.definitionId
    const configured = await api().put(path + '/batch-workflow-links').send({ version: 0, links: [{ templateId, definitionId, posts }] })
    expect(configured.status, JSON.stringify(configured.body)).toBe(200)
  })

  afterAll(async () => {
    try {
      await q('DELETE FROM meta_record_subscription_notifications WHERE user_id=ANY($1::text[])', [users])
      await q(`DELETE FROM multitable_batch_results WHERE group_id IN
        (SELECT g.id FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id WHERE p.sheet_id=$1)`, [sheet])
      await q('DELETE FROM multitable_batch_push_groups WHERE push_id IN (SELECT id FROM multitable_batch_pushes WHERE sheet_id=$1)', [sheet])
      await q('DELETE FROM multitable_batch_pushes WHERE sheet_id=$1', [sheet])
      if (templateId) {
        for (const table of ['approval_records', 'approval_assignments']) {
          await q(`DELETE FROM ${table} WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)`, [templateId])
        }
        await q('DELETE FROM approval_instances WHERE template_id=$1', [templateId])
        await q('DELETE FROM approval_templates WHERE id=$1', [templateId])
      }
      await q('DELETE FROM record_permissions WHERE sheet_id=$1', [sheet])
      await q('DELETE FROM integration_stock_prep_project_target WHERE sheet_id=$1', [sheet])
      await q('DELETE FROM meta_sheets WHERE id=$1', [sheet])
      await q('DELETE FROM meta_bases WHERE id=$1', [sheet])
      for (const table of ['user_permissions', 'user_orgs']) await q(`DELETE FROM ${table} WHERE user_id=ANY($1::text[])`, [users])
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [users])
    } finally {
      vi.unstubAllEnvs()
      await poolManager.close()
    }
  })

  it('offers current, readable, active PLM rows only, with management and tenant authority checked separately', async () => {
    const picker = await options().expect(200)
    expect(picker.body.data.pullBatches).toEqual([{ ...band, recordIds: first }, { ...second, recordIds: [ids[5]] }])
    expect(JSON.stringify(picker.body.data)).not.toContain(ids[4])
    expect(picker.body.data.links).toEqual([{ templateId, definitionId, name: 'Synthetic collection' }])
    await options().set('x-test-org', 'wrong-' + seed).expect(403)
    await api().get(path + '/batch-workflow-links').set('x-test-org', 'wrong-' + seed).expect(403)
    await api().put(path + '/batch-workflow-links').set('x-test-org', 'wrong-' + seed).send({ version: 1, links: [] }).expect(403)
    await api().get(path + '/batch-workflow-links').set('x-test-actor', buyer).expect(403)
    await api().put(path + '/batch-workflow-links').set('x-test-actor', buyer).send({ version: 1, links: [] }).expect(403)
    const immutable = [{ ...posts[0], fields: [{ id: fields.pullBatch, required: true }] }, posts[1]]
    await api().put(path + '/batch-workflow-links').send({ version: 1, links: [{ templateId, definitionId, posts: immutable }] }).expect(409)
  })

  it('refuses forged first-pull, manual, unknown, partial, mixed, inactive and denied selections before creating a plan', async () => {
    await preview(first, { ...band, fieldId: fields.firstPullBatch }).expect(409)
    await preview([ids[6]], { ...band, value: '人工补充' }).expect(409)
    await preview([ids[7]], { ...band, value: '未知' }).expect(409)
    await preview(first.slice(0, 2), band).expect(409)
    await preview([...first, ids[5]], band).expect(409)
    for (const id of [ids[3], ...ids.slice(8)]) await preview([id]).expect(409)
    await preview([ids[4]]).expect(403)
    await api().post(path + '/batch-pushes/preview').send({ operationId: randomUUID(), recordIds: first }).expect(409)
    expect((await q('SELECT 1 FROM multitable_batch_pushes WHERE sheet_id=$1', [sheet])).rows).toEqual([])
  })

  it('rechecks complete batch membership at send, even when none of the originally selected rows changed', async () => {
    const result = await preview(first, band).expect(200)
    try {
      await q(`UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2], 'true') WHERE id=$1`, [ids[3], fields.active])
      await send(result.body.data).expect(409)
      expect((await q('SELECT 1 FROM approval_instances WHERE template_id=$1', [templateId])).rows).toEqual([])
    } finally {
      await q(`UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2], 'false') WHERE id=$1`, [ids[3], fields.active])
    }
  })

  it('refuses a replaced member or newly protected post column, including a change between preview and send', async () => {
    const result = await preview(first, band).expect(200)
    try {
      await q('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [buyer, tenant])
      expect((await options().expect(200)).body.data.links).toEqual([])
      await send(result.body.data).expect(409)
    } finally {
      await q('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [buyer, tenant])
    }
    try {
      await q(`UPDATE meta_fields SET property='{"humanWriteLock":"plm_system"}' WHERE sheet_id=$1 AND id=$2`, [sheet, fields.procurementReply])
      expect((await options().expect(200)).body.data.links).toEqual([])
      await send(result.body.data).expect(409)
    } finally {
      await q("UPDATE meta_fields SET property='{}' WHERE sheet_id=$1 AND id=$2", [sheet, fields.procurementReply])
    }
    expect((await q('SELECT 1 FROM approval_instances WHERE template_id=$1', [templateId])).rows).toEqual([])
  })

  it('rejects delegated seats, including a delegation expiring after the actual graph captured it', async () => {
    const result = await preview(first, band).expect(200)
    const delegation = 'delegate-' + seed
    await q(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, scope, start_at, end_at, active)
      VALUES ($1,$2,$3,'all', now() - interval '1 hour', now() + interval '1 day', TRUE)`, [delegation, buyer, store])
    try {
      expect((await options().expect(200)).body.data.links).toEqual([])
      await preview(first, band).expect(409)
      const refused = await send(result.body.data).expect(409)
      expect(refused.body.error.code).toBe('BATCH_POST_REDIRECTED')
      const original = ApprovalProductService.prototype.createApproval
      const spy = vi.spyOn(ApprovalProductService.prototype, 'createApproval').mockImplementationOnce(function (input, actor, binding) {
        return original.call(this, input, actor, {
          ...binding!,
          async lock(query) {
            // Native create has frozen the delegate. A second, live read on its transaction now sees no delegation.
            await query('UPDATE approval_delegations SET active=false WHERE id=$1', [delegation])
            await binding!.lock(query)
          },
        })
      })
      try {
        const changed = await send(result.body.data).expect(409)
        expect(changed.body.error.code).toBe('BATCH_POST_CHANGED')
      } finally { spy.mockRestore() }
      expect((await q('SELECT 1 FROM approval_instances WHERE template_id=$1', [templateId])).rows).toEqual([])
    } finally {
      await q('DELETE FROM approval_delegations WHERE id=$1', [delegation])
    }
  })

  it('pins one complete group per launch and returns the same approval after lost responses without accepting another scope', async () => {
    const operationId = randomUUID()
    const result = await preview(first, band, operationId).expect(200)
    const plan = result.body.data
    expect(plan.groups).toHaveLength(1)
    expect(plan.workflow.templateLink).toEqual({ ...link(), pullBatch: band })
    const [one, retry] = await Promise.all([send(plan), send(plan)])
    expect(one.status, JSON.stringify(one.body)).toBe(200)
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    const instanceId = one.body.data.groups[0].instanceId
    expect(instanceId).toBeTruthy()
    expect(retry.body.data.groups[0].instanceId).toBe(instanceId)
    const replay = await preview(first, band, operationId).expect(200)
    expect(replay.body.data.groups[0].instanceId).toBe(instanceId)
    await preview(first, undefined, operationId).expect(409)
    const snapshots = await q('SELECT records,handler_results FROM multitable_batch_push_groups WHERE instance_id=$1', [instanceId])
    expect(snapshots.rows[0].records.map((row: { id: string }) => row.id)).toEqual(first)
    expect(snapshots.rows[0].handler_results).toMatchObject({ definitionId, posts })
    const other = await preview([ids[5]], second).expect(200)
    const sent = await send(other.body.data).expect(200)
    expect(sent.body.data.groups[0].instanceId).not.toBe(instanceId)
    expect((await q('SELECT 1 FROM approval_instances WHERE template_id=$1', [templateId])).rows).toHaveLength(2)
  })

  it('writes both PLM posts and delivers one receipt, blocking both a retired material and revoked project authority', async () => {
    const plan = (await preview(first, band).expect(200)).body.data
    const instance = (await send(plan).expect(200)).body.data.groups[0].instanceId
    const product = new ApprovalProductService()
    const bridge = new ApprovalBridgeService()
    const context = (id: string) => api().get(root + '/batch-push-context/' + instance).set('x-test-actor', id)
    const action = (id: string) => product.dispatchAction(instance, { action: 'handle' }, { userId: id, roles: ['user'] })
    const progress = async () => (await bridge.getApproval(instance, starter))!.batchPost!.postProgress
    const notices = async () => (await q(`SELECT user_id,message FROM meta_record_subscription_notifications
      WHERE user_id=ANY($1::text[]) AND message LIKE $2 ORDER BY user_id`, [users, '%' + instance])).rows
    const source = async () => (await q('SELECT id,version,data FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id',
      [sheet, first])).rows
    const initial = await source()
    const procurement = (await context(buyer).expect(200)).body.data
    const warehouse = (await context(store).expect(200)).body.data
    expect(procurement.handling.missingRecordIds).toEqual(first)
    expect(warehouse.handling.missingRecordIds).toEqual(first)
    expect(procurement.handling.postLabel).toBe('采购')
    expect(warehouse.handling.postLabel).toBe('仓库')
    expect((await notices()).map(row => row.user_id)).toEqual([buyer, store])
    const save = (actor: string, round: object, operationId: string, rows: typeof initial,
      data: Record<string, unknown>, previousOperationId?: string) => api()
        .post(root + '/batch-push-context/' + instance + '/results').set('x-test-actor', actor)
        .send({ operationId, ...round, rows: rows.map(row => ({
          id: row.id, version: Number(row.version), data, previousOperationId,
        })) })
    const firstOp = randomUUID()
    const [a, b] = await Promise.all([
      save(buyer, procurement.handling.round, firstOp, initial, { [fields.procurementReply]: 'confirmed' }),
      save(store, warehouse.handling.round, randomUUID(), initial, { [fields.warehouseDone]: false }),
    ])
    expect(a.body.data, a.text).toEqual({ updated: first, failed: [] })
    expect(b.body.data, b.text).toEqual({ updated: first, failed: [] })
    const saved = await source()
    for (const record of saved) expect(record.data).toMatchObject({ [fields.procurementReply]: 'confirmed', [fields.warehouseDone]: false })
    expect((await progress()).map(item => item.submittedAt)).toEqual([null, null])
    const correct = () => save(buyer, procurement.handling.round, randomUUID(), saved.slice(0, 1), { [fields.procurementReply]: 'rejected' }, firstOp)
    const toggle = (active: boolean) => q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',
      [first[0], JSON.stringify({ [fields.active]: active })])
    try {
      await toggle(false)
      const inactive = await correct()
      expect(inactive.body.data, inactive.text).toMatchObject({ updated: [], failed: [{ recordId: first[0], code: 'BATCH_SELECTION_CHANGED' }] })
      await expect(action(buyer)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
    } finally { await toggle(true) }
    try {
      await q("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='stock-prep:operate'", [buyer])
      await context(buyer).expect(403)
      const revoked = await correct()
      expect(revoked.body.data, revoked.text).toMatchObject({ updated: [], failed: [{ recordId: first[0], code: 'FORBIDDEN' }] })
      await expect(action(buyer)).rejects.toMatchObject({ code: 'BATCH_RESULTS_INCOMPLETE' })
    } finally {
      await q("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'stock-prep:operate')", [buyer])
    }
    expect(await source()).toEqual(saved)
    expect((await progress()).map(item => item.submittedAt)).toEqual([null, null])
    await action(store)
    expect(await progress()).toEqual([
      { nodeKey: 'collect', userId: buyer, label: '采购', submittedAt: null },
      { nodeKey: 'collect', userId: store, label: '仓库', submittedAt: expect.any(String) },
    ])
    expect(await notices()).toHaveLength(2)
    await action(buyer)
    await expect(action(buyer)).rejects.toThrow()
    expect((await progress()).every(item => item.submittedAt)).toBe(true)
    expect((await product.getApproval(instance, starter))?.status).toBe('approved')
    expect((await notices()).filter(row => row.user_id === starter)).toEqual([
      { user_id: starter, message: expect.stringContaining('/approvals/' + instance) },
    ])
    const events = await q(`SELECT action FROM approval_records WHERE instance_id=$1 AND action IN ('handle','cc') ORDER BY id`, [instance])
    expect(events.rows.map(row => row.action)).toEqual(['handle', 'handle', 'cc'])
  })
})
