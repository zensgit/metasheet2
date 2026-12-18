/**
 * Real PostgreSQL coverage for template batch-workflow proposals.
 *
 * Not part of the unit run. Requires DATABASE_URL and the applied migration
 * zzzz20261213110000_multitable_batch_config_proposals. A publisher that already
 * holds the template UPDATE is a NOWAIT refusal (BATCH_CONFIG_BUSY, not 40P01).
 * A publisher only queued behind a compatible SHARE does not block the share holder.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Client } from 'pg'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'

import { db } from '../../src/db/db'
import { down as downProposals } from '../../src/db/migrations/zzzz20261213110000_multitable_batch_config_proposals'
import { poolManager } from '../../src/integration/db/connection-pool'
import { BATCH_PROPOSAL_INVALID_CODE, BATCH_PROPOSAL_INVALID_MESSAGE } from '../../src/multitable/batch-config-proposals'
import { lockSharedBatchConfig } from '../../src/multitable/batch-config-capture'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

suite('multitable batch config proposals', () => {
  const suffix = randomUUID().slice(0, 8)
  const adminId = `cfgreuse-admin-${suffix}`
  const limitedId = `cfgreuse-limited-${suffix}`
  const baseId = `cfgreuse-base-${suffix}`
  const sheetId = `cfgreuse-sheet-${suffix}`
  const otherSheetId = `cfgreuse-other-${suffix}`
  const titleField = `fld-title-${suffix}`
  const groupField = `fld-group-${suffix}`
  const hiddenField = `fld-hidden-${suffix}`
  const hiddenOption = `HIDDEN_OPTION_${suffix}`
  const baseIds = new Set<string>([baseId])
  const product = new ApprovalProductService()
  let templateId = ''
  let definitionId = ''
  let customTemplateId = ''
  let installedBaseId = ''
  let installedSheetId = ''
  let installedResultFieldId = ''
  let installedGroupFieldId = ''

  const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
  const api = express()
  api.use(express.json())
  api.use((req, _res, next) => {
    const actor = String(req.headers['x-test-user'] ?? adminId)
    const lie = req.headers['x-token-lie'] === '1'
    req.user = {
      id: actor,
      role: actor === adminId ? 'admin' : 'user',
      ...(lie
        ? { perms: ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read'] }
        : {}),
    } as express.Request['user']
    next()
  })
  const root = '/api/multitable'
  api.use(root, univerMetaRouter())
  api.use(root, createMultitableBatchPushRoutes())
  const app = createServer(api)

  async function templateCount() {
    const result = await q(
      'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = ANY($1::text[])',
      [[adminId, limitedId]],
    )
    return result.rows[0].total as number
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    const ready = await q("SELECT to_regclass('public.multitable_batch_config_proposals') AS name")
    if (!ready.rows[0]?.name) throw new Error('migration zzzz20261213110000_multitable_batch_config_proposals is not applied')

    for (const code of ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read']) {
      await q('INSERT INTO permissions(code,name) VALUES($1,$1) ON CONFLICT DO NOTHING', [code])
    }
    for (const userId of [adminId, limitedId]) {
      await q(
        "INSERT INTO users(id,email,name,password_hash,role,is_active) VALUES($1,$2,$1,'test',$3,true)",
        [userId, `${userId}@example.invalid`, userId === adminId ? 'admin' : 'user'],
      )
      await q('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [userId, `cfgreuse-org-${suffix}`])
    }
    for (const code of ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read']) {
      await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [adminId, code])
    }
    for (const code of ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'approvals:read']) {
      await q('INSERT INTO user_permissions(user_id,permission_code) VALUES($1,$2)', [limitedId, code])
    }
    await q('INSERT INTO meta_bases(id,name) VALUES($1,$1)', [baseId])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$1)', [sheetId, baseId])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES($1,$2,$1)', [otherSheetId, baseId])
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$3,\'string\',0)', [titleField, sheetId, '订单号'])
    await q(
      'INSERT INTO meta_fields(id,sheet_id,name,type,property,"order") VALUES($1,$2,$3,\'select\',$4::jsonb,1)',
      [groupField, sheetId, '状态', JSON.stringify({ options: [{ value: '待处理' }] })],
    )
    await q(
      'INSERT INTO meta_fields(id,sheet_id,name,type,property,"order") VALUES($1,$2,$3,\'select\',$4::jsonb,2)',
      [hiddenField, sheetId, `HIDDEN_FIELD_${suffix}`, JSON.stringify({ hidden: true, options: [{ value: hiddenOption }] })],
    )
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,"order") VALUES($1,$2,$1,\'string\',0)', [otherSheetId, otherSheetId])
    const created = await product.createTemplate({
      key: `cfgreuse-${suffix}`,
      name: 'Config reuse',
      visibilityScope: { type: 'all', ids: [] },
      formSchema: { fields: [{ id: 'request_details', type: 'text', label: 'Request', required: true }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: 'Start', config: {} },
          { key: 'handle', type: 'handler', name: 'Handle', config: { assigneeSources: [{ kind: 'static_user', userIds: [adminId] }], handlerMode: 'all' } },
          { key: 'end', type: 'end', name: 'End', config: {} },
        ],
        edges: [{ key: 'begin', source: 'start', target: 'handle' }, { key: 'finish', source: 'handle', target: 'end' }],
      },
    })
    templateId = created.id
    await product.publishTemplate(templateId, { policy: { allowRevoke: true } })
    const published = await q(
      `SELECT d.id FROM approval_templates t
       JOIN approval_template_versions v ON v.id = t.active_version_id
       JOIN approval_published_definitions d ON d.template_version_id = v.id
       WHERE t.id = $1 AND t.status = 'published'
       ORDER BY d.is_active DESC, d.published_at DESC LIMIT 1`,
      [templateId],
    )
    definitionId = published.rows[0].id as string
    await q(
      `INSERT INTO multitable_batch_result_configs(sheet_id,fields,version,updated_by,workflow,handler_results)
       VALUES($1,$2::jsonb,1,$3,$4::jsonb,NULL)`,
      [
        sheetId,
        JSON.stringify([{ id: titleField, type: 'string', required: true }]),
        adminId,
        JSON.stringify({ templateId, groupFieldIds: [groupField], ownerFieldId: null }),
      ],
    )
  }, 30000)

  afterAll(async () => {
    try {
      const bases = [...baseIds]
      const sheetRows = await q('SELECT id FROM meta_sheets WHERE base_id = ANY($1::text[])', [bases])
      const sheetIds = (sheetRows.rows as Array<{ id: string }>).map((row) => row.id)
      if (sheetIds.length > 0) {
        for (const table of ['multitable_batch_config_proposals', 'multitable_batch_result_configs']) {
          await q(`DELETE FROM ${table} WHERE sheet_id = ANY($1::text[])`, [sheetIds]).catch(() => undefined)
        }
        await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
      }
      await q('DELETE FROM meta_bases WHERE id = ANY($1::text[])', [bases]).catch(() => undefined)
      await q('DELETE FROM meta_multitable_custom_templates WHERE created_by = ANY($1::text[])', [[adminId, limitedId]]).catch(() => undefined)
      if (templateId) {
        for (const table of ['approval_records', 'approval_assignments']) {
          await q(`DELETE FROM ${table} WHERE instance_id IN (SELECT id FROM approval_instances WHERE template_id=$1)`, [templateId]).catch(() => undefined)
        }
        await q('DELETE FROM approval_instances WHERE template_id=$1', [templateId]).catch(() => undefined)
        await q('DELETE FROM approval_templates WHERE id=$1', [templateId]).catch(() => undefined)
      }
      for (const table of ['user_permissions', 'user_orgs']) {
        await q(`DELETE FROM ${table} WHERE user_id = ANY($1::text[])`, [[adminId, limitedId]]).catch(() => undefined)
      }
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [[adminId, limitedId]]).catch(() => undefined)
    } finally {
      await new Promise<void>((resolve, reject) => app.close((error) => (error ? reject(error) : resolve())))
      vi.unstubAllEnvs()
      await poolManager.close()
    }
  })

  async function waitForLock(reader: Client, pid: number, waiting: boolean) {
    const started = Date.now()
    while (Date.now() - started < 2000) {
      const activity = await reader.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid])
      const isWaiting = activity.rows[0]?.wait_event_type === 'Lock'
      if (isWaiting === waiting) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(waiting ? 'publisher did not queue on the template lock' : 'publisher stayed queued on the template lock')
  }

  it('refuses NOWAIT when a publisher already holds the template UPDATE', async () => {
    const url = process.env.DATABASE_URL
    if (!url) return
    const publisher = new Client({ connectionString: url })
    const apply = new Client({ connectionString: url })
    await publisher.connect()
    await apply.connect()
    try {
      await publisher.query('BEGIN')
      await publisher.query("SET LOCAL deadlock_timeout = '150ms'")
      await publisher.query('SELECT id FROM approval_templates WHERE id = $1 FOR UPDATE', [templateId])
      await waitForLock(apply, publisher.processID, false)

      await apply.query('BEGIN')
      await apply.query("SET LOCAL lock_timeout = '800ms'")
      await apply.query("SET LOCAL deadlock_timeout = '150ms'")
      const applied = await lockSharedBatchConfig(
        (sql, params) => apply.query(sql, params),
        { userId: adminId, baseId, sheetId, templateId },
      ).then(
        () => ({ ok: true as const, code: '' }),
        (error: { code?: string }) => ({ ok: false as const, code: error.code ?? '' }),
      )
      expect(applied.code).not.toBe('40P01')
      expect(applied).toEqual({ ok: false, code: 'BATCH_CONFIG_BUSY' })
      await apply.query('ROLLBACK')
    } finally {
      await apply.query('ROLLBACK').catch(() => undefined)
      await publisher.query('ROLLBACK').catch(() => undefined)
      await apply.end().catch(() => undefined)
      await publisher.end().catch(() => undefined)
    }
  }, 20000)

  it('lets a share holder proceed while a publisher is only queued behind that share', async () => {
    const url = process.env.DATABASE_URL
    if (!url) return
    const holder = new Client({ connectionString: url })
    const publisher = new Client({ connectionString: url })
    const apply = new Client({ connectionString: url })
    await holder.connect()
    await publisher.connect()
    await apply.connect()
    let publisherResult: Promise<{ ok: boolean; code?: string }> = Promise.resolve({ ok: true, code: '' })
    try {
      await holder.query('BEGIN')
      await holder.query("SET LOCAL deadlock_timeout = '150ms'")
      await holder.query('SELECT id FROM approval_templates WHERE id = $1 FOR SHARE', [templateId])

      await apply.query('BEGIN')
      await apply.query("SET LOCAL lock_timeout = '5s'")
      await apply.query("SET LOCAL deadlock_timeout = '150ms'")
      const locked = await lockSharedBatchConfig(
        (sql, params) => apply.query(sql, params),
        { userId: adminId, baseId, sheetId, templateId },
      )
      expect(locked.map((row) => row.id)).toEqual(expect.arrayContaining([titleField, groupField]))

      await publisher.query('BEGIN')
      await publisher.query("SET LOCAL lock_timeout = '5s'")
      await publisher.query("SET LOCAL deadlock_timeout = '150ms'")
      publisherResult = publisher.query('SELECT id FROM approval_templates WHERE id = $1 FOR UPDATE', [templateId]).then(
        () => ({ ok: true, code: '' }),
        (error: { code?: string }) => ({ ok: false, code: error.code ?? '' }),
      )
      await waitForLock(holder, publisher.processID, true)
      const proceeded = await apply.query('SELECT 1 AS ok')
      expect(proceeded.rows[0].ok).toBe(1)
      await apply.query('ROLLBACK')
      await holder.query('ROLLBACK')
      const published = await publisherResult
      expect(published.code).not.toBe('40P01')
      expect(published.ok).toBe(true)
    } finally {
      await apply.query('ROLLBACK').catch(() => undefined)
      await holder.query('ROLLBACK').catch(() => undefined)
      await publisherResult.catch(() => undefined)
      await publisher.query('ROLLBACK').catch(() => undefined)
      await holder.end().catch(() => undefined)
      await publisher.end().catch(() => undefined)
      await apply.end().catch(() => undefined)
    }
  }, 20000)

  it('captures one readable sheet and refuses the cases that must not write a template', async () => {
    const before = await templateCount()
    const saved = await request(app).post(`${root}/templates`).send({
      baseId,
      name: `Reuse ${suffix}`,
      sheetIds: [sheetId],
      includeBatchWorkflow: true,
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(201)
    customTemplateId = saved.body.data.template.id as string
    const sheet = saved.body.data.template.sheets[0]
    expect(sheet.batchWorkflow.definitionId).toBe(definitionId)
    expect(sheet.batchWorkflow.workflow.templateId).toBe(templateId)
    expect(sheet.batchWorkflow.workflow.ownerFieldId).toBeNull()
    expect(JSON.stringify(sheet)).not.toContain(hiddenOption)
    expect(JSON.stringify(sheet)).not.toContain(hiddenField)
    expect(JSON.stringify(sheet)).not.toContain(titleField)
    const stored = await q('SELECT definition::text AS definition FROM meta_multitable_custom_templates WHERE id = $1', [customTemplateId])
    expect(stored.rows[0].definition).not.toContain(hiddenOption)
    expect(stored.rows[0].definition).not.toContain(titleField)

    const two = await request(app).post(`${root}/templates`).send({
      baseId, name: 'Two', sheetIds: [sheetId, otherSheetId], includeBatchWorkflow: true,
    })
    expect(two.status).toBe(400)
    expect(two.body.error.message).toBe('includeBatchWorkflow requires exactly one selected table')

    const denied = await request(app).post(`${root}/templates`).set('x-test-user', limitedId).send({
      baseId, name: 'No workflow', sheetIds: [sheetId], includeBatchWorkflow: true,
    })
    expect(denied.status).toBe(403)
    expect(denied.body.error.message).toContain('workflow:write')

    const lie = await request(app).post(`${root}/templates`)
      .set('x-test-user', limitedId)
      .set('x-token-lie', '1')
      .send({ baseId, name: 'Token lie', sheetIds: [sheetId], includeBatchWorkflow: true })
    expect(lie.status).toBe(403)
    expect(lie.body.error).toEqual({ code: 'FORBIDDEN', message: '没有操作这些记录的权限' })

    await q('UPDATE meta_fields SET property = \'{"hidden":true}\'::jsonb WHERE id = $1', [titleField])
    try {
      const hidden = await request(app).post(`${root}/templates`).send({
        baseId, name: 'Hidden binding', sheetIds: [sheetId], includeBatchWorkflow: true,
      })
      expect(hidden.status).toBe(400)
      expect(hidden.body.error.code).toBe('BATCH_WORKFLOW_BINDING_UNAVAILABLE')
    } finally {
      await q('UPDATE meta_fields SET property = \'{}\'::jsonb WHERE id = $1', [titleField])
    }

    await q('UPDATE meta_fields SET type = \'number\' WHERE id = $1', [titleField])
    try {
      const changed = await request(app).post(`${root}/templates`).send({
        baseId, name: 'Type changed', sheetIds: [sheetId], includeBatchWorkflow: true,
      })
      expect(changed.status).toBe(400)
      expect(changed.body.error.code).toBe('BATCH_WORKFLOW_BINDING_UNAVAILABLE')
    } finally {
      await q('UPDATE meta_fields SET type = \'string\' WHERE id = $1', [titleField])
    }
    expect(await templateCount()).toBe(before + 1)
  })

  it('installs a pending proposal, keeps it across a stale save, and consumes it on explicit save', async () => {
    const installed = await request(app).post(`${root}/templates/${customTemplateId}/install`).send({ baseName: `Reuse installed ${suffix}` })
    expect(installed.status, JSON.stringify(installed.body)).toBe(201)
    expect(installed.body.data.sheets[0].batchWorkflowPending).toBe(true)
    installedBaseId = installed.body.data.base.id as string
    installedSheetId = installed.body.data.sheets[0].id as string
    baseIds.add(installedBaseId)
    const fields = installed.body.data.fields as Array<{ id: string; name: string }>
    installedResultFieldId = fields.find((field) => field.name === '订单号')!.id
    installedGroupFieldId = fields.find((field) => field.name === `状态`)!.id
    expect(fields.map((field) => field.name)).not.toContain(`HIDDEN_FIELD_${suffix}`)

    const configUrl = `${root}/sheets/${installedSheetId}/batch-result-config`
    const pending = await request(app).get(configUrl)
    expect(pending.status, JSON.stringify(pending.body)).toBe(200)
    expect(pending.body.data.fields).toEqual([])
    expect(pending.body.data.version).toBe(0)
    expect(pending.body.data.proposal.definitionId).toBe(definitionId)
    expect(pending.body.data.proposal.fields[0].id).toBe(installedResultFieldId)
    expect(pending.body.data.proposal.workflow.groupFieldIds).toContain(installedGroupFieldId)
    expect(pending.body.data).not.toHaveProperty('definitionId')

    await q('UPDATE meta_fields SET property = \'{"hidden":true}\'::jsonb WHERE id = $1', [installedResultFieldId])
    try {
      expect((await request(app).get(configUrl)).status).toBe(403)
    } finally {
      await q('UPDATE meta_fields SET property = \'{}\'::jsonb WHERE id = $1', [installedResultFieldId])
    }
    const visibleAgain = await request(app).get(configUrl)
    expect(visibleAgain.status).toBe(200)

    const original = (await q('SELECT proposal FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].proposal
    const missingId = `fld-gone-${suffix}`
    const gone = JSON.parse(JSON.stringify(original)) as { fields: Array<{ id: string }> }
    gone.fields[0].id = missingId
    await q('UPDATE multitable_batch_config_proposals SET proposal = $2::jsonb WHERE sheet_id = $1', [installedSheetId, JSON.stringify(gone)])
    const repaired = await request(app).get(configUrl)
    expect(repaired.status).toBe(200)
    expect(JSON.stringify(repaired.body.data.proposal)).toContain(missingId)
    const leak = `PROPOSAL_LEAK_${suffix}`
    await q(
      'UPDATE multitable_batch_config_proposals SET proposal = $2::jsonb WHERE sheet_id = $1',
      [installedSheetId, JSON.stringify({ version: 2, leak })],
    )
    const malformed = await request(app).get(configUrl)
    expect(malformed.status, JSON.stringify(malformed.body)).toBe(409)
    expect(malformed.body.error).toEqual({ code: BATCH_PROPOSAL_INVALID_CODE, message: BATCH_PROPOSAL_INVALID_MESSAGE })
    expect(JSON.stringify(malformed.body)).not.toContain(leak)
    expect(JSON.stringify(malformed.body)).not.toContain(missingId)

    const kept = await q(
      'SELECT template_id, definition_id FROM multitable_batch_config_proposals WHERE sheet_id = $1',
      [installedSheetId],
    )
    await q('DELETE FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])
    const absent = await request(app).get(configUrl)
    expect(absent.status, JSON.stringify(absent.body)).toBe(200)
    expect(absent.body.data).not.toHaveProperty('proposal')
    expect(absent.body.data.fields).toEqual([])
    expect(absent.body.data.version).toBe(0)
    await q(
      `INSERT INTO multitable_batch_config_proposals(sheet_id,proposal,template_id,descriptor_version,definition_id)
       VALUES($1,$2::jsonb,$3,1,$4)`,
      [installedSheetId, JSON.stringify(original), kept.rows[0].template_id, kept.rows[0].definition_id],
    )

    const outsider = await request(app).put(configUrl).send({
      version: 0,
      fields: [{ id: `fld-added-${suffix}`, required: true }],
      workflow: { templateId, groupFieldIds: [installedGroupFieldId] },
      definitionId,
    })
    // A field that does not exist remains the native validation error. A newly created,
    // readable field outside the locked snapshot is separately covered by the lock suite.
    expect(outsider.status, JSON.stringify(outsider.body)).toBe(400)
    expect(outsider.body.error.code).toBe('BATCH_RESULT_FIELD_INVALID')
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(1)
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_result_configs WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(0)

    const stale = await request(app).put(configUrl).send({
      version: 0,
      fields: [{ id: installedResultFieldId, required: true }],
      workflow: { templateId, groupFieldIds: [installedGroupFieldId] },
      definitionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(1)

    const conflict = await request(app).put(configUrl).send({
      version: 9,
      fields: [{ id: installedResultFieldId, required: true }],
      workflow: { templateId, groupFieldIds: [installedGroupFieldId] },
      definitionId,
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('BATCH_CONFIG_CHANGED')
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(1)

    const saved = await request(app).put(configUrl).send({
      version: 0,
      fields: [{ id: installedResultFieldId, required: true }],
      workflow: { templateId, groupFieldIds: [installedGroupFieldId] },
      definitionId,
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body.data).not.toHaveProperty('definitionId')
    expect(saved.body.data).not.toHaveProperty('proposal')
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(0)
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_result_configs WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(1)
  })

  it('consumes a proposal when definitionId is omitted and does not recreate it on install replay', async () => {
    const again = await request(app).post(`${root}/templates/${customTemplateId}/install`).send({ baseName: `Reuse empty ${suffix}` })
    expect(again.status, JSON.stringify(again.body)).toBe(201)
    const sheet = again.body.data.sheets[0].id as string
    baseIds.add(again.body.data.base.id as string)
    expect(again.body.data.sheets[0].batchWorkflowPending).toBe(true)
    const consumed = await request(app).put(`${root}/sheets/${sheet}/batch-result-config`).send({ version: 0, fields: [] })
    expect(consumed.status, JSON.stringify(consumed.body)).toBe(200)
    expect(consumed.body.data).not.toHaveProperty('definitionId')
    expect(consumed.body.data).not.toHaveProperty('proposal')
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [sheet])).rows[0].total).toBe(0)

    const beforeSheets = (await q('SELECT count(*)::int AS total FROM meta_sheets WHERE base_id = $1', [installedBaseId])).rows[0].total
    const replay = await request(app).post(`${root}/templates/${customTemplateId}/install`).send({ baseName: `Reuse installed ${suffix}` })
    expect(replay.status, JSON.stringify(replay.body)).toBe(201)
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect((await q('SELECT count(*)::int AS total FROM meta_sheets WHERE base_id = $1', [installedBaseId])).rows[0].total).toBe(beforeSheets)
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [installedSheetId])).rows[0].total).toBe(0)

    const builtin = await request(app).post(`${root}/templates/project-tracker/install`).send({ baseName: `Builtin ${suffix}` })
    expect(builtin.status, JSON.stringify(builtin.body)).toBe(201)
    baseIds.add(builtin.body.data.base.id as string)
    for (const installedSheet of builtin.body.data.sheets as Array<Record<string, unknown>>) {
      expect(installedSheet.batchWorkflowPending).toBeUndefined()
    }
  })

  it('refuses the down migration while a proposal row exists and keeps the table', async () => {
    await q(
      `INSERT INTO multitable_batch_config_proposals(sheet_id,proposal,template_id,descriptor_version,definition_id)
       VALUES($1,$2::jsonb,$3,1,$4)`,
      [sheetId, JSON.stringify({
        version: 1,
        definitionId,
        fields: [],
        workflow: { templateId, groupFieldIds: [], ownerFieldId: null },
        handlerResults: null,
      }), customTemplateId, definitionId],
    )
    await expect(db!.transaction().execute((trx) => downProposals(trx as unknown as Kysely<unknown>)))
      .rejects.toThrow('Cannot drop multitable_batch_config_proposals while pending proposals exist')
    const stillThere = await q("SELECT to_regclass('public.multitable_batch_config_proposals') AS name")
    expect(stillThere.rows[0].name).toBeTruthy()
    expect((await q('SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1', [sheetId])).rows[0].total).toBe(1)
    await q('DELETE FROM multitable_batch_config_proposals WHERE sheet_id = $1', [sheetId])
  })
})
