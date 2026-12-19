import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { poolManager as MainPool } from '../../src/integration/db/connection-pool'
import { up as createFollowUp } from '../../src/db/migrations/zzzz20261211121500_business_assistant_follow_up'
import { down as removeDates, up as addDates } from '../../src/db/migrations/zzzz20261213090000_business_assistant_follow_up_due_date'

const suffix = randomUUID().slice(0, 8)
const org = 'b2-' + suffix
const alternateOrg = 'other-' + suffix
const actor = 'creator-' + suffix
const reader = 'viewer-' + suffix
const editor = 'editor-' + suffix
const base = 'base_src_' + suffix
const target = 'base_dst_' + suffix
const first = 'source_one_' + suffix
const second = 'source_two_' + suffix
const secret = 'quote_' + suffix
const extraFilter = 'scope_' + suffix
const key = randomBytes(32).toString('hex')
const prefix = '/api/multitable/business-assistant/follow-up-drafts'
let sheetId: string, viewId: string, replyField: string, nameField: string, codeField: string
let doneField: string, replyDateField: string
let pools: typeof MainPool, server: Server
const q = (sql: string, args?: unknown[]) => pools.get().query(sql, args)
const auth = (userId: string, tenantId: string | null = org) =>
  'Bearer ' + jwt.sign({ userId, ...(tenantId ? { tenantId } : {}) }, key, { expiresIn: '5m' })
const definition = () => ({ baseId: target, name: '采购跟进表', source: {
  sheetId, viewId, projectNo: '项目甲', purchaseOption: '外购', intent: 'unanswered_purchases',
} })
const preview = (token = auth(actor)) => request(server).post(prefix).set('Authorization', token).send(definition())
const commit = (id: string, token = auth(actor)) => request(server).post(`${prefix}/${id}/commit`).set('Authorization', token).send({ version: 1 })
type Result = { sheetId: string; viewId: string }
const path = (r: Result) => `/api/multitable/sheets/${r.sheetId}/business-assistant/follow-up`
const list = (result: Result, token = auth(actor), exporting = false) =>
  request(server).get(path(result)).set('Authorization', token).query({ viewId: result.viewId, ...(exporting ? { purpose: 'export' } : {}) })
const origin = (r: Result, id: string, token = auth(actor)) =>
  request(server).get(`${path(r)}/items/${id}/source`).set('Authorization', token).query({ viewId: r.viewId })
const patch = (r: Result, id: string, values: Record<string, unknown>, token = auth(actor)) =>
  request(server).patch(`${path(r)}/items/${id}`).set('Authorization', token).send({ viewId: r.viewId, ...values })
async function makeDraft() {
  const p = await preview()
  expect(p.status, JSON.stringify(p.body)).toBe(201)
  return p.body.data.draftId as string
}
async function makeTable(): Promise<Result> {
  const c = await commit(await makeDraft())
  expect(c.status, JSON.stringify(c.body)).toBe(201)
  return c.body.data
}

async function dueFieldId(table: Result): Promise<string> {
  const { rows } = await q(`SELECT f.id, f.name, f.type FROM business_assistant_follow_up_tables t
    JOIN meta_fields f ON f.sheet_id=t.sheet_id AND f.id=(t.field_ids->>'dueDate')
    WHERE t.sheet_id=$1`, [table.sheetId])
  expect(rows).toEqual([{ id: expect.any(String), name: '跟进截止日', type: 'date' }])
  return rows[0].id
}

