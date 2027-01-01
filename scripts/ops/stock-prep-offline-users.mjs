#!/usr/bin/env node
// Only for the isolated synthetic B3/B4 rehearsal. Never print identities or credentials.
import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const backend = createRequire('/app/packages/core-backend/package.json')
const roles = { admin: 'admin', manager: 'stock-prep_admin', puller: 'stock-prep_puller', reader: 'stock-prep_developer' }
const grants = { manager: ['admin'], puller: ['operate', 'pull', 'read'], reader: ['read'] }
class Gate extends Error {}
function check(ok, code) {
  if (!ok) throw new Gate(code)
}

export function settings(env = process.env) {
  const { OFFLINE_CASE: variant, OFFLINE_API: api, DATABASE_URL: db } = env
  check(['alpha', 'beta'].includes(variant) && env.OFFLINE_DIR === '/instance'
    && env.OFFLINE_TENANT === 'default' && api === 'http://127.0.0.1:8900/api'
    && /^postgresql:\/\/metasheet:[a-f0-9]{64}@postgres:5432\/metasheet\?sslmode=disable$/.test(db), 'INSTANCE')
  const projects = ['SYN-PROJ-0001', 'SYN-PROJ-0002']
  if (variant === 'beta') projects.reverse()
  return { variant, file: '/instance/accounts.json', api, db, project: projects[0], other: projects[1] }
}

function email(variant, role) {
  return `offline-${variant}-${role}@example.invalid`
}

export function saveAccounts({ file, variant }) {
  const users = {}
  for (const role of Object.keys(roles)) {
    users[role] = { id: randomUUID(), email: email(variant, role), password: randomBytes(32).toString('hex') }
  }
  writeFileSync(file, JSON.stringify({ variant, users }), { mode: 0o600, flag: 'wx' })
  return users
}

export function readAccounts({ file, variant }) {
  const stat = lstatSync(file)
  check(stat.isFile() && (stat.mode & 0o777) === 0o600, 'PRIVATE_FILE')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  check(data.variant === variant, 'WRONG_CASE')
  for (const role of Object.keys(roles)) {
    const user = data.users[role]
    check(user?.email === email(variant, role) && /^[a-f0-9-]{36}$/.test(user.id)
      && /^[a-f0-9]{64}$/.test(user.password), 'ACCOUNT_FILE')
  }
  return data.users
}

export function getAccountId(role) {
  check(Object.hasOwn(roles, role), 'ROLE')
  return readAccounts(settings())[role].id
}

