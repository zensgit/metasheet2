// Seed a newly migrated disposable loopback DB and a real running test backend.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const [appRoot, fixtureRoot, origin, learnerCount = '1'] = process.argv.slice(2)
assert.ok(['1', '5'].includes(learnerCount))
const url = new URL(origin)
assert.equal(url.protocol, 'http:')
assert.equal(url.hostname, '127.0.0.1')
assert.equal(url.origin + '/', url.href)
const connection = new URL(process.env.DATABASE_URL)
assert.equal(connection.hostname, '127.0.0.1')
const backend = createRequire(join(resolve(appRoot), 'packages/core-backend/package.json'))
const { Client } = backend('pg')
const db = new Client({ connectionString: connection.href })
const run = randomUUID()
const teacher = account('teacher'), learner = account('learner')
const learners = [learner, ...Array.from({ length: Number(learnerCount) - 1 }, (_, i) => account('learner' + (i + 2)))]
function account(role) {
  return {
    email: role + '-' + run + '@example.invalid',
    password: randomBytes(24).toString('hex') + 'Aa1!',
    name: 'Offline ' + role,
  }
}
async function call(path, method, body, token) {
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  assert.ok(response.ok, method + ' ' + path + ' failed (' + response.status + ')')
  return response.json()
}

await db.connect()
try {
  for (const user of [teacher, ...learners]) {
    const registration = await call('/api/auth/register', 'POST', user)
    user.id = registration.data.user.id
  }
  const org = 'silo-ci-' + run
  const integration = randomUUID(), department = randomUUID()
  await db.query('BEGIN')
  try {
    for (const [user, role] of [[teacher, 'plugin_elearning_admin'], ...learners.map(user => [user, 'plugin_elearning_viewer'])]) {
      await db.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [user.id, org])
      await db.query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [user.id, role])
      await db.query("INSERT INTO user_namespace_admissions(user_id,namespace,enabled) VALUES ($1,'elearning',true) ON CONFLICT(user_id,namespace) DO UPDATE SET enabled=true", [user.id])
    }
    await db.query("INSERT INTO directory_integrations(id,org_id,provider,name,status,corp_id) VALUES ($1,$2,'dingtalk','Fixture directory','active',$3)", [integration, org, run])
    await db.query("INSERT INTO directory_departments(id,integration_id,provider,external_department_id,name,is_active) VALUES ($1,$2,'dingtalk',$3,'Fixture department',true)", [department, integration, run])
    for (const user of learners) {
      const directoryAccount = randomUUID()
      await db.query("INSERT INTO directory_accounts(id,integration_id,provider,external_user_id,external_key,name,is_active) VALUES ($1,$2,'dingtalk',$3,$3,$4,true)", [directoryAccount, integration, user.id, user.name])
      await db.query('INSERT INTO directory_account_departments(directory_account_id,directory_department_id,is_primary) VALUES ($1,$2,true)', [directoryAccount, department])
      await db.query("INSERT INTO directory_account_links(id,directory_account_id,local_user_id,link_status) VALUES ($1,$2,$3,'linked')", [randomUUID(), directoryAccount, user.id])
    }
    await db.query("INSERT INTO elearning_admin_scopes(org_id,user_id,directory_integration_id,directory_provider,directory_department_id,include_children,granted_by) VALUES ($1,$2,$3,'dingtalk',$4,true,$2)", [org, teacher.id, integration, department])
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
  const login = await call('/api/auth/login', 'POST', { identifier: teacher.email, password: teacher.password })
  const token = login.data.token
  await call('/api/elearning-app/installation', 'POST', {}, token)
  await call('/api/elearning-app/installation', 'PUT', { enabled: true, notificationsEnabled: false }, token)
  const state = await call('/api/elearning-app/installation', 'GET', undefined, token)
  assert.equal(state.status, 'active')
  await mkdir(fixtureRoot, { recursive: true, mode: 0o700 })
  await writeFile(join(fixtureRoot, 'accounts.json'), JSON.stringify({ teacher, learner, learners }), { mode: 0o600, flag: 'wx' })
  console.log('Created synthetic accounts and enabled learning organization.')
} finally {
  await db.end()
}
