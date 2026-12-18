'use strict'
// Runs inside an on-prem installation (cwd = installation root) with the environment of the
// running PM2 backend, and connects through the backend's own compiled code: SecretManager
// (env or file provider) -> connection-config -> PoolManager -> db.
//
//   list                                          target fingerprint, server clock, pending names
//   apply <target> <names> <pid> [secret-hash]    run exactly the approved names; right before
//                                                 COMMIT it asks the installer (GATE line on stdout,
//                                                 one answer line on stdin) whether PM2 still runs
//                                                 the confirmed instance, and rolls back unless the
//                                                 answer is COMMIT and process <pid> is alive
//   confirm <target> <pid> [secret-hash]          the backend process <pid> itself is connected to
//                                                 this database right now
//
// METASHEET_R88_DIST_ROOT is the package payload: its compiled backend and its SQL migration folders
// are used in every mode, before and after installing, so the migration set always comes from this
// package (dependencies resolve from the installation via NODE_PATH). The working directory stays
// the installation root, where the backend resolves SECRET_FILE_PATH.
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
const root = process.env.METASHEET_R88_DIST_ROOT
if (!root) throw new Error('METASHEET_R88_DIST_ROOT (the package payload) is required')
const dbDir = path.join(root, 'packages', 'core-backend', 'dist', 'src', 'db')
// 'before' -> 'committing' (body done, COMMIT sent) -> 'committed' (COMMIT returned)
let stage = 'before'
const migrated = []

function emit(result) {
  process.stdout.write('\n' + RESULT_PREFIX + JSON.stringify(result) + '\n')
}

const { spawnSync } = require('node:child_process')
const normalize = address => String(address || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase()

// Established TCP connections owned by the process: [{ la, lp, ra, rp }].
function backendSockets(pid) {
  if (process.platform === 'win32') {
    const command = "$ErrorActionPreference = 'Stop'; Get-NetTCPConnection -State Established -OwningProcess " + pid +
      " | ForEach-Object { '{0} {1} {2} {3}' -f $_.LocalAddress, $_.LocalPort, $_.RemoteAddress, $_.RemotePort }"
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 20000, windowsHide: true })
    if (result.status !== 0) return []
    return result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [la, lp, ra, rp] = line.trim().split(/\s+/)
      return { la: normalize(la), lp: Number(lp), ra: normalize(ra), rp: Number(rp) }
    })
  }
  const result = spawnSync('ss', ['-Htnp', 'state', 'established'], { encoding: 'utf8', timeout: 20000 })
  if (result.status !== 0) return []
  const split = endpoint => { const at = endpoint.lastIndexOf(':'); return [normalize(endpoint.slice(0, at)), Number(endpoint.slice(at + 1))] }
  return result.stdout.split('\n').filter(line => new RegExp('\\bpid=' + pid + ',').test(line)).map(line => {
    const fields = line.trim().split(/\s+/)
    const [la, lp] = split(fields[2])
    const [ra, rp] = split(fields[3])
    return { la, lp, ra, rp }
  })
}

