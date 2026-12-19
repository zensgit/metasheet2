/**
 * MO-A2b: compatibility mode answers exactly as before (review round 6, code review item 4). The directory router is
 * mounted the way production mounts it (no options) on a real database, and the list, create and update responses are
 * compared with a snapshot of their shape — every key, every value's type, and the values that say where a row
 * belongs (organization, provider, status). The snapshot was taken on the tree before MO-A2b (head 293d9d067, MO-A2a
 * only) with this same file: the evidence that compatibility mode did not move.
 * This file imports nothing MO-A2b added, so it runs unchanged on the tree before it.
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { query } from '../../src/db/pg'
import { adminDirectoryRouter } from '../../src/routes/admin-directory'

if (!process.env.DATABASE_URL && process.env.EXPECT_DB === '1') throw new Error('directory-compat-responses.db.test.ts: DATABASE_URL is required')
const suite = process.env.DATABASE_URL ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const KEPT = new Set(['orgId', 'org_id', 'provider', 'status', 'syncEnabled', 'ok'])

/** Keys in order, value types, and the values that place a row; arrays by their first element. */
function shape(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0], key)] : []
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, shape((value as Record<string, unknown>)[k], k)]))
  }
  if (KEPT.has(key)) return value
  return value === null ? 'null' : typeof value
}

