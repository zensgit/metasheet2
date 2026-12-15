/**
 * Real HTTP + PostgreSQL acceptance for batch-configuration reuse.
 *
 * Skips only when DATABASE_URL is absent. EXPECT_DB=1 without that URL throws
 * before the suite starts. Permissions come from user_permissions for role=user
 * accounts. No admin role and no token permission list.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import express from 'express'
import pg from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { APPROVAL_PROJECTION_BASE_ID } from '../../src/multitable/approval-projection-constants'
import { BATCH_OWNER_FIELD } from '../../src/multitable/batch-workflow'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required')
}
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

async function traceSql<T>(run: () => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const sql: string[] = []
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const original = proto.query
  proto.query = function query(this: unknown, ...args: unknown[]) {
    const first = args[0]
    const text = typeof first === 'string'
      ? first
      : first && typeof first === 'object' && 'text' in first
        ? String((first as { text?: unknown }).text ?? '')
        : ''
    sql.push(text)
    return original.apply(this, args)
  }
  try {
    return { result: await run(), sql }
  } finally {
    proto.query = original
  }
}

function readsRecords(sql: readonly string[]): boolean {
  return sql.some((statement) => /\bmeta_records\b/i.test(statement))
}

function sawSchema(sql: readonly string[]): boolean {
  return sql.some((statement) => /\bmeta_(?:sheets|fields)\b/i.test(statement))
}

function statementText(value: unknown): { text: string; params: unknown[] } {
  if (typeof value === 'string') return { text: value, params: [] }
  if (value && typeof value === 'object' && 'text' in value) {
    const params = (value as { values?: unknown }).values
    return {
      text: String((value as { text?: unknown }).text ?? ''),
      params: Array.isArray(params) ? params : [],
    }
  }
  return { text: '', params: [] }
}

function paramTreeHas(params: unknown[], needle: string): boolean {
  const pending = [...params]
  while (pending.length > 0) {
    const item = pending.pop()
    if (item === needle) return true
    if (Array.isArray(item)) pending.push(...item)
  }
  return false
}

/**
 * Preflight reads projection membership, then the native callback reads it again.
 * On that second read, move the foreign sheet onto the projection base before the
 * statement runs, so the callback attempts the participant probe.
 */
async function traceSqlAcrossProjectionMove<T>(
  foreignSheetId: string,
  previousBaseId: string,
  run: () => Promise<T>,
): Promise<{ result: T; sql: string[]; moved: boolean }> {
  const sql: string[] = []
  let membershipChecks = 0
  let moved = false
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const original = proto.query
  proto.query = function query(this: unknown, ...args: unknown[]) {
    const parsed = statementText(args[0])
    const params = parsed.params.length > 0 || !Array.isArray(args[1]) ? parsed.params : args[1] as unknown[]
    const text = parsed.text
    sql.push(text)
    const compact = text.replace(/\s+/g, ' ').toLowerCase()
    const membership = compact.includes('from meta_sheets')
      && compact.includes('base_id')
      && compact.includes('any(')
      && paramTreeHas(params, foreignSheetId)
      && paramTreeHas(params, APPROVAL_PROJECTION_BASE_ID)
    if (membership) membershipChecks += 1
    // The first check is the metadata preflight. The next one is inside the callback.
    if (!membership || membershipChecks !== 2) return original.apply(this, args)
    moved = true
    return (async () => {
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: false })
      await client.connect()
      try {
        const updated = await client.query(
          'UPDATE meta_sheets SET base_id = $2 WHERE id = $1 AND base_id = $3',
          [foreignSheetId, APPROVAL_PROJECTION_BASE_ID, previousBaseId],
        )
        if (updated.rowCount !== 1) throw new Error(`projection move updated ${updated.rowCount ?? 0} rows`)
      } finally {
        await client.end()
      }
      return original.apply(this, args)
    })()
  }
  try {
    return { result: await run(), sql, moved }
  } finally {
    proto.query = original
  }
}

type FieldRef = { id: string; type: string; required: boolean }
type WorkflowDescriptor = {
  version: 1
  definitionId: string | null
  fields: FieldRef[]
  workflow: { templateId: string | null; groupFieldIds: string[]; ownerFieldId: string | null }
  handlerResults: { definitionId: string; byNode: Record<string, FieldRef[]> } | null
}

