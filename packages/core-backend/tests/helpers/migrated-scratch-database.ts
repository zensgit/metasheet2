/**
 * A database of the suite's own, migrated as `db:migrate` migrates a deployment. A private schema inside a shared
 * database does not do: migrations name `public.` objects and tables that only the SQL migrations create.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Pool } from 'pg'
import {
  assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome, scratchDatabaseProfile,
  type ScratchDatabaseOptions,
} from './scratch-database'

export interface MigratedScratchDatabase {
  url: string
  drop: () => Promise<void>
}

export async function createMigratedScratchDatabase(
  baseUrl: string, label: string, options: ScratchDatabaseOptions = {},
): Promise<MigratedScratchDatabase> {
  const name = `ms2_${label}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  assertSafeScratchDatabaseName(name)
  const admin = new Pool({ connectionString: baseUrl, max: 2 })
  await admin.query(`CREATE DATABASE ${name}${scratchDatabaseProfile(options)}`)
  const drop = async (): Promise<void> => {
    try {
      console.info(formatScratchDropOutcome(label, await dropScratchDatabase(admin, name)))
    } finally {
      await admin.end()
    }
  }
  const url = Object.assign(new URL(baseUrl), { pathname: `/${name}` }).toString()
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url }
  delete env.MIGRATION_EXCLUDE
  const cwd = path.resolve(__dirname, '../..')
  const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd, env, encoding: 'utf8', timeout: 240_000 })
  if (migrate.status !== 0) {
    await drop()
    throw new Error(`scratch migration failed: ${String(migrate.stderr).slice(-2000)}`)
  }
  return { url, drop }
}
