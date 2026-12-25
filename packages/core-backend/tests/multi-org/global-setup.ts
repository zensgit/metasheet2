/**
 * MO-H0: global setup of the multi-organization run of the integration suite (vitest.multi-org.config.ts). Prepares
 * the database of DATABASE_URL before the first file and reports, after the last, the inserts that brought no
 * organization. Suites that create databases of their own are not part of the count.
 */
import fs from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'
import { installMultiOrgRecorder, isDisposableDatabase, readMissingOrgCounts } from './recorder'

const url = (): string => {
  const value = process.env.DATABASE_URL
  if (!value) throw new Error('multi-org run: DATABASE_URL is required')
  const name = new URL(value).pathname.slice(1)
  if (!isDisposableDatabase(name) && process.env.MO_MULTI_ORG_ALLOW_SCHEMA_CHANGE !== '1') {
    throw new Error(`multi-org run: "${name}" does not look disposable; it gets triggers and a second organization (set MO_MULTI_ORG_ALLOW_SCHEMA_CHANGE=1 to override)`)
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
  console.info(`multi-org run: counting on ${recorded.length} tables; ${absent.length} organization tables have no column yet (counted statically by the insert census)`)
}

export async function teardown(): Promise<void> {
  const counts = await withClient(readMissingOrgCounts)
  const report = process.env.MO_MULTI_ORG_REPORT ?? path.resolve(__dirname, '../../artifacts/multi-org/missing-org.json')
  fs.mkdirSync(path.dirname(report), { recursive: true })
  fs.writeFileSync(report, JSON.stringify({ tables: Object.keys(counts).length, inserts: Object.values(counts).reduce((a, b) => a + b, 0), counts }, null, 2) + '\n')
  console.info(`multi-org run: ${Object.keys(counts).length} tables were written without an organization; report at ${report}`)
}
