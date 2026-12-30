// Registered by stock-preparation-row-handoffs.db.test.ts in the migrated multitable DB job.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { getObjectFieldId, getObjectSheetId, getObjectViewId } from '../../src/multitable/provisioning'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'

const requirePlugin = createRequire(import.meta.url)
const { deriveStockPreparationProjectSheetObjectId } = requirePlugin(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-own-base.cjs',
)
const { buildStockPreparationTargetDescriptor } = requirePlugin(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-target-provisioning.cjs',
)
const q = (sql: string, params: unknown[]) => poolManager.get().query(sql, params)
const stamp = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString()

function sheet(tenant: string, projectNo: string, kind: 'main' | 'project' | 'adopted' = 'project', projectId = tenant + ':integration-core') {
  const objectId: string = kind === 'main' ? 'plm_stock_preparation_main'
    : kind === 'adopted' ? 'plm_stock_preparation_sandbox_adopted'
      : deriveStockPreparationProjectSheetObjectId(tenant, projectNo)
  return {
    tenant, projectNo, kind, projectId, objectId, id: getObjectSheetId(projectId, objectId),
    viewId: getObjectViewId(projectId, objectId, 'prep-fill'),
    field: (key: string) => getObjectFieldId(projectId, objectId, key),
  }
}
type Sheet = ReturnType<typeof sheet>
type Field = {
  id: string
  name: string
  type: string
  property: { stockPreparation: { ownership: string } & Record<string, unknown> }
}

