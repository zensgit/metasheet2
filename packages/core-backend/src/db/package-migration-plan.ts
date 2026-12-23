import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { sql, type Kysely, type Migration, type MigrationProvider } from 'kysely'
import { z } from 'zod'

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const direction = z.enum(['up', 'down'])
const planSchema = z.object({
  version: z.literal(1),
  direction,
  target: fingerprint,
  before: fingerprint,
  after: fingerprint,
  migrations: z.array(z.string()),
}).strict()
type Plan = z.infer<typeof planSchema>
type Command = { type: 'ledger' } | { type: 'plan'; direction: 'up' | 'down'; after?: string }
  | { type: 'apply'; direction: 'up' | 'down'; file: string; backendPid?: number }
type LedgerRow = { name: string; timestamp: string }
type Session = Kysely<unknown>

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function ledgerDigest(target: string, names: string[]) {
  return digest([target, [...names].sort()])
}

async function inspectTarget(session: Session, connectionString: string) {
  const identity = (await sql<{ address: string | null; port: number | null }>`
    SELECT current_database() AS database, host(inet_server_addr()) AS address,
      inet_server_port() AS port, current_schema() AS schema, current_user AS role,
      (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid
  `.execute(session)).rows[0]
  if (!identity) throw new Error('PACKAGE_MIGRATION_TARGET_UNVERIFIED')
  return { ...identity, hash: digest([connectionString, identity]) }
}

async function readLedger(session: Session, migrations: Record<string, Migration>) {
  const exists = (await sql<{ present: boolean }>`SELECT to_regclass('kysely_migration') IS NOT NULL AS present`.execute(session)).rows[0]?.present
  const rows = exists ? (await sql<LedgerRow>`SELECT name, timestamp FROM kysely_migration`.execute(session)).rows : []
  if (rows.some(({ name, timestamp }) => !Object.hasOwn(migrations, name) || !Number.isFinite(Date.parse(timestamp)))) {
    throw new Error('PACKAGE_MIGRATION_LEDGER_UNKNOWN')
  }
  return { exists, names: rows.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.name.localeCompare(b.name)).map(({ name }) => name) }
}

function buildPlan(target: string, names: string[], migrations: Record<string, Migration>, mode: Plan['direction'], after?: string): Plan {
  const before = ledgerDigest(target, names)
  if (mode === 'up') {
    const applied = new Set(names)
    const pending = Object.keys(migrations).filter((name) => !applied.has(name)).sort()
    return { version: 1, direction: mode, target, before, after: ledgerDigest(target, [...names, ...pending]), migrations: pending }
  }
  const index = names.findIndex((_, i) => ledgerDigest(target, names.slice(0, i + 1)) === after)
  if (!after || index < 0) throw new Error('PACKAGE_MIGRATION_ROLLBACK_LEDGER_MISMATCH')
  const rollback = names.slice(index + 1).reverse()
  if (rollback.some((name) => !migrations[name]?.down)) throw new Error('PACKAGE_MIGRATION_DOWN_UNAVAILABLE')
  return { version: 1, direction: mode, target, before, after, migrations: rollback }
}

function normalizeAddress(value?: string | null) {
  return value?.replace(/^::ffff:/i, '').toLowerCase()
}

// R88 proves that an established socket owned by the PM2 backend belongs to a session on the same server.
async function confirmRunningBackend(session: Session, pid: number, target: Awaited<ReturnType<typeof inspectTarget>>) {
  if (process.platform !== 'win32' || !target.address || !target.port) throw new Error('PACKAGE_MIGRATION_BACKEND_UNVERIFIED')
  let sockets: { LocalAddress: string; LocalPort: number; RemoteAddress: string; RemotePort: number }[]
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `ConvertTo-Json -InputObject @(Get-NetTCPConnection -OwningProcess ${pid} -State Established -ErrorAction Stop | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort) -Compress`,
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    sockets = JSON.parse(output)
  } catch {
    throw new Error('PACKAGE_MIGRATION_BACKEND_UNVERIFIED')
  }
  await sql`SELECT pg_stat_clear_snapshot()`.execute(session)
  const { rows } = await sql<{ address: string; port: number }>`
    SELECT host(client_addr) AS address, client_port AS port FROM pg_stat_activity
    WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()
  `.execute(session)
  const matched = sockets.some((socket) => socket.RemotePort === target.port
    && normalizeAddress(socket.RemoteAddress) === normalizeAddress(target.address)
    && rows.some((row) => socket.LocalPort === row.port && normalizeAddress(socket.LocalAddress) === normalizeAddress(row.address)))
  if (!matched) throw new Error('PACKAGE_MIGRATION_BACKEND_UNVERIFIED')
}

export async function runPackageMigration(db: Session, provider: MigrationProvider, connectionString: string | undefined, command: Command) {
  if (!connectionString) throw new Error('PACKAGE_MIGRATION_TARGET_UNVERIFIED')
  const migrations = await provider.getMigrations()
  if (command.type !== 'apply') {
    return db.connection().execute(async (session) => {
      const target = await inspectTarget(session, connectionString)
      const ledger = await readLedger(session, migrations)
      if (command.type === 'ledger') return ledgerDigest(target.hash, ledger.names)
      return buildPlan(target.hash, ledger.names, migrations, command.direction, command.after)
    })
  }

  const approved = planSchema.parse(JSON.parse(await readFile(command.file, 'utf8')))
  if (approved.direction !== command.direction) throw new Error('PACKAGE_MIGRATION_PLAN_DIRECTION_MISMATCH')
  return db.transaction().execute(async (trx) => {
    // Kysely's PostgreSQL adapter takes this same transaction lock, as does R88.
    await sql`SELECT pg_advisory_xact_lock(3853314791062309107::bigint)`.execute(trx)
    const target = await inspectTarget(trx, connectionString)
    if (approved.target !== target.hash) throw new Error('PACKAGE_MIGRATION_TARGET_MISMATCH')
    const ledger = await readLedger(trx, migrations)
    const actual = buildPlan(target.hash, ledger.names, migrations, command.direction, approved.after)
    if (actual.before !== approved.before || actual.after !== approved.after || digest(actual.migrations) !== digest(approved.migrations)) {
      throw new Error('PACKAGE_MIGRATION_PLAN_CHANGED')
    }
    if (command.backendPid) await confirmRunningBackend(trx, command.backendPid, target)
    if (!actual.migrations.length) return actual
    if (!ledger.exists) {
      await sql`CREATE TABLE kysely_migration (name varchar(255) PRIMARY KEY, timestamp varchar(255) NOT NULL)`.execute(trx)
    }
    for (const name of actual.migrations) {
      const migration = migrations[name]!
      if (actual.direction === 'up') {
        await migration.up(trx)
        await sql`INSERT INTO kysely_migration (name, timestamp) VALUES (${name}, ${new Date().toISOString()})`.execute(trx)
      } else {
        await migration.down!(trx)
        await sql`DELETE FROM kysely_migration WHERE name = ${name}`.execute(trx)
      }
    }
    if ((await inspectTarget(trx, connectionString)).hash !== target.hash
      || ledgerDigest(target.hash, (await readLedger(trx, migrations)).names) !== actual.after) {
      throw new Error('PACKAGE_MIGRATION_RESULT_MISMATCH')
    }
    if (command.backendPid) await confirmRunningBackend(trx, command.backendPid, target)
    return actual
  })
}
