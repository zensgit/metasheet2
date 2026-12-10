'use strict'
// Runs inside an on-prem installation (cwd = installation root) with the environment of the
// running PM2 backend, and connects through the backend's own compiled code: SecretManager
// (env or file provider) -> connection-config -> PoolManager -> db.
//
//   list                                          target fingerprint + pending migration names
//   apply <target> <name,name,...> [secret-hash]  run exactly the approved names
//
// Which database does the running backend use? Its pool is built once at start from what its
// SecretManager returns for DATABASE_URL. With the env provider that is the process environment,
// which PM2 recorded when it spawned the process and which the backend never changes; the caller
// passes exactly that environment and runs this in the backend's working directory, so this
// resolves the same connection string. With SECRET_PROVIDER=file the value came from the file as it
// was at start, which nothing can prove later (timestamps can be restored). For that configuration
// the caller restarts the backend under its lock and passes the SHA-256 of the file bytes it saw
// before and after that restart; apply runs only while the file still has exactly those bytes,
// checked before the backend modules load and again after the pool is built. Matching live
// sockets against pg_stat_activity was rejected: port forwarding or a proxy rewrites the client port.
//
// apply runs on ONE database session (works with DB_POOL_MAX=1): BEGIN, Kysely's own
// pg_advisory_xact_lock, the ledger read, the pending == approved check, every approved migration
// and its ledger row, COMMIT.
//
// Only migration names and a fingerprint leave this process: never a connection value.
// The single result line on stdout starts with RESULT_PREFIX; anything else logged is ignored.
const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')

const RESULT_PREFIX = '@@metasheet-r88-migrations@@'
const KYSELY_LOCK_ID = '3853314791062309107' // kysely dist/cjs/dialect/postgres/postgres-adapter.js
const root = process.cwd()
const dbDir = path.join(root, 'packages', 'core-backend', 'dist', 'src', 'db')
// 'before' -> 'committing' (body done, COMMIT sent) -> 'committed' (COMMIT returned)
let stage = 'before'
const migrated = []

function emit(result) {
  process.stdout.write('\n' + RESULT_PREFIX + JSON.stringify(result) + '\n')
}

// Mirrors SecretManager#createProvider: only SECRET_PROVIDER=file with a path reads a file.
function fileProviderInUse() {
  return process.env.SECRET_PROVIDER === 'file' && !!process.env.SECRET_FILE_PATH
}
function secretFileHash() {
  try {
    return createHash('sha256').update(fs.readFileSync(path.resolve(process.env.SECRET_FILE_PATH))).digest('hex')
  } catch {
    return null
  }
}
const SECRET_CHANGED = 'The secret file is not the one the backend was restarted with; stopped'

