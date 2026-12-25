import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { captureCases } from '../../../../scripts/ops/qian-model-capture.mjs'
import type { poolManager as MainPoolManager } from '../../src/integration/db/connection-pool'

const suffix = randomUUID().replace(/-/g, '').slice(0, 24)
const manager = `policy-manager-${suffix}`
const member = `policy-member-${suffix}`
const outsider = `policy-outsider-${suffix}`
const projectId = `assistant-project-${suffix}`
const objectId = `plm_stock_preparation_sandbox_p_${suffix}`
const baseId = `base_assistant_${suffix}`
const gridId = `grid_assistant_${suffix}`
const restrictedGrid = `private_grid_${suffix}`
const publicRow = `visible_${suffix}`
const deniedRow = `restricted_${suffix}`
const outsideView = `unlisted_${suffix}`
const unrelated = `fld_extra_${suffix}`
const itemSummary = `fld_summary_${suffix}`
const quoteExtract = `fld_extract_${suffix}`
const privateSummary = `fld_private_summary_${suffix}`
const signingKey = randomBytes(32).toString('hex')
let sheetId: string
let projectField: string
let labelField: string
let replyField: string
let makeOrBuyField: string
let server: Server
let pools: typeof MainPoolManager
const q = (sql: string, args?: unknown[]) => pools.get().query(sql, args)
const token = (userId: string) => `Bearer ${jwt.sign({ userId }, signingKey, { expiresIn: '5m' })}`
const path = () => `/api/multitable/sheets/${sheetId}/business-assistant`
const caps = (id: string) => request(server).get(path()).set('Authorization', token(id))
const setPolicy = (id: string, mode: string) => request(server).put(path()).set('Authorization', token(id)).send({ mode })
const interpret = (id: string, text: string) =>
  request(server).post(`${path()}/interpret`).set('Authorization', token(id)).send({ question: text })
const view = (id: string, params: Record<string, unknown> = {}) => request(server).get('/api/multitable/view')
  .set('Authorization', token(id)).query({ sheetId, viewId: gridId, assistant: 'true', ...params })

const count = (id: string, params: Record<string, unknown> = {}) =>
  view(id, { assistantDetail: 'count', ...params })