export function defineStockPreparationFillHistoryCases() {
  const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip
  suite('Stock-preparation fill history over HTTP and PostgreSQL', () => {
    const seed = randomUUID().slice(0, 8)
    const tenant = 'org-' + seed
    const actor = 'operator-' + seed
    const base = 'history-' + seed
    const main = sheet(tenant, 'A', 'main')
    const target = sheet(tenant, 'B')
    const source = sheet(tenant, 'C')
    const privateSheet = sheet(tenant, 'D')
    const otherOrg = sheet(tenant + '-other', 'E')
    const removed = sheet(tenant, 'F')
    const imitation = sheet(tenant, 'G')
    const adopted = sheet(tenant, 'H', 'adopted')
    const separate = sheet(tenant, 'I', 'project', 'separate-' + seed)
    const sheets = [main, target, source, privateSheet, otherOrg, removed, imitation, adopted, separate]
    const server = usePinnedServer()
    const noClaim = { 'x-test-tenant-claim': 'none' }
    const preview = (s: Sheet, ...recordIds: string[]) =>
      request(server.url()).post('/api/multitable/sheets/' + s.id + '/stock-prep-fill-history')
        .send({ recordIds, viewId: s.viewId })
    const context = async (s: Sheet, headers: Record<string, string> = {}) =>
      (await request(server.url()).get('/api/multitable/context').set(headers)
        .query({ sheetId: s.id, viewId: s.viewId }).expect(200)).body.data.capabilities.stockPreparationFillHistory

    async function install(s: Sheet) {
      await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$3)', [s.id, base, s === imitation ? '备料主表' : s.id])
      await q(`INSERT INTO meta_views(id,sheet_id,name,type,hidden_field_ids) VALUES($1,$2,'Fill','grid',$3::jsonb)`,
        [s.viewId, s.id, JSON.stringify([s.field('active')])])
      if (s !== imitation) {
        await q(`INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name)
          VALUES($1,$2,$3,'plugin-integration-core')`, [s.id, s.projectId, s.objectId])
        if (s.kind !== 'main') {
          await q(`INSERT INTO integration_stock_prep_project_target(id,tenant_id,project_no,sheet_id,object_id)
            VALUES($1,$2,$3,$1,$4)`, [s.id, s.tenant, s.projectNo, s.objectId])
        }
      }
      if (s !== privateSheet) {
        const canWrite = [main, target, imitation, separate].includes(s)
        await q(`INSERT INTO spreadsheet_permissions(sheet_id,user_id,subject_type,subject_id,perm_code)
          VALUES($1,$2,'user',$2,$3)`, [s.id, actor, canWrite ? 'spreadsheet:write' : 'spreadsheet:read'])
      }
      const choices: Record<string, string[]> = {
        materialType: ['metal'], blankType: s === source ? ['cast', 'legacy'] : ['cast'], makeOrBuy: ['buy'],
      }
      const template: Field[] = buildStockPreparationTargetDescriptor({ locale: 'zh' }).fields
      const fields = template.map(({ id, name, type, property }) => ({
        id: s.field(id), name, type, property: {
          ...property,
          ...(property.stockPreparation.ownership === 'plm_system' ? { humanWriteLock: 'plm_system' } : {}),
          ...(choices[id] ? { options: choices[id].map(value => ({ value })) } : {}),
        },
      }))
      if (s === target || s === source) {
        fields.push({
          id: s.field('ext_materialCode'), name: '物料ID', type: 'string',
          property: { humanWriteLock: 'plm_system', stockPreparation: {
            ownership: 'plm_system', extension: true, packId: 'test-pack', packVersion: 1, preserveOnRefresh: false,
          } },
        })
      }
      await q(`INSERT INTO meta_fields(id,sheet_id,name,type,property)
        SELECT id,$1,name,type,property FROM jsonb_to_recordset($2::jsonb) AS f(id text,name text,type text,property jsonb)`,
        [s.id, JSON.stringify(fields)])
    }

    async function row(s: Sheet, componentCode: string, day: number, values: Record<string, unknown> = {}) {
      const id = randomUUID()
      const cells = {
        projectNo: s.projectNo, active: true, idempotencyKey: 'part-' + id, componentCode, componentSpec: 'S',
        // A missing operand also fails closed for the source sheet's equality rule.
        procurementReply: 'allowed', ...values,
      }
      const data = Object.fromEntries(Object.entries(cells).map(([key, value]) => [s.field(key), value]))
      await q('INSERT INTO meta_records(id,sheet_id,data,version,updated_at) VALUES($1,$2,$3::jsonb,1,$4)',
        [id, s.id, JSON.stringify(data), stamp(day)])
      return id
    }

    beforeAll(async () => {
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => {
        // The ordinary operator relies solely on the explicit sheet grants above.
        req.user = (req.header('x-test-admin') === 'true'
          ? { id: actor, role: 'admin' }
          : { id: actor, perms: ['stock-prep:read', 'stock-prep:operate'] }) as typeof req.user
        const claim = req.header('x-test-tenant-claim')
        if (claim !== 'none') req.authenticatedTenantId = claim ?? tenant
        next()
      })
      app.use('/api/multitable', univerMetaRouter())
      server.setApp(app)
      await q("INSERT INTO users(id,email,name,password_hash,role,is_active) VALUES($1,$2,$1,'synthetic','user',true)",
        [actor, actor + '@example.invalid'])
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [actor, tenant])
      await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [base])
      for (const s of sheets) await install(s)
      await q(`INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only)
        VALUES($1,$2,'user',$3,false,false),($4,$5,'user',$3,true,true)`,
        [source.id, source.field('notes'), actor, target.id, target.field('makeOrBuy')])
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1',
        [source.id, JSON.stringify([{ id: 'exclude', fieldId: source.field('procurementReply'),
          operator: 'eq', value: 'exclude', effect: 'deny_read' }])])
    })

    afterAll(async () => {
      vi.unstubAllEnvs()
      const ids = sheets.map(s => s.id)
      for (const table of ['record_permissions', 'field_permissions', 'spreadsheet_permissions', 'meta_records_trash',
        'meta_record_revisions', 'integration_stock_prep_project_target']) {
        await q('DELETE FROM ' + table + ' WHERE sheet_id=ANY($1::text[])', [ids])
      }
      await q('DELETE FROM meta_sheets WHERE id=ANY($1::text[])', [ids])
      await q('DELETE FROM meta_bases WHERE id=$1', [base])
      await q('DELETE FROM user_orgs WHERE user_id=$1', [actor])
      await q('DELETE FROM users WHERE id=$1', [actor])
    })

    it('advertises only writable history fields on registered sheets in the grid context', async () => {
      const keys = ['materialType', 'blankType', 'leadTimeDays', 'notes']
      expect((await context(main)).fieldIds.sort()).toEqual([...keys, 'makeOrBuy'].map(main.field).sort())
      expect((await context(target)).fieldIds.sort()).toEqual(keys.map(target.field).sort())
      expect(await context(source)).toBeUndefined()
      expect(await context(imitation)).toBeUndefined()
    })

    it('scopes a multi-organization operator without a claim to the target registration on both table layouts', async () => {
      const drawing = 'D-multi-org'
      const projectRow = await row(target, drawing, 1)
      const sharedRow = await row(main, drawing, 1)
      await row(source, drawing, 2, { leadTimeDays: 5 })
      await row(otherOrg, drawing, 3, { notes: 'other staging project' })
      await row(adopted, drawing, 4, { notes: 'same staging project but different tenant' })
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [actor, otherOrg.tenant])
      const move = 'UPDATE integration_stock_prep_project_target SET tenant_id=$2 WHERE sheet_id=$1'
      try {
        await q(move, [adopted.id, otherOrg.tenant])
        for (const [s, id] of [[target, projectRow], [main, sharedRow]] as const) {
          expect((await context(s, noClaim)).fieldIds).toContain(s.field('leadTimeDays'))
          const { rows } = (await preview(s, id).set(noClaim).expect(200)).body.data
          expect(rows[0].candidates).toMatchObject([{
            projectNo: source.projectNo, values: { [s.field('leadTimeDays')]: 5 },
          }])
          // Even a second active membership cannot override an explicit, conflicting claim.
          const wrongClaim = { 'x-test-tenant-claim': otherOrg.tenant }
          expect(await context(s, wrongClaim)).toBeUndefined()
          await preview(s, id).set(wrongClaim).expect(403)
        }
      } finally {
        await q(move, [adopted.id, tenant])
        await q('DELETE FROM user_orgs WHERE user_id=$1 AND org_id=$2', [actor, otherOrg.tenant])
      }
    })

    it('takes the exact host project from the target even when the tenant has another staging project', async () => {
      const id = await row(separate, 'D-host', 1)
      await row(separate, 'D-host', 2, { notes: 'same host project' })
      await row(main, 'D-host', 3, { notes: 'other host project' })
      await row(source, 'D-host', 4, { leadTimeDays: 4 })
      const { rows } = (await preview(separate, id).set(noClaim).expect(200)).body.data
      expect(rows[0].candidates).toMatchObject([{ values: { [separate.field('notes')]: 'same host project' } }])
    })

    it('applies the fill-progress membership check to a platform admin without a tenant claim', async () => {
      const id = await row(target, 'D-admin', 1)
      await row(main, 'D-admin', 2, { notes: 'shared history' })
      const admin = { ...noClaim, 'x-test-admin': 'true' }
      const progress = () => request(server.url()).post('/api/multitable/sheets/' + target.id + '/stock-prep-fill-progress')
        .set(admin).send({ recordIds: [id] })
      await progress().expect(200)
      expect((await context(target, admin)).fieldIds).toContain(target.field('notes'))
      const { rows } = (await preview(target, id).set(admin).expect(200)).body.data
      expect(rows[0].candidates[0].values[target.field('notes')]).toBe('shared history')
      await q('DELETE FROM user_orgs WHERE user_id=$1 AND org_id=$2', [actor, tenant])
      try {
        await progress().expect(403)
        expect(await context(target, admin)).toBeUndefined()
        await preview(target, id).set(admin).expect(403)
        await preview(target, id).set(noClaim).expect(403)
      } finally {
        await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [actor, tenant])
      }
    })

    it('respects a read-only grid view even for an actor with write access to the target sheet', async () => {
      const id = await row(target, 'D-view', 1)
      await row(main, 'D-view', 2, { notes: 'visible after write grant' })
      await q(`INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission)
        VALUES($1,'user',$2,'read')`, [target.viewId, actor])
      try {
        expect((await context(target)).readOnlyViewIds).toEqual([target.viewId])
        const denied = await preview(target, id).expect(403)
        expect(denied.body.data).toBeUndefined()
        await request(server.url()).post('/api/multitable/sheets/' + target.id + '/stock-prep-fill-history')
          .send({ recordIds: [id] }).expect(403)
        await q("UPDATE meta_view_permissions SET permission='write' WHERE view_id=$1 AND subject_id=$2", [target.viewId, actor])
        const control = await preview(target, id).expect(200)
        expect(control.body.data.rows[0].candidates[0].values[target.field('notes')]).toBe('visible after write grant')
      } finally {
        await q('DELETE FROM meta_view_permissions WHERE view_id=$1 AND subject_id=$2', [target.viewId, actor])
      }
    })

    it('ranks three visible entries in one shared table, keeps zero and never offers occupied cells for writing', async () => {
      const id = await row(main, '  DR-01  ', 12, { leadTimeDays: 0, notes: 'retain' })
      await row(main, 'DR-01', 1, { notes: 'old' })
      const x = await row(main, 'DR-01', 2, { projectNo: 'X', notes: 'first tie' })
      const y = await row(main, 'DR-01', 2, { projectNo: 'Y', notes: 'second tie' })
      await row(main, 'DR-01 ', 3, {
        componentSpec: 'L', materialType: 'metal', blankType: 'cast', makeOrBuy: 'buy', leadTimeDays: 5, notes: 'latest',
        demandDate: '2026-01-01', procurementReply: 'private', procurementDone: true, actualArrivalDate: '2026-01-02',
        warehouseConfirmation: 'private', warehouseDone: true,
      })
      await row(main, 'DR-01', 4, { active: false, notes: 'inactive' })
      await row(main, 'DR-01', 5, { notes: '  ', procurementReply: 'ignored' })
      await row(main, 'dr-01', 6, { notes: 'case mismatch' })
      const deleted = await row(main, 'DR-01', 7, { notes: 'deleted' })
      await q(`WITH gone AS (DELETE FROM meta_records WHERE id=$1 RETURNING id,sheet_id,data,updated_at)
        INSERT INTO meta_records_trash(record_id,sheet_id,data,original_updated_at) SELECT * FROM gone`, [deleted])
      const result = (await preview(main, id).expect(200)).body.data.rows[0]
      const f = main.field
      expect(result).toMatchObject({ recordId: id, version: 1 })
      expect(result.blankFieldIds.sort()).toEqual([f('materialType'), f('blankType'), f('makeOrBuy')].sort())
      expect(result.candidates).toHaveLength(3)
      expect(result.candidates[0]).toEqual({
        projectNo: 'A', sameProject: true, specDiffers: true, updatedAt: stamp(3), missingOptionFieldIds: [],
        values: { [f('materialType')]: 'metal', [f('blankType')]: 'cast', [f('makeOrBuy')]: 'buy',
          [f('leadTimeDays')]: 5, [f('notes')]: 'latest' },
      })
      expect(result.candidates.slice(1).map((c: { projectNo: string }) => c.projectNo))
        .toEqual(x < y ? ['X', 'Y'] : ['Y', 'X'])
      expect((await preview(main, id).expect(200)).body.data.rows[0].candidates).toEqual(result.candidates)
    })

    it('uses the registered pack code first, maps project fields, and omits hidden, unwritable and obsolete options', async () => {
      const id = await row(target, 'D-2', 9, { ext_materialCode: '  PART-2' })
      const from = await row(source, 'other drawing', 1, {
        ext_materialCode: 'PART-2 ', notes: 'restricted', makeOrBuy: 'buy', blankType: 'legacy', leadTimeDays: 0,
      })
      await row(source, 'D-2', 2, { ext_materialCode: 'different', leadTimeDays: 3 })
      await row(main, 'PART-2', 3, { notes: 'a drawing number is not a material code' })
      await row(main, 'D-2', 4, { notes: 'a newer drawing does not supplement a material hit' })
      const result = (await preview(target, id).expect(200)).body.data.rows[0]
      expect(result.candidates).toEqual([{
        projectNo: source.projectNo, sameProject: false, specDiffers: false, updatedAt: stamp(1),
        values: { [target.field('leadTimeDays')]: 0 }, missingOptionFieldIds: [target.field('blankType')],
      }])
      expect(result.blankFieldIds).not.toContain(target.field('makeOrBuy'))
      expect((await q("SELECT property->'options' AS options FROM meta_fields WHERE id=$1", [target.field('blankType')])).rows)
        .toEqual([{ options: [{ value: 'cast' }] }])
      const response = await preview(source, from).expect(403)
      expect(response.body.data).toBeUndefined()
    })

    it('falls back per target after excluding itself and never matches a conflicting material by drawing', async () => {
      const self = await row(target, '　D-fallback ', 8, { ext_materialCode: ' M-fallback ', notes: 'own entry' })
      const peer = await row(target, 'D-peer', 9, { ext_materialCode: 'M-fallback' })
      await row(main, 'D-fallback', 1, { leadTimeDays: 0 })
      await row(source, 'D-fallback', 2, { ext_materialCode: '  ', leadTimeDays: 2 })
      await row(source, 'D-fallback', 3, { ext_materialCode: 'M-other', leadTimeDays: 3 })
      await row(source, 'D-fallback', 4, { ext_materialCode: 42, leadTimeDays: 4 })
      await row(main, 'D-peer', 10, { notes: 'unused drawing' })
      const { rows } = (await preview(target, self, peer).expect(200)).body.data
      expect(rows[0].candidates).toMatchObject([
        { projectNo: source.projectNo, values: { [target.field('leadTimeDays')]: 2 } },
        { projectNo: main.projectNo, values: { [target.field('leadTimeDays')]: 0 } },
      ])
      expect(rows[1].candidates).toMatchObject([{ values: { [target.field('notes')]: 'own entry' } }])
    })

    it('returns identical drawing suggestions with or without inaccessible material and drawing history', async () => {
      const drawing = 'D-denied-fallback'
      const code = { ext_materialCode: 'M-denied-fallback' }
      const id = await row(target, drawing, 1, code)
      await row(main, drawing, 2, { notes: 'visible drawing' })
      const read = async () => (await preview(target, id).expect(200)).body.data
      const baseline = await read()
      expect(baseline.rows[0].candidates).toMatchObject([{ values: { [target.field('notes')]: 'visible drawing' } }])
      const denied = await row(source, drawing, 3, { ...code, leadTimeDays: 3 })
      await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
        VALUES($1,$2,'user',$3,'none')`, [source.id, denied, actor])
      await row(source, drawing, 4, { ...code, procurementReply: 'exclude', leadTimeDays: 4 })
      await row(source, drawing, 5, { ...code, notes: 'hidden field' })
      await row(source, drawing, 6, { procurementReply: 'exclude', leadTimeDays: 6 })
      await row(source, drawing, 7, { notes: 'hidden field' })
      expect(await read()).toEqual(baseline)
    })

    it('keeps valid source denials when the same sheet also has a malformed rule', async () => {
      const id = await row(target, 'D-mixed-rules', 1)
      await row(source, 'D-mixed-rules', 2, { leadTimeDays: 2 })
      await row(source, 'D-mixed-rules', 3, { procurementReply: 'exclude', leadTimeDays: 3 })
      await q(`UPDATE meta_sheets SET conditional_read_rules=conditional_read_rules || '[{"effect":"deny_read"}]'::jsonb
        WHERE id=$1`, [source.id])
      try {
        const { rows } = (await preview(target, id).expect(200)).body.data
        expect(rows[0].candidates).toMatchObject([{ values: { [target.field('leadTimeDays')]: 2 } }])
      } finally {
        await q('UPDATE meta_sheets SET conditional_read_rules=conditional_read_rules - (-1) WHERE id=$1', [source.id])
      }
    })

    it('reads only the registered project from an adopted sandbox shared with a neighboring project', async () => {
      const id = await row(target, 'D-adopted', 3)
      await row(adopted, 'D-adopted', 1, { notes: 'registered project' })
      await row(adopted, 'D-adopted', 2, { projectNo: 'neighbor', notes: 'neighboring project' })
      const result = (await preview(target, id).expect(200)).body.data.rows[0]
      expect(result.candidates).toEqual([{
        projectNo: adopted.projectNo, sameProject: false, specDiffers: false, updatedAt: stamp(1),
        values: { [target.field('notes')]: 'registered project' }, missingOptionFieldIds: [],
      }])
    })

    it('makes denied history indistinguishable from no matches and applies denials before taking three', async () => {
      const id = await row(target, 'D-3', 20, { ext_materialCode: ' ' })
      const empty = (await preview(target, id).expect(200)).body.data
      expect(empty.rows[0]).toMatchObject({ reason: 'no_history', candidates: [] })
      for (const s of [privateSheet, otherOrg, imitation, removed]) await row(s, 'D-3', 10, { notes: 'not visible' })
      await q('UPDATE meta_sheets SET deleted_at=now() WHERE id=$1', [removed.id])
      const denied = await row(source, 'D-3', 8, { leadTimeDays: 8 })
      await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
        VALUES($1,$2,'user',$3,'none')`, [source.id, denied, actor])
      await row(source, 'D-3', 7, { procurementReply: 'exclude', leadTimeDays: 7 })
      await row(source, 'D-3', 6, { notes: 'hidden only' })
      expect((await preview(target, id).expect(200)).body.data).toEqual(empty)
      for (const day of [1, 2, 3]) await row(source, 'D-3', day, { leadTimeDays: day })
      const { candidates } = (await preview(target, id).expect(200)).body.data.rows[0]
      expect(candidates.map((c: { values: unknown }) => c.values)).toEqual([3, 2, 1].map(day => ({
        [target.field('leadTimeDays')]: day,
      })))
    })

    it('checks the live project registration and active tenant membership on every read', async () => {
      const id = await row(main, 'D-membership', 1)
      await row(target, 'D-membership', 2, { notes: 'active project' })
      expect((await preview(main, id).expect(200)).body.data.rows[0].candidates).toHaveLength(1)
      try {
        await q("UPDATE integration_stock_prep_project_target SET status='archived',archived_at=now() WHERE sheet_id=$1", [target.id])
        expect((await preview(main, id).expect(200)).body.data.rows[0].candidates).toEqual([])
        await q('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [actor, tenant])
        await preview(main, id).expect(403)
      } finally {
        await q('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [actor, tenant])
        await q("UPDATE integration_stock_prep_project_target SET status='active',archived_at=NULL WHERE sheet_id=$1", [target.id])
      }
    })

    it('finds the next visible result past an entire page of rule-denied rows', async () => {
      const id = await row(target, 'D-page', 4)
      const excluded = await row(source, 'D-page', 3, { procurementReply: 'exclude', leadTimeDays: 99 })
      // 1,025 newer denied matches, including the original. Seed them in one statement.
      await q(`INSERT INTO meta_records(id,sheet_id,data,updated_at)
        SELECT r.id || '-' || n,r.sheet_id,r.data || jsonb_build_object($2::text,'copy-' || n),r.updated_at
        FROM meta_records r CROSS JOIN generate_series(1,1024) AS copies(n) WHERE r.id=$1`,
        [excluded, source.field('idempotencyKey')])
      await row(source, 'D-page', 1, { leadTimeDays: 2 })
      const result = (await preview(target, id).expect(200)).body.data.rows[0]
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0].values).toEqual({ [target.field('leadTimeDays')]: 2 })
    })

    it('keeps each sheet’s conditional rules separate and withholds a denied selection as well as its history', async () => {
      const id = await row(target, 'D-mixed', 4)
      const hidden = await row(target, 'D-mixed', 3, { componentSpec: 'blocked', notes: 'hidden target' })
      await row(target, 'D-mixed', 2, { notes: 'same project' })
      await row(source, 'D-mixed', 1, { leadTimeDays: 1 })
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true,conditional_read_rules=$2::jsonb WHERE id=$1',
        [target.id, JSON.stringify([{ id: 'exclude', fieldId: target.field('componentSpec'),
          operator: 'eq', value: 'blocked', effect: 'deny_read' }])])
      try {
        const { rows } = (await preview(target, id, hidden).expect(200)).body.data
        expect(rows[0].candidates).toMatchObject([
          { sameProject: true, values: { [target.field('notes')]: 'same project' } },
          { sameProject: false, values: { [target.field('leadTimeDays')]: 1 } },
        ])
        expect(rows[1]).toEqual({ recordId: hidden, reason: 'readonly', version: null, candidates: [], blankFieldIds: [] })
      } finally {
        await q("UPDATE meta_sheets SET row_level_read_permissions_enabled=false,conditional_read_rules='[]' WHERE id=$1", [target.id])
      }
    })

    it('reports missing codes, inactive rows and locks held by someone else without suggesting values', async () => {
      const noCode = await row(target, '   ', 1)
      const inactive = await row(target, 'D-4', 1, { active: false })
      const locked = await row(target, 'D-4', 1)
      await q("UPDATE meta_records SET locked=true,locked_by='another-operator' WHERE id=$1", [locked])
      await row(main, 'D-4', 2, { notes: 'available' })
      expect((await preview(target, locked, noCode, inactive).expect(200)).body.data.rows).toMatchObject([
        { recordId: locked, reason: 'readonly', candidates: [] },
        { recordId: noCode, reason: 'missing_code', candidates: [] },
        { recordId: inactive, reason: 'inactive', candidates: [] },
      ])
    })

    it('accepts a 200-row selection and rejects empty or oversized selections', async () => {
      const ids = Array.from({ length: 200 }, () => randomUUID())
      await q(`INSERT INTO meta_records(id,sheet_id,data)
        SELECT id,$1,$2::jsonb FROM unnest($3::text[]) AS t(id)`, [main.id, JSON.stringify({
        [main.field('projectNo')]: main.projectNo, [main.field('active')]: true, [main.field('componentCode')]: 'D-5',
      }), ids])
      await row(source, 'D-5', 2, { leadTimeDays: 0 })
      await preview(main).expect(400)
      await preview(main, ...ids, randomUUID()).expect(400)
      const { rows } = (await preview(main, ...ids).expect(200)).body.data
      expect(rows.map((r: { recordId: string }) => r.recordId)).toEqual(ids)
      expect(rows[199].candidates[0].values).toEqual({ [main.field('leadTimeDays')]: 0 })
    })

    it('leaves the preview read-only and rejects stale versions through the grid batch writer', async () => {
      const id = await row(target, 'D-6', 1)
      await row(main, 'D-6', 2, { notes: 'from history' })
      const field = target.field('notes')
      const { version, candidates } = (await preview(target, id).expect(200)).body.data.rows[0]
      expect(version).toBe(1)
      expect(candidates[0].values[field]).toBe('from history')
      const stored = async () => (await q('SELECT version,data->>$2 AS notes FROM meta_records WHERE id=$1', [id, field])).rows
      expect(await stored()).toEqual([{ version: 1, notes: null }])
      await q('UPDATE meta_records SET version=2,data=data||$2::jsonb WHERE id=$1', [id, JSON.stringify({ [field]: 'later edit' })])
      const patch = (expectedVersion: number) => request(server.url()).post('/api/multitable/patch').send({
        sheetId: target.id, partialSuccess: false,
        changes: [{ recordId: id, fieldId: field, value: candidates[0].values[field], expectedVersion }],
      })
      const conflict = await patch(version).expect(409)
      expect(conflict.body.error.code).toBe('VERSION_CONFLICT')
      expect(await stored()).toEqual([{ version: 2, notes: 'later edit' }])
    })
  })
}
