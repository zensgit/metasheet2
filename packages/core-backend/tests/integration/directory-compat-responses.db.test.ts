/**
 * MO-A2b: compatibility mode answers exactly as before (review rounds 6–7, code review item 4). The directory router is
 * mounted the way production mounts it (no options) on a database of its own (so the list holds only this file's
 * rows), and the create, update and list responses are compared byte for byte — the raw response text as it came over
 * the wire, not a parsed body serialized again — with a snapshot taken on the tree before MO-A2b (main 579d2792b,
 * MO-A2a merged) with this same file, and unchanged on main d8f790869 (MO-A1b merged; re-run before the rebase onto it).
 * Only what differs between two runs by construction is replaced before the comparison: the generated integration id
 * (and any other uuid) and timestamps.
 * This file imports nothing MO-A2b added, so it runs unchanged on the tree before it.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import express from 'express'
import { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('directory-compat-responses.db.test.ts: DATABASE_URL is required')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_compat_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const ENV_KEYS = ['DATABASE_URL', 'RBAC_BYPASS', 'RBAC_TOKEN_TRUST', 'MULTI_ORG_ENABLED'] as const

/** The raw response text, as the route sent it, with the run-dependent values replaced: uuids and ISO timestamps. */
function normalized(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g, '<timestamp>')
}