export async function seedAccounts(config, query) {
  await query('BEGIN')
  try {
    await query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE NOWAIT')
    const { rows: [state] } = await query(`
      SELECT current_database() = 'metasheet' AND current_user = 'metasheet'
        AND NOT EXISTS (
          SELECT 1 FROM users UNION ALL SELECT 1 FROM user_roles
          UNION ALL SELECT 1 FROM user_orgs UNION ALL SELECT 1 FROM user_namespace_admissions
          UNION ALL SELECT 1 FROM meta_sheets UNION ALL SELECT 1 FROM integration_stock_prep_project_target
        ) AS fresh`)
    check(state?.fresh === true, 'EMPTY_DATABASE')
    // Leave a private file on any interrupted attempt. The installer must never overwrite it.
    const users = saveAccounts(config)
    const bcrypt = backend('bcryptjs')
    for (const [role, account] of Object.entries(users)) {
      const admin = role === 'admin'
      await query(`INSERT INTO users
        (id,email,name,password_hash,role,permissions,is_admin,is_active,activation_status,local_password_set,must_change_password)
        VALUES ($1,$2,$3,$4,$5,'[]'::jsonb,$6,true,'activated',true,false)`,
      [account.id, account.email, `Synthetic ${config.variant} ${role}`, await bcrypt.hash(account.password, 12),
        admin ? 'admin' : 'member', admin])
      await query("INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,'default',true)", [account.id])
      await query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [account.id, roles[role]])
      // Platform mode would otherwise attach attendance_employee during the first login.
      if (!admin) await query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
        VALUES ($1,'stock-prep',true,'platform_admin'),($1,'attendance',false,'platform_admin')`, [account.id])
    }
    await query('COMMIT')
  } catch (error) {
    await query('ROLLBACK')
    throw error
  }
}

async function request(config, path, token, body) {
  const response = await fetch(config.api + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', 'x-tenant-id': 'default',
      ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

export async function login(role) {
  check(Object.hasOwn(roles, role), 'ROLE')
  const config = settings()
  const { id, email, password } = readAccounts(config)[role]
  const { status, body } = await request(config, '/auth/login', null, { email, password })
  const token = body?.data?.token
  check(status === 200 && body?.success === true && body.data?.user?.id === id
    && body.data.user.tenantId === 'default' && body.data.passwordChangeRequired === false
    && typeof token === 'string' && token.length > 0, `LOGIN_${role}_${status}`)
  return token
}

export async function verifyRoles(config, probe) {
  let sheet
  for (const role of Object.keys(roles)) {
    const route = async (path, allow, method = 'GET') => {
      const { status, body } = await probe(role, path, method)
      check(allow ? status === 200 && body?.ok === true && body.data
        : status === 403 && body?.ok === false && body.error?.code === 'FORBIDDEN',
      `ACCESS_${role}_${method}_${path.split('/').at(-1)}_${status}`)
      return body.data
    }
    await route('preflight', true)
    await route('customer-packs', role === 'admin')
    const target = `projects/${config.project}/target`
    const row = await route(target, role !== 'reader')
    if (role === 'reader') await route(target, false, 'POST')
    else {
      check(row.status === 'active' && row.sheetId && row.may?.archive === true, 'PROJECT_ACCESS')
      sheet ??= row.sheetId
      check(sheet === row.sheetId, 'PROJECT_IDENTITY')
      const other = await route(`projects/${config.other}/target`, true)
      check(other.status === 'absent' && other.sheetId === null, 'PROJECT_ISOLATION')
    }
    await route(target + '/pilot', role === 'admin' || role === 'manager')
  }
}

async function verify(config, query) {
  const users = readAccounts(config)
  const { rows } = await query(`SELECT u.id,u.email,u.is_admin,r.role_id,o.org_id,
    EXISTS (SELECT 1 FROM user_namespace_admissions a WHERE a.user_id=u.id
      AND a.namespace='stock-prep' AND a.enabled) AS admitted
    FROM users u LEFT JOIN user_roles r ON r.user_id=u.id
    LEFT JOIN user_orgs o ON o.user_id=u.id AND o.is_active`)
  check(rows.length === 4, 'USER_COUNT')
  const tokens = {}
  for (const [role, account] of Object.entries(users)) {
    const row = rows.find(r => r.id === account.id)
    const admin = role === 'admin'
    check(row?.org_id === 'default' && row.email === account.email && row.is_admin === admin
      && row.role_id === roles[role] && (admin || row.admitted), 'ACCOUNT_GRANT')
    tokens[role] = await login(role)
    const { status, body } = await request(config, '/auth/me', tokens[role])
    const current = body?.data?.user
    check(status === 200 && body?.success && current?.id === account.id
      && (current.role === 'admin') === admin, 'IDENTITY')
    if (!admin) check(Array.isArray(current.permissions) &&
      current.permissions.slice().sort().join(',') === grants[role].map(p => 'stock-prep:' + p).join(','), 'PERMISSIONS')
  }
  await verifyRoles(config, (role, path, method) => request(config,
    '/integration/stock-preparation/' + path, tokens[role], method === 'POST' ? {} : undefined))
}

async function main(command) {
  check(['seed', 'verify', 'recheck'].includes(command), 'COMMAND')
  const config = settings()
  const { Client } = backend('pg')
  const db = new Client({ connectionString: config.db, connectionTimeoutMillis: 10000 })
  await db.connect()
  try {
    await (command === 'seed' ? seedAccounts : verify)(config, db.query.bind(db))
    console.log(`offline-users ${command} PASS users=4`)
  } finally {
    await db.end()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch(error => {
    console.error('offline-users FAIL', error instanceof Gate ? error.message : 'UNEXPECTED')
    process.exitCode = 1
  })
}