suite('MO-A2b directory compatibility responses (real database, production mount)', () => {
  let admin = ''
  let saved: Record<string, string | undefined> = {}
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { user: Record<string, unknown> }).user = { id: admin, role: 'admin', roles: ['admin'] }
    next()
  })
  app.use('/api/admin/directory', adminDirectoryRouter())

  beforeAll(async () => {
    saved = { RBAC_BYPASS: process.env.RBAC_BYPASS, RBAC_TOKEN_TRUST: process.env.RBAC_TOKEN_TRUST, MULTI_ORG_ENABLED: process.env.MULTI_ORG_ENABLED }
    process.env.RBAC_BYPASS = 'false'
    process.env.RBAC_TOKEN_TRUST = 'false'
    process.env.MULTI_ORG_ENABLED = 'true' // compatibility mode all the same: the seal is not set
    await query(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    admin = `compat_admin_${uid()}`
    await query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'synthetic-hash', 'admin', true, true, 'activated')`, [admin, `${admin}@compat.test`])
    await query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [admin])
  })

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })

  it('creates, updates and lists in default, with the responses it always gave', async () => {
    const corpId = `corp-compat-${uid()}`
    const created = await request(app).post('/api/admin/directory/integrations')
      .send({ provider: 'dingtalk', name: `compat-${uid()}`, corpId, appKey: 'k', appSecret: 's' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = String(created.body.data.integration.id)
    expect((await query('SELECT org_id FROM directory_integrations WHERE id = $1', [id])).rows[0].org_id).toBe('default')
    const updated = await request(app).put(`/api/admin/directory/integrations/${id}`)
      .send({ provider: 'dingtalk', name: `compat-renamed-${uid()}`, corpId, appKey: 'k' })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    const listed = await request(app).get('/api/admin/directory/integrations')
    expect(listed.status).toBe(200)
    const snapshot = { created: shape(created.body), updated: shape(updated.body), listed: shape(listed.body) }
    console.info(`COMPAT_SNAPSHOT ${JSON.stringify(snapshot)}`)
    expect(snapshot).toEqual(EXPECTED)
  })
})

// Taken on 293d9d067 (MO-A2a only) with this file; see the header.
const EXPECTED: unknown = {
  "created": {
    "data": {
      "integration": {
        "config": {
          "admissionDepartmentIds": [],
          "admissionMode": "string",
          "appKey": "string",
          "appName": "null",
          "appSecretConfigured": "boolean",
          "approvalCardLinkSecretConfigured": "boolean",
          "approvalCardPublicAppUrl": "null",
          "baseUrl": "null",
          "corpName": "null",
          "excludeDepartmentIds": [],
          "identityStatus": "string",
          "identityVerification": "null",
          "memberGroupDefaultNamespaces": [],
          "memberGroupDefaultRoleIds": [],
          "memberGroupDepartmentIds": [],
          "memberGroupSyncMode": "string",
          "pageSize": "number",
          "rootDepartmentId": "string",
          "workNotificationAgentIdConfigured": "boolean"
        },
        "corpId": "string",
        "createdAt": "string",
        "defaultDeprovisionPolicy": "string",
        "id": "string",
        "lastError": "null",
        "lastSuccessAt": "null",
        "lastSyncAt": "null",
        "name": "string",
        "orgId": "default",
        "provider": "dingtalk",
        "scheduleCron": "null",
        "scheduleTimezone": "null",
        "stats": {
          "accountCount": "number",
          "departmentCount": "number",
          "lastRunStatus": "null",
          "linkedCount": "number",
          "pendingLinkCount": "number"
        },
        "status": "active",
        "syncEnabled": false,
        "updatedAt": "string"
      }
    },
    "ok": true
  },
  "updated": {
    "data": {
      "integration": {
        "config": {
          "admissionDepartmentIds": [],
          "admissionMode": "string",
          "appKey": "string",
          "appName": "null",
          "appSecretConfigured": "boolean",
          "approvalCardLinkSecretConfigured": "boolean",
          "approvalCardPublicAppUrl": "null",
          "baseUrl": "null",
          "corpName": "null",
          "excludeDepartmentIds": [],
          "identityStatus": "string",
          "identityVerification": "null",
          "memberGroupDefaultNamespaces": [],
          "memberGroupDefaultRoleIds": [],
          "memberGroupDepartmentIds": [],
          "memberGroupSyncMode": "string",
          "pageSize": "number",
          "rootDepartmentId": "string",
          "workNotificationAgentIdConfigured": "boolean"
        },
        "corpId": "string",
        "createdAt": "string",
        "defaultDeprovisionPolicy": "string",
        "id": "string",
        "lastError": "null",
        "lastSuccessAt": "null",
        "lastSyncAt": "null",
        "name": "string",
        "orgId": "default",
        "provider": "dingtalk",
        "scheduleCron": "null",
        "scheduleTimezone": "null",
        "stats": {
          "accountCount": "number",
          "departmentCount": "number",
          "lastRunStatus": "null",
          "linkedCount": "number",
          "pendingLinkCount": "number"
        },
        "status": "active",
        "syncEnabled": false,
        "updatedAt": "string"
      }
    },
    "ok": true
  },
  "listed": {
    "data": {
      "items": [
        {
          "config": {
            "admissionDepartmentIds": [],
            "admissionMode": "string",
            "appKey": "string",
            "appName": "null",
            "appSecretConfigured": "boolean",
            "approvalCardLinkSecretConfigured": "boolean",
            "approvalCardPublicAppUrl": "null",
            "baseUrl": "null",
            "corpName": "null",
            "excludeDepartmentIds": [],
            "identityStatus": "string",
            "identityVerification": "null",
            "memberGroupDefaultNamespaces": [],
            "memberGroupDefaultRoleIds": [],
            "memberGroupDepartmentIds": [],
            "memberGroupSyncMode": "string",
            "pageSize": "number",
            "rootDepartmentId": "string",
            "workNotificationAgentIdConfigured": "boolean"
          },
          "corpId": "string",
          "createdAt": "string",
          "defaultDeprovisionPolicy": "string",
          "id": "string",
          "lastError": "null",
          "lastSuccessAt": "null",
          "lastSyncAt": "null",
          "name": "string",
          "orgId": "default",
          "provider": "dingtalk",
          "scheduleCron": "null",
          "scheduleTimezone": "null",
          "stats": {
            "accountCount": "number",
            "departmentCount": "number",
            "lastRunStatus": "null",
            "linkedCount": "number",
            "pendingLinkCount": "number"
          },
          "status": "active",
          "syncEnabled": false,
          "updatedAt": "string"
        }
      ]
    },
    "ok": true
  }
}
