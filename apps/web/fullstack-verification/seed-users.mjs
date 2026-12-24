// Only the disposable browser fixture creates users. Roles and admission use the running API.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fixtureAccounts, fixtureUrl, seedConfig } from './seed-config.mjs'

const require = createRequire(new URL('../../../packages/core-backend/package.json', import.meta.url))
let step = 'checking the local test configuration'

async function createUsers() {
  const { db, password } = seedConfig()
  step = 'creating synthetic accounts'
  const { Client } = require('pg')
  const bcrypt = require('bcryptjs')
  const orgId = `tf_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const accounts = fixtureAccounts(orgId)
  const hash = await bcrypt.hash(password, 10)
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

  step = 'writing the test fixture'
  await mkdir(new URL('.', fixtureUrl), { recursive: true })
  await writeFile(fixtureUrl, JSON.stringify({ orgId, accounts }), { mode: 0o600 })
}

createUsers().catch(() => {
  // A driver error can contain connection details or the full row that failed to insert.
  console.error(`Tasks full-stack seed failed while ${step}.`)
  process.exitCode = 1
})
