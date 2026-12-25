/**
 * MO-H0: global setup of the multi-organization run of the integration suite (vitest.multi-org.config.ts). Prepares
 * the database of DATABASE_URL before the first file and reports, after the last, the inserts that brought no
 * organization. Suites that create databases of their own are not part of the count.
 */
import fs from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'
import { installMultiOrgRecorder, isDisposableDatabase, readMissingOrgCounts, reconcileWrites, summarizeWrites, WRITES_DIR } from './recorder'

const url = (): string => {
  const value = process.env.DATABASE_URL
  if (!value) throw new Error('multi-org run: DATABASE_URL is required')
  const name = new URL(value).pathname.slice(1)
  // No override: the run disables a trigger, changes a switch and adds triggers. A disposable database is named so.
  if (!isDisposableDatabase(name)) {
    throw new Error(`multi-org run: "${name}" does not look disposable (ms2t_*, ms2_* or mo_multiorg_*); it gets triggers and a second organization`)
  }
  return value
}

async function withClient<T>(read: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url() })
  await client.connect()
  try { return await read(client) } finally { await client.end() }
}

export async function setup(): Promise<void> {
  const { recorded, absent } = await withClient(installMultiOrgRecorder)
  // The writes of an earlier run would be counted again.
  fs.rmSync(WRITES_DIR, { recursive: true, force: true })
  console.info(`multi-org run: counting on ${recorded.length} tables; ${absent.length} organization tables have no column yet (counted statically by the insert census)`)
}

export async function teardown(): Promise<void> {
  const counts = await withClient(readMissingOrgCounts)
  const report = path.resolve(__dirname, '../../artifacts/multi-org/missing-org.json')
  fs.mkdirSync(path.dirname(report), { recursive: true })
  const lines = fs.existsSync(WRITES_DIR)
    ? fs.readdirSync(WRITES_DIR).flatMap(name => fs.readFileSync(path.join(WRITES_DIR, name), 'utf8').split('\n'))
    : []
  const writers = summarizeWrites(lines)
  const totals = reconcileWrites(counts, writers)
  fs.writeFileSync(report, JSON.stringify({ tables: Object.keys(counts).length, ...totals, counts, writers }, null, 2) + '\n')
  console.info(`multi-org run: ${Object.keys(counts).length} tables were written without an organization ${JSON.stringify(totals)}; report at ${report}`)
}