suite('batch configuration reuse over native HTTP and PostgreSQL', () => {
  const suffix = randomUUID().slice(0, 8)
  const owner = `r87-owner-${suffix}`
  const schemaOnly = `r87-schema-${suffix}`
  const writerOnly = `r87-writer-${suffix}`
  const assignee = `r87-person-${suffix}`
  const stranger = `r87-stranger-${suffix}`
  const users = [owner, schemaOnly, writerOnly, assignee]
  const baseId = `r87-base-${suffix}`
  const sheetId = `r87-sheet-${suffix}`
  const otherSheetId = `r87-other-${suffix}`
  const titleField = `r87-title-${suffix}`
  const hiddenField = `r87-hidden-${suffix}`
  const statusField = `r87-status-${suffix}`
  const ownerField = `r87-owner-field-${suffix}`
  const noteField = `r87-note-${suffix}`
  const viewId = `r87-view-${suffix}`
  const recordId = `r87-rec-${suffix}`
  const hiddenName = `HIDDEN_FIELD_${suffix}`
  const hiddenOption = `HIDDEN_OPTION_${suffix}`
  const recordSecret = `RECORD_SECRET_${suffix}`
  const leakToken = `LEAK_TOKEN_${suffix}`
  const sourceTokens = [
    baseId, sheetId, otherSheetId, titleField, hiddenField, statusField, ownerField, noteField,
    viewId, recordId, hiddenName, hiddenOption, recordSecret, assignee, leakToken,
  ]
  const product = new ApprovalProductService()
  const baseIds = new Set<string>([baseId])
  const extraSheetIds = new Set<string>()
  let approvalTemplateId = ''
  let definitionId = ''
  let customTemplateId = ''
  let installedBaseId = ''
  let installedSheetId = ''
  let titleDest = ''
  let statusDest = ''
  let ownerDest = ''
  let noteDest = ''

  const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
  const api = express()
  api.use(express.json())
  api.use((req, _res, next) => {
    req.user = { id: String(req.headers['x-test-user'] ?? owner), role: 'user' } as express.Request['user']
    next()
  })
  const root = '/api/multitable'
  api.use(root, univerMetaRouter())
  api.use(root, createMultitableBatchPushRoutes())
  const app = createServer(api)
  const http = (userId: string) => ({
    post: (path: string, body?: unknown) => request(app).post(`${root}${path}`).set('x-test-user', userId).send(body ?? {}),
    put: (path: string, body: unknown) => request(app).put(`${root}${path}`).set('x-test-user', userId).send(body),
    get: (path: string) => request(app).get(`${root}${path}`).set('x-test-user', userId),
  })

  async function countOf(sql: string, params: unknown[] = []): Promise<number> {
    const result = await q(sql, params)
    return result.rows[0].total as number
  }
  const templateCount = () => countOf(
    'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = ANY($1::text[])',
    [users],
  )
  const basesNamed = (name: string) => countOf('SELECT count(*)::int AS total FROM meta_bases WHERE name = $1', [name])
  const proposalsFor = (id: string) => countOf(
    'SELECT count(*)::int AS total FROM multitable_batch_config_proposals WHERE sheet_id = $1',
    [id],
  )
  const configsFor = (id: string) => countOf(
    'SELECT count(*)::int AS total FROM multitable_batch_result_configs WHERE sheet_id = $1',
    [id],
  )
  async function currentDefinition(): Promise<string> {
    const published = await q(
      `SELECT d.id FROM approval_templates t
         JOIN approval_template_versions v ON v.id = t.active_version_id
         JOIN approval_published_definitions d ON d.template_version_id = v.id
        WHERE t.id = $1 AND t.status = 'published'
        ORDER BY d.is_active DESC, d.published_at DESC LIMIT 1`,
      [approvalTemplateId],
    )
    return published.rows[0].id as string
  }
  function rememberBase(body: { data?: { base?: { id?: string } } }) {
    const id = body.data?.base?.id
    if (id) baseIds.add(id)
  }
  function settingsBody(current: string, includeDefinition: boolean) {
    const body: Record<string, unknown> = {
      version: 0,
      fields: [{ id: titleDest, required: true }],
      workflow: { templateId: approvalTemplateId, groupFieldIds: [statusDest, ownerDest], ownerFieldId: ownerDest },
      handlerResults: {
        definitionId: current,
        byNode: {
          custom: [{ id: noteDest, required: false }],
          skip: [],
        },
      },
    }
    if (includeDefinition) body.definitionId = current
    return body
  }

  beforeAll(async () => {
    void db
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA', 'false')
    for (const code of ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read']) {
      await q('INSERT INTO permissions(code, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [code])
    }
    for (const userId of users) {
      await q(
        "INSERT INTO users(id, email, name, password_hash, role, is_active) VALUES ($1, $2, $1, 'test', 'user', true)",
        [userId, `${userId}@example.invalid`],
      )
      await q('INSERT INTO user_orgs(user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, `r87-org-${suffix}`])
    }
    const grants: Record<string, string[]> = {
      [owner]: ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read'],
      [schemaOnly]: ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'approvals:read'],
      [writerOnly]: ['multitable:read', 'multitable:write', 'approvals:read'],
    }
    for (const [userId, codes] of Object.entries(grants)) {
      for (const code of codes) await q('INSERT INTO user_permissions(user_id, permission_code) VALUES ($1, $2)', [userId, code])
    }
    await q('INSERT INTO meta_bases(id, name) VALUES ($1, $1)', [baseId])
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [sheetId, baseId, '订单'])
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [otherSheetId, baseId, '其他表'])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)', [titleField, sheetId, '订单号'])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'select\', $4::jsonb, 1)',
      [hiddenField, sheetId, hiddenName, JSON.stringify({ hidden: true, options: [{ value: hiddenOption, color: '#111111' }] })],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'select\', $4::jsonb, 2)',
      [statusField, sheetId, '状态', JSON.stringify({ options: [{ value: '待处理' }] })],
    )
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'person\', 3)', [ownerField, sheetId, '负责人'])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'longText\', 4)', [noteField, sheetId, '办理说明'])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $1, \'string\', 0)', [otherSheetId, otherSheetId])
    await q(
      'INSERT INTO meta_views(id, sheet_id, name, type, group_info, hidden_field_ids, config) VALUES ($1, $2, $3, \'grid\', $4::jsonb, $5::jsonb, \'{}\'::jsonb)',
      [viewId, sheetId, '全部', JSON.stringify({ fieldId: statusField }), JSON.stringify([hiddenField])],
    )
    await q(
      'INSERT INTO meta_records(id, sheet_id, version, data, created_by) VALUES ($1, $2, 1, $3::jsonb, $4)',
      [recordId, sheetId, JSON.stringify({ [titleField]: recordSecret, [ownerField]: assignee }), assignee],
    )
    const created = await product.createTemplate({
      key: `r87-flow-${suffix}`,
      name: 'Config reuse flow',
      visibilityScope: { type: 'all', ids: [] },
      formSchema: {
        fields: [
          { id: 'request_details', type: 'text', label: 'Request', required: true },
          { id: BATCH_OWNER_FIELD, type: 'user', label: 'Owners', required: true, props: { selection: 'multi', maxSelections: 50 } },
        ],
      },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', name: 'Start', config: {} },
          { key: 'triage', type: 'handler', name: 'Triage', config: { assigneeSources: [{ kind: 'form_field_user', fieldId: BATCH_OWNER_FIELD }], handlerMode: 'all', fieldPermissions: [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' }] } },
          { key: 'custom', type: 'handler', name: 'Custom step', config: { assigneeSources: [{ kind: 'static_user', userIds: [assignee] }], handlerMode: 'all', fieldPermissions: [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' }] } },
          { key: 'skip', type: 'handler', name: 'Skip step', config: { assigneeSources: [{ kind: 'static_user', userIds: [assignee] }], handlerMode: 'all', fieldPermissions: [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' }] } },
          { key: 'end', type: 'end', name: 'End', config: {} },
        ],
        edges: [
          { key: 'e1', source: 'start', target: 'triage' },
          { key: 'e2', source: 'triage', target: 'custom' },
          { key: 'e3', source: 'custom', target: 'skip' },
          { key: 'e4', source: 'skip', target: 'end' },
        ],
      },
    })
    approvalTemplateId = created.id
    await product.publishTemplate(approvalTemplateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
    definitionId = await currentDefinition()
    await q(
      `INSERT INTO multitable_batch_result_configs(sheet_id, fields, version, updated_by, workflow, handler_results)
       VALUES ($1, $2::jsonb, 1, $3, $4::jsonb, $5::jsonb)`,
      [
        sheetId,
        JSON.stringify([{ id: titleField, type: 'string', required: true }]),
        owner,
        JSON.stringify({ templateId: approvalTemplateId, groupFieldIds: [statusField, ownerField], ownerFieldId: ownerField }),
        JSON.stringify({
          definitionId,
          byNode: {
            custom: [{ id: noteField, type: 'longText', required: false }],
            skip: [],
          },
        }),
      ],
    )
  }, 60000)

  afterAll(async () => {
    try {
      const bases = [...baseIds]
      const sheetRows = await q('SELECT id FROM meta_sheets WHERE base_id = ANY($1::text[]) OR id = ANY($2::text[])', [bases, [...extraSheetIds, ...bases]])
      const sheetIds = [...new Set((sheetRows.rows as Array<{ id: string }>).map((row) => row.id).concat(...extraSheetIds))]
      if (sheetIds.length > 0) {
        for (const table of ['multitable_batch_config_proposals', 'multitable_batch_result_configs', 'multitable_batch_pushes']) {
          await q(`DELETE FROM ${table} WHERE sheet_id = ANY($1::text[])`, [sheetIds]).catch(() => undefined)
        }
        await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[]) OR subject_id = ANY($2::text[])', [sheetIds, users]).catch(() => undefined)
        await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_record_history_operations WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
      }
      await q('DELETE FROM meta_bases WHERE id = ANY($1::text[])', [bases]).catch(() => undefined)
      await q(
        `DELETE FROM meta_bases WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM meta_sheets WHERE base_id = $1)`,
        [APPROVAL_PROJECTION_BASE_ID],
      ).catch(() => undefined)
      await q('DELETE FROM meta_multitable_template_installs WHERE actor_id = ANY($1::text[])', [users]).catch(() => undefined)
      await q('DELETE FROM meta_multitable_custom_templates WHERE created_by = ANY($1::text[])', [users]).catch(() => undefined)
      if (approvalTemplateId) await q('DELETE FROM approval_templates WHERE id = $1', [approvalTemplateId]).catch(() => undefined)
      await q('DELETE FROM field_permissions WHERE subject_id = ANY($1::text[])', [users]).catch(() => undefined)
      for (const table of ['user_permissions', 'user_orgs']) {
        await q(`DELETE FROM ${table} WHERE user_id = ANY($1::text[])`, [users]).catch(() => undefined)
      }
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [users]).catch(() => undefined)
    } finally {
      await new Promise<void>((resolve, reject) => app.close((error) => (error ? reject(error) : resolve())))
      vi.unstubAllEnvs()
      await poolManager.close()
    }
  })

  it('keeps an omitted includeBatchWorkflow flag on the legacy save path', async () => {
    const before = await templateCount()
    const saved = await http(schemaOnly).post('/templates', {
      baseId,
      name: `Legacy ${suffix}`,
      sheetIds: [sheetId],
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(201)
    const sheet = saved.body.data.template.sheets[0]
    expect(sheet.batchWorkflow).toBeUndefined()
    expect(sheet.fields.map((field: { name: string }) => field.name)).toEqual(['订单号', hiddenName, '状态', '负责人', '办理说明'])
    expect(sheet.fields.map((field: { id: string }) => field.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5'])
    expect(JSON.stringify(sheet)).toContain(hiddenOption)
    expect(sheet.views[0].groupByFieldId).toBe('f3')
    expect(sheet.views[0].hiddenFieldIds).toEqual(['f2'])
    const both = await http(owner).post('/templates', { baseId, name: `Legacy both ${suffix}` })
    expect(both.status, JSON.stringify(both.body)).toBe(201)
    expect(both.body.data.template.sheets).toHaveLength(2)
    for (const legacy of both.body.data.template.sheets as Array<Record<string, unknown>>) {
      expect(legacy.batchWorkflow).toBeUndefined()
    }
    const denied = await http(writerOnly).post('/templates', { baseId, name: `No schema ${suffix}`, sheetIds: [sheetId] })
    expect(denied.status, JSON.stringify(denied.body)).toBe(403)
    expect(denied.body.error.message).toContain('multitable:manage-schema')
    expect(await templateCount()).toBe(before + 2)
  })

  it('requires exactly one selected sheet plus schema and automation authority', async () => {
    const before = await templateCount()
    const omitted = await http(owner).post('/templates', { baseId, name: `No sheet ${suffix}`, includeBatchWorkflow: true })
    expect(omitted.status, JSON.stringify(omitted.body)).toBe(400)
    expect(omitted.body.error).toEqual({ code: 'VALIDATION_ERROR', message: 'includeBatchWorkflow requires exactly one selected table' })
    const two = await http(owner).post('/templates', {
      baseId, name: `Two ${suffix}`, sheetIds: [sheetId, otherSheetId], includeBatchWorkflow: true,
    })
    expect(two.status, JSON.stringify(two.body)).toBe(400)
    expect(two.body.error.message).toBe('includeBatchWorkflow requires exactly one selected table')
    const noSchema = await http(writerOnly).post('/templates', {
      baseId, name: `Writer ${suffix}`, sheetIds: [sheetId], includeBatchWorkflow: true,
    })
    expect(noSchema.status, JSON.stringify(noSchema.body)).toBe(403)
    expect(noSchema.body.error.message).toContain('multitable:manage-schema')
    const noAutomation = await http(schemaOnly).post('/templates', {
      baseId, name: `Schema ${suffix}`, sheetIds: [sheetId], includeBatchWorkflow: true,
    })
    expect(noAutomation.status, JSON.stringify(noAutomation.body)).toBe(403)
    expect(noAutomation.body.error.message).toContain('workflow:write')
    // Snapshot membership must not reveal whether a field exists to a non-manager.
    const deniedBodies: unknown[] = []
    for (const fieldId of [titleField, `r87-missing-${suffix}`]) {
      const denied = await http(schemaOnly).put(`/sheets/${sheetId}/batch-result-config`, {
        version: 1, fields: [{ id: fieldId, required: false }],
      })
      expect(denied.status, JSON.stringify(denied.body)).toBe(403)
      expect(JSON.stringify(denied.body)).not.toContain(fieldId)
      deniedBodies.push(denied.body)
    }
    expect(deniedBodies[0]).toEqual(deniedBodies[1])
    expect(await templateCount()).toBe(before)
  })

  it('drops an unrelated hidden field before local ids and refuses a missing or hidden binding', async () => {
    const before = await templateCount()
    const missing = await http(owner).post('/templates', {
      baseId,
      name: `Missing binding ${suffix}`,
      sheetIds: [sheetId],
      fieldIds: [hiddenField, statusField, ownerField, noteField],
      includeBatchWorkflow: true,
    })
    expect(missing.status, JSON.stringify(missing.body)).toBe(400)
    expect(missing.body.error.code).toBe('BATCH_WORKFLOW_BINDING_UNAVAILABLE')
    expect(JSON.stringify(missing.body)).not.toContain(hiddenOption)
    expect(JSON.stringify(missing.body)).not.toContain(recordSecret)

    await q(
      'INSERT INTO field_permissions(sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1, $2, \'user\', $3, false, false)',
      [sheetId, titleField, owner],
    )
    try {
      const hiddenBinding = await http(owner).post('/templates', {
        baseId,
        name: `Hidden binding ${suffix}`,
        sheetIds: [sheetId],
        fieldIds: [titleField, hiddenField, statusField, ownerField, noteField],
        includeBatchWorkflow: true,
      })
      expect(hiddenBinding.status, JSON.stringify(hiddenBinding.body)).toBe(400)
      expect(hiddenBinding.body.error.code).toBe('BATCH_WORKFLOW_BINDING_UNAVAILABLE')
      expect(JSON.stringify(hiddenBinding.body)).not.toContain(recordSecret)
      expect(JSON.stringify(hiddenBinding.body)).not.toContain(assignee)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2 AND subject_id = $3', [sheetId, titleField, owner])
    }
    expect(await templateCount()).toBe(before)

    const saved = await http(owner).post('/templates', {
      baseId,
      name: `Opt-in ${suffix}`,
      sheetIds: [sheetId],
      fieldIds: [titleField, hiddenField, statusField, ownerField, noteField],
      includeBatchWorkflow: true,
    })
    expect(saved.status, JSON.stringify(saved.body)).toBe(201)
    customTemplateId = saved.body.data.template.id as string
    expect(saved.body.data.template.visibility).toBe('private')
    const sheet = saved.body.data.template.sheets[0]
    expect(sheet.fields.map((field: { id: string; name: string }) => [field.id, field.name])).toEqual([
      ['f1', '订单号'], ['f2', '状态'], ['f3', '负责人'], ['f4', '办理说明'],
    ])
    expect(sheet.views[0].groupByFieldId).toBe('f2')
    expect(sheet.views[0].hiddenFieldIds).toBeUndefined()
    const workflow = sheet.batchWorkflow as WorkflowDescriptor
    expect(workflow.version).toBe(1)
    expect(workflow.definitionId).toBe(definitionId)
    expect(workflow.fields).toEqual([{ id: 'f1', type: 'string', required: true }])
    expect(workflow.workflow).toEqual({ templateId: approvalTemplateId, groupFieldIds: ['f2', 'f3'], ownerFieldId: 'f3' })
    expect(Object.keys(workflow.handlerResults?.byNode ?? {}).sort()).toEqual(['custom', 'skip'])
    expect(workflow.handlerResults?.byNode.custom).toEqual([{ id: 'f4', type: 'longText', required: false }])
    expect(workflow.handlerResults?.byNode.skip).toEqual([])
    expect(workflow.handlerResults?.byNode).not.toHaveProperty('triage')
    expect(workflow.handlerResults?.definitionId).toBe(definitionId)

    const stored = await q('SELECT definition::text AS definition FROM meta_multitable_custom_templates WHERE id = $1', [customTemplateId])
    const definition = stored.rows[0].definition as string
    for (const token of sourceTokens) expect(definition).not.toContain(token)
    expect(definition).toContain(approvalTemplateId)
    expect(definition).toContain(definitionId)
    expect(definition).toContain('订单号')
    expect(definition).not.toContain(hiddenName)
    expect(await countOf('SELECT count(*)::int AS total FROM meta_records WHERE sheet_id = $1 AND data::text LIKE $2', [sheetId, `%${recordSecret}%`])).toBe(1)
    expect(await templateCount()).toBe(before + 1)
  })

  it('installs an empty table and a pending proposal mapped to the created field ids', async () => {
    const instancesBefore = await countOf('SELECT count(*)::int AS total FROM approval_instances WHERE template_id = $1', [approvalTemplateId])
    const baseName = `Installed ${suffix}`
    const installed = await http(owner).post(`/templates/${customTemplateId}/install`, { baseName })
    expect(installed.status, JSON.stringify(installed.body)).toBe(201)
    rememberBase(installed.body)
    installedBaseId = installed.body.data.base.id as string
    installedSheetId = installed.body.data.sheets[0].id as string
    expect(installed.body.data.sheets[0].batchWorkflowPending).toBe(true)
    expect(installed.body.data.sheets[0].batchWorkflow).toBeUndefined()
    expect(installedSheetId).not.toBe(sheetId)
    expect(installedBaseId).not.toBe(baseId)

    const fields = await q('SELECT id, name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order", id', [installedSheetId])
    const byName = new Map((fields.rows as Array<{ id: string; name: string; type: string }>).map((field) => [field.name, field]))
    expect([...byName.keys()]).toEqual(['订单号', '状态', '负责人', '办理说明'])
    titleDest = byName.get('订单号')!.id
    statusDest = byName.get('状态')!.id
    ownerDest = byName.get('负责人')!.id
    noteDest = byName.get('办理说明')!.id
    for (const id of [titleDest, statusDest, ownerDest, noteDest]) {
      expect(id).toMatch(/^fld_[0-9a-f]+$/)
      expect(id).not.toMatch(/^f\d+$/)
      expect(sourceTokens).not.toContain(id)
    }

    const proposalRow = await q(
      'SELECT proposal, template_id, definition_id FROM multitable_batch_config_proposals WHERE sheet_id = $1',
      [installedSheetId],
    )
    expect(proposalRow.rows).toHaveLength(1)
    expect(proposalRow.rows[0].template_id).toBe(customTemplateId)
    expect(proposalRow.rows[0].definition_id).toBe(definitionId)
    const proposal = proposalRow.rows[0].proposal as WorkflowDescriptor
    expect(proposal.fields).toEqual([{ id: titleDest, type: 'string', required: true }])
    expect(proposal.workflow.groupFieldIds).toEqual([statusDest, ownerDest])
    expect(proposal.workflow.ownerFieldId).toBe(ownerDest)
    expect(proposal.workflow.templateId).toBe(approvalTemplateId)
    expect(proposal.definitionId).toBe(definitionId)
    expect(Object.keys(proposal.handlerResults?.byNode ?? {}).sort()).toEqual(['custom', 'skip'])
    expect(proposal.handlerResults?.byNode.custom).toEqual([{ id: noteDest, type: 'longText', required: false }])
    expect(proposal.handlerResults?.byNode.skip).toEqual([])
    expect(proposal.handlerResults?.byNode).not.toHaveProperty('triage')
    const proposalText = JSON.stringify(proposal)
    for (const token of [...sourceTokens, '"f1"', '"f2"', '"f3"', '"f4"']) expect(proposalText).not.toContain(token)

    expect(await countOf('SELECT count(*)::int AS total FROM meta_records WHERE sheet_id = $1', [installedSheetId])).toBe(0)
    expect(await countOf('SELECT count(*)::int AS total FROM meta_record_revisions WHERE sheet_id = $1', [installedSheetId])).toBe(0)
    expect(await countOf('SELECT count(*)::int AS total FROM meta_record_history_operations WHERE sheet_id = $1', [installedSheetId])).toBe(0)
    expect(await configsFor(installedSheetId)).toBe(0)
    expect(await countOf('SELECT count(*)::int AS total FROM multitable_batch_pushes WHERE sheet_id = $1', [installedSheetId])).toBe(0)
    expect(await countOf('SELECT count(*)::int AS total FROM approval_instances WHERE template_id = $1', [approvalTemplateId])).toBe(instancesBefore)
    expect(JSON.stringify(installed.body)).not.toContain(recordSecret)
    expect(JSON.stringify(installed.body)).not.toContain(assignee)
    expect(await basesNamed(baseName)).toBe(1)
  })

  it('rejects malformed stored metadata before writes and rolls a failed install back', async () => {
    const badVersion = `mtpl_badver${suffix}`
    const badTxn = `mtpl_badtxn${suffix}`
    const versionName = `Malformed ${suffix}`
    const txnName = `Rolled back ${suffix}`
    await q(
      `INSERT INTO meta_multitable_custom_templates
         (id, tenant_id, workspace_id, name, description, category, icon, color, definition, created_by, visibility)
       SELECT $2, tenant_id, workspace_id, name, description, category, icon, color,
              jsonb_set(jsonb_set(definition, '{sheets,0,batchWorkflow,version}', '2'::jsonb),
                        '{sheets,0,batchWorkflow,leak}', to_jsonb($3::text)),
              created_by, visibility
         FROM meta_multitable_custom_templates WHERE id = $1`,
      [customTemplateId, badVersion, leakToken],
    )
    await q(
      `INSERT INTO meta_multitable_custom_templates
         (id, tenant_id, workspace_id, name, description, category, icon, color, definition, created_by, visibility)
       SELECT $2, tenant_id, workspace_id, name, description, category, icon, color,
              jsonb_set(definition, '{sheets,0,fields,1,name}', '1'::jsonb),
              created_by, visibility
         FROM meta_multitable_custom_templates WHERE id = $1`,
      [customTemplateId, badTxn],
    )
    const malformed = await http(owner).post(`/templates/${badVersion}/install`, { baseName: versionName })
    expect(malformed.status, JSON.stringify(malformed.body)).toBe(400)
    expect(malformed.body.error).toEqual({ code: 'VALIDATION_ERROR', message: 'Template batch workflow metadata is invalid' })
    expect(JSON.stringify(malformed.body)).not.toContain(leakToken)
    expect(await basesNamed(versionName)).toBe(0)
    expect(await countOf(
      `SELECT count(*)::int AS total FROM multitable_batch_config_proposals p
         JOIN meta_sheets s ON s.id = p.sheet_id JOIN meta_bases b ON b.id = s.base_id WHERE b.name = $1`,
      [versionName],
    )).toBe(0)

    const sheetsNamed = (name: string) => countOf('SELECT count(*)::int AS total FROM meta_sheets WHERE name = $1', [name])
    const orphanSheetsNamed = (name: string) => countOf(
      `SELECT count(*)::int AS total FROM meta_sheets s
         LEFT JOIN meta_bases b ON b.id = s.base_id
        WHERE s.name = $1 AND b.id IS NULL`,
      [name],
    )
    const namedBefore = await sheetsNamed('订单')
    const orphansBefore = await orphanSheetsNamed('订单')
    const failed = await http(owner).post(`/templates/${badTxn}/install`, { baseName: txnName })
    expect(failed.status, JSON.stringify(failed.body)).not.toBe(201)
    expect(JSON.stringify(failed.body)).not.toContain(recordSecret)
    expect(JSON.stringify(failed.body)).not.toContain(leakToken)
    expect(await basesNamed(txnName)).toBe(0)
    expect(await sheetsNamed('订单')).toBe(namedBefore)
    expect(await orphanSheetsNamed('订单')).toBe(orphansBefore)
    expect(await proposalsFor(installedSheetId)).toBe(1)
    expect(await configsFor(installedSheetId)).toBe(0)
  })

  it('hides a pending proposal from a caller who cannot read its fields and keeps it when save is refused', async () => {
    const configPath = `/sheets/${installedSheetId}/batch-result-config`
    await q(
      'INSERT INTO field_permissions(sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1, $2, \'user\', $3, false, false)',
      [installedSheetId, titleDest, owner],
    )
    try {
      const hidden = await http(owner).get(configPath)
      expect(hidden.status, JSON.stringify(hidden.body)).toBe(403)
      expect(JSON.stringify(hidden.body)).not.toContain(titleDest)
      expect(JSON.stringify(hidden.body)).not.toContain(recordSecret)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2 AND subject_id = $3', [installedSheetId, titleDest, owner])
    }
    const visible = await http(owner).get(configPath)
    expect(visible.status, JSON.stringify(visible.body)).toBe(200)
    expect(visible.body.data.fields).toEqual([])
    expect(visible.body.data.version).toBe(0)
    expect(visible.body.data.proposal.fields[0].id).toBe(titleDest)
    expect(visible.body.data.proposal.handlerResults.byNode).not.toHaveProperty('triage')
    expect(await proposalsFor(installedSheetId)).toBe(1)

    const staleVersion = await http(owner).put(configPath, {
      version: 9,
      fields: [{ id: titleDest, required: true }],
      workflow: { templateId: approvalTemplateId, groupFieldIds: [statusDest, ownerDest], ownerFieldId: ownerDest },
      definitionId,
    })
    expect(staleVersion.status, JSON.stringify(staleVersion.body)).toBe(409)
    expect(staleVersion.body.error.code).toBe('BATCH_CONFIG_CHANGED')
    expect(await proposalsFor(installedSheetId)).toBe(1)
    expect(await configsFor(installedSheetId)).toBe(0)

    const stalePublication = await http(owner).put(configPath, {
      version: 0,
      fields: [{ id: titleDest, required: true }],
      workflow: { templateId: approvalTemplateId, groupFieldIds: [statusDest, ownerDest], ownerFieldId: ownerDest },
      definitionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    })
    expect(stalePublication.status, JSON.stringify(stalePublication.body)).toBe(409)
    expect(stalePublication.body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
    expect(await proposalsFor(installedSheetId)).toBe(1)
    expect(await configsFor(installedSheetId)).toBe(0)

    await product.publishTemplate(approvalTemplateId, { policy: { allowRevoke: true, handlerDedup: 'none' } })
    const republished = await currentDefinition()
    expect(republished).not.toBe(definitionId)
    const staleFrozen = await http(owner).put(configPath, settingsBody(definitionId, true))
    expect(staleFrozen.status, JSON.stringify(staleFrozen.body)).toBe(409)
    expect(staleFrozen.body.error.code).toBe('BATCH_WORKFLOW_VERSION_CHANGED')
    expect(await proposalsFor(installedSheetId)).toBe(1)
    expect(await configsFor(installedSheetId)).toBe(0)
    definitionId = republished
  })

  it('consumes the proposal on an explicit save and does not recreate it for the same install intent', async () => {
    const configPath = `/sheets/${installedSheetId}/batch-result-config`
    const saved = await http(owner).put(configPath, settingsBody(definitionId, true))
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body.data.version).toBe(1)
    expect(saved.body.data.proposal).toBeUndefined()
    expect(saved.body.data.fields).toEqual([{ id: titleDest, type: 'string', required: true }])
    expect(saved.body.data.handlerResults.definitionId).toBe(definitionId)
    expect(saved.body.data.handlerResults.byNode.custom).toEqual([{ id: noteDest, type: 'longText', required: false }])
    expect(saved.body.data.handlerResults.byNode.skip).toEqual([])
    expect(saved.body.data.handlerResults.byNode).not.toHaveProperty('triage')
    expect(await proposalsFor(installedSheetId)).toBe(0)

    const stored = await q(
      'SELECT fields, version, workflow, handler_results FROM multitable_batch_result_configs WHERE sheet_id = $1',
      [installedSheetId],
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].version).toBe(1)
    expect(stored.rows[0].fields).toEqual([{ id: titleDest, type: 'string', required: true }])
    expect(stored.rows[0].workflow.templateId).toBe(approvalTemplateId)
    expect(stored.rows[0].workflow.groupFieldIds).toEqual([statusDest, ownerDest])
    expect(stored.rows[0].workflow.ownerFieldId).toBe(ownerDest)
    expect(stored.rows[0].handler_results.definitionId).toBe(definitionId)
    expect(stored.rows[0].handler_results.byNode.custom).toEqual([{ id: noteDest, type: 'longText', required: false }])
    expect(stored.rows[0].handler_results.byNode.skip).toEqual([])
    expect(stored.rows[0].handler_results.byNode).not.toHaveProperty('triage')

    const sheetsBefore = await countOf('SELECT count(*)::int AS total FROM meta_sheets WHERE base_id = $1', [installedBaseId])
    const replay = await http(owner).post(`/templates/${customTemplateId}/install`, { baseName: `Installed ${suffix}` })
    expect(replay.status, JSON.stringify(replay.body)).toBe(201)
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect(replay.body.data.base.id).toBe(installedBaseId)
    expect(await countOf('SELECT count(*)::int AS total FROM meta_sheets WHERE base_id = $1', [installedBaseId])).toBe(sheetsBefore)
    expect(await proposalsFor(installedSheetId)).toBe(0)
    const afterReplay = await q('SELECT version, fields FROM multitable_batch_result_configs WHERE sheet_id = $1', [installedSheetId])
    expect(afterReplay.rows[0].version).toBe(1)
    expect(afterReplay.rows[0].fields).toEqual([{ id: titleDest, type: 'string', required: true }])
  })

  it('does not activate a removed or inaccessible publication', async () => {
    const baseName = `Pending ${suffix}`
    const installed = await http(owner).post(`/templates/${customTemplateId}/install`, { baseName })
    expect(installed.status, JSON.stringify(installed.body)).toBe(201)
    rememberBase(installed.body)
    const sheet = installed.body.data.sheets[0].id as string
    expect(installed.body.data.sheets[0].batchWorkflowPending).toBe(true)
    const fields = await q('SELECT id, name FROM meta_fields WHERE sheet_id = $1', [sheet])
    const byName = new Map((fields.rows as Array<{ id: string; name: string }>).map((field) => [field.name, field.id]))
    const proposalRow = await q('SELECT proposal FROM multitable_batch_config_proposals WHERE sheet_id = $1', [sheet])
    const proposal = proposalRow.rows[0].proposal as WorkflowDescriptor
    expect(proposal.definitionId).not.toBe(definitionId)
    const configPath = `/sheets/${sheet}/batch-result-config`
    const apply = (includeDefinition: boolean) => http(owner).put(configPath, {
      version: 0,
      fields: proposal.fields.map((field) => ({ id: field.id, required: field.required })),
      workflow: proposal.workflow,
      handlerResults: proposal.handlerResults
        ? {
            definitionId: proposal.handlerResults.definitionId,
            byNode: Object.fromEntries(Object.entries(proposal.handlerResults.byNode).map(([key, selected]) => [
              key, selected.map((field) => ({ id: field.id, required: field.required })),
            ])),
          }
        : null,
      ...(includeDefinition ? { definitionId: proposal.definitionId } : {}),
    })
    expect(byName.get('订单号')).toBe(proposal.fields[0].id)

    const scope = await q('SELECT visibility_scope FROM approval_templates WHERE id = $1', [approvalTemplateId])
    try {
      await product.archiveTemplate(approvalTemplateId)
      for (const includeDefinition of [false, true]) {
        const refused = await apply(includeDefinition)
        expect(refused.status, JSON.stringify(refused.body)).toBe(409)
        expect(refused.body.error.code).toBe('BATCH_TEMPLATE_UNAVAILABLE')
        expect(await proposalsFor(sheet)).toBe(1)
        expect(await configsFor(sheet)).toBe(0)
      }
    } finally {
      await product.unarchiveTemplate(approvalTemplateId)
    }

    try {
      await q(
        'UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1',
        [approvalTemplateId, JSON.stringify({ type: 'user', ids: [stranger] })],
      )
      for (const includeDefinition of [false, true]) {
        const refused = await apply(includeDefinition)
        expect(refused.status, JSON.stringify(refused.body)).toBe(403)
        expect(refused.body.error.code).toBe('FORBIDDEN')
        expect(await proposalsFor(sheet)).toBe(1)
        expect(await configsFor(sheet)).toBe(0)
        expect(JSON.stringify(refused.body)).not.toContain(recordSecret)
      }
    } finally {
      await q('UPDATE approval_templates SET visibility_scope = $2::jsonb WHERE id = $1', [approvalTemplateId, JSON.stringify(scope.rows[0].visibility_scope)])
    }
    expect(await countOf('SELECT count(*)::int AS total FROM meta_records WHERE sheet_id = $1', [sheet])).toBe(0)
  })

  it('refuses a non-admin capture that reaches an approval projection without reading records, and still saves an ordinary sheet', async () => {
    const before = await templateCount()
    const current = await currentDefinition()
    const ordinarySheetId = `r87-ordinary-${suffix}`
    const ordinaryFieldId = `r87-ordinary-field-${suffix}`
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [ordinarySheetId, baseId, `普通表${suffix}`])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)',
      [ordinaryFieldId, ordinarySheetId, '编号'],
    )
    await q(
      `INSERT INTO multitable_batch_result_configs(sheet_id, fields, version, updated_by, workflow, handler_results)
       VALUES ($1, $2::jsonb, 1, $3, $4::jsonb, NULL)`,
      [
        ordinarySheetId,
        JSON.stringify([{ id: ordinaryFieldId, type: 'string', required: true }]),
        owner,
        JSON.stringify({ templateId: approvalTemplateId, groupFieldIds: [], ownerFieldId: null }),
      ],
    )
    const ordinary = await traceSql(() => http(owner).post('/templates', {
      baseId,
      name: `Ordinary ${suffix}`,
      sheetIds: [ordinarySheetId],
      fieldIds: [ordinaryFieldId],
      includeBatchWorkflow: true,
    }))
    expect(ordinary.result.status, JSON.stringify(ordinary.result.body)).toBe(201)
    expect(sawSchema(ordinary.sql)).toBe(true)
    expect(readsRecords(ordinary.sql)).toBe(false)
    expect(JSON.stringify(ordinary.result.body)).not.toContain(recordSecret)
    expect(ordinary.result.body.data.template.sheets[0].batchWorkflow.definitionId).toBe(current)
    expect(await templateCount()).toBe(before + 1)

    const projectionSheetId = `r87-proj-${suffix}`
    const projectionFieldId = `r87-proj-col-${suffix}`
    const linkedSheetId = `r87-linked-${suffix}`
    const plainFieldId = `r87-plain-${suffix}`
    const linkFieldId = `r87-link-${suffix}`
    const lookupFieldId = `r87-lookup-${suffix}`
    const formulaSheetId = `r87-formula-sheet-${suffix}`
    const formulaPlainId = `r87-formula-plain-${suffix}`
    const formulaLinkId = `r87-formula-link-${suffix}`
    const formulaFieldId = `r87-formula-${suffix}`
    const rollupSheetId = `r87-rollup-sheet-${suffix}`
    const rollupPlainId = `r87-rollup-plain-${suffix}`
    const rollupLinkId = `r87-rollup-link-${suffix}`
    const rollupFieldId = `r87-rollup-${suffix}`
    extraSheetIds.add(projectionSheetId)
    await q(
      'INSERT INTO meta_bases(id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [APPROVAL_PROJECTION_BASE_ID, 'Approval Records (system)'],
    )
    await q(
      `INSERT INTO meta_sheets(id, base_id, name, description, system_kind)
       VALUES ($1, $2, $3, $4, 'approval_projection')`,
      [projectionSheetId, APPROVAL_PROJECTION_BASE_ID, `Approval · ${suffix}`, 'System-managed approval read-model projection (T3-6)'],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)',
      [projectionFieldId, projectionSheetId, '状态'],
    )
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [linkedSheetId, baseId, `关联表${suffix}`])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)', [plainFieldId, linkedSheetId, '编号'])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'link\', $4::jsonb, 1)',
      [linkFieldId, linkedSheetId, '投影关联', JSON.stringify({ foreignSheetId: projectionSheetId })],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'lookup\', $4::jsonb, 2)',
      [lookupFieldId, linkedSheetId, '投影查找', JSON.stringify({ relatedLinkFieldId: linkFieldId, lookUpTargetFieldId: projectionFieldId })],
    )
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [formulaSheetId, baseId, `公式表${suffix}`])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)', [formulaPlainId, formulaSheetId, '编号'])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'link\', $4::jsonb, 1)',
      [formulaLinkId, formulaSheetId, '投影关联', JSON.stringify({ foreignDatasheetId: projectionSheetId })],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'formula\', $4::jsonb, 2)',
      [formulaFieldId, formulaSheetId, '投影汇总', JSON.stringify({
        expression: `RELSUMIF("${formulaLinkId}","${projectionFieldId}","${projectionFieldId}","=","x")`,
      })],
    )
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [rollupSheetId, baseId, `汇总表${suffix}`])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)', [rollupPlainId, rollupSheetId, '编号'])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'link\', $4::jsonb, 1)',
      [rollupLinkId, rollupSheetId, '投影关联', JSON.stringify({ foreignSheetId: projectionSheetId })],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'rollup\', $4::jsonb, 2)',
      [rollupFieldId, rollupSheetId, '投影汇总列', JSON.stringify({
        linkFieldId: rollupLinkId,
        targetFieldId: projectionFieldId,
        aggregation: 'sum',
      })],
    )

    for (const [sourceSheetId, selectedFieldId] of [
      [linkedSheetId, plainFieldId],
      [formulaSheetId, formulaPlainId],
      [rollupSheetId, rollupPlainId],
    ] as const) {
      const refused = await traceSql(() => http(owner).post('/templates', {
        baseId,
        name: `Projection ${sourceSheetId}`,
        sheetIds: [sourceSheetId],
        fieldIds: [selectedFieldId],
        includeBatchWorkflow: true,
      }))
      expect(refused.result.status, JSON.stringify(refused.result.body)).toBe(400)
      expect(refused.result.body.error).toEqual({
        code: 'VALIDATION_ERROR',
        message: '此表关联了审批投影数据，暂不能同时保存批次办理设置。请取消勾选该选项后重试。',
      })
      expect(sawSchema(refused.sql)).toBe(true)
      expect(readsRecords(refused.sql)).toBe(false)
      expect(JSON.stringify(refused.result.body)).not.toContain(projectionSheetId)
      expect(JSON.stringify(refused.result.body)).not.toContain(recordSecret)
    }
    expect(await templateCount()).toBe(before + 1)
    const persisted = await q(
      'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = $1 AND name LIKE $2',
      [owner, 'Projection %'],
    )
    expect(persisted.rows[0].total).toBe(0)
  })

  it('refuses when projection membership changes after the scan and the callback swallows the record probe', async () => {
    const before = await templateCount()
    const foreignSheetId = `r87-race-foreign-${suffix}`
    const foreignFieldId = `r87-race-col-${suffix}`
    const sourceSheetId = `r87-race-src-${suffix}`
    const plainFieldId = `r87-race-plain-${suffix}`
    const linkFieldId = `r87-race-link-${suffix}`
    const lookupFieldId = `r87-race-lookup-${suffix}`
    extraSheetIds.add(foreignSheetId)
    await q(
      'INSERT INTO meta_bases(id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [APPROVAL_PROJECTION_BASE_ID, 'Approval Records (system)'],
    )
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [foreignSheetId, baseId, `普通外表${suffix}`])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)',
      [foreignFieldId, foreignSheetId, '状态'],
    )
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [sourceSheetId, baseId, `竞态表${suffix}`])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)',
      [plainFieldId, sourceSheetId, '编号'],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'link\', $4::jsonb, 1)',
      [linkFieldId, sourceSheetId, '外表关联', JSON.stringify({ foreignSheetId })],
    )
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'lookup\', $4::jsonb, 2)',
      [lookupFieldId, sourceSheetId, '外表查找', JSON.stringify({
        relatedLinkFieldId: linkFieldId,
        lookUpTargetFieldId: foreignFieldId,
      })],
    )
    await q(
      `INSERT INTO multitable_batch_result_configs(sheet_id, fields, version, updated_by, workflow, handler_results)
       VALUES ($1, $2::jsonb, 1, $3, $4::jsonb, NULL)`,
      [
        sourceSheetId,
        JSON.stringify([{ id: plainFieldId, type: 'string', required: true }]),
        owner,
        JSON.stringify({ templateId: approvalTemplateId, groupFieldIds: [], ownerFieldId: null }),
      ],
    )

    const raced = await traceSqlAcrossProjectionMove(foreignSheetId, baseId, () => http(owner).post('/templates', {
      baseId,
      name: `Race ${suffix}`,
      sheetIds: [sourceSheetId],
      fieldIds: [plainFieldId],
      includeBatchWorkflow: true,
    }))
    expect(raced.moved, 'preflight passed and the callback re-read projection membership').toBe(true)
    expect(raced.result.status, JSON.stringify(raced.result.body)).toBe(400)
    expect(raced.result.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: '当前字段需要查询业务记录才能核对，暂不能同时保存批次办理设置。请取消勾选该选项后重试。',
    })
    expect(sawSchema(raced.sql)).toBe(true)
    expect(readsRecords(raced.sql)).toBe(false)
    expect(JSON.stringify(raced.result.body)).not.toContain(foreignSheetId)
    expect(JSON.stringify(raced.result.body)).not.toContain(recordSecret)
    expect(await templateCount()).toBe(before)
    const persisted = await q(
      'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = $1 AND name = $2',
      [owner, `Race ${suffix}`],
    )
    expect(persisted.rows[0].total).toBe(0)
  })
})
