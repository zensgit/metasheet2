'use strict'
// Runs inside an on-prem installation (cwd = installation root) with the environment of the
// running PM2 backend, and connects through the backend's own compiled code: SecretManager
// (env or file provider) -> connection-config -> PoolManager -> db. The target is therefore the
// database the backend itself uses, not a re-reading of an env file.
//
//   list                          print the target fingerprint and the pending migration names
//   apply <target> <name,name,..> migrate only when the target is still <target>, and only the
//                                 approved names, checked inside Kysely's migration lock
//
// Only migration names and a fingerprint leave this process: never a connection value. The single
// result line on stdout starts with RESULT_PREFIX; anything else the backend logs is ignored.
const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')

const RESULT_PREFIX = '@@metasheet-r88-migrations@@'
const root = process.cwd()
const dbDir = path.join(root, 'packages', 'core-backend', 'dist', 'src', 'db')

let committed = null

function emit(result) {
  process.stdout.write('\n' + RESULT_PREFIX + JSON.stringify(result) + '\n')
}

async function main() {
  const [mode, expectedTarget, approvedList] = process.argv.slice(2)
  if (!['list', 'apply'].includes(mode)) throw new Error('usage: list | apply <target> <names>')
  const { db } = require(path.join(dbDir, 'db.js'))
  const { poolManager } = require(path.join(dbDir, '..', 'integration', 'db', 'connection-pool.js'))
  const { createCoreBackendMigrationProvider } = require(path.join(dbDir, 'migration-provider.js'))
  const { Migrator } = require(require.resolve('kysely', { paths: [dbDir] }))
  const pool = poolManager.get().getInternalPool()
  try {
    const connectionString = pool.options && pool.options.connectionString
    if (typeof connectionString !== 'string' || !connectionString) {
      emit({ ok: false, phase: 'target', reason: 'The backend resolves no DATABASE_URL; the target database cannot be confirmed' })
      return
    }
    // Same provider options as dist/src/db/migrate.js, so the same migration set.
    const base = createCoreBackendMigrationProvider({ fsImpl: fs.promises, pathImpl: path, runtimeDir: dbDir })

    async function target() {
      const { rows: [server] } = await pool.query(
        'SELECT current_database() AS d, inet_server_addr()::text AS a, inet_server_port() AS p')
      return createHash('sha256').update(JSON.stringify([connectionString, server.d, server.a, server.p])).digest('hex').slice(0, 16)
    }
    async function state() {
      const all = await base.getMigrations()
      const { rows } = await pool.query('SELECT name FROM kysely_migration')
      const executed = new Set(rows.map(row => row.name))
      return { all, executed, pending: Object.keys(all).filter(name => !executed.has(name)).sort() }
    }

    const fingerprint = await target()
    if (mode === 'list') {
      emit({ ok: true, target: fingerprint, pending: (await state()).pending })
      return
    }

    const approved = [...new Set(String(approvedList || '').split(',').map(name => name.trim()).filter(Boolean))].sort()
    if (fingerprint !== expectedTarget) {
      emit({ ok: false, phase: 'target', reason: 'The backend now resolves a different database than the approved listing; stopped', target: fingerprint })
      return
    }
    let checkedInLock = false
    // Kysely asks the provider for migrations after it holds pg_advisory_xact_lock in the migration
    // transaction (Migrator#runMigrations -> #getState). Checking here is checking inside the lock,
    // and returning only executed + approved names means nothing else can run.
    const provider = {
      async getMigrations() {
        const now = await state()
        if (await target() !== fingerprint) throw new Error('TARGET_CHANGED')
        if (now.pending.length !== approved.length || now.pending.some((name, i) => name !== approved[i])) {
          const error = new Error('PENDING_MISMATCH')
          error.pending = now.pending
          throw error
        }
        checkedInLock = true
        return Object.fromEntries(Object.entries(now.all).filter(([name]) => now.executed.has(name) || approved.includes(name)))
      },
    }
    const migrator = new Migrator({ db, allowUnorderedMigrations: true, provider })
    const { error, results = [] } = await migrator.migrateToLatest()
    if (error) {
      // One transaction: on any error nothing of this run is committed.
      const reason = error.message === 'PENDING_MISMATCH'
        ? 'Pending migrations inside the migration lock differ from the approved list; stopped. Pending: ' + (error.pending.join(', ') || '(none)')
        : error.message === 'TARGET_CHANGED' ? 'The target database changed inside the migration lock; stopped' : 'A migration failed and the whole run was rolled back'
      emit({ ok: false, phase: 'migrate', committed: false, reason, failed: results.filter(r => r.status === 'Error').map(r => r.migrationName) })
      if (error.message !== 'PENDING_MISMATCH' && error.message !== 'TARGET_CHANGED') console.error(error)
      return
    }
    const migrated = results.filter(r => r.status === 'Success').map(r => r.migrationName).sort()
    committed = migrated
    const after = await state()
    emit({
      ok: checkedInLock && migrated.length === approved.length && migrated.every((name, i) => name === approved[i]) && after.pending.length === 0,
      phase: 'committed', committed: true, target: fingerprint, migrated, pendingAfter: after.pending,
    })
  } finally {
    await db.destroy().catch(() => {})
  }
}

// Exit explicitly once the result line is flushed: backend modules may leave handles (timers,
// pools) open that would otherwise keep this process alive after its work is done.
main().then(() => process.exitCode ?? 0, error => {
  emit(committed
    ? { ok: false, phase: 'committed', committed: true, migrated: committed, reason: 'Migrations were committed but the follow-up check failed' }
    : { ok: false, phase: 'runner', committed: false, reason: 'The migration runner failed before committing anything' })
  console.error(error)
  return 1
}).then(code => process.stdout.write('', () => process.exit(code)))
