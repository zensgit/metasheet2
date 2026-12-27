/**
 * MO-H0: the multi-organization run changes the schema and a switch of the database it is given, so it takes only one
 * named as disposable. No environment variable overrides that.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setup } from '../multi-org/global-setup'
import {
  ADMIN_REVIEW, ATTENDANCE_TIMEZONE, BUSINESS_CHECK, FIXED_NAME, LANES, partition, PERMISSION_BROWSER,
  PERMISSION_LIFECYCLE, PERMISSION_UX_ADMIN, PERMISSION_UX_LEGACY, PERMISSION_UX_WITNESS, SANDBOXED, suiteEnvironment,
  TASKS_ENABLEMENT, UNCOVERED_AUTHORIZATION, createsDatabase, DATABASE_CREATORS,
} from '../multi-org/lanes'
import {
  isDisposableDatabase, mergeOrigins, mergeReports, normalizeStatement, originOfStack, reportOfDatabase, summarizeWrites,
  testFileResults, unaccountedFiles,
} from '../multi-org/recorder'

const backend = path.resolve(__dirname, '../..')
const read = (file: string): string => fs.readFileSync(path.join(backend, '../..', file), 'utf8')
const onDisk = fs.readdirSync(path.join(backend, 'tests/integration'))
  .filter(name => /\.(test|spec)\.(c|m)?[jt]sx?$/.test(name)).map(name => `tests/integration/${name}`)

/** A directory of its own, resolved so that the paths a child process reports are the ones it was given. */
function inSandbox<T>(use: (root: string) => T): T {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mo-h0-run-')))
  try { return use(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}

/**
 * Runs the entry script itself, copied beside three made-up integration files. `pnpm` is a script that leaves the results
 * and the report a lane would (without a result for `omitted`), and `pg` answers nothing. The rest is the shipped code.
 */
function runEntry(omitted: string | null): { status: number | null; problems: string[]; output: string } {
  return inSandbox(root => {
    for (const directory of ['tests/multi-org', 'tests/org-isolation/manifests']) {
      fs.cpSync(path.join(backend, directory), path.join(root, directory), { recursive: true })
    }
    fs.symlinkSync(path.join(backend, 'node_modules'), path.join(root, 'node_modules'), 'dir')
    fs.mkdirSync(path.join(root, 'tests/integration'), { recursive: true })
    for (const name of ['alpha.test.ts', 'beta.test.ts', 'task-gamma.db.test.ts']) fs.writeFileSync(path.join(root, 'tests/integration', name), '')
    fs.mkdirSync(path.join(root, 'bin'))
    fs.writeFileSync(path.join(root, 'bin/pnpm'), [
      '#!/usr/bin/env node',
      "const fs = require('fs'), path = require('path')",
      'const args = process.argv.slice(2)',
      "if (args[0] !== 'exec') process.exit(0)",
      "const at = args.findIndex(arg => arg.startsWith('--outputFile.json='))",
      `const files = args.slice(at + 1).filter(file => file !== ${JSON.stringify(omitted)})`,
      "fs.writeFileSync(args[at].slice('--outputFile.json='.length), JSON.stringify({ testResults: files.map(file => ({",
      "  name: path.join(process.cwd(), file), status: 'passed', message: '',",
      "  assertionResults: [{ status: 'passed', failureMessages: [] }] })) }))",
      `fs.writeFileSync('artifacts/multi-org/missing-org.json', ${JSON.stringify(JSON.stringify(reportOfDatabase('lane', {}, [])))})`,
    ].join('\n'), { mode: 0o755 })
    const pg = createRequire(path.join(backend, 'package.json')).resolve('pg')
    const stub = path.join(root, 'pg-stub.cjs')
    fs.writeFileSync(stub, [
      `const { Client } = require(${JSON.stringify(pg)})`,
      'Client.prototype.connect = async function () {}',
      'Client.prototype.query = async function () { return { rows: [] } }',
      'Client.prototype.end = async function () {}',
    ].join('\n'))
    const run = spawnSync(process.execPath, [
      path.join(backend, 'node_modules/tsx/dist/cli.mjs'), '--require', stub, path.join(root, 'tests/multi-org/run-lanes.ts'),
    ], {
      cwd: root, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, DATABASE_URL: 'postgresql://u@127.0.0.1:1/mo_multiorg_ci' },
    })
    const written = path.join(root, 'artifacts/multi-org/missing-org.json')
    const problems = fs.existsSync(written) ? (JSON.parse(fs.readFileSync(written, 'utf8')) as { problems: string[] }).problems : []
    return { status: run.status, problems, output: `${run.stdout}${run.stderr}` }
  })
}

/** The exit code of the workflow's last word on a report: the script of its own step, run as the runner runs it. */
function summaryExit(report: Record<string, unknown>): number | null {
  const workflow = yaml.load(read('.github/workflows/mo-multi-org-suite.yml')) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
  }
  const script = workflow.jobs['multi-org-suite'].steps.find(step => step.name === 'Summarize the report')!.run!
  return inSandbox(root => {
    const artifacts = path.join(root, 'packages/core-backend/artifacts/multi-org')
    fs.mkdirSync(artifacts, { recursive: true })
    fs.writeFileSync(path.join(artifacts, 'missing-org.json'), JSON.stringify(report))
    return spawnSync('bash', ['-e', '-c', script], { cwd: root, env: { ...process.env, GITHUB_STEP_SUMMARY: path.join(root, 'summary.md') } }).status
  })
}