async function main() {
  const [mode, expectedTarget, approvedList, expectedSecret] = process.argv.slice(2)
  if (!['list', 'apply'].includes(mode)) throw new Error('usage: list | apply <target> <names> [secret-hash]')
  const fileSecret = fileProviderInUse()
  const secretSource = fileSecret ? 'file' : 'env'
  if (mode === 'apply' && fileSecret && (!/^[0-9a-f]{64}$/.test(expectedSecret || '') || secretFileHash() !== expectedSecret)) {
    emit({ ok: false, phase: 'target', committed: false, reason: SECRET_CHANGED })
    return
  }
  const { db } = require(path.join(dbDir, 'db.js'))
  const { poolManager } = require(path.join(dbDir, '..', 'integration', 'db', 'connection-pool.js'))
  const { createCoreBackendMigrationProvider } = require(path.join(dbDir, 'migration-provider.js'))
  const { sql } = require(require.resolve('kysely', { paths: [dbDir] }))
  const pool = poolManager.get().getInternalPool()
  // The file was read while the modules above loaded: it must still hold the same bytes.
  if (mode === 'apply' && fileSecret && secretFileHash() !== expectedSecret) {
    emit({ ok: false, phase: 'target', committed: false, reason: SECRET_CHANGED })
    await db.destroy().catch(() => {})
    return
  }
  const connectionString = pool.options && pool.options.connectionString
  if (typeof connectionString !== 'string' || !connectionString) {
    emit({ ok: false, phase: 'target', committed: false, reason: 'The backend configuration resolves no DATABASE_URL; the target database cannot be confirmed' })
    return
  }
  // Same provider options as dist/src/db/migrate.js, so the same migration set.
  const provider = createCoreBackendMigrationProvider({ fsImpl: fs.promises, pathImpl: path, runtimeDir: dbDir })
  try {
    await db.connection().execute(async session => {
      const rows = async query => (await query.execute(session)).rows
      const [server] = await rows(sql`SELECT current_database() AS d, host(inet_server_addr()) AS a, inet_server_port() AS p`)
      const target = createHash('sha256').update(JSON.stringify([connectionString, server.d, server.a, server.p])).digest('hex').slice(0, 16)

      const all = await provider.getMigrations()
      const ledger = async executor => new Set((await sql`SELECT name FROM kysely_migration`.execute(executor)).rows.map(r => r.name))
      const pendingOf = executed => Object.keys(all).filter(name => !executed.has(name)).sort()
      if (mode === 'list') {
        emit({ ok: true, target, secretSource, pending: pendingOf(await ledger(session)) })
        return
      }

      const approved = [...new Set(String(approvedList || '').split(',').map(name => name.trim()).filter(Boolean))].sort()
      if (target !== expectedTarget) {
        emit({ ok: false, phase: 'target', committed: false, target, reason: 'The backend now resolves a different database than the approved listing; stopped' })
        return
      }
      let refusal = null
      try {
        await session.transaction().execute(async trx => {
          await sql`SELECT pg_advisory_xact_lock(${sql.lit(BigInt(KYSELY_LOCK_ID))})`.execute(trx)
          const executed = await ledger(trx)
          const missing = [...executed].filter(name => !all[name])
          if (missing.length) {
            refusal = 'Executed migrations are missing from this backend; stopped: ' + missing.join(', ')
            throw new Error('REFUSED')
          }
          const pending = pendingOf(executed)
          if (pending.length !== approved.length || pending.some((name, i) => name !== approved[i])) {
            refusal = 'Pending migrations inside the migration lock differ from the approved list; stopped. Pending: ' + (pending.join(', ') || '(none)')
            throw new Error('REFUSED')
          }
          // Same order and ledger row shape as Kysely's Migrator#migrateUp.
          for (const name of approved) {
            await all[name].up(trx)
            await sql`INSERT INTO kysely_migration (name, timestamp) VALUES (${name}, ${new Date().toISOString()})`.execute(trx)
            migrated.push(name)
          }
          stage = 'committing'
        })
        stage = 'committed'
      } catch (error) {
        if (stage === 'committing') throw error // COMMIT itself failed: the outcome is unknown
        emit({ ok: false, phase: 'migrate', committed: false,
          reason: refusal || 'A migration failed and the whole run was rolled back', failed: refusal ? [] : [approved[migrated.length]].filter(Boolean) })
        if (!refusal) console.error(error)
        return
      }
      const after = pendingOf(await ledger(session))
      emit({ ok: after.length === 0, phase: 'committed', committed: true, target, migrated, pendingAfter: after })
    })
  } finally {
    await db.destroy().catch(() => {})
  }
}

// Exit explicitly once the result line is flushed: backend modules may leave handles (timers,
// pools) open that would otherwise keep this process alive after its work is done.
main().then(() => process.exitCode ?? 0, error => {
  if (stage === 'committed') emit({ ok: false, phase: 'committed', committed: true, migrated, reason: 'Migrations were committed but the follow-up check failed' })
  else if (stage === 'committing') emit({ ok: false, phase: 'commit', committed: 'unknown', migrated, reason: 'The COMMIT did not confirm; the commit state is unknown' })
  else emit({ ok: false, phase: 'runner', committed: false, reason: 'The migration runner failed before committing anything' })
  console.error(error)
  return 1
}).then(code => process.stdout.write('', () => process.exit(code)))
