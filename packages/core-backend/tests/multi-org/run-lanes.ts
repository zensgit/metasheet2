/**
 * MO-H0: the whole integration suite on a second organization with isolation enforced, lane by lane (lanes.ts).
 *
 *   DATABASE_URL=<a disposable database on a throwaway server> pnpm --filter @metasheet/core-backend exec \
 *     tsx tests/multi-org/run-lanes.ts
 *
 * Each lane gets a database of its own, created here on that server and migrated; the lanes' counts are added up into
 * artifacts/multi-org/missing-org.json. It counts, it does not gate: failing test files are reported. It exits
 * non-zero for a lane that leaves no report (or no database), and for a file given to a lane that ran no case.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from 'pg'
import { createsDatabase, LANES, partition, suiteEnvironment } from './lanes'
import { isDisposableDatabase, mergeReports, testFileResults, unaccountedFiles, type Report } from './recorder'

const backend = path.resolve(__dirname, '../..')
const artifacts = path.join(backend, 'artifacts/multi-org')

function integrationFiles(directory = 'tests/integration'): string[] {
  return fs.readdirSync(path.join(backend, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) return integrationFiles(relative)
    return /\.(test|spec)\.(c|m)?[jt]sx?$/.test(entry.name) ? [relative] : []
  })
}

function pnpm(args: string[], env: Record<string, string>, inherited: Record<string, string | undefined> = process.env): number {
  return spawnSync('pnpm', args, { cwd: backend, stdio: 'inherit', env: { ...inherited, ...env } as NodeJS.ProcessEnv }).status ?? 1
}

async function main(): Promise<void> {
  const base = process.env.DATABASE_URL
  if (!base || !isDisposableDatabase(new URL(base).pathname.slice(1))) {
    throw new Error('multi-org run: DATABASE_URL must name a disposable database of a throwaway server')
  }
  const urlOf = (database: string): string => Object.assign(new URL(base), { pathname: `/${database}` }).toString()
  const { lanes, notRun } = partition(integrationFiles())
  const ownDatabase = [...lanes.values()].flat().filter(file => createsDatabase(fs.readFileSync(path.join(backend, file), 'utf8'))).sort()
  fs.rmSync(artifacts, { recursive: true, force: true })
  fs.mkdirSync(path.join(artifacts, 'lanes'), { recursive: true })

  const server = new Client({ connectionString: urlOf('postgres') })
  await server.connect()
  const reports: Report[] = []
  const summaries: object[] = []
  const problems: string[] = []
  try {
    for (const lane of LANES) {
      const files = lanes.get(lane.name)!
      if (files.length === 0) continue
      console.log(`\n=== multi-org lane ${lane.name}: ${files.length} files on ${lane.database}`)
      const url = urlOf(lane.database)
      // An existing database is not touched: the run is for a server made for it.
      await server.query(`CREATE DATABASE "${lane.database}"`)
      if (lane.migrate && pnpm(['run', '--silent', 'db:migrate'], { DATABASE_URL: url }) !== 0) {
        problems.push(`${lane.name}: migration failed`)
        continue
      }
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `mo-h0-${lane.name}-`))
      const env = lane.env({ url, directory })
      for (const [key, value] of Object.entries(env)) if (key.endsWith('_DIR')) fs.mkdirSync(value, { recursive: true })
      const results = path.join(artifacts, 'lanes', `${lane.name}.tests.json`)
      const written = path.join(artifacts, 'missing-org.json')
      fs.rmSync(written, { force: true })
      pnpm(['exec', 'vitest', 'run', '--config', lane.config, '--reporter=dot', '--reporter=json',
        `--outputFile.json=${results}`, ...files], { ...env, DATABASE_URL: url }, suiteEnvironment(process.env))
      const ran = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : null
      const tests = ran ? testFileResults(ran, backend) : null
      if (!tests) problems.push(`${lane.name}: no test results`)
      else problems.push(...unaccountedFiles(files, ran, backend).map(one => `${lane.name}: ${one}`))
      let counts: Pick<Report, 'inserts' | 'attributed'> | null = null
      if (lane.counted) {
        if (!fs.existsSync(written)) problems.push(`${lane.name}: no report`)
        else {
          const report = JSON.parse(fs.readFileSync(written, 'utf8')) as Report
          fs.renameSync(written, path.join(artifacts, 'lanes', `${lane.name}.json`))
          reports.push(report)
          counts = { inserts: report.inserts, attributed: report.attributed }
        }
      }
      summaries.push({ name: lane.name, database: lane.database, counted: lane.counted, given: files.length, ...tests, ...counts })
    }
  } finally {
    await server.end()
  }
  fs.writeFileSync(path.join(artifacts, 'missing-org.json'), JSON.stringify(
    { ...mergeReports(reports), lanes: summaries, notRun, ownDatabase, problems }, null, 2) + '\n')
  if (problems.length) {
    console.error(`multi-org run: ${problems.join('; ')}`)
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