const GATE_PREFIX = '@@metasheet-r88-gate@@'
function askGate(pid) {
  return new Promise(resolve => {
    let buffer = ''
    let settled = false
    const done = answer => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', onEnd)
      process.stdin.pause()
      resolve(answer)
    }
    const onData = chunk => {
      buffer += chunk
      const at = buffer.indexOf('\n')
      if (at !== -1) done(buffer.slice(0, at).trim() === 'COMMIT')
    }
    const onEnd = () => done(false)
    const timer = setTimeout(() => done(false), 120000)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
    process.stdin.on('error', onEnd)
    process.stdout.write('\n' + GATE_PREFIX + pid + '\n')
  })
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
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
  const [mode, expectedTarget, ...rest] = process.argv.slice(2)
  if (!['list', 'apply', 'confirm'].includes(mode)) throw new Error('usage: list | apply <target> <names> <pid> [secret-hash] | confirm <target> <pid> [secret-hash]')
  const approvedList = mode === 'apply' ? rest[0] : ''
  const backendPid = mode === 'apply' ? Number(rest[1]) : mode === 'confirm' ? Number(rest[0]) : 0
  const expectedSecret = mode === 'apply' ? rest[2] : mode === 'confirm' ? rest[1] : undefined
  if (mode !== 'list' && (!Number.isSafeInteger(backendPid) || backendPid <= 0)) throw new Error(mode + ' needs the confirmed backend process id')
  const fileSecret = fileProviderInUse()
  const secretSource = fileSecret ? 'file' : 'env'
  const bound = mode === 'apply' || mode === 'confirm'
  if (bound && fileSecret && (!/^[0-9a-f]{64}$/.test(expectedSecret || '') || secretFileHash() !== expectedSecret)) {
    emit({ ok: false, phase: 'target', committed: false, reason: SECRET_CHANGED })
    return
  }
  const { db } = require(path.join(dbDir, 'db.js'))
  const { poolManager } = require(path.join(dbDir, '..', 'integration', 'db', 'connection-pool.js'))
  const { createCoreBackendMigrationProvider } = require(path.join(dbDir, 'migration-provider.js'))
  const { sql } = require(require.resolve('kysely', { paths: [dbDir] }))
  const pool = poolManager.get().getInternalPool()
  // The file was read while the modules above loaded: it must still hold the same bytes.
  if (bound && fileSecret && secretFileHash() !== expectedSecret) {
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

      if (mode === 'confirm') {
        if (target !== expectedTarget) {
          emit({ ok: false, phase: 'confirm', target, reason: 'The backend configuration now resolves a different database than the approved target' })
          return
        }
        if (!Number.isSafeInteger(backendPid) || backendPid <= 0) throw new Error('confirm needs the backend process id')
        // Proof bound to the process: a TCP connection the OS reports for <pid> must be a session of
        // this database, this role, with the same client address and port, to this server. With
        // port forwarding or a proxy in between the ports differ, and nothing is confirmed.
        let sessions = 0
        for (let attempt = 0; attempt < 40 && !sessions; attempt++) {
          if (attempt) await new Promise(resolve => setTimeout(resolve, 3000))
          if (!server.a) break
          const sockets = backendSockets(backendPid).filter(k => k.rp === Number(server.p) && k.ra === normalize(server.a))
          if (!sockets.length) continue
          await rows(sql`SELECT pg_stat_clear_snapshot()`)
          const live = await rows(sql`SELECT host(client_addr) AS a, client_port AS p FROM pg_stat_activity
            WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid() AND client_port IS NOT NULL`)
          sessions = live.filter(s => sockets.some(k => k.lp === Number(s.p) && k.la === normalize(s.a))).length
        }
        emit(sessions
          ? { ok: true, phase: 'confirm', target, sessions }
          : { ok: false, phase: 'confirm', target, reason: 'No connection of backend process ' + backendPid + ' matches a session of this role on the approved database (a port forward or proxy in between also prevents the match); not confirmed' })
        return
      }

      const all = await provider.getMigrations()
      const ledger = async executor => new Set((await sql`SELECT name FROM kysely_migration`.execute(executor)).rows.map(r => r.name))
      const pendingOf = executed => Object.keys(all).filter(name => !executed.has(name)).sort()
      if (mode === 'list') {
        const executed = await ledger(session)
        const unknown = [...executed].filter(name => !all[name]).sort()
        if (unknown.length) {
          emit({ ok: false, phase: 'list', target, reason: 'The ledger holds migrations this package does not know; stopped: ' + unknown.join(', ') })
          return
        }
        emit({ ok: true, target, secretSource, migrations: Object.keys(all).length, pending: pendingOf(executed) })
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
          // The confirmed backend process must still exist right before COMMIT; PM2 replacing it means
          // the process serving now was never confirmed: roll the whole run back.
          if (!processAlive(backendPid)) {
            refusal = 'The confirmed backend process ' + backendPid + ' is gone (PM2 replaced or restarted it); the run was rolled back'
            migrated.length = 0
            throw new Error('REFUSED')
          }
          // A replaced instance can leave the old process alive for a while: the installer re-reads
          // PM2 (process id, restart count, online) now, with the migration lock held, and only an
          // explicit COMMIT lets the transaction commit. No answer, EOF or anything else rolls back.
          if (!(await askGate(backendPid))) {
            refusal = 'PM2 no longer runs the confirmed backend instance (or the installer did not confirm it) right before COMMIT; the run was rolled back'
            migrated.length = 0
            throw new Error('REFUSED')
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
