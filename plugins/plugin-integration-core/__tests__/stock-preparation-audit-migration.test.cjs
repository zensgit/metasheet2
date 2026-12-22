'use strict'

// W5b (#3751/#3890) + P4 Option C — text assertions on the 066 base audit migration and the 067
// closed-vocabulary extension (style of the 062/065 migration
// tests; migration-sql.test.cjs is left untouched). Locks:
//   - the CHECK action vocabulary is SET-EQUAL to the store's STOCK_PREP_AUDIT_ACTIONS (a drift
//     between the two would make a valid store action violate the DB CHECK — op-then-500);
//   - required columns / tenant scoping / integration_ prefix / no forbidden value-bearing columns;
//   - forward migration never drops;
//   - the kept-hold index matches the writer's predicates and rolls back without losing audit rows.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { STOCK_PREP_AUDIT_ACTIONS, AUDIT_TABLE } = require(path.join(__dirname, '..', 'lib', 'stock-preparation-audit-store.cjs'))
const { REFRESH_DECISION_AUDIT } = require('../lib/stock-preparation-refresh-decisions.cjs')

const repoRoot = path.resolve(__dirname, '..', '..', '..')
const migrationPath = path.join(repoRoot, 'packages', 'core-backend', 'migrations', '066_create_integration_stock_prep_audit.sql')
const rawSql = fs.readFileSync(migrationPath, 'utf8')
// THE VOCABULARY MIGRATION IS THE *LATEST* ONE, DISCOVERED — not a name typed here.
//
// The set-equality assertion below is only load-bearing if it reads the constraint the database
// actually ends up with. Pinning the filename to `067` made that true for exactly as long as 067
// was last: adding `source_binding_set` to the store plus an `080` that widens the CHECK would have
// left this file asserting 067's nine-action list against a ten-action constant and reading RED for
// the wrong reason — or, had someone "fixed" it by editing the constant back, left a store action
// the DB rejects. So the effective vocabulary is resolved the way Postgres resolves it: the
// highest-numbered migration that replaces this constraint wins.
const MIGRATIONS_DIR = path.join(repoRoot, 'packages', 'core-backend', 'migrations')
const VOCABULARY_CONSTRAINT_RE = /ADD CONSTRAINT integration_stock_prep_audit_action_check CHECK \(action IN \(/
const priorVocabularyMigration = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .filter((name) => VOCABULARY_CONSTRAINT_RE.test(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8')))
  .sort()
  .pop()
assert.ok(priorVocabularyMigration, 'at least one migration must install the closed action CHECK vocabulary')
const vocabularyMigrationPath = path.join(MIGRATIONS_DIR, priorVocabularyMigration)
const rawVocabularySql = fs.readFileSync(vocabularyMigrationPath, 'utf8')
// Strip full-line SQL comments BEFORE matching so an assertion can never be satisfied by
// commented-out DDL.
const sql = rawSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')
const vocabularySql = rawVocabularySql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')

assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i, 'forward migration must not drop tables')
assert.doesNotMatch(vocabularySql, /\bDROP\s+TABLE\b/i, 'vocabulary migration must not drop tables')
assert.ok(AUDIT_TABLE.startsWith('integration_'), 'audit table keeps the integration_ prefix')

const blockMatch = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} \\(([\\s\\S]*?)\\n\\);`, 'm'))
assert.ok(blockMatch, `expected CREATE TABLE IF NOT EXISTS block for ${AUDIT_TABLE}`)
const block = blockMatch[1]

for (const column of ['id', 'tenant_id', 'workspace_id', 'project_id', 'action', 'subject_id', 'mode', 'actor', 'detail', 'created_at']) {
  assert.ok(new RegExp(`(^|\\n)\\s*${column}\\s`).test(block), `audit table must declare ${column}`)
}
assert.match(block, /tenant_id\s+TEXT NOT NULL/, 'tenant_id is required')
assert.match(block, /action\s+TEXT NOT NULL CHECK/, 'the hold decision uses the closed action vocabulary')
assert.match(block, /subject_id\s+TEXT,/, 'a hold id is stored in the text subject column')
assert.match(block, /mode\s+TEXT,/, 'the kept subtype is stored in the text mode column')
assert.match(block, /detail\s+JSONB NOT NULL DEFAULT '\{\}'::jsonb/, 'detail is values-free JSONB with an empty default')

// The effective CHECK vocabulary after the LATEST vocabulary migration is SET-EQUAL to the store
// constant.
assert.match(
  vocabularySql,
  /DROP CONSTRAINT IF EXISTS integration_stock_prep_audit_action_check/,
  `${priorVocabularyMigration} replaces the preceding action check`,
)
const checkMatch = vocabularySql.match(/ADD CONSTRAINT integration_stock_prep_audit_action_check CHECK \(action IN \(([\s\S]*?)\)\)/)
assert.ok(checkMatch, `${priorVocabularyMigration} installs the expanded closed CHECK vocabulary`)
const checkActions = [...checkMatch[1].matchAll(/'([a-z_]+)'/g)].map((entry) => entry[1]).sort()
// The live migration stream continues with Kysely after the SQL stream. Compile its actual
// up and down statements. A migration that keeps the action names only in a comment fails.
async function main() {
  const liveDir = path.join(repoRoot, 'packages/core-backend/src/db/migrations')
  const file = fs.readdirSync(liveDir).sort().filter(name => name.endsWith('.ts')
    && VOCABULARY_CONSTRAINT_RE.test(fs.readFileSync(path.join(liveDir, name), 'utf8'))).pop()
  assert.ok(file, 'live Kysely audit migration must be present')
  const migration = require('tsx/cjs/api').require(path.join(liveDir, file), __filename)
  const { Kysely, PostgresDialect } = require('node:module').createRequire(path.join(repoRoot, 'packages/core-backend/package.json'))('kysely')
  const statements = []
  let hasEvidence = false
  const client = {
    query: async sql => {
      statements.push(sql)
      return { rows: /^SELECT EXISTS/i.test(sql) ? [{ present: hasEvidence }] : [] }
    },
    release() {},
  }
  const db = new Kysely({ dialect: new PostgresDialect({ pool: { connect: async () => client, end() {} } }) })
  async function vocabulary(run) {
    statements.length = 0
    await run(db)
    const ddl = statements.find(text => VOCABULARY_CONSTRAINT_RE.test(text))
    assert.ok(ddl, 'executed migration installs the closed audit CHECK')
    return [...ddl.matchAll(/'([a-z_]+)'/g)].map(match => match[1]).sort()
  }
  assert.deepEqual(await vocabulary(migration.up), [...STOCK_PREP_AUDIT_ACTIONS].sort())
  assert.ok(!statements.some(text => /DROP TABLE/i.test(text)))
  assert.deepEqual(await vocabulary(migration.down), checkActions)
  hasEvidence = true
  statements.length = 0
  await assert.rejects(migration.down(db), /STOCK_PREPARATION_PROJECT_DELETE_AUDIT_PRESENT/)
  assert.equal(statements.length, 1, 'an existing immutable audit prevents every downgrade write')

  const indexMigration = require('tsx/cjs/api').require(path.join(liveDir, 'zzzz20261218130000_stock_prep_kept_hold_audit_index.ts'), __filename)
  const index = 'idx_stock_prep_audit_kept_hold'
  const { decisionAction, modes } = REFRESH_DECISION_AUDIT
  assert.ok(STOCK_PREP_AUDIT_ACTIONS.includes(decisionAction))
  statements.length = 0
  await indexMigration.up(db)
  const up = statements.map(text => text.trim().replace(/\s+/g, ' '))
  assert.deepEqual(up, [
    `CREATE INDEX IF NOT EXISTS ${index} ON public.${AUDIT_TABLE} (tenant_id, subject_id)`
      + ` WHERE action = '${decisionAction}' AND mode = '${modes.kept}'`,
  ], 'one non-unique partial index, matching only keepHold audit rows')
  statements.length = 0
  await indexMigration.down(db)
  assert.deepEqual(statements, [`DROP INDEX IF EXISTS public.${index}`], 'downgrade drops only the lookup index')
  await db.destroy()

  // On Node builds with SQLite, replay the compiled DDL on 066 as well. Adapt only
  // PostgreSQL defaults and the public qualifier for this in-memory schema.
  const sqlite = process.getBuiltinModule?.('node:sqlite')
  if (!sqlite) return
  const memory = new sqlite.DatabaseSync(':memory:')
  try {
    memory.exec(sql.replace("'{}'::jsonb", "'{}'").replace('DEFAULT NOW()', 'DEFAULT CURRENT_TIMESTAMP'))
    const schema = () => memory.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY name").all().map(row => row.name)
    const before = schema()
    const insert = memory.prepare(`INSERT INTO ${AUDIT_TABLE} (id, tenant_id, action, mode, subject_id) VALUES (?, ?, ?, ?, ?)`)
    insert.run('audit_1', 'tenant_1', decisionAction, modes.kept, 'hold_1')
    memory.exec(up[0].replace('public.', ''))
    assert.deepEqual(schema(), [...before, index].sort())
    insert.run('audit_2', 'tenant_1', decisionAction, modes.kept, 'hold_1')
    memory.exec(statements[0].replace('public.', ''))
    assert.deepEqual(schema(), before, 'the existing indexes survive rollback')
    const rows = memory.prepare(`SELECT id FROM ${AUDIT_TABLE} ORDER BY id`).all()
    assert.deepEqual(rows.map(row => row.id), ['audit_1', 'audit_2'], 'both keeps survive rollback')
  } finally {
    memory.close()
  }
}

// No value-bearing business columns may ever exist on the audit table.
for (const forbidden of ['drawing', 'quantity', 'qty', 'unit_symbol', 'message', 'credential', 'token', 'password', 'host', 'base_url']) {
  assert.ok(!block.includes(forbidden), `audit table must not declare a ${forbidden} column`)
}

// Tenant-scoped indexes exist.
assert.match(sql, new RegExp(`CREATE INDEX IF NOT EXISTS \\S+\\s+ON ${AUDIT_TABLE} \\(tenant_id, created_at DESC\\)`), 'tenant+time index exists')
assert.match(sql, new RegExp(`CREATE INDEX IF NOT EXISTS \\S+\\s+ON ${AUDIT_TABLE} \\(tenant_id, action, created_at DESC\\)`), 'tenant+action index exists')

require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-audit-migration.test.cjs', main)