describe.skipIf(!process.env.DATABASE_URL)('controlled procurement follow-up through JWT and PostgreSQL', () => {
  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      NODE_ENV: 'production', SECRET_PROVIDER: 'env', JWT_SECRET: key, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false',
      RBAC_OPTIONAL: '0', DB_SSL: 'false', BUSINESS_ASSISTANT_ENABLED: 'true', MULTITABLE_ENABLE_PERSONAL_VIEWS: 'true',
    })) vi.stubEnv(name, value)
    ;({ poolManager: pools } = await import('../../src/integration/db/connection-pool'))
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const { getObjectFieldId, getObjectSheetId, getObjectViewId } = await import('../../src/multitable/provisioning')
    const project = org + ':integration-core', object = 'plm_stock_preparation_main'
    sheetId = getObjectSheetId(project, object)
    viewId = getObjectViewId(project, object, 'prep-fill')
    const field = (name: string) => getObjectFieldId(project, object, name)
    replyField = field('procurementReply')
    doneField = field('procurementDone')
    replyDateField = field('procurementReplyDate')
    nameField = field('componentName')
    codeField = field('componentCode')
    const app = express()
    app.use(express.json(), jwtAuthMiddleware)
    app.use('/api/multitable', univerMetaRouter())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    for (const [user, permissions] of [
      [actor, ['multitable:write', 'multitable:manage-schema', 'multitable:base:read', 'stock-prep:operate', 'stock-prep:read']],
      [reader, ['multitable:read', 'multitable:base:read']],
      [editor, ['multitable:write', 'multitable:base:read']],
    ] as const) {
      await q(`INSERT INTO users (id,email,name,password_hash,role,permissions,is_active,is_admin,activation_status,local_password_set,must_change_password)
        VALUES ($1,$2,$1,'synthetic','member',$3::jsonb,true,false,'activated',true,false)`,
      [user, user + '@example.invalid', JSON.stringify(permissions)])
      await q('INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,true),($1,$3,true)', [user,org,alternateOrg])
    }
    await q('INSERT INTO meta_bases (id,name,owner_id) VALUES ($1,$1,$3),($2,$2,$3)', [base,target,actor])
    await q('INSERT INTO meta_sheets (id,name,base_id,row_level_read_permissions_enabled) VALUES ($1,$1,$2,true)', [sheetId,base])
    await q(`INSERT INTO plugin_multitable_object_registry (sheet_id,project_id,object_id,plugin_name)
      VALUES ($1,$2,$3,'plugin-integration-core')`, [sheetId,project,object])
    const filter = { conditions: [{ fieldId: extraFilter, operator: 'is', value: 'show' }] }
    await q(`INSERT INTO meta_views (id,sheet_id,name,type,filter_info) VALUES ($1,$2,'采购现场','grid',$3::jsonb)`,
      [viewId,sheetId,JSON.stringify(filter)])
    const definitions = [
      [field('projectNo'), 'string', { stockPreparation: { ownership: 'plm_system' } }],
      [nameField, 'string', { stockPreparation: { ownership: 'plm_system' } }],
      [codeField, 'string', { stockPreparation: { ownership: 'plm_system' } }],
      [field('active'), 'boolean', { stockPreparation: { ownership: 'plm_system' } }],
      [replyField, 'string', { stockPreparation: { ownership: 'human_preserved' } }],
      [doneField, 'boolean', { stockPreparation: { ownership: 'human_preserved' } }],
      [replyDateField, 'date', { stockPreparation: { ownership: 'human_preserved' } }],
      [field('makeOrBuy'), 'select', { options: [{ value: '外购' }, { value: '自制' }],
        stockPreparation: { ownership: 'human_preserved', optionSource: { type: 'config_info', key: 'make_or_buy' } } }],
      [secret, 'string', {}], [extraFilter, 'string', {}],
    ] as const
    for (const [n, [id, type, property]] of definitions.entries()) {
      await q('INSERT INTO meta_fields (id,sheet_id,name,type,property,"order") VALUES ($1,$2,$1,$3,$4::jsonb,$5)',
        [id,sheetId,type,JSON.stringify(property),n])
    }
    for (const [id, code] of [[first, 'SYN-A01'], [second, 'SYN-B02']]) {
      await q('INSERT INTO meta_records (id,sheet_id,data) VALUES ($1,$2,$3::jsonb)', [id,sheetId,JSON.stringify({
        [field('projectNo')]: '项目甲', [field('active')]: true, [field('makeOrBuy')]: '外购', [replyField]: '', [doneField]: id === second,
        [nameField]: '合成物料', [codeField]: code, [secret]:'合成受限报价', [extraFilter]:'show',
      })])
    }
  })

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close'); server.close(); await closed
    }
    if (pools) {
      await q('DELETE FROM meta_config_revisions WHERE actor_id=$1', [actor])
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 OR sheet_id IN (SELECT id FROM meta_sheets WHERE base_id=$2)', [sheetId,target])
      await q('DELETE FROM record_permissions WHERE sheet_id=$1 OR sheet_id IN (SELECT id FROM meta_sheets WHERE base_id=$2)', [sheetId,target])
      await q('DELETE FROM business_assistant_follow_up_drafts WHERE tenant_id=$1',[org])
      await q('DELETE FROM meta_sheets WHERE base_id IN ($1,$2)', [base,target])
      await q('DELETE FROM meta_bases WHERE id IN ($1,$2)', [base,target])
      await q('DELETE FROM user_orgs WHERE org_id IN ($1,$2)', [org,alternateOrg])
      await q('DELETE FROM users WHERE id IN ($1,$2,$3)', [actor,reader,editor])
    }
    vi.unstubAllEnvs()
  })

  describe('purchase-query', () => {
    const projectNo = '合成跨页'
    const recordId = (position: number) => 'cross-' + suffix + '-' + String(position).padStart(3, '0')
    const filters = { supplier: '星河', replyDateFrom: '2026-12-01', replyDateTo: '2026-12-13' }
    let projectFieldId: string, fieldId: string, supplier: string, material: string, active: string
    let previousBoardFlag: string | undefined
    const query = (overrides: Record<string, unknown> = {}, token = auth(reader)) =>
      request(server).post('/api/multitable/business-assistant/purchase-query').set('Authorization', token).send({
        sheetId, viewId, projectNo, projectFieldId, fieldId, purchaseOption: '外购',
        intent: 'unanswered_unfinished_purchases', filters, ...overrides,
      })

    beforeAll(async () => {
      previousBoardFlag = process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED
      vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
      const { getObjectFieldId } = await import('../../src/multitable/provisioning')
      const field = (key: string) => getObjectFieldId(org + ':integration-core', 'plm_stock_preparation_main', key)
      projectFieldId = field('projectNo')
      fieldId = field('makeOrBuy')
      supplier = field('ext_supplier')
      material = field('componentSourceId')
      active = field('active')
      for (const [id, stockPreparation] of [
        [supplier, { ownership: 'human_preserved', preserveOnRefresh: true, extension: true, packId: 'synthetic', packVersion: 1 }],
        [material, { ownership: 'plm_system' }],
      ] as const) {
        await q("INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES ($1,$2,$1,'string',$3::jsonb)",
          [id, sheetId, JSON.stringify({ stockPreparation })])
      }
      // Positions 1 and 201 are the same material on opposite ends of the inclusive date range.
      // Position 200 is made in-house. The remaining near misses vary one condition at a time.
      const dates: Record<number, string> = { 1: '2026-12-01', 201: '2026-12-13', 203: '2026-12-14', 204: '2026-11-30' }
      const records = Array.from({ length: 209 }, (_, index) => {
        const n = index + 1
        return { id: recordId(n), data: {
          [projectFieldId]: n === 209 ? '其他合成项目' : projectNo, [active]: n !== 207,
          [extraFilter]: n === 208 ? 'hide' : 'show', [fieldId]: n === 200 ? '自制' : '外购',
          [supplier]: n > 1 && n < 200 ? '其他' : n === 202 ? '星河分厂' : filters.supplier,
          [replyDateField]: dates[n] ?? '2026-12-05', [replyField]: n === 206 ? '已确认' : '', [doneField]: n === 205,
          [nameField]: '零件' + n, [codeField]: 'SYN-' + n, [material]: 'M-' + (n === 201 ? 1 : n),
          [secret]: '受限报价',
        } }
      })
      await q(`INSERT INTO meta_records(id,sheet_id,data)
        SELECT id,$1,data FROM jsonb_to_recordset($2::jsonb) AS r(id text,data jsonb) ORDER BY id`,
      [sheetId, JSON.stringify(records)])
    })

    afterAll(async () => {
      vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', previousBoardFlag)
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id LIKE $2', [sheetId, 'cross-' + suffix + '-%'])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, [supplier, material]])
    })

    it('counts across the project and limits only the evidence rows', async () => {
      const all = await query({ intent: 'all_purchases', filters: {} })
      expect(all.status, JSON.stringify(all.body.error)).toBe(200)
      expect(all.headers['cache-control']).toBe('no-store')
      expect(all.body.data).toMatchObject({
        sheetId, viewId, projectNo, reviewed: 206, matched: 205, distinctMaterials: 204,
        canCreateFollowUp: false, canSaveView: false, truncated: true,
      })
      expect(all.body.data.rows).toHaveLength(200)
      expect(all.body.data.rows[199].id).toBe(recordId(201))
      expect(JSON.stringify(all.body)).not.toMatch(/受限报价|星河|已确认/)
      const unfinished = await query({ intent: 'unfinished_purchases', filters: {} }, auth(actor))
      expect(unfinished.body.data).toMatchObject({ matched: 204, canCreateFollowUp: false, canSaveView: false })
      const small = await query({ projectNo: '项目甲', filters: {} }, auth(actor))
      expect(small.body.data).toMatchObject({ reviewed: 2, matched: 1, truncated: false, canCreateFollowUp: true })
      expect(small.body.data.rows.map((row: { id: string }) => row.id)).toEqual([first])
    })

    it('retains a confirmed match after 200 unclassified rows in the bounded evidence list', async () => {
      const fixturePrefix = 'uncertain-' + suffix + '-'
      const records = Array.from({ length: 201 }, (_, i) => ({
        id: fixturePrefix + String(i + 1).padStart(3, '0'),
        data: {
          [projectFieldId]: '待判定样例', [active]: true, [extraFilter]: 'show', [fieldId]: i === 200 ? '外购' : null,
          [replyField]: '', [material]: 'M-' + i, [nameField]: '合成零件' + (i + 1),
        },
      }))
      try {
        await q(`INSERT INTO meta_records(id,sheet_id,data)
          SELECT id,$1,data FROM jsonb_to_recordset($2::jsonb) AS r(id text,data jsonb) ORDER BY id`,
        [sheetId, JSON.stringify(records)])
        const result = await query({ projectNo: '待判定样例', intent: 'unanswered_purchases', filters: {} })
        expect(result.status).toBe(200)
        expect(result.body.data).toMatchObject({
          reviewed: 201, matched: 1, distinctMaterials: 1, truncated: true, canCreateFollowUp: false,
        })
        const rows: Array<{ id: string; group: string; label: string | null }> = result.body.data.rows
        expect(rows).toHaveLength(200)
        expect(rows.filter(row => row.group === 'unanswered')).toEqual([
          expect.objectContaining({ id: fixturePrefix + '201', label: '合成零件201' }),
        ])
        expect(rows.filter(row => row.group === 'unknown_class')).toHaveLength(199)
      } finally {
        await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id LIKE $2', [sheetId, fixturePrefix + '%'])
      }
    })

    it('applies an exact supplier, inclusive reply days and both statuses before taking the evidence window', async () => {
      for (const [intent, positions] of [
        ['all_purchases', [1, 201, 205, 206]],
        ['unanswered_purchases', [1, 201, 205]],
        ['unfinished_purchases', [1, 201, 206]],
        ['unanswered_unfinished_purchases', [1, 201]],
      ] as const) {
        const result = await query({ intent })
        expect(result.status, JSON.stringify(result.body.error)).toBe(200)
        expect(result.body.data).toMatchObject({
          reviewed: 206, matched: positions.length, distinctMaterials: positions.length - 1,
          truncated: false, canCreateFollowUp: false, canSaveView: false,
        })
        expect(result.body.data.rows.map((row: { id: string }) => row.id)).toEqual(positions.map(recordId))
      }
      const single = await query({ filters: { ...filters, replyDateFrom: filters.replyDateTo } })
      expect(single.body.data.rows.map((row: { id: string }) => row.id)).toEqual([recordId(201)])
      expect((await query({ filters: { supplier: '星' } })).body.data.matched).toBe(0)
    })

    it('matches the displayed reply day across both Shanghai midnight boundaries', async () => {
      const previousZone = process.env.MULTITABLE_BUSINESS_TIMEZONE
      const projectNo = '合成回复日期'
      const records = [
        '2026-12-12T15:59:59.999Z', '2026-12-12T16:00:00.000Z', '2026/12/13',
        Date.parse('2026-12-13T15:59:59.999Z'), '2026-12-13T16:00:00.000Z',
      ].map((day, i) => ({
        id: recordId(300 + i), data: {
          [projectFieldId]: projectNo, [active]: true, [extraFilter]: 'show', [fieldId]: '外购',
          [supplier]: filters.supplier, [replyDateField]: day, [replyField]: '', [doneField]: false,
        },
      }))
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
      try {
        await q(`INSERT INTO meta_records(id,sheet_id,data)
          SELECT id,$1,data FROM jsonb_to_recordset($2::jsonb) AS r(id text,data jsonb) ORDER BY id`,
        [sheetId, JSON.stringify(records)])
        const result = await query({
          projectNo, intent: 'unfinished_purchases', filters: { ...filters, replyDateFrom: filters.replyDateTo },
        })
        expect(result.status).toBe(200)
        expect(result.body.data).toMatchObject({
          reviewed: 5, matched: 3,
          rows: [301, 302, 303].map(n => ({ id: recordId(n), replyDate: filters.replyDateTo })),
        })
      } finally {
        vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', previousZone)
        await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, records.map(row => row.id)])
      }
    })

    it('rechecks row permissions and a personal view on each read without applying them to other viewers', async () => {
      try {
        await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
          VALUES ($1,$2,'user',$3,'none')`, [sheetId, recordId(1), reader])
        const visible = await query()
        expect(visible.body.data).toMatchObject({ reviewed: 205, matched: 1, distinctMaterials: 1 })
        expect(visible.body.data.rows).toEqual([expect.objectContaining({ id: recordId(201) })])
        await q('INSERT INTO meta_view_personal_configs(view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
          [viewId, reader, JSON.stringify({
            filterInfo: { conditions: [{ fieldId: codeField, operator: 'is', value: 'SYN-1' }] },
          })])
        expect((await query()).body.data).toMatchObject({ reviewed: 0, matched: 0, rows: [] })
        expect((await query({}, auth(actor))).body.data).toMatchObject({ reviewed: 206, matched: 2 })
      } finally {
        await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2', [viewId, reader])
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3', [sheetId, recordId(1), reader])
      }
    })

    it('keeps the result read-only when row permissions shrink a multi-page source below 200 visible rows', async () => {
      const ids = Array.from({ length: 7 }, (_, i) => recordId(i + 2))
      try {
        await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
          SELECT $1, unnest($2::text[]), 'user', $3, 'none'`, [sheetId, ids, reader])
        const answer = await query({ intent: 'unanswered_purchases', filters: {} })
        expect(answer.body.data).toMatchObject({
          reviewed: 199, matched: 197, truncated: false, canCreateFollowUp: false, canSaveView: false,
        })
        expect(answer.body.data.rows.map((row: { id: string }) => row.id)).toContain(recordId(201))
      } finally {
        await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=ANY($2::text[]) AND subject_id=$3',
          [sheetId, ids, reader])
      }
    })

    it('uses personal sort order and omits labels and material counts hidden in that view', async () => {
      try {
        await q('INSERT INTO meta_view_personal_configs(view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
          [viewId, reader, JSON.stringify({
            sortInfo: { rules: [{ fieldId: replyDateField, desc: true }] },
            hiddenFieldIds: [nameField, codeField, material],
          })])
        const result = await query()
        expect(result.body.data).toMatchObject({
          matched: 2, distinctMaterials: null,
          rows: [{ id: recordId(201), label: null }, { id: recordId(1), label: null }],
        })
      } finally {
        await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2', [viewId, reader])
      }
    })

    it('advertises purchaseQuery only when both board and sheet permit the query', async () => {
      const capabilities = () => request(server).get(`/api/multitable/sheets/${sheetId}/business-assistant`)
        .set('Authorization', auth(reader))
      const enabled = await capabilities()
      expect(enabled.status).toBe(200)
      expect(enabled.body.data).toMatchObject({ enabled: true, purchaseQuery: true })
      vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'false')
      try {
        const boardOff = await capabilities()
        expect(boardOff.body.data.enabled).toBe(true)
        expect(boardOff.body.data).not.toHaveProperty('purchaseQuery')
        expect((await query()).status).toBe(403)
      } finally {
        vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
      }
      try {
        await q('UPDATE meta_sheets SET business_assistant_disabled=true WHERE id=$1', [sheetId])
        const sheetOff = await capabilities()
        expect(sheetOff.body.data.enabled).toBe(false)
        expect(sheetOff.body.data).not.toHaveProperty('purchaseQuery')
        expect((await query()).status).toBe(404)
      } finally {
        await q('UPDATE meta_sheets SET business_assistant_disabled=false WHERE id=$1', [sheetId])
      }
    })

    it('requires an explicitly registered supplier extension for supplier filters only', async () => {
      const original = await q('SELECT property FROM meta_fields WHERE id=$1', [supplier])
      try {
        await q("UPDATE meta_fields SET property=property #- '{stockPreparation,packId}' WHERE id=$1", [supplier])
        const refused = await query()
        expect(refused.status).toBe(422)
        expect(refused.body.error.code).toBe('PURCHASE_FILTER_UNAVAILABLE')
        expect(refused.body.data).toBeUndefined()
        const dateOnly = await query({ filters: { replyDateFrom: '2026-12-13', replyDateTo: '2026-12-13' } })
        expect(dateOnly.body.data.rows.map((row: { id: string }) => row.id)).toEqual([recordId(201)])
      } finally {
        await q('UPDATE meta_fields SET property=$2::jsonb WHERE id=$1', [supplier, JSON.stringify(original.rows[0].property)])
      }
    })

    it('refuses a hidden supplier or reply date without silently removing the filter', async () => {
      for (const id of [supplier, replyDateField]) {
        try {
          await q(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
            VALUES ($1,$2,'user',$3,false,true)`, [sheetId, id, reader])
          const denied = await query()
          expect(denied.status).toBe(422)
          expect(denied.body.error.code).toBe('PURCHASE_FILTER_UNAVAILABLE')
          expect(denied.body.data).toBeUndefined()
          expect((await query({ intent: 'all_purchases', filters: {} })).body.data.matched).toBe(205)
        } finally {
          await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheetId, id, reader])
        }
      }
    })

    it('rejects changed purchase options, stale bindings, unrelated tenants and invalid filters', async () => {
      for (const override of [{ purchaseOption: '停止采购' }, { projectFieldId: codeField }, { fieldId: nameField }]) {
        const stale = await query(override)
        expect(stale.status).toBe(409)
        expect(stale.body.error.code).toBe('PURCHASE_CHOICE_CHANGED')
        expect(stale.body.data).toBeUndefined()
      }
      expect((await query({}, auth(actor, alternateOrg))).status).toBe(404)
      for (const invalid of [{ replyDateFrom: '2026-02-29' }, { ...filters, replyDateTo: '2026-11-30' }, { unknown: true }]) {
        const invalidRead = await query({ filters: invalid })
        expect(invalidRead.status).toBe(400)
        expect(invalidRead.body.error.code).toBe('VALIDATION_ERROR')
      }
    })

    it('keeps query-only filters and all purchases out of the follow-up draft contract', async () => {
      const draft = definition()
      for (const extra of [{ filters }, { intent: 'all_purchases' }]) {
        const rejected = await request(server).post(prefix).set('Authorization', auth(actor)).send({
          ...draft, source: { ...draft.source, projectNo, ...extra },
        })
        expect(rejected.status).toBe(400)
        expect(rejected.body.error.code).toBe('VALIDATION_ERROR')
        expect(rejected.body.data).toBeUndefined()
      }
    })

    it('accepts the scan limit and refuses to publish a partial total one row over it', async () => {
      try {
        await q(`INSERT INTO meta_records(id,sheet_id,data)
          SELECT $2::text || i,$1,'{}'::jsonb FROM generate_series(1,
            10000 - (SELECT count(*)::integer FROM meta_records WHERE sheet_id=$1)) AS i`,
        [sheetId, 'filler-' + suffix + '-'])
        expect((await query()).body.data).toMatchObject({ reviewed: 206, matched: 2 })
        await q("INSERT INTO meta_records(id,sheet_id,data) VALUES ($1,$2,'{}'::jsonb)", ['filler-' + suffix + '-extra', sheetId])
        const tooLarge = await query()
        expect(tooLarge.status).toBe(413)
        expect(tooLarge.body.error.code).toBe('ASSISTANT_VIEW_TOO_LARGE')
        expect(tooLarge.body.data).toBeUndefined()
      } finally {
        await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id LIKE $2', [sheetId, 'filler-' + suffix + '-%'])
      }
    })
  })

  it('creates a review for one verified BOM position and rechecks source access before commit, replay and disclosure', async () => {
    const { getObjectFieldId } = await import('../../src/multitable/provisioning')
    const project = org + ':integration-core', object = 'plm_stock_preparation_main'
    const projectNo = '项目甲', reviewKey = randomBytes(16).toString('hex')
    const field = (logical: string) => getObjectFieldId(project, object, logical)
    await q("INSERT INTO user_roles(user_id,role_id) VALUES($1,'stock-prep_frontline')",[actor])
    await q("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES($1,'stock-prep',true,'platform_admin')",[actor])
    const sourceFields = { componentCode: 'SAME-BOLT', componentSourceId: 'bolt', parentSourceId: 'root',
      path: '["root","bolt"]', sourceVersion: '1', lastPlmRefreshRunId: 'batch', idempotencyKey: 'left-key' }
    const original = await q('SELECT id,data FROM meta_records WHERE sheet_id=$1', [sheetId])
    const { componentCode, idempotencyKey, ...identity } = sourceFields
    const binding = { ...identity, key: reviewKey, tenantId: org, projectNo, sheetId, viewId, recordId: first }
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED','true')
    vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([binding]))
    const source = { intent: 'bom_occurrence', projectNo, sheetId, viewId, reviewKey }
    const draft = (token = auth(actor), input = source) => request(server).post(prefix).set('Authorization',token)
      .send({ baseId: target, name: '位置复核', source: input })
    const deny = () => q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",[sheetId,first,actor])
    const allow = () => q('DELETE FROM record_permissions WHERE sheet_id=$1 AND record_id=$2 AND subject_id=$3',[sheetId,first,actor])
    await q("INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id,status,created_by) VALUES($1,$2,$3,$4,$5,'active',$6)",
      [suffix,org,projectNo,sheetId,object,actor])
    try {
      for (const logical of Object.keys(sourceFields)) {
        await q("INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$1,'string',$3::jsonb) ON CONFLICT(id) DO NOTHING",
          [field(logical),sheetId,JSON.stringify({ stockPreparation:{ownership:'plm_system'} })])
      }
      for (const record of [first,second]) {
        const cells = { ...sourceFields, idempotencyKey: record === first ? idempotencyKey : 'right-key' }
        await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',[record,JSON.stringify(Object.fromEntries(Object.entries(cells).map(([k,v])=>[field(k),v])))])
      }
      expect((await draft(auth(reader))).status).not.toBe(201)
      expect((await draft(auth(actor), { ...source, projectNo:'another' })).status).toBe(404)
      const previewed = await draft()
      expect(previewed.status, JSON.stringify(previewed.body)).toBe(201)
      expect(previewed.body.data.items).toEqual([{label: componentCode}])
      await deny()
      expect((await commit(previewed.body.data.draftId)).status).toBe(409)
      await allow()
      const replies = await Promise.all([commit(previewed.body.data.draftId), commit(previewed.body.data.draftId)])
      expect(replies.map(reply=>reply.status).sort()).toEqual([200,201])
      const table = replies[0].body.data
      expect(replies[1].body.data.sheetId).toBe(table.sheetId)
      const items = (await list(table)).body.data.items
      expect(items.map((item: {label:string})=>item.label)).toEqual([componentCode])
      expect((await origin(table,items[0].id)).body.data.recordId).toBe(first)
      expect((await list(table,auth(reader))).body.data.items).toEqual([])
      await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=$1', [viewId, JSON.stringify([codeField])])
      try {
        expect((await list(table)).body.data.items).toEqual([])
        expect((await list(table, auth(actor), true)).status).toBe(403)
        await q('INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
          [viewId, actor, JSON.stringify({ hiddenFieldIds: [] })])
        expect((await list(table)).body.data.items).toEqual(items)
        const exported = await list(table, auth(actor), true)
        expect(exported.status).toBe(200)
        expect(exported.body.data.items).toEqual([{ ...items[0], label: null }])
        expect(JSON.stringify(exported.body)).not.toContain(componentCode)
      } finally {
        await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2', [viewId, actor])
        await q("UPDATE meta_views SET hidden_field_ids='[]'::jsonb WHERE id=$1", [viewId])
      }
      await deny()
      expect((await list(table)).body.data.items).toEqual([])
      expect((await commit(previewed.body.data.draftId)).status).toBe(404)
    } finally {
      await allow()
      for (const row of original.rows) await q('UPDATE meta_records SET data=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(row.data)])
      await q("DELETE FROM user_roles WHERE user_id=$1 AND role_id='stock-prep_frontline'",[actor])
      await q("DELETE FROM user_namespace_admissions WHERE user_id=$1 AND namespace='stock-prep'",[actor])
      await q('DELETE FROM integration_stock_prep_project_target WHERE id=$1',[suffix])
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS','[]')
    }
  })

  it('keeps an automatic position review through a zero-write retry but rejects changed relationship or batch evidence', async () => {
    const { getObjectFieldId } = await import('../../src/multitable/provisioning')
    const project = org + ':integration-core', object = 'plm_stock_preparation_main'
    const field = (logical: string) => getObjectFieldId(project, object, logical)
    const registrationId = randomUUID(), executionId = randomUUID(), retryId = randomUUID()
    const rule = {
      key: randomBytes(16).toString('hex'), tenantId: org, projectNo: '项目甲', sheetId, viewId,
      componentSourceId: 'bolt', parentSourceId: 'root', path: '["root","bolt"]', sourceVersion: '1',
      sourceContentDigest: 'a'.repeat(32), externalSystemId: 'synthetic-plm',
      sourceLineId: '冻结左侧', sourceLineConfig: 'left-position',
    }
    const reviewKey = createHash('sha256').update(JSON.stringify([
      'qian/bom-position/v1', rule.key, rule.sourceLineId, rule.sourceLineConfig,
    ])).digest('hex').slice(0, 32)
    const writtenAt = '2026-12-11T12:00:00.000Z'
    const receipt = {
      recordId: first, runId: 'original-pull', writtenAt, idempotencyKey: 'left-position-key',
      sourceContentDigest: rule.sourceContentDigest, externalSystemId: rule.externalSystemId,
      sourceLineId: rule.sourceLineId, sourceLineConfig: rule.sourceLineConfig,
    }
    const evidence = {
      componentCode: 'SAME-BOLT', componentSourceId: rule.componentSourceId, parentSourceId: rule.parentSourceId,
      path: rule.path, sourceVersion: rule.sourceVersion, lastPlmRefreshRunId: receipt.runId,
      lastPlmRefreshAt: writtenAt, idempotencyKey: receipt.idempotencyKey,
    }
    const original = (await q('SELECT data,version FROM meta_records WHERE id=$1', [first])).rows[0]
    const createdFields: string[] = []
    const source = { sheetId, viewId, projectNo: rule.projectNo, intent: 'bom_occurrence' as const, reviewKey }
    const draft = () => request(server).post(prefix).set('Authorization', auth(actor)).send({
      baseId: target, name: '自动回执位置复核', source,
    })
    const replaceReceipt = (value: typeof receipt) => q(
      'UPDATE integration_stock_prep_refresh_execution SET bom_review_receipts=$2::jsonb WHERE id=$1',
      [retryId, JSON.stringify({ [rule.key]: value })],
    )
    const insertExecution = (id: string, epoch: number, written: number) => q(`INSERT INTO integration_stock_prep_refresh_execution
      (id,tenant_id,sheet_id,project_no,write_scope_key,lane,lease_run_id,lease_id,fencing_epoch,generation,generation_token,
       token_revision,plan_digest,planned_counts,refresh_binding,status,started_by,finished_at,written,attempted_writes,bom_review_receipts)
      VALUES($1,$2,$3,$4,$3,'small_apply',$1,$1,$5,1,'generation','revision','digest','{}','{}','succeeded',$6,now(),$7,$7,$8::jsonb)`,
    [id, org, sheetId, rule.projectNo, epoch, actor, written, JSON.stringify({ [rule.key]: receipt })])
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([rule]))
    try {
      await q("INSERT INTO user_roles(user_id,role_id) VALUES($1,'stock-prep_frontline')", [actor])
      await q("INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source) VALUES($1,'stock-prep',true,'platform_admin')", [actor])
      await q(`INSERT INTO integration_stock_prep_project_target
        (id,tenant_id,project_no,sheet_id,object_id,status,created_by,pilot_enabled_at,pilot_readiness_version)
        VALUES($1,$2,$3,$4,$5,'active',$6,now(),1)`, [registrationId, org, rule.projectNo, sheetId, object, actor])
      for (const logical of Object.keys(evidence)) {
        const inserted = await q(`INSERT INTO meta_fields(id,sheet_id,name,type,property)
          VALUES($1,$2,$1,$3,$4::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id`,
        [field(logical), sheetId, logical === 'lastPlmRefreshAt' ? 'date' : 'string', JSON.stringify({ stockPreparation: { ownership: 'plm_system' } })])
        createdFields.push(...inserted.rows.map(row => row.id))
      }
      await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',
        [first, JSON.stringify(Object.fromEntries(Object.entries(evidence).map(([logical, value]) => [field(logical), value])))])
      await insertExecution(executionId, 1, 1)
      const previewed = await draft()
      expect(previewed.status, JSON.stringify(previewed.body)).toBe(201)
      expect(previewed.body.data.items).toEqual([{ label: evidence.componentCode }])
      const created = await commit(previewed.body.data.draftId)
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const table: Result = created.body.data
      const initial = await list(table)
      expect(initial.status).toBe(200)
      expect(initial.body.data.items).toHaveLength(1)
      const itemId = initial.body.data.items[0].id
      expect((await patch(table, itemId, { version: 1, note: '保留零写重试前的复核意见' })).status).toBe(200)
      const pending = await draft()
      expect(pending.status).toBe(201)

      // Construct the stored pre-v2 formats using the original property order and source hash recipe.
      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
      const legacyOccurrence = hash({
        ...rule, idempotencyKey: receipt.idempotencyKey, recordId: first,
        lastPlmRefreshRunId: receipt.runId, lastPlmRefreshAt: writtenAt,
      })
      const { resolveAssistantProcurementContext } = await import('../../src/multitable/business-assistant-procurement-source')
      const session = { userId: actor, isAdminRole: false, authenticatedTenantId: org, permissions: ['multitable:write', 'stock-prep:operate', 'stock-prep:read'] }
      const context = await resolveAssistantProcurementContext(q, session, source)
      const stored = (await q('SELECT disclosure FROM business_assistant_follow_up_tables WHERE sheet_id=$1', [table.sheetId])).rows[0].disclosure
      expect(stored.occurrenceStamp).toMatch(/^v2:[0-9a-f]{64}$/)
      const legacyContext = hash([org, source, object, base, context.view.filterInfo, context.view.sortInfo,
        context.view.hiddenFieldIds, context.bindings, [], { ...context.disclosure, occurrenceStamp: legacyOccurrence }])
      const oldDraft = await draft()
      expect(oldDraft.status).toBe(201)
      const legacyDraftStamp = hash([legacyContext, stored.recordIdentities])
      await q("UPDATE business_assistant_follow_up_drafts SET definition=jsonb_set(definition,'{sourceStamp}',to_jsonb($2::text)) WHERE id=$1",
        [oldDraft.body.data.draftId, legacyDraftStamp])
      const upgraded = await commit(oldDraft.body.data.draftId)
      expect(upgraded.status, JSON.stringify(upgraded.body)).toBe(201)
      const oldTable: Result = upgraded.body.data
      // Simulate an already-created table at upgrade, whose disclosure contains only the unversioned digest.
      await q("UPDATE business_assistant_follow_up_tables SET disclosure=jsonb_set(disclosure,'{occurrenceStamp}',to_jsonb($2::text)) WHERE sheet_id=$1",
        [oldTable.sheetId, legacyOccurrence])
      const legacyItems = (await list(oldTable)).body.data.items
      expect(legacyItems).toHaveLength(1)
      expect((await origin(oldTable, legacyItems[0].id)).body.data.recordId).toBe(first)
      expect((await commit(oldDraft.body.data.draftId)).status).toBe(200)

      const stableDraft = await draft()
      expect(stableDraft.status).toBe(201)
      const reordered = Object.fromEntries(Object.entries(rule).reverse())
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([{ ...reordered, operatorComment: 'synthetic annotation' }]))
      expect((await commit(stableDraft.body.data.draftId)).status).toBe(201)
      expect((await list(oldTable)).body.data.items).toEqual([])
      expect((await origin(oldTable, legacyItems[0].id)).status).toBe(404)

      // The new execution confirms the same row and original write batch without changing its cells or version.
      await insertExecution(retryId, 2, 0)
      const retried = await list(table)
      expect(retried.status, JSON.stringify(retried.body)).toBe(200)
      expect(retried.body.data.items).toEqual([expect.objectContaining({ id: itemId, label: evidence.componentCode, note: '保留零写重试前的复核意见' })])
      expect((await origin(table, itemId)).body.data.recordId).toBe(first)
      const replayed = await commit(previewed.body.data.draftId)
      expect(replayed.status, JSON.stringify(replayed.body)).toBe(200)
      expect(replayed.body.data).toMatchObject({ ...table, replayed: true })

      for (const change of [{ sourceLineId: '冻结右侧' }, { sourceLineConfig: 'right-position' }]) {
        await replaceReceipt({ ...receipt, ...change })
        expect((await list(table)).body.data.items).toEqual([])
        expect((await origin(table, itemId)).status).toBe(404)
        expect((await commit(previewed.body.data.draftId)).status).toBe(404)
      }
      await replaceReceipt(receipt)
      expect((await list(table)).body.data.items).toHaveLength(1)
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([rule]))
      expect((await list(oldTable)).body.data.items).toHaveLength(1)

      // Even a valid new pull of the same position must not silently replace the frozen review's source batch.
      const nextReceipt = { ...receipt, runId: 'next-pull', writtenAt: '2026-12-12T12:00:00.000Z' }
      await replaceReceipt(nextReceipt)
      await q('UPDATE meta_records SET data=data || $2::jsonb,version=version+1 WHERE id=$1',
        [first, JSON.stringify({ [field('lastPlmRefreshRunId')]: nextReceipt.runId, [field('lastPlmRefreshAt')]: nextReceipt.writtenAt })])
      expect((await draft()).status).toBe(201)
      expect((await commit(pending.body.data.draftId)).status).toBe(409)
      expect((await list(table)).body.data.items).toEqual([])
      expect((await origin(table, itemId)).status).toBe(404)
      expect((await commit(previewed.body.data.draftId)).status).toBe(404)
      expect((await list(oldTable)).body.data.items).toEqual([])
      expect((await commit(oldDraft.body.data.draftId)).status).toBe(404)
    } finally {
      await q('DELETE FROM integration_stock_prep_refresh_execution WHERE id IN ($1,$2)', [executionId, retryId])
      await q('DELETE FROM integration_stock_prep_project_target WHERE id=$1', [registrationId])
      await q('UPDATE meta_records SET data=$2::jsonb,version=$3 WHERE id=$1', [first, JSON.stringify(original.data), original.version])
      await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, createdFields])
      await q("DELETE FROM user_roles WHERE user_id=$1 AND role_id='stock-prep_frontline'", [actor])
      await q("DELETE FROM user_namespace_admissions WHERE user_id=$1 AND namespace='stock-prep'", [actor])
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', '[]')
    }
  })

  it('freezes scope, binds actor and signed tenant, commits once and keeps source work out of generic records', async () => {
    expect((await preview(auth(actor, null))).status).toBe(404)
    expect((await preview(auth(actor, alternateOrg))).status).toBe(404)
    expect((await preview(auth(reader))).status).toBe(403)
    const p = await preview()
    expect(p.status, JSON.stringify(p.body)).toBe(201)
    expect(p.body.data).toMatchObject({ recordCount: 2, audience: 'source_and_target', items: [
      { label: '合成物料 · SYN-A01' }, { label: '合成物料 · SYN-B02' },
    ] })
    const draftId = p.body.data.draftId
    expect((await commit(draftId, auth(editor))).status).toBe(404)
    expect((await commit(draftId, auth(actor, alternateOrg))).status).toBe(404)
    await q('UPDATE meta_records SET version=version+1 WHERE id=$1', [first])
    expect((await commit(draftId)).body.error.code).toBe('DRAFT_SOURCE_CHANGED')
    const id = await makeDraft()
    const [a, b] = await Promise.all([commit(id), commit(id)])
    expect([a.status,b.status].sort(), JSON.stringify([a.body,b.body])).toEqual([200,201])
    expect(a.body.data.sheetId).toBe(b.body.data.sheetId)
    const r: Result = a.body.data
    expect((await q('SELECT id FROM meta_records WHERE sheet_id=$1',[r.sheetId])).rows).toEqual([])
    expect((await q('SELECT description FROM meta_sheets WHERE id=$1',[r.sheetId])).rows[0].description).toBeNull()
    const ordinary = await request(server).get('/api/multitable/view').set('Authorization',auth(reader)).query(r)
    expect(ordinary.status).toBe(200)
    expect(ordinary.body.data.rows).toEqual([])
    expect(JSON.stringify(ordinary.body)).not.toMatch(/合成物料|SYN-A01|SYN-B02|合成受限报价|项目甲/)
    const genericCount = await request(server).get('/api/multitable/view').set('Authorization',auth(reader))
      .query({ ...r, assistant: 'true', assistantDetail: 'count' })
    expect(genericCount.status).toBe(403)
    expect(genericCount.body).not.toHaveProperty('data')
    const assistantGrid = await request(server).get('/api/multitable/view').set('Authorization',auth(reader))
      .query({ ...r, assistant:'true' })
    expect(assistantGrid.status).toBe(403)
    expect(assistantGrid.body).not.toHaveProperty('data')
    const exported = await request(server).get(`/api/multitable/sheets/${r.sheetId}/export-xlsx`)
      .query({ viewId: r.viewId }).set('Authorization',auth(reader)).buffer(true).parse((res, callback) => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.from(chunk)))
        res.on('end', () => callback(null, Buffer.concat(chunks)))
      })
    expect(exported.status).toBe(200)
    const xlsx = await import('xlsx')
    const workbook = xlsx.read(exported.body, { type: 'buffer' })
    expect(xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 })).toEqual([['状态','负责人','复核意见','跟进截止日']])
    expect((await list(r,auth(reader, alternateOrg))).status).toBe(404)
    const result = await list(r,auth(reader))
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.data.items[0]).toMatchObject({ owner:'', note:'', status:'待处理', dueDate:null, editableFields:[] })
    expect((await list(r,auth(reader),true)).body.data).toMatchObject({ canExport:true })
    const item = result.body.data.items[0]
    expect((await patch(r,item.id,{version:1,note:'无权'},auth(reader))).status).toBe(403)
    expect((await origin(r,item.id,auth(reader))).body.data).toEqual({ baseId:base,sheetId,viewId,recordId:first })
    const changes = await Promise.all([patch(r,item.id,{version:1,owner:'采购员'},auth(editor)), patch(r,item.id,{version:1,note:'复核'},auth(editor))])
    expect(changes.map(c=>c.status).sort(), JSON.stringify(changes.map(c=>c.body))).toEqual([200,409])
    await q(`UPDATE meta_sheets SET grid_export_closure='stock_prep_pilot',grid_export_closed_at=now() WHERE id=$1`, [sheetId])
    try {
      expect((await list(r,auth(reader))).body.data.canExport).toBe(false)
      expect((await list(r,auth(reader),true)).status).toBe(403)
    } finally { await q('UPDATE meta_sheets SET grid_export_closure=NULL,grid_export_closed_at=NULL WHERE id=$1',[sheetId]) }
    expect((await q('SELECT data->>$2 AS reply FROM meta_records WHERE id=$1',[first,replyField])).rows[0].reply).toBe('')
  })

  it('freezes the intersected selection, reconfirms its membership and keeps both questions’ access checks on replay', async () => {
    const input = definition()
    input.source.intent = 'unanswered_unfinished_purchases'
    const intersection = () => request(server).post(prefix).set('Authorization', auth(actor)).send(input)
    const update = (id: string, changes: Record<string, unknown>) => q(
      'UPDATE meta_records SET data=data || $2::jsonb, version=version+1 WHERE id=$1', [id, JSON.stringify(changes)],
    )
    const expected = { recordCount: 1, items: [{ label: '合成物料 · SYN-A01' }] }
    const initial = await intersection()
    expect(initial.status).toBe(201)
    expect(initial.body.data).toMatchObject(expected)
    try {
      // An originally excluded row now qualifies. The stale draft must not silently gain a second item.
      await update(second, { [doneField]: false })
      expect((await commit(initial.body.data.draftId)).body.error.code).toBe('DRAFT_SOURCE_CHANGED')
      await update(second, { [replyField]: '已回复' })
      const narrowed = await intersection()
      expect(narrowed.body.data).toMatchObject(expected)
      const id = narrowed.body.data.draftId
      const created = await commit(id)
      expect(created.status).toBe(201)
      const table = created.body.data
      const items = (await list(table)).body.data.items
      expect(items).toHaveLength(1)
      expect((await origin(table, items[0].id)).body.data.recordId).toBe(first)
      await update(first, { [doneField]: true })
      expect((await intersection()).body.error.code).toBe('FOLLOW_UP_EMPTY')
      expect((await commit(id)).body.data).toMatchObject({ sheetId: table.sheetId, replayed: true })
      expect((await list(table)).body.data.items).toEqual(items)
      for (const field of [replyField, doneField, replyDateField]) {
        await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=$1', [viewId, JSON.stringify([field])])
        expect((await intersection()).status).toBe(404)
        expect((await commit(id)).status).toBe(404)
        expect((await list(table)).body.data).toMatchObject({ canExport: false, items: [] })
        expect((await list(table, auth(actor), true)).status).toBe(403)
        expect((await origin(table, items[0].id)).status).toBe(404)
      }
    } finally {
      await q("UPDATE meta_views SET hidden_field_ids='[]'::jsonb WHERE id=$1", [viewId])
      await update(first, { [doneField]: false })
      await update(second, { [doneField]: true, [replyField]: '' })
    }
  })

  it('recomputes purchase labels on existing items after field revocation and intersects personal and shared visibility for export', async () => {
    const table = await makeTable()
    const labels = async (exporting = false) => {
      const response = await list(table, auth(reader), exporting)
      expect(response.status).toBe(200)
      expect(response.body.data.canExport).toBe(true)
      return response.body.data.items.map((item: { label: string | null }) => item.label)
    }
    const both = ['合成物料 · SYN-A01', '合成物料 · SYN-B02']
    const names = ['合成物料', '合成物料']
    expect(await labels()).toEqual(both)
    expect(await labels(true)).toEqual(both)
    const revoke = (fieldId: string) => q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true)`, [sheetId, fieldId, reader])
    const restore = () => q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=ANY($2::text[]) AND subject_id=$3',
      [sheetId, [nameField, codeField], reader])
    try {
      await revoke(codeField)
      expect(await labels()).toEqual(names)
      expect(await labels(true)).toEqual(names)
      await revoke(nameField)
      expect(await labels()).toEqual([null, null])
      expect(await labels(true)).toEqual([null, null])
      await restore()

      await q('INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
        [viewId, reader, JSON.stringify({ hiddenFieldIds: [nameField] })])
      expect(await labels()).toEqual(['SYN-A01', 'SYN-B02'])
      expect(await labels(true)).toEqual(['SYN-A01', 'SYN-B02'])
      await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=$1', [viewId, JSON.stringify([codeField])])
      expect(await labels()).toEqual(['SYN-A01', 'SYN-B02'])
      expect(await labels(true)).toEqual([null, null])
      await q('UPDATE meta_view_personal_configs SET config=$3::jsonb WHERE view_id=$1 AND user_id=$2',
        [viewId, reader, JSON.stringify({ hiddenFieldIds: [] })])
      expect(await labels()).toEqual(both)
      expect(await labels(true)).toEqual(names)
    } finally {
      await restore()
      await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2', [viewId, reader])
      await q("UPDATE meta_views SET hidden_field_ids='[]'::jsonb WHERE id=$1", [viewId])
    }
  })

  it('rechecks row, required and originally filtered fields before list, source navigation, update or export', async () => {
    const r = await makeTable()
    const before = await list(r,auth(editor))
    const [item1,item2] = before.body.data.items
    await q(`INSERT INTO record_permissions (sheet_id,record_id,subject_type,subject_id,access_level)
      VALUES ($1,$2,'user',$3,'none')`, [sheetId,first,editor])
    try {
      const visible = await list(r,auth(editor))
      expect(visible.body.data.items.map((item:{id:string})=>item.id)).toEqual([item2.id])
      expect((await origin(r,item1.id,auth(editor))).status).toBe(404)
      expect((await patch(r,item1.id,{version:1,status:'已完成'},auth(editor))).status).toBe(404)
      expect((await list(r,auth(editor),true)).body.data.items).toEqual(visible.body.data.items)
    } finally { await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND subject_id=$2',[sheetId,editor]) }
    await q(`UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],'"已回复"'::jsonb),version=version+1 WHERE id=$1`,[first,replyField])
    try {
      expect((await origin(r,item1.id,auth(reader))).body.data.recordId).toBe(first)
    } finally {
      await q(`UPDATE meta_records SET data=jsonb_set(data,ARRAY[$2::text],'""'::jsonb),version=version+1 WHERE id=$1`,[first,replyField])
    }
    const prior = (await q('SELECT filter_info FROM meta_views WHERE id=$1',[viewId])).rows[0].filter_info
    await q("UPDATE meta_views SET filter_info='{}'::jsonb WHERE id=$1",[viewId])
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true)`, [sheetId,extraFilter,editor])
    try {
      expect((await list(r,auth(editor))).body.data).toMatchObject({ canExport:false,items:[] })
      expect((await origin(r,item1.id,auth(editor))).status).toBe(404)
      expect((await list(r,auth(editor),true)).status).toBe(403)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3',[sheetId,extraFilter,editor])
      await q('UPDATE meta_views SET filter_info=$2::jsonb WHERE id=$1',[viewId,JSON.stringify(prior)])
    }
    await q('UPDATE meta_sheets SET business_assistant_disabled=true WHERE id=$1',[sheetId])
    try {
      expect((await list(r,auth(editor))).body.data.items).toEqual([])
      expect((await origin(r,item1.id,auth(editor))).status).toBe(404)
      expect((await commit((await q('SELECT id FROM business_assistant_follow_up_drafts WHERE sheet_id=$1',[r.sheetId])).rows[0].id)).status).toBe(404)
    } finally { await q('UPDATE meta_sheets SET business_assistant_disabled=false WHERE id=$1',[sheetId]) }
  })

  async function withLegacyReceipt(check: (conn: Kysely<unknown>) => Promise<void>) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    try {
      await db.connection().execute(async conn => {
        // Keep both migrations and their foreign keys entirely in this connection's temp schema.
        await sql`SET search_path TO pg_temp`.execute(conn)
        await sql`CREATE TEMP TABLE meta_sheets (id text PRIMARY KEY)`.execute(conn)
        await sql`CREATE TEMP TABLE meta_views (id text PRIMARY KEY)`.execute(conn)
        await createFollowUp(conn)
        await sql`INSERT INTO meta_sheets VALUES ('sheet')`.execute(conn)
        await sql`INSERT INTO meta_views VALUES ('view')`.execute(conn)
        await sql`INSERT INTO business_assistant_follow_up_tables
          (sheet_id, view_id, tenant_id, actor_id, source, disclosure, field_ids)
          VALUES ('sheet', 'view', 'tenant', 'actor', '{}', '{}', '{"status":"s","owner":"o","note":"n"}')`.execute(conn)
        await sql`INSERT INTO business_assistant_follow_up_items
          (id, sheet_id, source_record_id, position, status, owner, note, version)
          VALUES (gen_random_uuid(), 'sheet', 'record', 1, '跟进中', '同事', '已有意见', 7)`.execute(conn)
        await check(conn)
      })
    } finally {
      await db.destroy()
    }
  }

  it('preserves migrated work and three-field receipts and enforces date bounds in PostgreSQL', async () => {
    await withLegacyReceipt(async conn => {
      const snapshot = async () => (await sql`
        SELECT to_jsonb(t) AS receipt, to_jsonb(i) - 'due_date' AS work
        FROM business_assistant_follow_up_tables t JOIN business_assistant_follow_up_items i USING (sheet_id)
      `.execute(conn)).rows
      const before = await snapshot()
      expect(before).toHaveLength(1)
      await addDates(conn)
      expect(await snapshot()).toEqual(before)
      const dates = async () => (await sql`SELECT due_date::text FROM business_assistant_follow_up_items`.execute(conn)).rows
      expect(await dates()).toEqual([{ due_date: null }])
      for (const [valid, outside] of [['0001-01-01', '0001-12-31 BC'], ['9999-12-31', '10000-01-01']]) {
        await sql`UPDATE business_assistant_follow_up_items SET due_date = ${valid}::date`.execute(conn)
        await expect(sql`UPDATE business_assistant_follow_up_items SET due_date = ${outside}::date`.execute(conn))
          .rejects.toMatchObject({ code: '23514' })
        expect(await dates()).toEqual([{ due_date: valid }])
      }
      expect(await snapshot()).toEqual(before)
    })
  })

  it('allows rollback before use and refuses to strand a four-field receipt or discard an existing date', async () => {
    await withLegacyReceipt(async conn => {
      await addDates(conn)
      await removeDates(conn)
      await addDates(conn)
      await sql`UPDATE business_assistant_follow_up_tables SET field_ids = field_ids || '{"dueDate":"column"}'::jsonb`.execute(conn)
      await expect(removeDates(conn)).rejects.toThrow('BUSINESS_ASSISTANT_FOLLOW_UP_DUE_DATE_IN_USE')
      await sql`UPDATE business_assistant_follow_up_tables SET field_ids = field_ids - 'dueDate'`.execute(conn)
      await sql`UPDATE business_assistant_follow_up_items SET due_date = DATE '2028-02-29'`.execute(conn)
      await expect(removeDates(conn)).rejects.toThrow('BUSINESS_ASSISTANT_FOLLOW_UP_DUE_DATE_IN_USE')
      expect((await sql`SELECT due_date::text FROM business_assistant_follow_up_items`.execute(conn)).rows).toEqual([{ due_date: '2028-02-29' }])
    })
  })

  it('validates calendar days, preserves omitted due dates and clears only with a current version', async () => {
    const r = await makeTable()
    const [item, other] = (await list(r, auth(editor))).body.data.items
    expect(item.dueDate).toBeNull()
    expect(item.editableFields).toContain('dueDate')
    const source = () => q('SELECT version,data FROM meta_records WHERE id=$1', [first]).then(result => result.rows)
    const before = await source()
    const edit = (version: number, fields: Record<string, unknown>) =>
      patch(r, item.id, { version, ...fields }, auth(editor))
    for (const dueDate of ['', '0000-01-01', '2026-02-29', '2024-04-31', '2024-2-9', '2024-02-29T00:00:00Z', ' 2024-02-29', 20240229]) {
      const invalid = await edit(1, { dueDate, note: '不可部分保存' })
      expect(invalid.status, String(dueDate)).toBe(400)
      expect(invalid.body.error.code).toBe('VALIDATION_ERROR')
    }
    const dueDate = '2024-02-29'
    expect((await edit(1, { dueDate })).body.data).toEqual({ id: item.id, version: 2 })
    expect((await edit(1, { dueDate: null })).body.error.code).toBe('VERSION_CONFLICT')
    expect((await edit(2, { status: '跟进中' })).status).toBe(200)
    expect((await list(r, auth(reader), true)).body.data.items).toMatchObject([
      { id: item.id, version: 3, dueDate, note: '', status: '跟进中' },
      { id: other.id, version: 1, dueDate: null },
    ])
    expect((await edit(3, { dueDate: null })).status).toBe(200)
    expect((await list(r)).body.data.items[0]).toMatchObject({ id: item.id, version: 4, dueDate: null })
    expect(await source()).toEqual(before)
  })

  it('rechecks due date visibility and write permission on list, export and mixed edits', async () => {
    const r = await makeTable()
    const fieldId = await dueFieldId(r)
    const [item] = (await list(r, auth(editor))).body.data.items
    const dueDate = '2027-01-03'
    expect((await patch(r, item.id, { version: 1, dueDate }, auth(editor))).status).toBe(200)
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,true,true)`, [r.sheetId, fieldId, editor])
    const readOnly = (await list(r, auth(editor))).body.data.items[0]
    expect(readOnly.dueDate).toBe(dueDate)
    expect(readOnly.editableFields).toEqual(['status', 'owner', 'note'])
    expect((await patch(r, item.id, { version: 2, dueDate: null, note: '拒绝' }, auth(editor))).status).toBe(403)
    await q('UPDATE field_permissions SET visible=false WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3',
      [r.sheetId, fieldId, editor])
    for (const exporting of [false, true]) {
      const result = await list(r, auth(editor), exporting)
      expect(result.status).toBe(200)
      expect(result.body.data.items).toHaveLength(2)
      expect(JSON.stringify(result.body)).not.toContain('dueDate')
      expect(JSON.stringify(result.body)).not.toContain(dueDate)
    }
    expect((await patch(r, item.id, { version: 2, dueDate: '2027-01-04' }, auth(editor))).status).toBe(403)
    expect((await patch(r, item.id, { version: 2, status: '已完成' }, auth(editor))).status).toBe(200)
    expect((await list(r)).body.data.items[0]).toMatchObject({ version: 3, dueDate, status: '已完成', note: '' })
    await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=$1', [r.viewId, JSON.stringify([fieldId])])
    expect((await list(r)).body.data.items[0]).not.toHaveProperty('dueDate')
    expect((await patch(r, item.id, { version: 3, dueDate: null })).status).toBe(403)
  })

  it('only exports target work cells visible in both the personal and the shared view', async () => {
    const r = await makeTable()
    const { dueDate, note } = (await q('SELECT field_ids FROM business_assistant_follow_up_tables WHERE sheet_id=$1', [r.sheetId])).rows[0].field_ids
    const [item] = (await list(r)).body.data.items
    expect((await patch(r, item.id, { version: 1, dueDate: '2027-05-01', note: '受限意见' })).status).toBe(200)
    await q('UPDATE meta_views SET hidden_field_ids=$2::jsonb WHERE id=$1', [r.viewId, JSON.stringify([dueDate])])
    await q('INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
      [r.viewId, editor, JSON.stringify({ hiddenFieldIds: [note] })])
    const display = (await list(r, auth(editor))).body.data.items[0]
    expect(display.dueDate).toBe('2027-05-01')
    expect(display).not.toHaveProperty('note')
    const exported = (await list(r, auth(editor), true)).body.data.items[0]
    expect(exported).toMatchObject({ status: '待处理', editableFields: ['status', 'owner'] })
    expect(exported).not.toHaveProperty('dueDate')
    expect(exported).not.toHaveProperty('note')
  })

  it('enforces due date view filters without letting unsupported conditions match every row', async () => {
    const r = await makeTable()
    const fieldId = await dueFieldId(r)
    const [dated, undated] = (await list(r)).body.data.items
    const dueDate = '2027-06-01'
    expect((await patch(r, dated.id, { version: 1, dueDate })).status).toBe(200)
    const filter = (operator: string, value?: string) => q('UPDATE meta_views SET filter_info=$2::jsonb WHERE id=$1',
      [r.viewId, JSON.stringify({ conditions: [{ fieldId, operator, value }] })])
    await filter('is', dueDate)
    expect((await list(r)).body.data.items).toMatchObject([{ id: dated.id, dueDate }])
    expect((await origin(r, undated.id)).status).toBe(404)
    await filter('isEmpty')
    expect((await list(r, auth(reader), true)).body.data.items).toMatchObject([{ id: undated.id, dueDate: null }])
    expect((await patch(r, dated.id, { version: 2, dueDate: null })).status).toBe(404)
    await filter('contains', '06')
    expect((await list(r)).status).toBe(404)
    await filter('isNot', '2027-02-29')
    expect((await list(r, auth(reader), true)).status).toBe(404)
  })

  it('keeps legacy three-column receipts usable without implicitly granting due date access', async () => {
    const draftId = await makeDraft()
    const r: Result = (await commit(draftId)).body.data
    const fieldId = await dueFieldId(r)
    await q("UPDATE business_assistant_follow_up_tables SET field_ids=field_ids-'dueDate' WHERE sheet_id=$1", [r.sheetId])
    // A damaged four-column receipt is not a valid legacy receipt.
    expect((await list(r)).status).toBe(404)
    await q(`UPDATE business_assistant_follow_up_tables SET
      disclosure=jsonb_set(disclosure,'{targetFieldIdentities}',(disclosure->'targetFieldIdentities')-$2::text)
      WHERE sheet_id=$1`, [r.sheetId, fieldId])
    await q('DELETE FROM meta_fields WHERE sheet_id=$1 AND id=$2', [r.sheetId, fieldId])
    expect((await commit(draftId)).body.data).toMatchObject({ sheetId: r.sheetId, replayed: true })
    const [legacy] = (await list(r)).body.data.items
    expect(legacy).not.toHaveProperty('dueDate')
    expect(legacy.editableFields).toEqual(['status', 'owner', 'note'])
    expect((await patch(r, legacy.id, { version: 1, dueDate: '2027-01-03' })).status).toBe(403)
    expect((await patch(r, legacy.id, { version: 1, note: '原表可用' })).status).toBe(200)
    const exported = (await list(r, auth(reader), true)).body.data.items[0]
    expect(exported.note).toBe('原表可用')
    expect(exported).not.toHaveProperty('dueDate')
  })

  it('applies target visibility, field write locks and conditional rules before returning work cells', async () => {
    const r = await makeTable()
    const fieldIds = (await q('SELECT field_ids FROM business_assistant_follow_up_tables WHERE sheet_id=$1',[r.sheetId])).rows[0].field_ids
    const [item] = (await list(r)).body.data.items
    expect((await patch(r,item.id,{version:1,owner:'同事',note:'受控意见',status:'跟进中'})).status).toBe(200)
    await q(`INSERT INTO field_permissions (sheet_id,field_id,subject_type,subject_id,visible,read_only)
      VALUES ($1,$2,'user',$3,false,true),($1,$4,'user',$3,true,true)`,[r.sheetId,fieldIds.note,editor,fieldIds.owner])
    const items = (await list(r,auth(editor))).body.data.items
    expect(items[0]).not.toHaveProperty('note')
    expect(items[0].editableFields).toEqual(['status', 'dueDate'])
    expect((await patch(r,item.id,{version:2,owner:'拒绝'},auth(editor))).status).toBe(403)
    const maskedExport = await list(r,auth(editor),true)
    expect(maskedExport.status).toBe(200)
    expect(maskedExport.body.data.items).toEqual(items)
    expect(JSON.stringify(maskedExport.body)).not.toContain('受控意见')
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1',
      [r.sheetId,JSON.stringify([{id:'deny-wip',fieldId:fieldIds.status,operator:'eq',value:'跟进中',effect:'deny_read'}])])
    expect((await list(r,auth(editor))).body.data.items.map((i:{id:string})=>i.id)).not.toContain(item.id)
    expect((await origin(r,item.id,auth(editor))).status).toBe(404)
    await q('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1',[r.sheetId])
    expect((await list(r,auth(reader))).status).toBe(404)
    await q('UPDATE meta_sheets SET deleted_at=NULL WHERE id=$1',[r.sheetId])
    expect((await origin(r,item.id,auth(editor))).status).toBe(404)
  })

  it.each(['note', 'dueDate'])('refuses item values and existence if the %s column is replaced or its original identity is missing', async key => {
    const r = await makeTable()
    const [item] = (await list(r)).body.data.items
    await patch(r, item.id, { version: 1, note: '原始工作意见' })
    const config = (await q('SELECT field_ids,disclosure FROM business_assistant_follow_up_tables WHERE sheet_id=$1', [r.sheetId])).rows[0]
    await q("UPDATE business_assistant_follow_up_tables SET disclosure=disclosure-'targetFieldIdentities' WHERE sheet_id=$1", [r.sheetId])
    expect((await list(r)).status).toBe(404)
    await q('UPDATE business_assistant_follow_up_tables SET disclosure=$2::jsonb WHERE sheet_id=$1', [r.sheetId, JSON.stringify(config.disclosure)])
    const id = config.field_ids[key]
    const previous = (await q('DELETE FROM meta_fields WHERE id=$1 RETURNING name,type,property', [id])).rows[0]
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [id,r.sheetId,previous.name,previous.type,JSON.stringify(previous.property)])
    for (const response of [await list(r), await list(r, auth(actor), true), await origin(r, item.id), await patch(r, item.id, { version: 2, owner: '复核' })]) {
      expect(response.status).toBe(404)
      expect(JSON.stringify(response.body)).not.toContain('原始工作意见')
    }
  })

  it('preserves target notes across source recycling without binding them to a reused source id', async () => {
    const r = await makeTable()
    const [item] = (await list(r)).body.data.items
    await patch(r,item.id,{version:1,note:'保留原事项'})
    const old = (await q('SELECT id,sheet_id,data,version,created_at::text AS birth FROM meta_records WHERE id=$1',[first])).rows[0]
    await q('DELETE FROM meta_records WHERE id=$1',[first])
    expect((await origin(r,item.id)).status).toBe(404)
    await q('INSERT INTO meta_records (id,sheet_id,data,version) VALUES ($1,$2,$3::jsonb,$4)',
      [old.id,old.sheet_id,JSON.stringify(old.data),old.version])
    try {
      expect((await origin(r,item.id)).status).toBe(404)
      expect((await patch(r,item.id,{version:2,note:'不应修改'})).status).toBe(404)
      expect((await list(r)).body.data.items).toHaveLength(1)
      expect((await q('SELECT note FROM business_assistant_follow_up_items WHERE id=$1',[item.id])).rows[0].note).toBe('保留原事项')
    } finally {
      await q('UPDATE meta_records SET created_at=$2::timestamptz WHERE id=$1',[first,old.birth])
    }
  })

  it('restricts own-write grantees and rolls back every work row and receipt on a late database failure', async () => {
    const draftId = await makeDraft()
    const existing = (await q('SELECT id FROM meta_sheets WHERE base_id=$1 ORDER BY id',[target])).rows
    const pool = pools.get()
    const transaction = pool.transaction.bind(pool)
    const injection = vi.spyOn(pool,'transaction').mockImplementation(handler => transaction(async client => handler({
      ...client, query: async (sql, params, options) => {
        if (typeof sql === 'string' && sql.startsWith('UPDATE business_assistant_follow_up_drafts') && params?.[0] === draftId) {
          await client.query('SELECT 1 / 0')
        }
        return client.query(sql,params,options)
      },
    })))
    try {
      expect((await commit(draftId)).status).toBe(503)
    } finally { injection.mockRestore() }
    expect((await q('SELECT id FROM meta_sheets WHERE base_id=$1 ORDER BY id',[target])).rows).toEqual(existing)
    expect((await q('SELECT sheet_id FROM business_assistant_follow_up_drafts WHERE id=$1',[draftId])).rows).toEqual([{sheet_id:null}])
    const c = await commit(draftId)
    expect(c.status).toBe(201)
    const r:Result = c.body.data
    // A member granted write-own can edit their own work records. These private rows were created by the draft actor.
    await q(`INSERT INTO spreadsheet_permissions (sheet_id,subject_type,subject_id,perm_code)
      VALUES ($1,'user',$2,'spreadsheet:write-own')`,[r.sheetId,reader])
    try {
      const own = await list(r,auth(reader))
      expect(own.status).toBe(200)
      expect(own.body.data.items[0].editableFields).toEqual([])
      expect((await patch(r,own.body.data.items[0].id,{version:1,note:'不可写'},auth(reader))).status).toBe(403)
    } finally { await q('DELETE FROM spreadsheet_permissions WHERE sheet_id=$1 AND subject_id=$2',[r.sheetId,reader]) }
  })

  it('applies target shared and personal work-cell filters to lists, edits, evidence and exports', async () => {
    const r = await makeTable()
    const [started, waiting] = (await list(r)).body.data.items
    await patch(r,started.id,{version:1,status:'跟进中'})
    const fieldId = (await q('SELECT field_ids FROM business_assistant_follow_up_tables WHERE sheet_id=$1',[r.sheetId])).rows[0].field_ids.status
    const filter = (value:string) => ({ conditions:[{fieldId,operator:'is',value}] })
    await q('UPDATE meta_views SET filter_info=$2::jsonb WHERE id=$1',[r.viewId,JSON.stringify(filter('跟进中'))])
    expect((await list(r)).body.data.items.map((item:{id:string})=>item.id)).toEqual([started.id])
    expect((await origin(r,waiting.id)).status).toBe(404)
    await q('INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)',
      [r.viewId,editor,JSON.stringify({filterInfo:filter('待处理')})])
    const personalized = (await list(r,auth(editor),true)).body.data.items
    expect(personalized.map((item:{id:string})=>item.id)).toEqual([waiting.id])
    expect((await patch(r,started.id,{version:2,note:'隐藏'},auth(editor))).status).toBe(404)
    await q('UPDATE meta_views SET group_info=$2::jsonb WHERE id=$1',[r.viewId,JSON.stringify({fieldId})])
    expect((await list(r)).status).toBe(404)
    expect((await list(r,auth(editor),true)).status).toBe(404)
  })

  it('keeps personal-scope items private even after the creator removes the personal filter', async () => {
    await q(`INSERT INTO meta_view_personal_configs (view_id,user_id,config) VALUES ($1,$2,$3::jsonb)`,
      [viewId,actor,JSON.stringify({ filterInfo:{conditions:[{fieldId:extraFilter,operator:'is',value:'show'}]} })])
    const p = await preview()
    expect(p.body.data.audience).toBe('actor_only')
    const c = await commit(p.body.data.draftId)
    expect(c.status).toBe(201)
    const r:Result = c.body.data
    await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1 AND user_id=$2',[viewId,actor])
    expect((await list(r)).body.data.items).toHaveLength(2)
    expect((await list(r,auth(reader))).body.data.items).toEqual([])
    expect((await list(r,auth(reader),true)).status).toBe(403)
  })

  it('creates the follow-up sheet under archive fencing in the serializable route', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const id = await makeDraft()
    const response = await commit(id)
    expect(response.status).toBe(201)
    const result: Result = response.body.data
    expect((await list(result)).body.data.items).toHaveLength(2)
    expect((await commit(id)).status).toBe(200)
  })
})
