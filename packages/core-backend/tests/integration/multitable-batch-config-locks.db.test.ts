/**
 * Real PostgreSQL lock acceptance for shared batch-config capture and native save.
 *
 * Skips only when DATABASE_URL is absent. EXPECT_DB=1 without that URL throws
 * before the suite starts. Permissions come from user_permissions for role=user
 * accounts. No admin role and no token permission list.
 *
 * A publisher that already holds approval_templates FOR UPDATE is distinct from
 * one that is only queued behind a compatible SHARE. Apply is released before
 * that publisher is awaited. The native save must keep the field rows locked
 * before the config advisory lock and must not lock a field inserted during
 * the wait.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import express from 'express'
import pg from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { db } from '../../src/db/db'
import { poolManager } from '../../src/integration/db/connection-pool'
import { lockSharedBatchConfig } from '../../src/multitable/batch-config-capture'
import { BATCH_OWNER_FIELD } from '../../src/multitable/batch-workflow'
import { BatchPushError } from '../../src/multitable/batch-push'
import type { QueryFn } from '../../src/multitable/permission-service'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { ApprovalProductService } from '../../src/services/ApprovalProductService'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required')
}
const suite = process.env.DATABASE_URL ? describe.sequential : describe.skip

const FIELD_CONFLICTS = new Set(['BATCH_CONFIG_CHANGED', 'BATCH_RESULT_FIELD_CHANGED'])

suite('batch configuration locks over native HTTP and PostgreSQL', () => {
  const suffix = randomUUID().slice(0, 8)
  const owner = `r87-lock-owner-${suffix}`
  const assignee = `r87-lock-person-${suffix}`
  const users = [owner, assignee]
  const baseId = `r87-lock-base-${suffix}`
  const sheetId = `r87-lock-sheet-${suffix}`
  const titleField = `r87-lock-title-${suffix}`
  const statusField = `r87-lock-status-${suffix}`
  const ownerField = `r87-lock-owner-${suffix}`
  const noteField = `r87-lock-note-${suffix}`
  const fieldIds = [titleField, statusField, ownerField, noteField]
  const product = new ApprovalProductService()
  let approvalTemplateId = ''
  let definitionId = ''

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
  })

  function dispatch(test: request.Test): Promise<request.Response> {
    return new Promise((resolve, reject) => {
      test.end((error, response) => {
        if (error) reject(error)
        else resolve(response)
      })
    })
  }

  function asQuery(client: pg.Client): QueryFn {
    return (sql, params) => client.query(sql, params)
  }

  async function connect(name: string, statementTimeoutMs: number): Promise<pg.Client> {
    const client = new pg.Client({
      connectionString: process.env.DATABASE_URL,
      application_name: `r87-lock-${name}-${suffix}`,
      options: `-c statement_timeout=${statementTimeoutMs}`,
    })
    await client.connect()
    return client
  }

  async function release(client: pg.Client | undefined): Promise<void> {
    if (!client) return
    await client.query('ROLLBACK').catch(() => undefined)
    await client.end().catch(() => undefined)
  }

  async function pidOf(client: pg.Client): Promise<number> {
    const result = await client.query('SELECT pg_backend_pid() AS pid')
    return Number(result.rows[0].pid)
  }

  async function blockedBy(holderPid: number, queryText: string): Promise<boolean> {
    const result = await q(
      `SELECT query, wait_event
         FROM pg_stat_activity
        WHERE pid <> pg_backend_pid()
          AND state = 'active'
          AND wait_event_type = 'Lock'
          AND $1::int = ANY(pg_blocking_pids(pid))`,
      [holderPid],
    )
    return (result.rows as Array<{ query?: string; wait_event?: string }>).some((row) => {
      if (String(row.query ?? '').includes(queryText)) return true
      return queryText === 'pg_advisory_xact_lock' && row.wait_event === 'advisory'
    })
  }

  async function waitForBlock(holderPid: number, queryText: string): Promise<void> {
    const started = Date.now()
    while (Date.now() - started < 5000) {
      if (await blockedBy(holderPid, queryText)) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const activity = await q(
      `SELECT pid, state, wait_event_type, wait_event, left(query, 200) AS query
         FROM pg_stat_activity
        WHERE pid <> pg_backend_pid()
          AND (state = 'active' OR application_name LIKE $1)`,
      [`r87-lock-%-${suffix}`],
    )
    throw new Error(`lock barrier timed out waiting for ${queryText}: ${JSON.stringify(activity.rows)}`)
  }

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

  function storedWorkflow() {
    return {
      templateId: approvalTemplateId,
      groupFieldIds: [statusField, ownerField],
      ownerFieldId: ownerField,
    }
  }

  function storedHandlers() {
    return {
      definitionId,
      byNode: {
        custom: [{ id: noteField, type: 'longText', required: false }],
        skip: [],
      },
    }
  }

  async function reseed(): Promise<void> {
    await q('DELETE FROM multitable_batch_result_configs WHERE sheet_id = $1', [sheetId])
    await q('DELETE FROM multitable_batch_config_proposals WHERE sheet_id = $1', [sheetId])
    await q(
      `INSERT INTO multitable_batch_result_configs(sheet_id, fields, version, updated_by, workflow, handler_results)
       VALUES ($1, $2::jsonb, 1, $3, $4::jsonb, $5::jsonb)`,
      [
        sheetId,
        JSON.stringify([{ id: titleField, type: 'string', required: true }]),
        owner,
        JSON.stringify(storedWorkflow()),
        JSON.stringify(storedHandlers()),
      ],
    )
    await q(
      `INSERT INTO multitable_batch_config_proposals(sheet_id, proposal, template_id, descriptor_version, definition_id)
       VALUES ($1, $2::jsonb, $3, 1, $4)`,
      [
        sheetId,
        JSON.stringify({
          version: 1,
          definitionId,
          fields: [{ id: titleField, type: 'string', required: true }],
          workflow: storedWorkflow(),
          handlerResults: storedHandlers(),
        }),
        `mtpl_${suffix}`,
        definitionId,
      ],
    )
  }

  async function configText(): Promise<string> {
    const result = await q(
      `SELECT version::int AS version, fields::text AS fields, workflow::text AS workflow, handler_results::text AS handler_results
         FROM multitable_batch_result_configs WHERE sheet_id = $1`,
      [sheetId],
    )
    return JSON.stringify(result.rows)
  }

  async function proposalText(): Promise<string> {
    const result = await q(
      'SELECT proposal::text AS proposal, template_id, definition_id FROM multitable_batch_config_proposals WHERE sheet_id = $1',
      [sheetId],
    )
    return JSON.stringify(result.rows)
  }

  async function templateCount(): Promise<number> {
    const result = await q(
      'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = $1',
      [owner],
    )
    return result.rows[0].total as number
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
      await q('INSERT INTO user_orgs(user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, `r87-lock-org-${suffix}`])
    }
    for (const code of ['multitable:read', 'multitable:write', 'multitable:manage-schema', 'workflow:write', 'approvals:read']) {
      await q('INSERT INTO user_permissions(user_id, permission_code) VALUES ($1, $2)', [owner, code])
    }
    await q('INSERT INTO meta_bases(id, name) VALUES ($1, $1)', [baseId])
    await q('INSERT INTO meta_sheets(id, base_id, name) VALUES ($1, $2, $3)', [sheetId, baseId, `锁表${suffix}`])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'string\', 0)', [titleField, sheetId, '订单号'])
    await q(
      'INSERT INTO meta_fields(id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, \'select\', $4::jsonb, 1)',
      [statusField, sheetId, '状态', JSON.stringify({ options: [{ value: '待处理' }] })],
    )
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'person\', 2)', [ownerField, sheetId, '负责人'])
    await q('INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, \'longText\', 3)', [noteField, sheetId, '办理说明'])
    const created = await product.createTemplate({
      key: `r87-lock-flow-${suffix}`,
      name: 'Config lock flow',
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
    await reseed()
  }, 60000)

  afterAll(async () => {
    try {
      await q(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE application_name LIKE $1 AND pid <> pg_backend_pid()`,
        [`r87-lock-%-${suffix}`],
      ).catch(() => undefined)
      const sheetRows = await q('SELECT id FROM meta_sheets WHERE base_id = $1 OR id = $1', [baseId])
      const sheetIds = (sheetRows.rows as Array<{ id: string }>).map((row) => row.id)
      if (sheetIds.length > 0) {
        for (const table of ['multitable_batch_config_proposals', 'multitable_batch_result_configs', 'multitable_batch_pushes']) {
          await q(`DELETE FROM ${table} WHERE sheet_id = ANY($1::text[])`, [sheetIds]).catch(() => undefined)
        }
        await q('DELETE FROM field_permissions WHERE sheet_id = ANY($1::text[]) OR subject_id = ANY($2::text[])', [sheetIds, users]).catch(() => undefined)
        await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
        await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheetIds]).catch(() => undefined)
      }
      await q('DELETE FROM meta_bases WHERE id = $1', [baseId]).catch(() => undefined)
      await q('DELETE FROM meta_multitable_custom_templates WHERE created_by = ANY($1::text[])', [users]).catch(() => undefined)
      if (approvalTemplateId) await q('DELETE FROM approval_templates WHERE id = $1', [approvalTemplateId]).catch(() => undefined)
      await q('DELETE FROM user_permissions WHERE user_id = ANY($1::text[])', [users]).catch(() => undefined)
      await q('DELETE FROM user_orgs WHERE user_id = ANY($1::text[])', [users]).catch(() => undefined)
      await q('DELETE FROM users WHERE id = ANY($1::text[])', [users]).catch(() => undefined)
    } finally {
      await new Promise<void>((resolve) => app.close(() => resolve()))
      vi.unstubAllEnvs()
      await poolManager.close()
    }
  }, 60000)

  it('rejects lockSharedBatchConfig while a publisher already holds the template FOR UPDATE', async () => {
    const publisher = await connect('publisher-held', 15000)
    const apply = await connect('apply-held', 1500)
    const sentinel = `r87-sentinel-${suffix}`
    try {
      await publisher.query('BEGIN')
      const held = await publisher.query('SELECT id FROM approval_templates WHERE id = $1 FOR UPDATE', [approvalTemplateId])
      expect(held.rows).toHaveLength(1)
      await apply.query('BEGIN')
      await apply.query(
        `INSERT INTO meta_views(id, sheet_id, name, type, group_info, hidden_field_ids, config)
         VALUES ($1, $2, 'sentinel', 'grid', '{}'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [sentinel, sheetId],
      )
      let caught: unknown
      try {
        await lockSharedBatchConfig(asQuery(apply), {
          userId: owner,
          baseId,
          sheetId,
          templateId: approvalTemplateId,
        })
      } catch (error) {
        caught = error
      }
      await apply.query('ROLLBACK')
      expect(caught, caught instanceof Error ? `${caught.name} ${caught.message}` : String(caught)).toBeInstanceOf(BatchPushError)
      const busy = caught as BatchPushError
      expect(busy.status).toBe(409)
      expect(busy.code).toBe('BATCH_CONFIG_BUSY')
      const left = await q('SELECT count(*)::int AS total FROM meta_views WHERE id = $1', [sentinel])
      expect(left.rows[0].total).toBe(0)
      expect(await configText()).toContain('"version":1')
    } finally {
      await release(apply)
      await release(publisher)
    }
  })

  it('lets a compatible apply share proceed while a publisher is only queued behind template SHARE', async () => {
    const holder = await connect('share-holder', 15000)
    const publisher = await connect('publisher-queued', 15000)
    const apply = await connect('apply-queued', 2000)
    let publisherPending: Promise<unknown> | undefined
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM approval_templates WHERE id = $1 FOR SHARE', [approvalTemplateId])
      const holderPid = await pidOf(holder)
      publisherPending = publisher.query('BEGIN').then(() => publisher.query(
        'SELECT id FROM approval_templates WHERE id = $1 FOR UPDATE',
        [approvalTemplateId],
      ))
      await waitForBlock(holderPid, 'FOR UPDATE')
      await apply.query('BEGIN')
      let snapshot: Array<{ id?: unknown }> | undefined
      let applyError: unknown
      try {
        snapshot = await lockSharedBatchConfig(asQuery(apply), {
          userId: owner,
          baseId,
          sheetId,
          templateId: approvalTemplateId,
        })
      } catch (error) {
        applyError = error
      }
      await apply.query('ROLLBACK')
      const detail = applyError instanceof BatchPushError
        ? `${applyError.code} ${applyError.message}`
        : applyError instanceof Error ? `${(applyError as { code?: string }).code ?? ''} ${applyError.message}` : String(applyError)
      expect(applyError, detail).toBeUndefined()
      expect(snapshot?.map((row) => String(row.id)).sort()).toEqual([...fieldIds].sort())
    } finally {
      await release(apply)
      await release(holder)
      if (publisherPending) await publisherPending.catch(() => undefined)
      await release(publisher)
    }
  })

  it.each([
    ['result', 'string', (fieldId: string) => ({
      version: 1,
      fields: [{ id: fieldId, required: true }],
      workflow: storedWorkflow(),
      handlerResults: {
        definitionId,
        byNode: { custom: [{ id: noteField, required: false }], skip: [] },
      },
      definitionId,
    })],
    ['group', 'select', (fieldId: string) => ({
      version: 1,
      fields: [{ id: titleField, required: true }],
      workflow: { templateId: approvalTemplateId, groupFieldIds: [fieldId, ownerField], ownerFieldId: ownerField },
      handlerResults: {
        definitionId,
        byNode: { custom: [{ id: noteField, required: false }], skip: [] },
      },
      definitionId,
    })],
    ['owner', 'person', (fieldId: string) => ({
      version: 1,
      fields: [{ id: titleField, required: true }],
      workflow: { templateId: approvalTemplateId, groupFieldIds: [statusField, fieldId], ownerFieldId: fieldId },
      handlerResults: {
        definitionId,
        byNode: { custom: [{ id: noteField, required: false }], skip: [] },
      },
      definitionId,
    })],
    ['handler', 'longText', (fieldId: string) => ({
      version: 1,
      fields: [{ id: titleField, required: true }],
      workflow: storedWorkflow(),
      handlerResults: {
        definitionId,
        byNode: { custom: [{ id: fieldId, required: false }], skip: [] },
      },
      definitionId,
    })],
  ] as const)('rejects a %s binding inserted after the locked field snapshot', async (kind, type, build) => {
    const fieldId = `r87-lock-new-${kind}-${suffix}`
    await reseed()
    const beforeConfig = await configText()
    const beforeProposal = await proposalText()
    const holder = await connect(`snap-${kind}`, 15000)
    const fieldLock = await connect(`field-${kind}`, 15000)
    let pending: Promise<request.Response> | undefined
    try {
      await holder.query('BEGIN')
      await lockSharedBatchConfig(asQuery(holder), {
        userId: owner,
        baseId,
        sheetId,
        templateId: approvalTemplateId,
      })
      const holderPid = await pidOf(holder)
      pending = dispatch(http(owner).put(`/sheets/${sheetId}/batch-result-config`, build(fieldId)))
      const reached = await Promise.race([
        pending.then((response) => ({ done: true as const, response })),
        waitForBlock(holderPid, 'pg_advisory_xact_lock').then(() => ({ done: false as const })),
      ])
      if (reached.done) {
        pending = undefined
        throw new Error(`PUT finished before the config advisory lock: ${reached.response.status} ${JSON.stringify(reached.response.body)}`)
      }
      await q(
        'INSERT INTO meta_fields(id, sheet_id, name, type, "order") VALUES ($1, $2, $3, $4, 20)',
        [fieldId, sheetId, `新增${kind}`, type],
      )
      await fieldLock.query('BEGIN')
      const lockedNew = await fieldLock.query('SELECT id FROM meta_fields WHERE id = $1 FOR UPDATE', [fieldId])
      expect(lockedNew.rows).toHaveLength(1)
      await holder.query('ROLLBACK')
      const fieldPid = await pidOf(fieldLock)
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        pending.then((response) => ({ kind: 'http' as const, response })),
        new Promise<{ kind: 'blocked' }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'blocked' }), 4000)
        }),
      ])
      if (timer) clearTimeout(timer)
      if (outcome.kind === 'blocked') {
        const waiters = await q(
          `SELECT query FROM pg_stat_activity
            WHERE state = 'active' AND wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
          [fieldPid],
        )
        await fieldLock.query('ROLLBACK').catch(() => undefined)
        const late = await pending
        pending = undefined
        throw new Error(`PUT locked the new ${kind} field behind config: ${late.status} ${JSON.stringify(late.body)} waiters=${JSON.stringify(waiters.rows)}`)
      }
      pending = undefined
      await fieldLock.query('ROLLBACK')
      expect(outcome.response.status, JSON.stringify(outcome.response.body)).toBe(409)
      expect(FIELD_CONFLICTS.has(outcome.response.body?.error?.code)).toBe(true)
      expect(await configText()).toBe(beforeConfig)
      expect(await proposalText()).toBe(beforeProposal)
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await fieldLock.query('ROLLBACK').catch(() => undefined)
      if (pending) await pending.catch(() => undefined)
      await release(holder)
      await release(fieldLock)
      await q('DELETE FROM meta_fields WHERE id = $1', [fieldId]).catch(() => undefined)
    }
  })

  it('rechecks automation authority after the shared lock wait and writes no template when it was revoked', async () => {
    const before = await templateCount()
    const holder = await connect('auth-holder', 15000)
    let pending: Promise<request.Response> | undefined
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT permission_code FROM user_permissions WHERE user_id = $1 FOR UPDATE', [owner])
      const holderPid = await pidOf(holder)
      pending = dispatch(http(owner).post('/templates', {
        baseId,
        name: `Denied ${suffix}`,
        sheetIds: [sheetId],
        includeBatchWorkflow: true,
      }))
      const reached = await Promise.race([
        pending.then((response) => ({ done: true as const, response })),
        waitForBlock(holderPid, 'user_permissions').then(() => ({ done: false as const })),
      ])
      if (reached.done) {
        pending = undefined
        throw new Error(`capture finished before the authority lock: ${reached.response.status} ${JSON.stringify(reached.response.body)}`)
      }
      await holder.query(
        'DELETE FROM user_permissions WHERE user_id = $1 AND permission_code = $2',
        [owner, 'workflow:write'],
      )
      await holder.query('COMMIT')
      const response = await pending
      pending = undefined
      expect(response.status, JSON.stringify(response.body)).toBe(403)
      expect(response.body?.error?.code).toBe('FORBIDDEN')
      expect(await templateCount()).toBe(before)
      const named = await q(
        'SELECT count(*)::int AS total FROM meta_multitable_custom_templates WHERE created_by = $1 AND name = $2',
        [owner, `Denied ${suffix}`],
      )
      expect(named.rows[0].total).toBe(0)
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      if (pending) await pending.catch(() => undefined)
      await release(holder)
      const stillGranted = await q(
        'SELECT 1 FROM user_permissions WHERE user_id = $1 AND permission_code = $2',
        [owner, 'workflow:write'],
      )
      if (stillGranted.rows.length === 0) {
        await q('INSERT INTO user_permissions(user_id, permission_code) VALUES ($1, $2)', [owner, 'workflow:write'])
      }
    }
  })
})
