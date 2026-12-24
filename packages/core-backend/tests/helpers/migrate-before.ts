/**
 * Migrates the database DATABASE_URL names up to, and not including, the migration given as the only argument — the
 * schema that migration runs against — with the production migration provider (all migrations, no exclusions).
 * Prints `MIGRATED_BEFORE <target> AT <last migration run>`; exits 1 on any failure.
 * Used by tests/integration/org-registry.db.test.ts (the columns the MO-A2a backfill can read).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Migrator } from 'kysely'
import { db } from '../../src/db/db'
import { createCoreBackendMigrationProvider } from '../../src/db/migration-provider'

async function main(): Promise<void> {
  const target = process.argv[2]
  if (!target) throw new Error('usage: migrate-before.ts <migration name>')
  const provider = createCoreBackendMigrationProvider({ fsImpl: fs, pathImpl: path, runtimeDir: path.resolve(__dirname, '../../src/db'), excludedNames: [] })
  const names = Object.keys(await provider.getMigrations()).sort()
  const index = names.indexOf(target)
  if (index <= 0) throw new Error(`migration ${target} not found, or first`)
  const last = names[index - 1]
  const migrator = new Migrator({ db, allowUnorderedMigrations: true, provider })
  const { error } = await migrator.migrateTo(last)
  if (error) throw error
  process.stdout.write(`MIGRATED_BEFORE ${target} AT ${last}\n`)
  await db.destroy()
}

main().catch(error => {
  process.stderr.write(`migrate-before failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