describe('MO-H0 multi-organization run', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('refuses a database that is not named as disposable, whatever the environment says, before connecting', async () => {
    // Port 1 answers nothing: reaching it would fail with a connection error, not with the refusal.
    vi.stubEnv('DATABASE_URL', 'postgresql://nobody@127.0.0.1:1/metasheet')
    vi.stubEnv('MO_MULTI_ORG_ALLOW_SCHEMA_CHANGE', '1')
    await expect(setup()).rejects.toThrow('does not look disposable')
  })

  it('traces writes to statements: one row per table, statement and test file, without the values', () => {
    expect(normalizeStatement("INSERT INTO t (a, b)\n  VALUES ('x''y', 42)")).toBe("INSERT INTO t (a, b) VALUES ('?', ?)")
    const line = (statement: string, testFile: string): string => JSON.stringify({ table: 't', statement, testFile })
    expect(summarizeWrites([line('b', 'two'), line('a', 'one'), '', line('b', 'two')])).toEqual([
      { table: 't', statement: 'b', origin: 'unknown', testFile: 'two', count: 2 },
      { table: 't', statement: 'a', origin: 'unknown', testFile: 'one', count: 1 },
    ])
  })

  it('tells the application\'s own writes from fixture data by the first frame that is not database plumbing', () => {
    const stack = (...files: string[]): string => ['Error', ...files.map(file => `    at run (${file}:3:7)`)].join('\n')
    const plumbing = ['/r/node_modules/pg-pool/index.js', '/r/packages/core-backend/src/integration/db/connection-pool.ts', '/r/packages/core-backend/src/db/pg.ts']
    const test = '/r/packages/core-backend/tests/integration/x.db.test.ts'
    expect(originOfStack(stack(...plumbing, '/r/packages/core-backend/src/services/X.ts', test))).toBe('business')
    expect(originOfStack(stack(...plumbing, '/r/plugins/plugin-y/index.cjs'))).toBe('business')
    expect(originOfStack(stack(...plumbing, test))).toBe('fixture')
    expect(originOfStack(stack(...plumbing))).toBe('unknown')
    expect(mergeOrigins(undefined, 'business')).toBe('business')
    expect(mergeOrigins('business', 'unknown')).toBe('business')
    expect(mergeOrigins('business', 'fixture')).toBe('mixed')
  })

  it('sets the writes of the database against its own counts, table by table', () => {
    const line = (database: string, table: string, origin: 'business' | 'fixture'): string =>
      JSON.stringify({ database, table, statement: 's', origin, testFile: null })
    const lines = [
      line('run', 't', 'business'), line('run', 't', 'fixture'), line('run', 'u', 'business'), '',
      // A scratch database of one suite, heard by the same workers.
      line('scratch', 't', 'fixture'), line('scratch', 'v', 'fixture'),
    ]
    expect(reportOfDatabase('run', { t: 3, u: 1 }, lines)).toMatchObject({
      tables: 2, inserts: 4, attributed: 3, unattributed: 1, otherDatabases: 2, overcounted: [],
      byOrigin: { business: 2, fixture: 1, mixed: 0, unknown: 0 },
      byTable: { t: { inserts: 3, attributed: 2, unattributed: 1 }, u: { inserts: 1, attributed: 1, unattributed: 0 } },
    })
    // More attributed than counted, or a table with no count at all, is not a report of these counts.
    expect(reportOfDatabase('run', { t: 1 }, lines).overcounted).toEqual(['t', 'u'])
  })

  it('gives every integration file exactly one lane, or says why it is not run', () => {
    const { lanes, notRun } = partition(onDisk)
    expect([...[...lanes.values()].flat(), ...notRun.map(one => one.file)].sort()).toEqual([...onDisk].sort())
    for (const one of notRun) expect(one.why.length, one.file).toBeGreaterThan(20)
    // A name in a list that is no file any more would leave the real file in the default lane.
    for (const list of [
      ADMIN_REVIEW, ATTENDANCE_TIMEZONE, BUSINESS_CHECK, FIXED_NAME, PERMISSION_BROWSER, PERMISSION_LIFECYCLE,
      PERMISSION_UX_ADMIN, PERMISSION_UX_LEGACY, PERMISSION_UX_WITNESS, SANDBOXED, TASKS_ENABLEMENT, UNCOVERED_AUTHORIZATION,
    ]) {
      expect(list.files.filter(file => !onDisk.includes(file))).toEqual([])
    }
    // Only the lane whose suites accept one shared CI name goes uncounted; every other database is named disposable.
    for (const lane of LANES) expect(isDisposableDatabase(lane.database), lane.name).toBe(lane.counted)
  })

  it('keeps the lanes in step with the CI lanes they copy', () => {
    const names = (text: string): string[] => [...text.matchAll(/tests\/integration\/[\w.-]+\.ts/g)].map(match => match[0])
    const plugin = read('.github/workflows/plugin-tests.yml')
    const isolated = plugin.slice(plugin.indexOf('attendance_timezone_ci pnpm --filter @metasheet/core-backend exec vitest'))
    expect(names(isolated.slice(0, isolated.indexOf('- name:'))).sort()).toEqual([...ATTENDANCE_TIMEZONE.files].sort())
    const sandbox = read('scripts/ops/run-stock-preparation-yida-browser-ci.mjs')
    expect(names(sandbox.slice(sandbox.indexOf('TEST_FILES'), sandbox.indexOf('])'))).sort()).toEqual([...SANDBOXED.files].sort())
    const tasks = names(read('.github/workflows/tasks-realdb.yml')).filter(file => file.includes('/task-') && !file.includes('enablement'))
    expect(tasks.length).toBeGreaterThan(20)
    expect(partition(tasks).lanes.get('tasks')).toEqual([...new Set(tasks)].sort())
  })

  // A file given to a lane whose config excludes it is never run, and vitest says nothing about it.
  it('gives no lane a file that its config leaves out', async () => {
    const { lanes } = partition(onDisk)
    for (const lane of LANES) {
      const { test } = (await import(`../../${lane.config}`)).default as { test: { include: string[]; exclude: string[] } }
      // The exclusions that name test files; `*` stands for the rest of one name.
      const excluded = test.exclude.filter(entry => entry.startsWith('tests/'))
        .map(entry => new RegExp(`^${entry.replace(/\./g, '\\.').replace(/\*/g, '[^/]*')}$`))
      const files = lanes.get(lane.name)!
      for (const file of files) expect(excluded.some(pattern => pattern.test(file)), `${lane.name}: ${file}`).toBe(false)
      // A config that lists its files one by one runs those and no others.
      if (test.include.every(entry => !/[*?{]/.test(entry))) expect([...files].sort(), lane.name).toEqual([...test.include].sort())
    }
  })

  it('says a workflow runs a suite only where its runner names it', () => {
    const { notRun } = partition(onDisk)
    const runner = read('scripts/ops/permission-authorization-operation-realdb.mjs')
    const claimed = notRun.filter(one => one.why.includes('permission-authorization-operation-realdb.yml'))
    expect(claimed.length).toBeGreaterThan(10)
    for (const { file } of claimed) expect(runner, file).toContain(path.basename(file))
    const workflows = fs.readdirSync(path.join(backend, '../../.github/workflows')).map(name => read(`.github/workflows/${name}`))
    for (const file of UNCOVERED_AUTHORIZATION.files) {
      for (const text of [runner, ...workflows]) expect(text.includes(path.basename(file)), file).toBe(false)
    }
  })

  it('names every given file that did not run, and every result nobody asked for', () => {
    const file = (name: string, status: string, states: string[]) => ({
      name: `/r/${name}`, status, message: '', assertionResults: states.map(state => ({ status: state, failureMessages: [] })),
    })
    expect(unaccountedFiles(['a', 'b', 'c', 'd', 'e', 'f'], { testResults: [
      file('a', 'passed', ['passed']), file('c', 'passed', ['pending']),
      // A hook that fails before the first case leaves the file failed and every case pending; an import that
      // fails leaves it failed with no case at all. Neither ran anything.
      file('d', 'failed', ['pending', 'pending']), file('e', 'failed', []),
      // An ordinary failing case ran: it is reported with the failing files, not here.
      file('f', 'failed', ['failed', 'pending']), file('g', 'passed', ['passed']),
    ] }, '/r')).toEqual(['b: no result', 'c: no case ran', 'd: no case ran', 'e: no case ran', 'g: not given to this lane'])
  })

  // plugin-tests.yml sets the exclusion list on its migrate steps only; a suite migrating its own database sees none.
  it('keeps the migration exclusions of the lane databases away from the suites', () => {
    const inherited = { MIGRATION_EXCLUDE: 'a.sql', PATH: '/bin' }
    expect(suiteEnvironment(inherited)).toEqual({ PATH: '/bin' })
    expect(inherited.MIGRATION_EXCLUDE).toBe('a.sql')
  })

  it('records a file that did not run as a problem of the run, and exits non-zero for it', () => {
    const whole = runEntry(null)
    expect(whole, whole.output).toMatchObject({ status: 0, problems: [] })
    const short = runEntry('tests/integration/beta.test.ts')
    expect(short.problems, short.output).toEqual(['default: tests/integration/beta.test.ts: no result'])
    expect(short.status, short.output).toBe(1)
  }, 200_000)

  it('fails the job, not only prints, on an incomplete run and on an overcounted table', () => {
    const clean = { ...reportOfDatabase('lane', {}, []), lanes: [], notRun: [], problems: [] }
    expect(summaryExit(clean)).toBe(0)
    expect(summaryExit({ ...clean, problems: ['default: tests/integration/a.test.ts: no result'] })).toBe(1)
    expect(summaryExit({ ...clean, overcounted: ['approval_instances'] })).toBe(1)
  }, 60_000)

  // Final review: the report left out that a suite with a database of its own inserts where nothing counts.
  it('knows each way a test file makes a database of its own', () => {
    for (const creator of DATABASE_CREATORS) expect(createsDatabase(`const made = await ${creator}(url)`), creator).toBe(true)
    expect(createsDatabase('await admin.query(`CREATE DATABASE "${name}"`)')).toBe(true)
    expect(createsDatabase('await admin.query(`CREATE TABLE t (id text)`)')).toBe(false)
    const helpers = path.join(backend, 'tests/helpers')
    // The ledger of user-access sites only quotes such a statement.
    const creating = fs.readdirSync(helpers).filter(name => name !== 'user-access-site-ledger.ts')
      .filter(name => /CREATE\s+DATABASE/.test(fs.readFileSync(path.join(helpers, name), 'utf8')))
    const unnamed = creating.filter(name => !DATABASE_CREATORS.some(creator =>
      fs.readFileSync(path.join(helpers, name), 'utf8').includes(`export async function ${creator}(`)))
    expect(unnamed).toEqual([])
    expect(creating.length).toBeGreaterThan(0)
  })

  it('accepts the suffix a suite-named database gets, and no shared name', () => {
    expect(isDisposableDatabase('admin_review_synthetic_mo_multiorg')).toBe(true)
    for (const name of ['admin_review_synthetic', 'metasheet_test', 'metasheet', 'mo_multiorg']) {
      expect(isDisposableDatabase(name), name).toBe(false)
    }
  })

  it('adds the lanes up: counts, writes and the lines of other databases', () => {
    const line = (database: string, origin: 'business' | 'fixture'): string =>
      JSON.stringify({ database, table: 't', statement: 's', origin, testFile: null })
    const one = reportOfDatabase('a', { t: 2 }, [line('a', 'business'), line('other', 'fixture')])
    const two = reportOfDatabase('b', { t: 1, u: 1 }, [line('b', 'business')])
    expect(mergeReports([one, two])).toMatchObject({
      tables: 2, inserts: 4, attributed: 2, unattributed: 2, otherDatabases: 1, overcounted: [], counts: { t: 3, u: 1 },
      byOrigin: { business: 2, fixture: 0, mixed: 0, unknown: 0 },
      writers: [{ table: 't', statement: 's', origin: 'business', testFile: null, count: 2 }],
    })
    // A lane that attributed more than it counted stays listed even when the sum looks right.
    const over = reportOfDatabase('c', {}, [line('c', 'fixture')])
    expect(mergeReports([one, over]).overcounted).toEqual(['t'])
  })

  it('reads a test run as files passed, failed and skipped, with what a failing file said first', () => {
    const file = (name: string, status: string, states: string[], message = '') => ({
      name: `/r/${name}`, status, message,
      assertionResults: states.map(state => ({ status: state, failureMessages: state === 'failed' ? ['boom\nat x'] : [] })),
    })
    expect(testFileResults({ testResults: [
      file('a', 'passed', ['passed']), file('b', 'failed', [], 'needs EXPECT_DB=1\n at y'),
      file('c', 'passed', ['pending']), file('d', 'failed', ['passed', 'failed']),
    ] }, '/r')).toEqual({
      files: 4, passed: 1, failed: 2, skipped: 1,
      failures: [{ file: 'b', message: 'needs EXPECT_DB=1' }, { file: 'd', message: 'boom' }],
    })
  })
})
