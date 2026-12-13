import * as path from 'path'
import { createHash } from 'node:crypto'
import { promises as fs } from 'fs'
import {
  Migrator,
  NO_MIGRATIONS,
  type MigrationResultSet,
} from 'kysely'
import { db } from './db'
import { createCoreBackendMigrationProvider } from './migration-provider'

type MigrationCommand = 'latest' | 'list' | 'rollback' | 'reset' | 'help'

const recognizedFlags = new Set(['latest', 'list', 'rollback', 'reset', 'help', 'h'])

function parseCommand(argv: string[]): MigrationCommand {
  for (const arg of argv) {
    const flag = arg.replace(/^--/, '')
    if (!recognizedFlags.has(flag)) continue
    if (flag === 'h') return 'help'
    return flag as MigrationCommand
  }
  return 'latest'
}

function buildMigrator(): Migrator {
  return new Migrator({
    db,
    // Some deployed environments already executed later migrations before
    // newly-added earlier-named migrations were merged into main. Allow
    // unordered histories so those environments can continue applying the
    // still-missing migrations instead of hard-failing on order checks.
    allowUnorderedMigrations: true,
    provider: createCoreBackendMigrationProvider({
      fsImpl: fs,
      pathImpl: path,
      runtimeDir: __dirname,
    }),
  })
}

function reportResults(results: MigrationResultSet['results']): void {
  results?.forEach((it) => {
    if (it.status === 'Success') {
      console.log(`migration "${it.migrationName}" was executed successfully`)
    } else if (it.status === 'Error') {
      console.error(`failed to execute migration "${it.migrationName}"`)
    }
  })
}

async function exitOnError(label: string, run: () => Promise<MigrationResultSet>): Promise<void> {
  const { error, results } = await run()
  reportResults(results)
  if (error) {
    console.error(`failed to ${label}`)
    console.error(error)
    process.exit(1)
  }
}

async function commandLatest(): Promise<void> {
  const migrator = buildMigrator()
  await exitOnError('migrate', () => migrator.migrateToLatest())
  await db.destroy()
}

async function commandList(): Promise<void> {
  const migrator = buildMigrator()
  const all = await migrator.getMigrations()
  const applied = all.filter((m) => m.executedAt)
  const pending = all.filter((m) => !m.executedAt)
  console.log(`Applied: ${applied.length}`)
  console.log(`Pending: ${pending.length}`)
  if (pending.length > 0) {
    console.log('\nPending migrations (in load order):')
    for (const m of pending) {
      console.log(`  - ${m.name}`)
    }
  } else {
    console.log('\nNo pending migrations — schema is up to date.')
  }
  await db.destroy()
}

function ledgerFingerprint(names: string[]) {
  return createHash('sha256').update(JSON.stringify([...names].sort())).digest('hex')
}

async function commandLedger(rollbackFingerprint?: string): Promise<void> {
  try {
    const migrator = buildMigrator()
    const readApplied = async () => (await migrator.getMigrations())
      .flatMap(({ name, executedAt, migration }) => executedAt
        ? [{ name, time: executedAt.getTime(), reversible: typeof migration.down === 'function' }]
        : [])
      .sort((a, b) => a.time - b.time || a.name.localeCompare(b.name))
    const applied = await readApplied()
    const names = applied.map(({ name }) => name)
    if (rollbackFingerprint && ledgerFingerprint(names) !== rollbackFingerprint) {
      const targetIndex = names.findIndex((_, index) => ledgerFingerprint(names.slice(0, index + 1)) === rollbackFingerprint)
      if (targetIndex < 0) throw new Error('The supplied ledger is not a non-empty prefix of the applied migrations')
      if (applied.slice(targetIndex + 1).some(({ reversible }) => !reversible)) {
        throw new Error('The supplied ledger would require rolling back migrations without a down step')
      }
      // PostgreSQL applies the down steps as one transaction, including existing history guards.
      await exitOnError('roll back to the supplied ledger', () => migrator.migrateTo(names[targetIndex]!))
      if (ledgerFingerprint((await readApplied()).map(({ name }) => name)) !== rollbackFingerprint) {
        throw new Error('The resulting ledger differs from the supplied fingerprint')
      }
      console.log(`MIGRATION_LEDGER_SHA256=${rollbackFingerprint}`)
      return
    }
    console.log(`MIGRATION_LEDGER_SHA256=${ledgerFingerprint(names)}`)
  } finally {
    await db.destroy()
  }
}

// Positive confirmation that a SPECIFIC migration is applied. `--latest` exiting 0 is NOT proof a
// given migration ran (an empty pending set, an excluded/no-op entry, or a partially-applied history
// all exit 0), so acceptance tooling needs a name-level check against the unified ledger. Exit codes:
//   0 = applied, 1 = known but still pending, 2 = name not found among known migrations.
async function commandConfirm(name: string): Promise<void> {
  const migrator = buildMigrator()
  const all = await migrator.getMigrations()
  await db.destroy()
  const target = all.find((m) => m.name === name)
  if (!target) {
    console.error(`migration "${name}" not found among the known migrations`)
    process.exit(2)
  }
  if (!target.executedAt) {
    console.error(`migration "${name}" is NOT applied (still pending)`)
    process.exit(1)
  }
  console.log(`migration "${name}" is applied`)
}

