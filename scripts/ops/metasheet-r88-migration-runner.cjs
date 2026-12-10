'use strict'
// Runs inside an on-prem installation (cwd = installation root) with the environment of the
// running PM2 backend, and connects through the backend's own compiled code: SecretManager
// (env or file provider) -> connection-config -> PoolManager -> db.
//
//   list <backend-started-ms>                             target fingerprint + pending names
//   apply <backend-started-ms> <target> <name,name,...>   run exactly the approved names
//
// Which database does the running backend use? Its pool is built once at start from its process
// environment, its working directory and, with SECRET_PROVIDER=file, the secret file as it was then
// (no dotenv, no secret refresh in the backend). The caller passes that environment (from PM2) and
// runs this in that directory; here the secret file must not have changed since the backend started.
// If it has, the backend may still hold the old database: stop. Matching live sockets against
// pg_stat_activity was rejected: any port forwarding or proxy rewrites the client port.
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

// null when the backend's view of its secrets is provably the current one, else the reason to stop.
function secretFileDrift(startedAt) {
  if ((process.env.SECRET_PROVIDER || 'env') !== 'file' || !process.env.SECRET_FILE_PATH) return null
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0) return 'The backend start time is unknown, so its secret file cannot be confirmed; stopped'
  let info
  try {
    info = fs.statSync(path.resolve(process.env.SECRET_FILE_PATH))
  } catch {
    return 'The backend secret file cannot be read; the target database cannot be confirmed; stopped'
  }
  if (!info.isFile() || info.mtimeMs >= startedAt) {
    return 'The backend secret file changed after the backend started, so the backend may still use another database; restart the backend, then list again; stopped'
  }
  return null
}

async function main() {
  const [mode, startedText, expectedTarget, approvedList] = process.argv.slice(2)
  const startedAt = Number(startedText)
  if (!['list', 'apply'].includes(mode)) throw new Error('usage: list <started> | apply <started> <target> <names>')
  const drift = secretFileDrift(startedAt)
  if (drift) {
    emit({ ok: false, phase: 'target', committed: false, reason: drift })
    return
  }
  const { db } = require(path.join(dbDir, 'db.js'))
  const { poolManager } = require(path.join(dbDir, '..', 'integration', 'db', 'connection-pool.js'))
  const { createCoreBackendMigrationProvider } = require(path.join(dbDir, 'migration-provider.js'))
  const { sql } = require(require.resolve('kysely', { paths: [dbDir] }))
  const pool = poolManager.get().getInternalPool()
  // The secret file was read while loading the modules above: confirm it is still the one from before.
  const late = secretFileDrift(startedAt)
  if (late) {
    emit({ ok: false, phase: 'target', committed: false, reason: late })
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
        emit({ ok: true, target, pending: pendingOf(await ledger(session)) })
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
