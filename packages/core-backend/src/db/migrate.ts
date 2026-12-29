import * as path from 'path'
import { promises as fs } from 'fs'
import {
  Migrator,
  NO_MIGRATIONS,
  type Kysely,
  type MigrationResultSet,
} from 'kysely'
import { db } from './db'
import { pool } from './pg'
import { runPackageMigration } from './package-migration-plan'
import { createCoreBackendMigrationProvider } from './migration-provider'
import { MIGRATION_CLIENT_TIMEOUT_MS } from './migration-timeouts'

// The pool's client gives up on an answer after the limit of a serving process, and a migration may run longer.
if (pool && !process.env.DB_QUERY_TIMEOUT) pool.options.query_timeout = MIGRATION_CLIENT_TIMEOUT_MS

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

function migrationProvider() {
  return createCoreBackendMigrationProvider({ fsImpl: fs, pathImpl: path, runtimeDir: __dirname })
}

function buildMigrator(): Migrator {
  return new Migrator({
    db,
    // Some deployed environments already executed later migrations before
    // newly-added earlier-named migrations were merged into main. Allow
    // unordered histories so those environments can continue applying the
    // still-missing migrations instead of hard-failing on order checks.
    allowUnorderedMigrations: true,
    provider: migrationProvider(),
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
  --ledger     Print the target-bound migration ledger fingerprint. Read-only.
  --plan-upgrade  Print the exact current database migration plan. Read-only.
  --plan-rollback SHA256  Print a rollback plan for a target-bound earlier ledger. Read-only.
  --apply-package-plan FILE up|down [PM2_PID]  Execute the approved plan in one transaction.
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
  const packageFlags = ['--ledger', '--plan-upgrade', '--plan-rollback', '--apply-package-plan', '--rollback-to-ledger']
  if (argv.some((arg) => packageFlags.includes(arg))) {
    const [flag, value, direction, pidArg] = argv
    const backendPid = pidArg ? Number(pidArg) : undefined
    const command = flag === '--ledger' && argv.length === 1 ? { type: 'ledger' } as const
      : flag === '--plan-upgrade' && argv.length === 1 ? { type: 'plan', direction: 'up' } as const
      : flag === '--plan-rollback' && argv.length === 2 && /^[a-f0-9]{64}$/.test(value ?? '')
        ? { type: 'plan', direction: 'down', after: value } as const
        : flag === '--apply-package-plan' && (argv.length === 3 || argv.length === 4)
          && value && (direction === 'up' || direction === 'down')
          && (argv.length === 3 || (direction === 'up' && backendPid && Number.isSafeInteger(backendPid) && backendPid > 0))
          ? { type: 'apply', file: value, direction, backendPid } as const
          : null
    if (!command) {
      console.error('Invalid package migration arguments. Use --help for the plan and apply commands.')
      process.exitCode = 2
      return
    }
    try {
      const result = await runPackageMigration(db as unknown as Kysely<unknown>, migrationProvider(), pool?.options.connectionString, command)
      if (command.type === 'ledger') console.log(`MIGRATION_LEDGER_SHA256=${result}`)
      else console.log(`PACKAGE_MIGRATION_PLAN=${JSON.stringify(result)}`)
    } finally {
      await db.destroy()
    }
    return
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