describe.skipIf(!process.env.DATABASE_URL)('business assistant view, policy and model fallback with session HTTP and PostgreSQL', () => {
  const localModel = express.Router()

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SECRET_PROVIDER', 'env')
    vi.stubEnv('JWT_SECRET', signingKey)
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_OPTIONAL', '0')
    vi.stubEnv('DB_SSL', 'false')
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_AI_ENABLED', '0')
    vi.stubEnv('MULTITABLE_AI_TENANT_BURST_RPM', '30')
    ;({ poolManager: pools } = await import('../../src/integration/db/connection-pool'))
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const { getObjectSheetId, getObjectFieldId } = await import('../../src/multitable/provisioning')
    sheetId = getObjectSheetId(projectId, objectId)
    const fieldId = (key: string) => getObjectFieldId(projectId, objectId, key)
    projectField = fieldId('projectNo')
    labelField = fieldId('componentName')
    replyField = fieldId('procurementReply')
    makeOrBuyField = fieldId('makeOrBuy')
    const app = express()
    app.use(express.json())
    app.use(localModel)
    app.use(jwtAuthMiddleware)
    app.use('/api/multitable', univerMetaRouter())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    for (const [id, role, permissions] of [
      [manager, 'admin', ['multitable:read', 'multitable:write', 'multitable:share']],
      [member, 'member', ['multitable:read', 'multitable:write']],
      [outsider, 'member', ['comments:read']],
    ] as const) {
      await q(`INSERT INTO users (id,email,name,password_hash,role,permissions,is_active,is_admin,activation_status,local_password_set,must_change_password)
        VALUES ($1,$2,$1,'synthetic',$3,$4::jsonb,true,$5,'activated',true,false)`,
      [id, `${id}@example.invalid`, role, JSON.stringify(permissions), role === 'admin'])
    }
    await q('INSERT INTO meta_bases (id,name,owner_id) VALUES ($1,$2,$3)', [baseId, '合成备料 Base', manager])
    await q('INSERT INTO meta_sheets (id,name,base_id,row_level_read_permissions_enabled) VALUES ($1,$2,$3,true)',
      [sheetId, '合成备料表', baseId])
    await q(`INSERT INTO plugin_multitable_object_registry (sheet_id,project_id,object_id,plugin_name)
      VALUES ($1,$2,$3,'plugin-integration-core')`, [sheetId, projectId, objectId])
    const definitions = [
      [projectField, '项目号', 'string', { stockPreparation: { ownership: 'plm_system' } }],
      [labelField, '组件名称', 'string', { stockPreparation: { ownership: 'plm_system' } }],
      [replyField, '采购回复', 'string', { stockPreparation: { ownership: 'human_preserved' } }],
      [makeOrBuyField, '自制外购', 'select', {
        options: [{ value: '外购' }, { value: '自制' }], stockPreparation: {
          ownership: 'human_preserved', optionSource: { type: 'config_info', key: 'make_or_buy' },
        },
      }],
      [unrelated, '合成内部备注', 'string', {}],
      [itemSummary, '物料摘要', 'longText', { aiShortcut: { kind: 'summarize', sourceFieldIds: [projectField, labelField] } }],
      [quoteExtract, '回复提取', 'string', { aiShortcut: {
        kind: 'extract', sourceFieldIds: [projectField, replyField], params: { instruction: '私有提取配置文案' },
      } }],
      [privateSummary, '内部摘要', 'longText', { aiShortcut: { kind: 'summarize', sourceFieldIds: [labelField] } }],
    ]
    for (const [order, [id, name, type, property]] of definitions.entries()) {
      await q('INSERT INTO meta_fields (id,sheet_id,name,type,property,"order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
        [id, sheetId, name, type, JSON.stringify(property), order])
    }
    const filter = { conditions: [{ fieldId: projectField, operator: 'is', value: 'P01' }] }
    for (const id of [gridId, restrictedGrid]) await q(
      `INSERT INTO meta_views (id,sheet_id,name,type,filter_info) VALUES ($1,$2,$3,'grid',$4::jsonb)`,
      [id, sheetId, '合成现场视图', JSON.stringify(filter)])
    await q(`INSERT INTO meta_view_permissions (view_id,subject_type,subject_id,permission) VALUES ($1,'user',$2,'read')`,
      [restrictedGrid, manager])
    for (const [id, number, name, reply] of [
      [publicRow, 'P01', '合成可见件', '回复仅授权人可见'],
      [deniedRow, 'P01', '合成受限件', '受限行回复'],
      [outsideView, 'P02', '另一项目件', '另一项目回复'],
    ]) await q('INSERT INTO meta_records (id,sheet_id,data) VALUES ($1,$2,$3::jsonb)',
      [id, sheetId, JSON.stringify({ [projectField]: number, [labelField]: name, [replyField]: reply,
        [makeOrBuyField]: '外购', [unrelated]: '另一个业务用途的内部备注' })])
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true)`, [sheetId, replyField, member])
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true)`, [sheetId, privateSummary, member])
    await q(`INSERT INTO record_permissions (sheet_id,record_id,subject_type,subject_id,access_level)
      VALUES ($1,$2,'user',$3,'none')`, [sheetId, deniedRow, member])
  })

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
    if (pools) {
      await q('DELETE FROM multitable_ai_usage_ledger WHERE sheet_id = $1', [sheetId])
      await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [sheetId])
      await q('DELETE FROM field_permissions WHERE sheet_id = $1', [sheetId])
      await q('DELETE FROM record_permissions WHERE sheet_id = $1', [sheetId])
      await q('DELETE FROM meta_sheets WHERE id = $1', [sheetId])
      await q('DELETE FROM meta_bases WHERE id = $1', [baseId])
      await q('DELETE FROM users WHERE id IN ($1,$2,$3)', [member, manager, outsider])
    }
    vi.unstubAllEnvs()
  })

  it('refuses a deleted sheet before reading policy or suggesting, and preserves the unreadable refusal', async () => {
    await q('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [sheetId])
    try {
      expect((await caps(outsider)).status).toBe(403)
      expect((await caps(manager)).status).toBe(404)
      expect((await setPolicy(manager, 'disabled')).status).toBe(404)
      expect((await interpret(manager, 'Synthetic question')).status).toBe(404)
      const suggested = await request(server).post(path() + '/table-structure')
        .set('Authorization', token(manager)).send({ question: '创建采购跟进表' })
      expect(suggested.status).toBe(404)
    } finally {
      await q('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1', [sheetId])
    }
  })

  it('reads capabilities only with a session and sheet access, and ordinary editors cannot change policy', async () => {
    expect((await request(server).get(path())).status).toBe(401)
    expect((await caps(outsider)).status).toBeGreaterThanOrEqual(403)
    expect((await caps(manager)).body.data).toMatchObject({ enabled: true, canManage: true, mode: 'inherit' })
    expect((await caps(member)).body.data).toMatchObject({ enabled: true, canManage: false, mode: 'inherit' })
    expect((await setPolicy(member, 'disabled')).status).toBe(403)
    expect((await caps(member)).body.data.mode).toBe('inherit')
  })

  it('requires an explicit existing accessible view and prohibits seeding, summaries and page offsets', async () => {
    const missing = await request(server).get('/api/multitable/view').set('Authorization', token(member)).query({ assistant: 'true', sheetId })
    expect(missing.status).toBe(400)
    expect((await view(member, { viewId: 'missing-view' })).status).toBe(404)
    expect((await view(member, { viewId: restrictedGrid })).status).toBe(403)
    expect((await view(outsider)).status).toBeGreaterThanOrEqual(403)
    for (const args of [{ seed: 'true' }, { includeLinkSummaries: 'true' }, { offset: '1' }]) {
      expect((await view(manager, args)).status).toBe(400)
    }
    expect((await q('SELECT COUNT(*)::int AS count FROM meta_records WHERE sheet_id=$1', [sheetId])).rows[0].count).toBe(3)
  })

  it('authors an empty native summary column only from allowed plain text and rechecks every retry', async () => {
    const assistantSummary = { viewId: gridId, requestId: randomUUID(), sourceFieldIds: [labelField] }
    const payload = { sheetId, name: '合成摘要配置', assistantSummary }
    const create = (id: string, body: unknown) => request(server).post('/api/multitable/fields').set('Authorization', token(id)).send(body as object)
    const sources = await view(manager, { assistantDetail: 'summarySources' })
    expect(sources.status, JSON.stringify(sources.body)).toBe(200)
    expect(sources.body.data.fields).toContainEqual({ id: labelField, name: '组件名称' })
    expect(sources.body.data.fields.map((f: {id: string}) => f.id)).not.toEqual(expect.arrayContaining([replyField]))
    expect(sources.body.data.fields.map((f: {id: string}) => f.id)).not.toContain(itemSummary)
    expect((await view(member, { assistantDetail: 'summarySources' })).status).toBe(403)
    expect((await create(member, payload)).status).toBe(403)
    expect((await create(manager, { ...payload, property: { arbitrary: true } })).status).toBe(400)
    expect((await create(manager, { ...payload, assistantSummary: { ...assistantSummary, sourceFieldIds: [replyField] } })).status).toBe(403)
    expect((await create(manager, { ...payload, assistantSummary: { ...assistantSummary, viewId: 'missing' } })).status).toBe(403)
    // The archive flags must not refuse this SERIALIZABLE route on a live, unblocked sheet.
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    let first
    try {
      await q("UPDATE meta_sheets SET recovery_writer_state='applying' WHERE id=$1", [sheetId])
      const blocked = await create(manager, payload)
      expect([blocked.status, blocked.body.error?.code]).toEqual([409, 'RECOVERY_IN_PROGRESS'])
      await q('UPDATE meta_sheets SET recovery_writer_state=NULL WHERE id=$1', [sheetId])
      first = await create(manager, payload)
      expect(first.status, JSON.stringify(first.body)).toBe(201)
      expect((await create(manager, payload)).body).toEqual(first.body)
    } finally {
      await q('UPDATE meta_sheets SET recovery_writer_state=NULL WHERE id=$1', [sheetId])
      vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', undefined)
      vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', undefined)
    }
    const id = first.body.data.fieldId
    try {
      expect((await create(manager, payload)).body).toEqual(first.body)
      expect((await create(manager, { ...payload, name: 'changed' })).status).toBe(409)
      const stored = (await q('SELECT type,property FROM meta_fields WHERE id=$1', [id])).rows[0]
      expect(stored).toMatchObject({ type: 'longText', property: { aiShortcut: { kind: 'summarize', sourceFieldIds: [labelField] } } })
      expect((await q('SELECT 1 FROM meta_records WHERE sheet_id=$1 AND data ? $2', [sheetId, id])).rows).toEqual([])
      await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only) VALUES ($1,$2,'user',$3,false,true)", [sheetId, labelField, member])
      try { expect((await create(manager, payload)).status).toBe(403) }
      finally { await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheetId, labelField, member]) }
      await setPolicy(manager, 'disabled')
      try { expect((await create(manager, payload)).status).toBe(403) }
      finally { await setPolicy(manager, 'inherit') }
    } finally { await q('DELETE FROM meta_fields WHERE id=$1', [id]) }
    expect((await create(manager, payload)).status).toBe(409)
  })

  it('refuses to count a computed condition or partial search when source disclosure cannot be established', async () => {
    const formula = randomUUID()
    await q("INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,'派生采购额','formula',$3::jsonb)", [formula, sheetId, JSON.stringify({ expression: replyField })])
    try {
      expect((await count(member, { viewerFilter: JSON.stringify({ conditions: [{ fieldId: formula, operator: 'is', value: 'x' }] }) })).status).toBe(400)
      expect((await count(member, { search: '采购' })).status).toBe(422)
      expect((await count(member)).body.data.count).toBe(1)
    } finally { await q('DELETE FROM meta_fields WHERE id=$1', [formula]) }
  })

  it('does not treat a formerly AI-filled text column as a safe source after its shortcut is removed', async () => {
    const id = randomUUID()
    const property = { aiShortcut: { kind: 'summarize', sourceFieldIds: [replyField] } }
    await q("INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,'历史摘要','longText',$3::jsonb)", [id, sheetId, JSON.stringify(property)])
    try {
      const changed = await request(server).patch('/api/multitable/fields/' + id).set('Authorization', token(manager)).send({ property: {} })
      expect(changed.status, JSON.stringify(changed.body)).toBe(200)
      const choices = await view(manager, { assistantDetail: 'summarySources' })
      expect(choices.body.data.fields.map((field: { id: string }) => field.id)).not.toContain(id)
      expect((await count(manager, { viewerFilter: JSON.stringify({ conditions: [{ fieldId: id, operator: 'isEmpty' }] }) })).status).toBe(400)
    } finally { await q('DELETE FROM meta_fields WHERE id=$1', [id]) }
  })

  it('matches the current user’s filtered records and omits denied rows, fields and pre-permission totals', async () => {
    const [reader, admin] = await Promise.all([view(member), view(manager)])
    expect((await count(manager, { limit: 1 })).body).toEqual({ ok: true, data: { count: 2 } })
    expect((await count(member, { limit: 1 })).body).toEqual({ ok: true, data: { count: 1 } })
    expect((await count(member, { viewId: restrictedGrid })).status).toBe(403)
    expect(reader.status, JSON.stringify(reader.body)).toBe(200)
    expect(admin.status, JSON.stringify(admin.body)).toBe(200)
    const ordinary = await request(server).get('/api/multitable/view').set('Authorization', token(member)).query({ sheetId, viewId: gridId })
    expect(ordinary.status, JSON.stringify(ordinary.body)).toBe(200)
    expect(reader.body.data.rows.map((row: { id: string }) => row.id)).toEqual(ordinary.body.data.rows.map((row: { id: string }) => row.id))
    expect(reader.body.data.rows).toEqual([expect.objectContaining({
      id: publicRow, data: { [projectField]: 'P01', [labelField]: '合成可见件', [makeOrBuyField]: '外购' },
    })])
    expect(admin.body.data.rows.map((row: { id: string }) => row.id).sort()).toEqual([deniedRow, publicRow].sort())
    expect(admin.body.data.rows.find((row: { id: string }) => row.id === publicRow).data[replyField]).toBe('回复仅授权人可见')
    expect(reader.body.data.meta.stockPreparationProcurementFields).toMatchObject({ projectNo: projectField, componentName: labelField })
    expect(reader.body.data.fields.find((field: { id: string }) => field.id === makeOrBuyField).options)
      .toEqual([{ value: '外购' }, { value: '自制' }])
    expect(reader.headers['cache-control']).toContain('no-store')
    const serialized = JSON.stringify(reader.body)
    for (const forbidden of [replyField, deniedRow, outsideView, '回复仅授权人可见', '合成受限件', unrelated, '"total":', '"hasMore":']) {
      expect(serialized).not.toContain(forbidden)
    }
    const derivedFilter = { viewerFilter: JSON.stringify({ conditions: [{ fieldId: quoteExtract, operator: 'is', value: 'demo' }] }) }
    expect((await count(member, derivedFilter)).status).toBeGreaterThanOrEqual(400)
    expect((await count(manager, derivedFilter)).status).toBe(200)
    const refused = await view(member, { viewerFilter: JSON.stringify({ conditions: [{ fieldId: replyField, operator: 'is', value: '任意' }] }) })
    expect(refused.status).toBe(400)
    expect(JSON.stringify(refused.body)).not.toContain(replyField)
  })

  it('returns BOM candidates only for the issued, visible project and drawing fields', async () => {
    const { getObjectFieldId } = await import('../../src/multitable/provisioning')
    const code = getObjectFieldId(projectId, objectId, 'componentCode')
    const active = getObjectFieldId(projectId, objectId, 'active')
    const fields = [code, active]
    try {
      for (const [id, type] of [[code, 'string'], [active, 'boolean']]) {
        await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)',
          [id, sheetId, id, type, JSON.stringify({ stockPreparation: { ownership: 'plm_system' } })])
      }
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE sheet_id=$1',
        [sheetId, JSON.stringify({ [code]: 'DRAW-01', [active]: true })])
      const schema = await view(member, { assistantDetail: 'bomReviewFields' })
      expect(schema.body.data.rows).toEqual([])
      expect(schema.body.data.meta.stockPreparationBomReviewFields).toMatchObject({ projectNo: projectField, componentCode: code, active })
      const params = { assistantDetail: 'bomReviewRows', viewerFilter: JSON.stringify({ conditions: [
        { fieldId: projectField, operator: 'is', value: 'P01' }, { fieldId: code, operator: 'is', value: 'DRAW-01' },
      ] }) }
      const authorized = await view(member, params)
      expect(authorized.body.data.rows.map((r: { id: string }) => r.id)).toEqual([publicRow])
      expect(JSON.stringify(authorized.body)).not.toContain(makeOrBuyField)
      expect((await view(manager, params)).body.data.rows).toHaveLength(2)
      expect((await view(member, { assistantDetail: 'bomReviewRows' })).status).toBe(400)
      expect((await view(member, { ...params, viewId: restrictedGrid })).status).toBe(403)
      await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only) VALUES($1,$2,'user',$3,false,true)",
        [sheetId, code, member])
      expect((await view(member, params)).status).toBe(400)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheetId, code, member])
      await q('UPDATE meta_records SET data=data - $2::text[] WHERE sheet_id=$1', [sheetId, fields])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, fields])
    }
  })

  it('resolves an attested occurrence only for an active target, signed tenant and current authorized evidence', async () => {
    const { getObjectFieldId } = await import('../../src/multitable/provisioning')
    const key = randomBytes(16).toString('hex')
    const target = { key, tenantId: 'default', projectNo: 'P01', sheetId, viewId: gridId, recordId: publicRow,
      componentSourceId: 'legacy-part', parentSourceId: 'legacy-parent', path: 'root/part', sourceVersion: 'S2', lastPlmRefreshRunId: 'R2' }
    const writtenAt = '2026-10-26T01:00:00.000Z'
    const evidence = { idempotencyKey: 'position-key-left', lastPlmRefreshAt: writtenAt, active: true, componentCode: 'C01', componentSourceId: target.componentSourceId,
      parentSourceId: target.parentSourceId, path: target.path, sourceVersion: target.sourceVersion, lastPlmRefreshRunId: target.lastPlmRefreshRunId }
    const fields = Object.entries(evidence).map(([logical, value]) => [getObjectFieldId(projectId, objectId, logical), value] as const)
    const targetId = randomUUID()
    const read = (tenantId = 'default', userId = manager, reviewKey = key) => request(server).get('/api/multitable/view')
      .query({ assistant: 'true', assistantDetail: 'bomOccurrence', reviewKey })
      .set('Authorization', 'Bearer ' + jwt.sign({ userId, tenantId }, signingKey, { expiresIn: '5m' }))
    const originalTargets = process.env.QIAN_STOCK_REVIEW_TARGETS
    const originalFlag = process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED
    try {
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([target])
      process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED = 'true'
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [manager, target.tenantId])
      await q("INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id,status,created_by) VALUES($1,$2,$3,$4,$5,'active',$6)",
        [targetId, target.tenantId, target.projectNo, sheetId, objectId, manager])
      for (const [id, value] of fields) {
        await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$1,$3,$4::jsonb)',
          [id, sheetId, id === getObjectFieldId(projectId, objectId, 'lastPlmRefreshAt') ? 'date' : typeof value === 'boolean' ? 'boolean' : 'string', JSON.stringify({ stockPreparation: { ownership: 'plm_system' } })])
      }
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE sheet_id=$1', [sheetId, JSON.stringify(Object.fromEntries(fields))])
      const allowed = await read()
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200)
      expect(allowed.body.data).toEqual({ sheetId, viewId: gridId, recordId: publicRow, code:'C01', projectNo:'P01' })
      expect((await read('other')).status).toBe(403)
      expect((await read('default', outsider)).status).toBe(403)
      for (const change of [{ lastPlmRefreshRunId:'stale' }, { path:'different' }, { recordId:outsideView }]) {
        process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([{ ...target, ...change }])
        expect((await read()).status).toBe(403)
      }
      const { recordId, lastPlmRefreshRunId, ...source } = target
      const rule = { ...source, sourceContentDigest: 'a'.repeat(32), externalSystemId: 'plm-fixture' }
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([rule])
      expect((await read()).status).toBe(403)
      await q('UPDATE integration_stock_prep_project_target SET pilot_enabled_at=now(), pilot_readiness_version=1 WHERE id=$1',[targetId])
      const receipt = { recordId, runId:lastPlmRefreshRunId, writtenAt, sourceContentDigest:rule.sourceContentDigest, externalSystemId:rule.externalSystemId }
      await q(`INSERT INTO integration_stock_prep_refresh_execution
        (id,tenant_id,sheet_id,project_no,write_scope_key,lane,lease_run_id,lease_id,fencing_epoch,generation,generation_token,
         token_revision,plan_digest,planned_counts,refresh_binding,status,started_by,finished_at,bom_review_receipts)
        VALUES($1,$2,$3,$4,$3,'small_apply','run','lease',1,1,'g','rev','d','{}','{}','succeeded',$5,now(),$6::jsonb)`,
        [targetId, target.tenantId, sheetId, target.projectNo, manager, JSON.stringify({[key]:receipt})])
      const auto = await read()
      expect(auto.status, JSON.stringify(auto.body)).toBe(200)
      expect(auto.body.data).toEqual(allowed.body.data)
      expect((await read('other')).status).toBe(403)
      expect((await read('default', outsider)).status).toBe(403)
      for (const change of [{ externalSystemId: 'other' }, { sourceContentDigest: 'b'.repeat(32) }]) {
        process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([{ ...rule, ...change }])
        expect((await read()).status).toBe(403)
      }
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([rule])
      const positioned = { ...rule, sourceLineId: 'frozen-left', sourceLineConfig: 'cfg-left' }
      const reference = createHash('sha256').update(JSON.stringify(['qian/bom-position/v1', key,
        positioned.sourceLineId, positioned.sourceLineConfig])).digest('hex').slice(0, 32)
      const positionReceipt = { ...receipt, idempotencyKey: evidence.idempotencyKey,
        sourceLineId: positioned.sourceLineId, sourceLineConfig: positioned.sourceLineConfig }
      const replaceReceipt = (value: typeof receipt) => q('UPDATE integration_stock_prep_refresh_execution SET bom_review_receipts=$2::jsonb WHERE id=$1',
        [targetId, JSON.stringify({ [key]: value })])
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([positioned])
      await replaceReceipt(positionReceipt)
      expect((await read('default', manager, reference)).body.data).toEqual(allowed.body.data)
      expect((await read('default', outsider, reference)).status).toBe(403)
      expect((await read()).status).toBe(403)
      const otherPosition = { ...positionReceipt, idempotencyKey: 'position-key-right' }
      await replaceReceipt(otherPosition)
      expect((await read('default', manager, reference)).status).toBe(403)
      await replaceReceipt(receipt)
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([rule])
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',[recordId,JSON.stringify({
        [getObjectFieldId(projectId,objectId,'lastPlmRefreshAt')]:'2026-10-27T01:00:00.000Z',
      })])
      expect((await read()).status).toBe(403)
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',[recordId,JSON.stringify(Object.fromEntries(fields))])
      await q(`INSERT INTO integration_stock_prep_refresh_execution
        (id,tenant_id,sheet_id,project_no,write_scope_key,lane,lease_run_id,lease_id,fencing_epoch,generation,generation_token,
         token_revision,plan_digest,planned_counts,refresh_binding,status,started_by)
        VALUES($1,$2,$3,$4,$3,'small_apply','retry','lease2',2,1,'g','rev','d','{}','{}','running',$5)`,
        [targetId+'-retry',target.tenantId,sheetId,target.projectNo,manager])
      expect((await read()).status).toBe(403)
      await q("UPDATE integration_stock_prep_refresh_execution SET status='partial', finished_at=now() WHERE id=$1", [targetId+'-retry'])
      expect((await read()).status).toBe(403)
      await q("UPDATE integration_stock_prep_refresh_execution SET status='succeeded' WHERE id=$1", [targetId+'-retry'])
      expect((await read()).status).toBe(403)
      await q('UPDATE integration_stock_prep_refresh_execution SET fencing_epoch=1, bom_review_receipts=$2::jsonb WHERE id=$1',
        [targetId+'-retry', JSON.stringify({ [key]: receipt })])
      expect((await read()).status).toBe(403)
      process.env.QIAN_STOCK_REVIEW_TARGETS = JSON.stringify([target])
      await setPolicy(manager, 'disabled')
      expect((await read()).status).toBe(403)
    } finally {
      await setPolicy(manager, 'inherit')
      if (originalTargets === undefined) delete process.env.QIAN_STOCK_REVIEW_TARGETS
      else process.env.QIAN_STOCK_REVIEW_TARGETS = originalTargets
      if (originalFlag === undefined) delete process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED
      else process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED = originalFlag
      await q('DELETE FROM integration_stock_prep_refresh_execution WHERE sheet_id=$1 AND id IN ($2,$3)', [sheetId,targetId,targetId+'-retry'])
      await q('DELETE FROM integration_stock_prep_project_target WHERE id=$1', [targetId])
      await q('DELETE FROM user_orgs WHERE user_id=$1 AND org_id=$2', [manager, target.tenantId])
      const ids = fields.map(([id]) => id)
      await q('UPDATE meta_records SET data=data - $2::text[] WHERE sheet_id=$1', [sheetId, ids])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, ids])
    }
  })

  it('explains visible AI fields only when every source is visible, without returning examples or prompt configuration', async () => {
    const params = { assistantDetail: 'aiFields' }
    const [editor, reader] = await Promise.all([view(manager, params), view(member, params)])
    expect(editor.status).toBe(200)
    expect(editor.body.data).toEqual({ modelAvailable: false, fields: [
      { id: itemSummary, name: '物料摘要', targetType: 'longText', task: 'summarize', editable: true },
      { id: quoteExtract, name: '回复提取', targetType: 'string', task: 'extract', editable: true },
      { id: privateSummary, name: '内部摘要', targetType: 'longText', task: 'summarize', editable: true },
    ] })
    expect(reader.status).toBe(200)
    expect(reader.body.data).toEqual({ modelAvailable: false, fields: [
      { id: itemSummary, name: '物料摘要', targetType: 'longText', task: 'summarize', editable: false },
    ] })
    for (const reply of [reader, editor]) {
      for (const forbidden of [publicRow, replyField, '回复仅授权人可见', '私有提取配置文案']) {
        expect(JSON.stringify(reply.body)).not.toContain(forbidden)
      }
    }
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true)`, [sheetId, labelField, member])
    try {
      expect((await view(member, params)).body.data).toEqual({ modelAvailable: false, fields: [] })
      expect((await view(member, { ...params, viewId: restrictedGrid })).status).toBe(403)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheetId, labelField, member])
    }
  })

  it('applies the signed-in actor’s personal filter and hidden fields on the same view', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'true')
    await q('INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
      [gridId, member, JSON.stringify({
        filterInfo: { conditions: [{ fieldId: projectField, operator: 'is', value: 'P02' }] },
        hiddenFieldIds: [labelField],
      })])
    const extraP02 = `personal-p02-${suffix}-`
    await q(`INSERT INTO meta_records (id,sheet_id,data)
      SELECT $1 || n::text,$2,$3::jsonb FROM generate_series(1,2) AS n`,
    [extraP02, sheetId, JSON.stringify({ [projectField]: 'P02', [makeOrBuyField]: '外购' })])
    try {
      const [personal, shared] = await Promise.all([view(member), view(manager)])
      expect((await count(member)).body.data).toEqual({ count: 3 })
      expect((await count(manager)).body.data).toEqual({ count: 2 })
      expect(personal.status).toBe(200)
      expect(personal.body.data.rows.map((row: { id: string }) => row.id).sort())
        .toEqual([outsideView, extraP02 + '1', extraP02 + '2'].sort())
      for (const row of personal.body.data.rows) expect(row.data).toEqual({ [projectField]: 'P02', [makeOrBuyField]: '外购' })
      expect(JSON.stringify(personal.body)).not.toContain(labelField)
      expect((await view(member, { assistantDetail: 'aiFields' })).body.data.fields).toEqual([])
      expect(shared.status, JSON.stringify(shared.body)).toBe(200)
      expect(shared.body.data.rows.map((row: { id: string }) => row.id).sort()).toEqual([deniedRow, publicRow].sort())
      expect(shared.body.data.rows[0].data).toHaveProperty(labelField)
    } finally {
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND left(id,length($2))=$2', [sheetId, extraP02])
      await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2', [gridId, member])
      vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'false')
    }
  })

  it('respects a conditional row-deny and caps an oversized first page without publishing a total', async () => {
    await q('UPDATE meta_sheets SET conditional_read_rules=$2::jsonb WHERE id=$1',
      [sheetId, JSON.stringify([{ id: 'test-rule', fieldId: labelField, operator: 'eq', value: '合成可见件', effect: 'deny_read' }])])
    try {
      const restricted = await view(member)
      expect(restricted.status).toBe(200)
      expect(restricted.body.data.rows).toEqual([])
      expect((await count(member, { limit: 1 })).body.data).toEqual({ count: 0 })
      expect((await count(manager, { limit: 1 })).body.data).toEqual({ count: 2 })
    } finally {
      await q("UPDATE meta_sheets SET conditional_read_rules='[]'::jsonb WHERE id=$1", [sheetId])
    }
    const batch = `window-${suffix}-`
    await q(`INSERT INTO meta_records (id,sheet_id,data)
      SELECT $1 || n::text,$2,$3::jsonb FROM generate_series(1,205) AS n`,
    [batch, sheetId, JSON.stringify({ [projectField]: 'P01', [labelField]: '合成窗口件' })])
    try {
      const bounded = await view(manager, { limit: 5000 })
      expect(bounded.status).toBe(200)
      expect(bounded.body.data.rows).toHaveLength(200)
      expect((await count(manager, { limit: 1 })).body).toEqual({ ok: true, data: { count: 207 } })
      expect((await count(member, { limit: 1 })).body).toEqual({ ok: true, data: { count: 206 } })
      expect(bounded.body.data).not.toHaveProperty('page')
      expect(JSON.stringify(bounded.body)).not.toContain('"total":')
    } finally {
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND left(id,length($2))=$2', [sheetId, batch])
    }
  })

  it('counts at the scan boundary and returns only a refusal above it or for the People directory', async () => {
    const batch = `cap-${suffix}-`
    await q(`INSERT INTO meta_records (id,sheet_id,data)
      SELECT $1 || n::text,$2,$3::jsonb FROM generate_series(1,9997) AS n`,
    [batch, sheetId, JSON.stringify({ [projectField]: 'P01' })])
    try {
      // The shared view matches 9,999 of the 10,000 records. One of its matches is denied to the member.
      expect((await count(manager, { limit: 1 })).body).toEqual({ ok: true, data: { count: 9999 } })
      expect((await count(member, { limit: 1 })).body).toEqual({ ok: true, data: { count: 9998 } })
      await q('INSERT INTO meta_records (id,sheet_id,data) VALUES ($1,$2,$3::jsonb)',
        [batch + 'overflow', sheetId, JSON.stringify({ [projectField]: 'P02' })])
      const overflow = await count(member, { limit: 1 })
      expect(overflow.status).toBe(413)
      expect(overflow.body).toEqual({ ok: false, error: { code: 'ASSISTANT_VIEW_TOO_LARGE', message: expect.any(String) } })
      expect(JSON.stringify(overflow.body)).not.toMatch(/10001|10000|9999|9998/)
    } finally {
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND left(id,length($2))=$2', [sheetId, batch])
    }

    const { SYSTEM_PEOPLE_SHEET_DESCRIPTION } = await import('../../src/multitable/system-sheet-predicate')
    await q('UPDATE meta_sheets SET description=$2 WHERE id=$1', [sheetId, SYSTEM_PEOPLE_SHEET_DESCRIPTION])
    try {
      const directory = await count(manager)
      expect(directory.status).toBe(403)
      expect(directory.body).not.toHaveProperty('data')
      expect(directory.body.error).not.toHaveProperty('total')
    } finally {
      await q('UPDATE meta_sheets SET description=NULL WHERE id=$1', [sheetId])
    }
  })

  it('enforces deployment and sheet switches at read and interpretation, and recovers through an authorized policy update', async () => {
    expect((await setPolicy(manager, 'disabled')).body.data).toMatchObject({ enabled: false, mode: 'disabled' })
    try {
      expect((await caps(member)).body.data.enabled).toBe(false)
      expect((await view(member)).status).toBe(403)
      expect((await count(member)).status).toBe(403)
      expect((await view(member, { assistantDetail: 'aiFields' })).status).toBe(403)
      expect((await interpret(member, '帮我看看')).status).toBe(403)
    } finally {
      expect((await setPolicy(manager, 'inherit')).status).toBe(200)
    }
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'TRUE')
    try {
      expect((await caps(member)).body.data.enabled).toBe(false)
      expect((await view(member)).status).toBe(403)
      expect((await count(member)).status).toBe(403)
      expect((await view(member, { assistantDetail: 'aiFields' })).status).toBe(403)
      expect((await interpret(member, '帮我看看')).status).toBe(403)
    } finally {
      vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    }
    const reading = await view(member)
    expect(reading.status).toBe(200)
    const offline = await interpret(member, '这个项目下一步怎么安排')
    expect(offline.status, JSON.stringify(offline.body)).toBe(200)
    expect(offline.body.data).toEqual({ available: false, intent: 'clarify' })
  })

  it('reserves and settles real suggestion usage for a local reply, clarification and malformed output', async () => {
    const address = server.address()
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Expected loopback fixture')
    const origin = `http://127.0.0.1:${address.port}`
    const cases = [
      { id: 'qian-001', question: 'Which purchases need a reply?' },
      { id: 'qian-002', question: '上一批呢？' },
      { id: 'qian-003', question: '仓库处理完了吗？' },
    ]
    const outputs = ['unanswered_purchases', 'clarify', 'warehouse_status\nextra synthetic text']
    const reservations: string[] = []
    // Only the completion endpoint is synthetic. Observe the committed reservation before returning usage.
    localModel.post('/v1/chat/completions', async (req, res, next) => {
      try {
        const i = reservations.length
        if (req.get('authorization') || req.body.model !== 'synthetic-qian' || !cases[i]
          || !req.body.messages?.[0]?.content?.endsWith(JSON.stringify(cases[i].question))) {
          res.sendStatus(400)
          return
        }
        const pending = await q(`SELECT id FROM multitable_ai_usage_ledger
          WHERE sheet_id=$1 AND subject_key=$2 AND action='suggest' AND status='in_flight'`, [sheetId, member])
        if (pending.rows.length !== 1) { res.sendStatus(409); return }
        reservations.push(pending.rows[0].id)
        res.json({
          choices: [{ message: { content: outputs[i] } }],
          usage: { prompt_tokens: 20 + i, completion_tokens: 2 },
        })
      } catch (error) { next(error) }
    })
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_AI_PROVIDER', 'local-openai-compat')
    vi.stubEnv('MULTITABLE_AI_BASE_URL', origin)
    vi.stubEnv('MULTITABLE_AI_API_KEY', '')
    vi.stubEnv('MULTITABLE_AI_ROUTING_POLICY', '')
    vi.stubEnv('MULTITABLE_AI_MODEL', 'synthetic-qian')
    vi.stubEnv('MULTITABLE_AI_TENANT_DAILY_TOKEN_CAP', '100000')
    vi.stubEnv('MULTITABLE_AI_TENANT_WEEKLY_TOKEN_CAP', '500000')
    vi.stubEnv('MULTITABLE_AI_CONFIRM_LIVE_REQUESTS', '1')
    vi.stubEnv('MULTITABLE_AI_ENABLED', '1')
    try {
      const result = await captureCases({ cases, origin, sheetId, accessToken: token(member).slice('Bearer '.length), intervalMs: 0 })
      expect(result).toEqual({
        ok: false, codes: ['MODEL_UNAVAILABLE'], attempted: 3,
        responses: [
          { id: 'qian-001', available: true, intent: 'unanswered_purchases', latencyMs: expect.any(Number) },
          { id: 'qian-002', available: true, intent: 'clarify', latencyMs: expect.any(Number) },
          { id: 'qian-003', available: false, intent: 'clarify', latencyMs: expect.any(Number) },
        ],
      })
      // Even an unusable classification consumed model tokens. Each estimate must be settled in place.
      const settled = await q(`SELECT id, status, prompt_tokens, completion_tokens, estimated_cost_usd::float AS cost
        FROM multitable_ai_usage_ledger WHERE sheet_id=$1 AND user_id=$2 AND provider='local-openai-compat'
          AND model='synthetic-qian' ORDER BY prompt_tokens`, [sheetId, member])
      expect(new Set(reservations).size).toBe(3)
      expect(settled.rows).toEqual(reservations.map((id, i) => ({
        id, status: 'succeeded', prompt_tokens: 20 + i, completion_tokens: 2, cost: 0,
      })))
    } finally {
      vi.stubEnv('MULTITABLE_AI_ENABLED', '0')
      vi.stubEnv('MULTITABLE_AI_CONFIRM_LIVE_REQUESTS', '0')
    }
  })
})