suite('MO-A2b directory compatibility responses, byte for byte (real database, production mount)', () => {
  let admin: Pool
  let db: Pool
  const saved: Record<string, string | undefined> = {}
  const adminId = 'compat_admin'
  const app = express()
  let closeServicePools: (() => Promise<void>) | null = null

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const url = parsed.toString()
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    db = new Pool({ connectionString: url, max: 2 })

    for (const key of ENV_KEYS) saved[key] = process.env[key]
    process.env.DATABASE_URL = url
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.MULTI_ORG_ENABLED = 'true' // compatibility mode all the same: the seal is not set
    vi.resetModules()
    const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    closeServicePools = () => poolManager.close()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as unknown as { user: Record<string, unknown> }).user = { id: adminId, role: 'admin', roles: ['admin'] }
      next()
    })
    app.use('/api/admin/directory', adminDirectoryRouter())

    await db.query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, 'compat@compat.test', $1, 'synthetic-hash', 'admin', true, true, 'activated')`, [adminId])
    await db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [adminId])
  }, 300_000)

  afterAll(async () => {
    // The routes' own pools point at the scratch database: close them before it is dropped.
    await closeServicePools?.().catch(() => undefined)
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await db?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('directory-compat-responses', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  it('creates, updates and lists in default with the very responses it gave before MO-A2b', async () => {
    const created = await request(app).post('/api/admin/directory/integrations')
      .send({ provider: 'dingtalk', name: 'compat-integration', corpId: 'corp-compat', appKey: 'compat-key', appSecret: 'compat-secret' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = String(created.body.data.integration.id)
    expect((await db.query('SELECT org_id FROM directory_integrations WHERE id = $1', [id])).rows[0].org_id).toBe('default')
    const updated = await request(app).put(`/api/admin/directory/integrations/${id}`)
      .send({ provider: 'dingtalk', name: 'compat-renamed', corpId: 'corp-compat', appKey: 'compat-key' })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    const listed = await request(app).get('/api/admin/directory/integrations')
    expect(listed.status).toBe(200)
    // The bytes on the wire (supertest's `text`), not the body parsed and serialized again.
    for (const res of [created, updated, listed]) expect(res.headers['content-type']).toBe('application/json; charset=utf-8')
    const snapshot = { created: normalized(created.text), updated: normalized(updated.text), listed: normalized(listed.text) }
    console.info(`COMPAT_BYTES ${JSON.stringify(snapshot)}`)
    expect(snapshot).toEqual(EXPECTED)
  })
})

// Taken on main 579d2792b (MO-A2a merged, before MO-A2b) with this file, and the same on main d8f790869; see the header.
const EXPECTED: Record<string, string> = {
  created: "{\"ok\":true,\"data\":{\"integration\":{\"id\":\"<uuid>\",\"orgId\":\"default\",\"provider\":\"dingtalk\",\"name\":\"compat-integration\",\"status\":\"active\",\"corpId\":\"corp-compat\",\"syncEnabled\":false,\"scheduleCron\":null,\"scheduleTimezone\":null,\"defaultDeprovisionPolicy\":\"mark_inactive\",\"lastSyncAt\":null,\"lastSuccessAt\":null,\"lastError\":null,\"createdAt\":\"<timestamp>\",\"updatedAt\":\"<timestamp>\",\"config\":{\"corpName\":null,\"appName\":null,\"identityVerification\":null,\"identityStatus\":\"unverified\",\"appKey\":\"compat-key\",\"appSecretConfigured\":true,\"workNotificationAgentIdConfigured\":false,\"approvalCardLinkSecretConfigured\":false,\"approvalCardPublicAppUrl\":null,\"rootDepartmentId\":\"1\",\"baseUrl\":null,\"pageSize\":50,\"admissionMode\":\"manual_only\",\"admissionDepartmentIds\":[],\"excludeDepartmentIds\":[],\"memberGroupSyncMode\":\"disabled\",\"memberGroupDepartmentIds\":[],\"memberGroupDefaultRoleIds\":[],\"memberGroupDefaultNamespaces\":[]},\"stats\":{\"departmentCount\":0,\"accountCount\":0,\"pendingLinkCount\":0,\"linkedCount\":0,\"lastRunStatus\":null}}}}",
  updated: "{\"ok\":true,\"data\":{\"integration\":{\"id\":\"<uuid>\",\"orgId\":\"default\",\"provider\":\"dingtalk\",\"name\":\"compat-renamed\",\"status\":\"active\",\"corpId\":\"corp-compat\",\"syncEnabled\":false,\"scheduleCron\":null,\"scheduleTimezone\":null,\"defaultDeprovisionPolicy\":\"mark_inactive\",\"lastSyncAt\":null,\"lastSuccessAt\":null,\"lastError\":null,\"createdAt\":\"<timestamp>\",\"updatedAt\":\"<timestamp>\",\"config\":{\"corpName\":null,\"appName\":null,\"identityVerification\":null,\"identityStatus\":\"unverified\",\"appKey\":\"compat-key\",\"appSecretConfigured\":true,\"workNotificationAgentIdConfigured\":false,\"approvalCardLinkSecretConfigured\":false,\"approvalCardPublicAppUrl\":null,\"rootDepartmentId\":\"1\",\"baseUrl\":null,\"pageSize\":50,\"admissionMode\":\"manual_only\",\"admissionDepartmentIds\":[],\"excludeDepartmentIds\":[],\"memberGroupSyncMode\":\"disabled\",\"memberGroupDepartmentIds\":[],\"memberGroupDefaultRoleIds\":[],\"memberGroupDefaultNamespaces\":[]},\"stats\":{\"departmentCount\":0,\"accountCount\":0,\"pendingLinkCount\":0,\"linkedCount\":0,\"lastRunStatus\":null}}}}",
  listed: "{\"ok\":true,\"data\":{\"items\":[{\"id\":\"<uuid>\",\"orgId\":\"default\",\"provider\":\"dingtalk\",\"name\":\"compat-renamed\",\"status\":\"active\",\"corpId\":\"corp-compat\",\"syncEnabled\":false,\"scheduleCron\":null,\"scheduleTimezone\":null,\"defaultDeprovisionPolicy\":\"mark_inactive\",\"lastSyncAt\":null,\"lastSuccessAt\":null,\"lastError\":null,\"createdAt\":\"<timestamp>\",\"updatedAt\":\"<timestamp>\",\"config\":{\"corpName\":null,\"appName\":null,\"identityVerification\":null,\"identityStatus\":\"unverified\",\"appKey\":\"compat-key\",\"appSecretConfigured\":true,\"workNotificationAgentIdConfigured\":false,\"approvalCardLinkSecretConfigured\":false,\"approvalCardPublicAppUrl\":null,\"rootDepartmentId\":\"1\",\"baseUrl\":null,\"pageSize\":50,\"admissionMode\":\"manual_only\",\"admissionDepartmentIds\":[],\"excludeDepartmentIds\":[],\"memberGroupSyncMode\":\"disabled\",\"memberGroupDepartmentIds\":[],\"memberGroupDefaultRoleIds\":[],\"memberGroupDefaultNamespaces\":[]},\"stats\":{\"departmentCount\":0,\"accountCount\":0,\"pendingLinkCount\":0,\"linkedCount\":0,\"lastRunStatus\":null}}]}}",
}