async function commandRollback(): Promise<void> {
  const migrator = buildMigrator()
  await exitOnError('roll back', () => migrator.migrateDown())
  await db.destroy()
}

async function commandReset(): Promise<void> {
  if (process.env.ALLOW_DB_RESET !== 'true') {
    console.error(
      'Refusing to --reset without ALLOW_DB_RESET=true.\n' +
      'This rolls back ALL migrations and is destructive. ' +
      'Set ALLOW_DB_RESET=true in the environment to confirm intent.',
    )
    process.exit(1)
  }
  const migrator = buildMigrator()
  await exitOnError('reset', () => migrator.migrateTo(NO_MIGRATIONS))
  await db.destroy()
}

function printHelp(): void {
  console.log(`Usage: tsx src/db/migrate.ts [flag]

  (no flag)    Migrate to latest (default; same as --latest).
  --list       Show applied count + pending migration names. Read-only.
  --ledger     Print a SHA-256 of the applied migration names. Read-only.
  --rollback-to-ledger SHA256  Roll back to an earlier non-empty ledger, in one transaction.
  --confirm N  Confirm migration N is applied (exit 0 applied / 1 pending / 2 unknown). Read-only.
  --rollback   Roll back the most recently applied migration (one step).
  --reset      Roll back ALL migrations. Requires ALLOW_DB_RESET=true env.
  --help       Show this message.

Notes:
- Multiple flags are not supported. The first recognized flag wins.
- Without --list, the script will mutate the database. Run --list first
  to preview what's pending before running --latest in production envs.
- A small number of individual migrations gate their own destructive down()
  step behind an additional env var, read inside that migration file (not
  here), so --rollback/--reset alone do not bypass it. Known example:
  ALLOW_APPROVAL_TEMPLATE_GROUP_BACKFILL_DROP (zzzz20260919090000_create_
  approval_template_group_backfill_batches.ts) must be =true to let down()
  drop the three batch-bookkeeping tables while any of them still holds a
  row; otherwise --rollback/--reset fails closed on this step and, for
  --reset, no earlier migration is rolled back either (the whole reset is
  one transaction).
- Some migrations refuse their down() outright while their table holds a
  row, and no env var unlocks it. Known example:
  zzzz20261104150000_create_task_source_links.ts refuses while
  task_source_links holds any row; roll back the application build and
  leave the table in place. Likewise
  zzzz20261106120000_create_security_action_challenges.ts refuses while
  security_action_challenges holds any row, and
  zzzz20261106130000_create_directory_integration_capabilities.ts refuses
  while directory_integration_capabilities or
  directory_integration_capability_history holds any row, and
  zzzz20261108120000_create_integration_yida_generated_layout.ts refuses
  while integration_yida_generated_layout holds any row (a sealed
  generated-code layout is evidence for every GENERATED code sent under
  that target from the seal onward), and
  zzzz20261111093417_create_user_notification_endpoints_preferences.ts
  refuses while user_notification_endpoints or
  user_notification_preferences holds any row, and
  zzzz20261121130000_create_notification_verifications_test_sends.ts
  refuses while notification_connection_verifications or
  notification_test_sends holds any row.
- One down() deletes rows instead of refusing:
  zzzz20261122190000_create_meta_record_yjs_control.ts deletes every row
  of meta_record_yjs_states and meta_record_yjs_updates before it drops
  the columns it added. Realtime documents are rebuilt from their records
  on the next open; content that had not reached its record is lost.`)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--ledger')) {
    if (argv.length === 1) return commandLedger()
    console.error('--ledger does not accept arguments or other flags')
    process.exitCode = 2
    return
  }
  if (argv.includes('--rollback-to-ledger')) {
    if (argv.length !== 2 || argv[0] !== '--rollback-to-ledger' || !/^[0-9a-f]{64}$/.test(argv[1])) {
      console.error('--rollback-to-ledger requires one lowercase SHA-256 fingerprint')
      process.exitCode = 2
      return
    }
    return commandLedger(argv[1])
  }

  // --confirm <name>: read-only name-level check (takes an argument, so handled before the flag parser).
  const confirmIdx = argv.indexOf('--confirm')
  if (confirmIdx !== -1) {
    const name = argv[confirmIdx + 1]
    if (!name || name.startsWith('--')) {
      console.error('--confirm requires a migration name, e.g. --confirm 066_create_integration_stock_prep_audit')
      process.exit(2)
    }
    return commandConfirm(name)
  }

  const command = parseCommand(argv)

  if (command === 'help') {
    printHelp()
    return
  }
  if (command === 'list') return commandList()
  if (command === 'rollback') return commandRollback()
  if (command === 'reset') return commandReset()
  return commandLatest()
}

main()
