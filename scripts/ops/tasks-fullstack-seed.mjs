import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))
const output = new URL('../../apps/web/verification-output/_tasks-fullstack/', import.meta.url)
const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])
const enabled = ['member_a', 'member_b', 'signin_chromium', 'signin_firefox', 'signin_webkit']

let step = 'checking the local test configuration'

async function seed() {
  const { DATABASE_URL, TASKS_TEST_API_URL, TASKS_TEST_PASSWORD } = process.env
  if (!DATABASE_URL || !TASKS_TEST_API_URL || !TASKS_TEST_PASSWORD?.trim()) {
    throw new Error('Missing configuration')
  }
  const db = new URL(DATABASE_URL)
  const api = new URL(TASKS_TEST_API_URL)
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !localHosts.has(db.hostname)
    || db.pathname !== '/tasks_fullstack_test' || db.search || db.hash) {
    throw new Error('Expected a disposable local database')
  }
  if (api.protocol !== 'http:' || !localHosts.has(api.hostname) || api.username || api.password
    || api.pathname !== '/' || api.search || api.hash) {
    throw new Error('Expected a local API origin')
  }

  step = 'creating synthetic accounts'
  const { Client } = require('pg')
  const bcrypt = require('bcryptjs')
  const prefix = `tf_${randomUUID().replaceAll('-', '').slice(0, 12)}_`
  const orgId = `${prefix}org`
  const roleId = `${prefix}tasks_member`
  const accounts = Object.fromEntries([...enabled, 'role_only', 'no_role', 'admin'].map((name) => {
    const id = prefix + name
    return [name, { id, email: `${id}@tasks-fullstack.test` }]
  }))
  const hash = await bcrypt.hash(TASKS_TEST_PASSWORD, 10)
  const client = new Client({ connectionString: db.href, connectionTimeoutMillis: 10_000 })
  await client.connect()
  try {
    for (const [name, { id, email }] of Object.entries(accounts)) {
      await client.query(
        `INSERT INTO users (id, email, name, password_hash, role, permissions,
          is_active, activation_status, local_password_set, must_change_password)
         VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, TRUE, 'activated', TRUE, FALSE)`,
        [id, email, id, hash, name === 'admin' ? 'admin' : 'user'],
      )
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [id, orgId])
    }
  } finally {
    await client.end()
  }

  async function send(method, path, body, token) {
    const response = await fetch(api.origin + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      step += ` (HTTP ${response.status})`
      throw new Error('Request failed')
    }
    return (await response.json()).data
  }

  step = 'signing in the synthetic administrator'
  const login = await send('POST', '/api/auth/login', { email: accounts.admin.email, password: TASKS_TEST_PASSWORD })
  if (!login?.token || login.user?.id !== accounts.admin.id || login.passwordChangeRequired) throw new Error('Invalid sign-in')

  step = 'creating the task member role'
  const role = await send('POST', '/api/roles', {
    id: roleId, name: roleId, permissions: ['tasks:read', 'tasks:write'],
  }, login.token)
  if (role?.id !== roleId) throw new Error('Role not created')

  step = 'assigning the task member role'
  for (const name of [...enabled, 'role_only']) {
    const assigned = await send('POST', `/api/admin/users/${accounts[name].id}/roles/assign`, { roleId }, login.token)
    if (assigned?.roleHeld !== true) throw new Error('Role not assigned')
  }

  step = 'enabling task access'
  for (const name of enabled) {
    const result = await send('PATCH', `/api/admin/users/${accounts[name].id}/namespaces/tasks/admission`, { enabled: true }, login.token)
    const admission = result?.namespaceAdmissions?.find((item) => item.namespace === 'tasks')
    if (!admission?.hasRole || !admission.enabled || !admission.effective) throw new Error('Task access not enabled')
  }

  step = 'writing the test fixture'
  await mkdir(output, { recursive: true })
  await writeFile(new URL('fixture.json', output), JSON.stringify({ orgId, accounts }), { mode: 0o600 })
}

seed().catch(() => {
  // A driver error can contain connection details or the full row that failed to insert.
  console.error(`Tasks full-stack seed failed while ${step}.`)
  process.exitCode = 1
})
