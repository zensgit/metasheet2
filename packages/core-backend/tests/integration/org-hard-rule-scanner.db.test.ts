/**
 * MO-H0: the hard-rule scan against the migrated schema.
 *
 * Two parts, on one scratch database migrated with the production `db:migrate`:
 *  1. the schema as shipped: every check either runs or says which slice adds what it lacks, and nothing errors;
 *  2. the same schema with the organization columns later slices add, and with constraints, foreign keys and triggers
 *     out of the way so one row can be planted anywhere: every check counts a planted violation (a reference, a person
 *     or a JSON value of organization B held by a row of organization A) and does not count the same plant when both
 *     sides are of organization A.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CANCEL_ROUND_TEMPLATE_ID, CANCEL_ROUND_TEMPLATE_VERSION_ID } from '../../src/db/seeds/approval-cancel-round-published-definition'
import {
  HARD_RULE_SCAN_LOCK,
  HardRuleScanBusyError,
  HardRuleScanCancelledError,
  runHardRuleScan,
} from '../../src/org/hard-rule-scan-run'
import {
  buildHardRuleCheck,
  HARD_RULE_SPEC,
  KIND_TABLES,
  readHardRuleScan,
  readScanCatalog,
  runHardRuleCheck,
  scanIdentifyingPairs,
  scanKeyColumn,
  type HardRuleCounts,
  type HardRuleReport,
  type ScanCatalog,
} from '../../src/org/hard-rule-scanner'
import type { ScanCheck, ScanSpec, ScanTarget } from '../../src/org/hard-rule-types'
import { HARD_RULE_EXTRA_CHECKS, HARD_RULE_VECTORS, vectorsOfCheck } from '../../src/org/hard-rule-vectors'
import { readReadiness } from '../../src/org/readiness'
import { Logger } from '../../src/core/logger'
import { extractFormulaRefs } from '../../src/multitable/formula-references'
import { parseRelationAggregationCall } from '../../src/multitable/relation-aggregation'
import { strictRevocationSource } from '../../src/security-events/validation'
import { approvalDetailPath } from '../../src/services/approval-remind-notification'
import { batchPostPath } from '../../src/services/approval-batch-inbox'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'
import {
  installMultiOrgRecorder, isDisposableDatabase, readMissingOrgCounts, RECORD_MISSING_ORG_FUNCTION, reportOfDatabase,
  SECOND_ORG, watchClients, type RecordedWrite,
} from '../multi-org/recorder'
import { censusScope, functionInsertSites } from '../org-isolation/insert-sites'
import { FUNCTION_INSERT_SITES } from '../org-isolation/manifests/insert-sites'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-hard-rule-scanner.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_scan_${randomUUID().replace(/-/g, '').slice(0, 12)}`

const A = 'mo-h0-a'
const B = 'mo-h0-b'

/** The tables a later slice gives an organization column (the manifest's "org_id (to add)"). */
const COLUMNS_TO_ADD = Object.entries(HARD_RULE_SPEC.tables)
  .flatMap(([table, org]) => (org.via === 'column' && org.addedBy ? [{ table, column: org.column, slice: org.addedBy }] : []))

type Row = Record<string, unknown>
type Plant = { violations?: number; dangling?: number; unresolved?: number; listed?: number }

/** Plants rows: the minimum a check can see, with every constraint of the scratch database out of the way. */
class Seeder {
  private serial = 0
  constructor(
    private readonly client: Client,
    private readonly catalog: ScanCatalog,
    private readonly keys: ReadonlyMap<string, string[]>,
    private readonly enums: ReadonlyMap<string, string>,
    private readonly generated: ReadonlySet<string>,
  ) {}

  private type(table: string, column: string): string {
    const type = this.catalog.get(table)?.get(column)
    if (!type) throw new Error(`no column ${table}.${column}`)
    return type
  }

  value(type: string): unknown {
    const n = ++this.serial
    if (type === 'uuid') return randomUUID()
    if (type === 'text' || type === 'varchar' || type === 'bpchar') return `h0-${n}`
    if (/^(int[248]|numeric|float[48])$/.test(type)) return n
    if (type === 'bool') return false
    // Now: partitioned tables have partitions for the current period only.
    if (type.startsWith('timestamp') || type === 'date') return new Date().toISOString()
    if (type === 'json' || type === 'jsonb') return '{}'
    if (type.startsWith('_')) return []
    const label = this.enums.get(type)
    if (label !== undefined) return label
    throw new Error(`no value for type ${type}`)
  }

  /** Inserts the row and returns it as stored (generated columns included). A row already there is returned as it is. */
  async insert(table: string, row: Row): Promise<Row> {
    for (const column of this.keys.get(table) ?? []) if (!(column in row)) row[column] = this.value(this.type(table, column))
    const columns = Object.keys(row).filter(column => !this.generated.has(`${table}.${column}`))
    const holes = columns.map((column, i) => `$${i + 1}::${this.type(table, column).replace(/^_(.*)$/, '$1[]')}`)
    // A second plant can meet a one-row-per-organization key (a "head" row): that row is already what is needed.
    await this.client.query('SAVEPOINT plant')
    try {
      const stored = await this.client.query(
        `INSERT INTO public."${table}" (${columns.map(c => `"${c}"`).join(', ')}) OVERRIDING SYSTEM VALUE VALUES (${holes.join(', ')}) RETURNING *`,
        columns.map(column => row[column]),
      )
      await this.client.query('RELEASE SAVEPOINT plant')
      return stored.rows[0]
    } catch (error) {
      await this.client.query('ROLLBACK TO SAVEPOINT plant')
      if ((error as { code?: string }).code !== '23505') throw error
      const keys = this.keys.get(table) ?? []
      const there = await this.client.query(
        `SELECT * FROM public."${table}" WHERE ${keys.map((key, i) => `"${key}" = $${i + 1}`).join(' AND ')}`,
        keys.map(key => row[key]),
      )
      return there.rows[0] ?? row
    }
  }

  keyColumn(table: string, referring: string): string {
    const key = scanKeyColumn(this.catalog.get(table)!, table, referring)
    if (!key) throw new Error(`no key for ${table} (${referring})`)
    return key
  }

  /** A row of `table` that belongs to `org`, through its organization column or a parent planted for it. */
  async row(table: string, org: string, over: Row = {}, depth = 0): Promise<Row> {
    const spec = HARD_RULE_SPEC.tables[table]
    const row: Row = {}
    for (const column of this.keys.get(table) ?? []) row[column] = this.value(this.type(table, column))
    if (spec?.via === 'column') row[spec.column] = org
    if (spec?.via === 'parent' && depth < 8) {
      // The variant (approval notices) is not planted: an ordinary row follows the parent chain.
      const parentKeys = spec.on.map(([child, column]) => [child, column ?? this.keyColumn(spec.parent, child)] as const)
      const preset: Row = {}
      for (const [child, column] of parentKeys) if (child in over) preset[column] = over[child]
      const parent = await this.row(spec.parent, org, preset, depth + 1)
      for (const [child, column] of parentKeys) {
        if (parent[column] == null) parent[column] = await this.set(spec.parent, parent, column)
        row[child] = parent[column]
      }
    }
    return this.insert(table, { ...row, ...over })
  }

  private async set(table: string, row: Row, column: string): Promise<unknown> {
    const value = this.value(this.type(table, column))
    const keys = this.keys.get(table)!
    await this.client.query(
      `UPDATE public."${table}" SET "${column}" = $1 WHERE ${keys.map((key, i) => `"${key}" = $${i + 2}`).join(' AND ')}`,
      [value, ...keys.map(key => row[key])],
    )
    return value
  }

  async person(orgs: string[]): Promise<string> {
    // Digits only: some legacy columns that hold a user id are integers.
    const id = String(900_000 + ++this.serial)
    await this.insert('users', { id })
    for (const org of orgs) await this.insert('user_orgs', { user_id: id, org_id: org, is_active: true })
    return id
  }

  /** The value a column of `table` holds to say `value`: wrapped for array and JSON columns. */
  wrap(table: string, column: string, value: unknown): unknown {
    const type = this.type(table, column)
    if (type.startsWith('_')) return [value]
    if (type === 'json' || type === 'jsonb') return JSON.stringify([value])
    return value
  }
}

type Step = { key?: string; array?: boolean; any?: boolean; keys?: boolean; filter?: [string, string] }

/** The steps of a jsonpath written in scan-json-paths.ts. */
function steps(jsonPath: string): Step[] {
  const out: Step[] = []
  let rest = jsonPath.slice(1)
  while (rest.length) {
    let m: RegExpMatchArray | null
    if ((m = rest.match(/^\.keyvalue\(\)(?: \? \(@\.key != "[^"]+"\))?\.key/))) out.push({ keys: true })
    else if ((m = rest.match(/^ \? \(@\.(\w+) == "([^"]+)"\)/))) out.push({ filter: [m[1], m[2]] })
    else if ((m = rest.match(/^ \? \(!\(exists\(@\.\w+\)\) \|\| @\.\w+ != "[^"]+"\)/))) {
      // "not a role node": a node that does not say its type satisfies it, so the document needs no step for it.
    }
    else if ((m = rest.match(/^\.\*\*/))) out.push({ any: true })
    else if ((m = rest.match(/^\.\*/))) out.push({ any: true })
    else if ((m = rest.match(/^\.(\w+)/))) out.push({ key: m[1] })
    else if ((m = rest.match(/^\[(\*|\d+)\]/))) out.push({ array: true })
    else throw new Error(`jsonpath step not understood: ${jsonPath} at ${rest}`)
    rest = rest.slice(m[0].length)
  }
  return out
}

/** A document in which `jsonPath` finds exactly `value`. */
function documentFor(jsonPath: string, value: string): unknown {
  let doc: unknown = value
  for (const step of steps(jsonPath).reverse()) {
    // A filter reads the object the following steps built: give it the property it asks for.
    if (step.filter) doc = { ...(doc as object), [step.filter[0]]: step.filter[1] }
    else if (step.keys) doc = { [doc as string]: 'x' }
    else if (step.any) doc = { anyKey: doc }
    else if (step.array) doc = [doc]
    else doc = { [step.key!]: doc }
  }
  return doc
}

suite('MO-H0 hard-rule scan', () => {
  let admin: Pool
  let client: Client
  let scratchUrl = ''

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    scratchUrl = parsed.toString()
    const env = { ...process.env, DATABASE_URL: scratchUrl }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    client = new Client({ connectionString: scratchUrl })
    await client.connect()
    await client.query('SET jit = off')
  }, 300_000)

  afterAll(async () => {
    await client?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-hard-rule-scanner', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  const query = (sql: string, params?: unknown[]) => client.query(sql, params as unknown[])

  describe('the schema as shipped', () => {
    it('runs the inbox checks in full, now that a sheet has the organization of its base', async () => {
      const catalog = await readScanCatalog(query)
      for (const id of ['p-live:meta_record_subscription_notifications.user_id',
        ...['record_id', 'sheet_id', 'comment_id', 'revision_id'].map(column => `x:meta_record_subscription_notifications.${column}`)]) {
        const check = HARD_RULE_SPEC.checks.find(c => c.id === id)!
        expect(await runHardRuleCheck(query, HARD_RULE_SPEC, catalog, check), id).toMatchObject({ state: 'ran', partial: false })
      }
    })

    it('runs every check or names the organization column a later slice adds, without a database error', async () => {
      const report = await readHardRuleScan(query)
      expect(report.ran + Object.values(report.pending).reduce((sum, n) => sum + n, 0)).toBe(report.checks)
      expect(report.checks).toBe(HARD_RULE_SPEC.checks.length)
      // Only the slices that add an organization column (or compare through one) may be waited for.
      const slices = new Set([...COLUMNS_TO_ADD.map(c => c.slice), ...HARD_RULE_SPEC.checks.map(c => c.owner)])
      expect(Object.keys(report.pending).filter(slice => !slices.has(slice))).toEqual([])
      expect(report.pending['MO-H1']).toBeUndefined()
      expect(report.clean).toBe(false)
      expect(report.violations).toBe(0)
    }, 120_000)

    it('has every column the checks read, except the ones still being written', async () => {
      // A pending check keeps the scan from ever being clean. A column belongs here only while its migration is on its way.
      // The approval columns come with MO-H7a.
      const awaited: string[] = [
        'approval_delegations.org_id', 'approval_templates.org_attribution', 'approval_templates.org_id',
      ]
      const catalog = await readScanCatalog(query)
      const missing = HARD_RULE_SPEC.checks.flatMap(check => {
        const built = buildHardRuleCheck(HARD_RULE_SPEC, catalog, check)
        return 'missing' in built ? [built.missing] : []
      })
      // (A JSON check that has nothing to compare without such a column names itself.)
      expect([...new Set(missing)].filter(name => /^\w+\.\w+$/.test(name)).sort()).toEqual(awaited)
      // With them nothing else stands in the way of a clean scan.
      await client.query('BEGIN')
      try {
        for (const [table, column] of awaited.map(name => name.split('.'))) await client.query(`ALTER TABLE ${table} ADD COLUMN ${column} text`)
        expect(await readHardRuleScan(query)).toMatchObject({ pending: {}, partial: 0, findings: [], clean: true })
      } finally {
        await client.query('ROLLBACK')
      }
    }, 120_000)

    it('is not part of the readiness report by itself, and reports counts only', async () => {
      expect((await readReadiness(query)).hardRules).toBeNull()
      const report = await readHardRuleScan(query)
      expect(Object.keys(report).sort()).toEqual(
        ['checks', 'clean', 'dangling', 'findings', 'incomplete', 'listed', 'partial', 'pending', 'ran', 'unfinished', 'unresolved', 'violations'])
      for (const finding of report.findings) {
        expect(Object.keys(finding).sort()).toEqual(['dangling', 'id', 'listed', 'owner', 'unresolved', 'vectors', 'violations'])
      }
    }, 120_000)

    it('is not clean when a check could compare only some kinds of object', async () => {
      // `any` looks a value up in every object table, including one that has no organization column yet.
      const spec: ScanSpec = { tables: HARD_RULE_SPEC.tables, anchors: {}, nothingToCompare: {}, checks: [
        { id: 'json:approval_instances.metadata', kind: 'json', table: 'approval_instances', column: 'metadata', owner: 'MO-H6a', paths: [['$.x', 'any']] },
      ] }
      await client.query('BEGIN')
      try {
        await client.query('ALTER TABLE approval_templates DROP COLUMN org_id CASCADE')
        expect(await readHardRuleScan(query, spec)).toMatchObject({ checks: 1, ran: 1, partial: 1, violations: 0, clean: false })
      } finally {
        await client.query('ROLLBACK')
      }
    }, 60_000)
  })

  describe('a chat destination of one sheet, now that a sheet has the organization of its base', () => {
    it('is compared instead of waiting for a column', async () => {
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'x:dingtalk_group_deliveries.destination_id')!
      expect(await runHardRuleCheck(query, HARD_RULE_SPEC, await readScanCatalog(query), check))
        .toMatchObject({ state: 'ran', partial: false })
    }, 60_000)
  })

  describe('insert census: the functions the migrations leave behind', () => {
    async function functionSites(): Promise<string[]> {
      const functions = await client.query(`SELECT n.nspname || '.' || p.proname AS name, p.prosrc FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~* 'insert\\s+into'`)
      return functionInsertSites(functions.rows.map(row => ({ name: row.name, body: row.prosrc })), censusScope(TABLE_CLASSES))
    }
    const unregistered = async (): Promise<string[]> => (await functionSites()).filter(site => !(site in FUNCTION_INSERT_SITES))

    it('lists every insert of a function into an organization-owned table with where the organization comes from', async () => {
      expect(await functionSites()).toEqual(Object.keys(FUNCTION_INSERT_SITES).sort())
      for (const [site, row] of Object.entries(FUNCTION_INSERT_SITES)) expect(row.owner, site).toBe(TABLE_CLASSES[site.split(' | ')[1]].owner)
    })

    it('turns red for a new function that inserts, into a quoted or a run-time target', async () => {
      await client.query('BEGIN')
      try {
        await client.query(`CREATE FUNCTION public.h0_planted() RETURNS void LANGUAGE plpgsql AS $$
          BEGIN
            INSERT INTO "public"."meta_sheets" (id) VALUES ('x');
            EXECUTE format('INSERT INTO %I (id) VALUES (1)', 'x');
          END $$`)
        expect((await unregistered()).map(site => site.replace(/ \| [0-9a-f]{8}$/, '')))
          .toEqual(['public.h0_planted | ?', 'public.h0_planted | meta_sheets'])
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('turns red for a second insert into a table a registered function already inserts into', async () => {
      await client.query('BEGIN')
      try {
        const found = await client.query(`SELECT pg_get_functiondef(p.oid) AS definition, p.prosrc FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'mo' AND p.proname = 'mo_ods_note'`)
        const { definition, prosrc } = found.rows[0]
        // The same statement twice: one site per statement, so the copy is a new one.
        await client.query(definition.replace(prosrc, () => `${prosrc};${prosrc}`))
        expect(await unregistered()).toEqual([expect.stringMatching(
          /^mo\.mo_ods_note \| org_directory_source_shadow_log \| [0-9a-f]{8}~2$/)])
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  describe('the scan runner', () => {
    const counted = (violations: string, from = ''): string =>
      `SELECT ${violations} AS violations, 0 AS dangling, 0 AS unresolved, 0 AS listed ${from}`
    const one = (id: string, sql: string): ScanCheck => ({ id, kind: 'sql', owner: 'MO-H0', needs: [], sql })
    const specOf = (...checks: ScanCheck[]): ScanSpec => ({ tables: {}, anchors: {}, checks, nothingToCompare: {} })
    const fast = one('t:fast', counted('0'))
    const slow = one('t:slow', counted('0', 'FROM pg_sleep(30)'))
    /** Backends the runner has on the scratch database, with `filter` over pg_stat_activity. */
    const backends = async (filter = 'true'): Promise<number> => Number((await client.query(
      `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'metasheet-hard-rule-scan' AND ${filter}`,
    )).rows[0].n)
    async function until(met: () => Promise<boolean>): Promise<void> {
      for (let i = 0; i < 100; i += 1) {
        if (await met()) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error('condition not met within 10 s')
    }

    // The runner reads the application's own connection settings.
    beforeAll(() => { vi.stubEnv('DATABASE_URL', scratchUrl) })
    afterAll(() => { vi.unstubAllEnvs() })

    it('runs on a connection of its own: one repeatable-read, read-only snapshot without JIT', async () => {
      const settings = `CASE WHEN current_setting('jit') = 'off' AND current_setting('transaction_read_only') = 'on'
        AND current_setting('transaction_isolation') = 'repeatable read'
        AND current_setting('application_name') = 'metasheet-hard-rule-scan' THEN 0 ELSE 1 END`
      expect(await runHardRuleScan({ spec: specOf(one('t:settings', counted(settings))) }))
        .toMatchObject({ checks: 1, ran: 1, incomplete: 0, violations: 0, clean: true })
    }, 60_000)

    it('reports a check its limit cut short as incomplete, and runs the ones after it', async () => {
      expect(await runHardRuleScan({ spec: specOf(slow, fast), budget: { checkMs: 200 } }))
        .toMatchObject({ checks: 2, ran: 1, incomplete: 1, unfinished: ['t:slow'], clean: false })
    }, 60_000)

    // Every check ran in full: what the counts say decides, and only a listed signature leaves the report clean.
    it.each([
      ['a violation', [1, 0, 0, 0], false], ['a dangling reference', [0, 1, 0, 0], false], ['an unresolved row', [0, 0, 1, 0], false],
      ['a listed signature only', [0, 0, 0, 1], true], ['nothing', [0, 0, 0, 0], true],
    ] as const)('after a complete scan that found %s (%s), clean is %s', async (_name, [violations, dangling, unresolved, listed], clean) => {
      const found = one('t:found', `SELECT ${violations} AS violations, ${dangling} AS dangling, ${unresolved} AS unresolved, ${listed} AS listed`)
      expect(await runHardRuleScan({ spec: specOf(found, fast) }))
        .toMatchObject({ checks: 2, ran: 2, partial: 0, incomplete: 0, violations, dangling, unresolved, listed, clean })
    }, 60_000)

    it('starts no check once the total budget is spent', async () => {
      expect(await runHardRuleScan({ spec: specOf(fast, fast), budget: { totalMs: 0 } }))
        .toMatchObject({ checks: 2, ran: 0, incomplete: 2, unfinished: ['t:fast', 't:fast'], clean: false })
    }, 60_000)

    it('refuses to run beside another scan of the same database, and runs once that one is done', async () => {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [HARD_RULE_SCAN_LOCK])
      try {
        await expect(runHardRuleScan({ spec: specOf(fast) })).rejects.toBeInstanceOf(HardRuleScanBusyError)
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [HARD_RULE_SCAN_LOCK])
      }
      expect((await runHardRuleScan({ spec: specOf(fast) })).ran).toBe(1)
    }, 60_000)

    it('cancels the statement in flight when its caller goes away, and leaves no backend behind', async () => {
      const gone = new AbortController()
      const running = runHardRuleScan({ spec: specOf(slow), budget: { checkMs: 60_000 }, signal: gone.signal })
      const outcome = expect(running).rejects.toBeInstanceOf(HardRuleScanCancelledError)
      await until(async () => (await backends(`state = 'active' AND query LIKE '%pg_sleep%'`)) === 1)
      const aborted = Date.now()
      gone.abort()
      await outcome
      // Far sooner than the 30 s the statement would have slept.
      expect(Date.now() - aborted).toBeLessThan(15_000)
      await until(async () => (await backends()) === 0)
    }, 60_000)

    // A cancel names a server process. Behind a transaction pooler that process serves other callers once this
    // transaction ends, so a request that is slow to arrive must still arrive before then.
    it.each([
      ['the check in flight is the last one', 1, ['cancel arrived', 'commit', 'release']],
      ['there is a check left to start', 2, ['cancel arrived', 'release']],
    ] as const)('holds its transaction until the cancel it sent is over, when %s', async (_name, checks, order) => {
      const events: string[] = []
      const scans = new WeakSet<Client>()
      const send = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<unknown>
      const close = Client.prototype.end as (this: Client) => Promise<void>
      const sent = vi.spyOn(Client.prototype, 'query').mockImplementation(async function (this: Client, ...args: unknown[]) {
        const sql = String(args[0])
        if (sql.startsWith('BEGIN ISOLATION LEVEL REPEATABLE READ')) scans.add(this)
        if (scans.has(this) && sql === 'COMMIT') events.push('commit')
        if (!sql.includes('pg_cancel_backend')) return send.apply(this, args)
        await new Promise(resolve => setTimeout(resolve, 2_500))
        const result = await send.apply(this, args)
        events.push('cancel arrived')
        return result
      } as never)
      const closed = vi.spyOn(Client.prototype, 'end').mockImplementation(function (this: Client) {
        if (scans.has(this)) events.push('release')
        return close.apply(this)
      } as never)
      try {
        const brief = one('t:brief', counted('0', 'FROM pg_sleep(1)'))
        const gone = new AbortController()
        const running = runHardRuleScan({ spec: specOf(...[brief, fast].slice(0, checks)), signal: gone.signal })
        const outcome = running.catch(() => undefined)
        await until(async () => (await backends(`state = 'active' AND query LIKE '%pg_sleep%'`)) === 1)
        gone.abort()
        await outcome
        await until(async () => events.includes('cancel arrived'))
        expect(events).toEqual(order)
      } finally {
        sent.mockRestore()
        closed.mockRestore()
      }
    }, 60_000)

    // The wait for an answer is bounded, so a request can be sent and still run after it. The process it names must then
    // serve nobody else.
    it.each([
      ['the check in flight is the last one', 1],
      ['there is a check left to start', 2],
    ] as const)('ends its own server process when the cancel it sent is not answered in time, when %s', async (_name, checks) => {
      const events: string[] = []
      let next = 'never given back'
      const scans = new WeakSet<Client>()
      const send = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<unknown>
      const close = Client.prototype.end as (this: Client) => Promise<void>
      const sent = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
        const sql = String(args[0])
        if (sql.startsWith('BEGIN ISOLATION LEVEL REPEATABLE READ')) scans.add(this)
        if (scans.has(this) && sql === 'COMMIT') events.push('commit')
        // The server has the request, and runs it three seconds after the scan stopped waiting.
        if (sql.includes('pg_cancel_backend')) return send.apply(this, ['SELECT pg_sleep(8), pg_cancel_backend($1)', args[1]])
        return send.apply(this, args)
      } as never)
      const closed = vi.spyOn(Client.prototype, 'end').mockImplementation(async function (this: Client) {
        // What a transaction pooler does with a process given back: the next caller gets it, if it is still there.
        if (scans.has(this)) {
          next = await send.apply(this, ['SELECT pg_sleep(6)']).then(() => 'ran', (error: { code?: string }) => error.code ?? 'gone')
        }
        return close.apply(this)
      } as never)
      try {
        const brief = one('t:brief', counted('0', 'FROM pg_sleep(1)'))
        const gone = new AbortController()
        const running = runHardRuleScan({ spec: specOf(...[brief, fast].slice(0, checks)), signal: gone.signal })
        const outcome = expect(running).rejects.toBeInstanceOf(HardRuleScanCancelledError)
        await until(async () => (await backends(`state = 'active' AND query LIKE '%pg_sleep(1)%'`)) === 1)
        gone.abort()
        await outcome
        expect(events).toEqual([])
        // Neither ran on it nor was cancelled there: it is gone.
        expect(['ran', '57014', 'never given back']).not.toContain(next)
        await until(async () => (await backends()) === 0)
      } finally {
        sent.mockRestore()
        closed.mockRestore()
      }
    }, 60_000)

    // Ending its own process breaks the connection, which is expected. A refusal is not, and must not pass in silence.
    it.each([
      ['the server refuses', () => Promise.reject(Object.assign(new Error('permission denied'), { code: '42501' })), 'SQLSTATE 42501'],
      ['the server answers that it did not', () => Promise.resolve([{ rows: [] }, { rows: [{ ended: false }] }]), 'did not end the process'],
      ['the connection breaks', () => Promise.reject(new Error('Connection terminated unexpectedly')), null],
      ['the server says it was told to end', () => Promise.reject(Object.assign(new Error('terminating'), { code: '57P01' })), null],
    ] as const)('after an unanswered cancel, when %s, logs what was not expected', async (_name, answer, logged) => {
      const send = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<unknown>
      const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      const sent = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
        const sql = String(args[0])
        if (sql.includes('pg_cancel_backend')) return Promise.reject(new Error('Query read timeout'))
        if (sql.includes('pg_terminate_backend')) return answer()
        return send.apply(this, args)
      } as never)
      try {
        const gone = new AbortController()
        const running = runHardRuleScan({ spec: specOf(one('t:brief', counted('0', 'FROM pg_sleep(1)'))), signal: gone.signal })
        const outcome = expect(running).rejects.toBeInstanceOf(HardRuleScanCancelledError)
        await until(async () => (await backends(`state = 'active' AND query LIKE '%pg_sleep(1)%'`)) === 1)
        gone.abort()
        await outcome
        const messages = errors.mock.calls.map(call => String(call[0])).filter(message => message.includes('cancel request'))
        if (logged === null) expect(messages).toEqual([])
        else expect(messages).toEqual([expect.stringContaining(logged)])
        await until(async () => (await backends()) === 0)
      } finally {
        sent.mockRestore()
        errors.mockRestore()
      }
    }, 60_000)

    it('serves the real route through the default connection settings while other reads go on', async () => {
      vi.resetModules()
      const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      const app = express()
      app.use((req, _res, next) => { Object.assign(req, { user: { id: 'h0-platform-admin', role: 'admin' } }); next() })
      app.use('/api/admin/directory', adminDirectoryRouter())
      const server = app.listen(0)
      try {
        await new Promise(resolve => server.once('listening', resolve))
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/directory`
        const [scan, sources] = await Promise.all([fetch(`${base}/sources/readiness?scan=hard-rules`), fetch(`${base}/sources`)])
        expect(sources.status).toBe(200)
        expect(scan.status).toBe(200)
        const { data } = await scan.json() as { data: { hardRules: HardRuleReport } }
        expect(data.hardRules).toMatchObject({ checks: HARD_RULE_SPEC.checks.length, incomplete: 0 })
        expect(data.hardRules.ran).toBeGreaterThan(0)
      } finally {
        server.close()
        await poolManager.get().getInternalPool().end()
      }
    }, 120_000)
  })

  describe('the 54 vectors of A.3', () => {
    it('each names checks that exist, or says why nothing is counted', () => {
      const ids = new Set(HARD_RULE_SPEC.checks.map(check => check.id))
      expect(Object.keys(HARD_RULE_VECTORS)).toEqual(Array.from({ length: 54 }, (_, i) => `V-${String(i + 1).padStart(2, '0')}`))
      for (const [name, vector] of Object.entries(HARD_RULE_VECTORS)) {
        if ('none' in vector) expect(vector.none.length, name).toBeGreaterThan(20)
        else {
          expect(vector.checks.length, name).toBeGreaterThan(0)
          expect(vector.checks.filter(id => !ids.has(id)), name).toEqual([])
        }
      }
      // Every hand-written check counts for the vector it is named after.
      for (const check of HARD_RULE_EXTRA_CHECKS) expect(vectorsOfCheck(check.id)).toContain(check.id.slice(2, 6))
    })
  })

  describe('every check counts its planted violation', () => {
    let catalog: ScanCatalog
    let seeder: Seeder

    beforeAll(async () => {
      for (const { table, column } of COLUMNS_TO_ADD) await client.query(`ALTER TABLE public."${table}" ADD COLUMN IF NOT EXISTS "${column}" text`)
      // MO-H12 gives the two audit tables their attribution, MO-H7a the templates.
      for (const table of ['audit_logs', 'operation_audit_logs', 'approval_templates']) {
        await client.query(`ALTER TABLE public."${table}" ADD COLUMN IF NOT EXISTS org_attribution text`)
      }
      // A scanned column the database computes from others is planted directly.
      const computed = await client.query(`SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND is_generated = 'ALWAYS'`)
      const scanned = new Set(HARD_RULE_SPEC.checks.map(check => `${check.table}.${check.column}`))
      for (const row of computed.rows) {
        if (scanned.has(`${row.table_name}.${row.column_name}`)) await client.query(`ALTER TABLE public."${row.table_name}" ALTER COLUMN "${row.column_name}" DROP EXPRESSION`)
      }
      // Constraints out of the way: one planted row needs no parents it is not testing.
      const checks = await client.query(`SELECT c.conrelid::regclass::text AS tbl, c.conname FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE c.contype IN ('c', 'x') AND n.nspname = 'public' AND r.relkind IN ('r', 'p') AND c.coninhcount = 0`)
      for (const row of checks.rows) await client.query(`ALTER TABLE ${row.tbl} DROP CONSTRAINT "${row.conname}"`)
      const notNull = await client.query(`SELECT r.oid::regclass::text AS tbl, a.attname FROM pg_attribute a
        JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public' AND r.relkind IN ('r', 'p') AND NOT r.relispartition AND a.attnum > 0 AND a.attnotnull
          AND NOT a.attisdropped AND a.attidentity = ''
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = r.oid AND i.indisprimary AND a.attnum = ANY (i.indkey))`)
      for (const row of notNull.rows) await client.query(`ALTER TABLE ${row.tbl} ALTER COLUMN "${row.attname}" DROP NOT NULL`)
      await client.query(`SET session_replication_role = replica`)
      await client.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test'), ($2, 'backfill', 'test')`, [A, B])
      catalog = await readScanCatalog(query)
      const keys = new Map<string, string[]>()
      const primary = await client.query(`SELECT r.relname AS tbl, a.attname FROM pg_index i
        JOIN pg_class r ON r.oid = i.indrelid JOIN pg_namespace n ON n.oid = r.relnamespace
        JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = ANY (i.indkey)
        WHERE i.indisprimary AND n.nspname = 'public'`)
      for (const row of primary.rows) keys.set(row.tbl, [...(keys.get(row.tbl) ?? []), row.attname])
      const labels = await client.query(`SELECT t.typname, min(e.enumlabel) AS label FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY 1`)
      const generated = await client.query(`SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND is_generated = 'ALWAYS'`)
      seeder = new Seeder(client, catalog, keys, new Map(labels.rows.map(row => [row.typname, row.label])),
        new Set(generated.rows.map(row => `${row.table_name}.${row.column_name}`)))
    }, 300_000)

    async function count(check: ScanCheck): Promise<HardRuleCounts> {
      const run = await runHardRuleCheck(query, HARD_RULE_SPEC, catalog, check)
      if (run.state !== 'ran') throw new Error(`${check.id} did not run: ${run.state === 'pending' ? run.missing : run.state}`)
      expect(run.partial, `${check.id} compared only some kinds`).toBe(false)
      return run.counts
    }

    /** The counts a plant adds, then undone. */
    async function planted(check: ScanCheck, plant: () => Promise<void>): Promise<HardRuleCounts> {
      await client.query('BEGIN')
      try {
        const before = await count(check)
        await plant()
        const after = await count(check)
        return {
          violations: after.violations - before.violations, dangling: after.dangling - before.dangling,
          unresolved: after.unresolved - before.unresolved, listed: after.listed - before.listed,
        }
      } finally {
        await client.query('ROLLBACK')
      }
    }

    /**
     * One case per way a check can go wrong: `plant(org)` puts the referenced side in `org` while the row is in A.
     * Planted in B it must be counted, planted in A it must count nothing at all.
     */
    async function proves(check: ScanCheck, plant: (other: string) => Promise<void>, expected: Plant = { violations: 1 }): Promise<void> {
      const bad = await planted(check, () => plant(B))
      if (check.kind === 'x' && check.history) expected = { listed: 1 }
      if (check.kind === 'x' && check.history) expect(bad, `${check.id}: history holds nothing up`).toMatchObject({ violations: 0, dangling: 0, unresolved: 0 })
      for (const [name, n] of Object.entries(expected)) expect(bad[name as keyof HardRuleCounts], `${check.id}: ${name}`).toBeGreaterThanOrEqual(n)
      const good = await planted(check, () => plant(A))
      // A JSON document can be read by several paths of one row, so only what crosses organizations is compared there.
      if (check.kind === 'json') expect(good, `${check.id}: the same plant inside one organization`).toMatchObject({ violations: 0, unresolved: 0 })
      else expect(good, `${check.id}: the same plant inside one organization`).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    }

    const hasOrg = (table: string): boolean => HARD_RULE_SPEC.tables[table]?.via !== 'none' && HARD_RULE_SPEC.tables[table] !== undefined
    const chainColumns = (table: string): string[] => {
      const org = HARD_RULE_SPEC.tables[table]
      return org?.via === 'parent' ? org.on.map(([child]) => child) : org?.via === 'column' ? [org.column] : []
    }
    /** The organization a row of a global table is judged by: its sibling references or its anchor person. */
    const siblingsOf = (check: ScanCheck) => HARD_RULE_SPEC.checks.filter((other): other is Extract<ScanCheck, { kind: 'x' }> =>
      other.kind === 'x' && other.table === check.table && other.column !== check.column && other.target.kind === 'table'
      && hasOrg((other.target as Extract<ScanTarget, { kind: 'table' }>).table))

    async function targetRow(target: Extract<ScanTarget, { kind: 'table' }>, column: string, org: string): Promise<Record<string, unknown>> {
      const pairs = scanIdentifyingPairs(target.table, target.on).map(([local, remote]) => [local, remote ?? seeder.keyColumn(target.table, local)] as const)
      const over: Row = {}
      // A key the database generates (a "live id") is read back from the stored row, not chosen; a key column that is
      // the target's organization takes the organization of the plant.
      const spec = HARD_RULE_SPEC.tables[target.table]
      for (const [, remote] of pairs) if (!(spec?.via === 'column' && spec.column === remote)) over[remote] = seeder.value(catalog.get(target.table)!.get(remote)!)
      const row = target.table === 'orgs' ? { org_id: org } : await seeder.row(target.table, org, over)
      const values: Record<string, unknown> = {}
      for (const [local, remote] of pairs) values[local] = row[remote]
      values[column] ??= row[pairs[0][1]]
      return values
    }

    /** A row of the check's table in organization A (or with no organization of its own) holding `values`. */
    async function source(check: ScanCheck, values: Row): Promise<void> {
      const over: Row = {}
      for (const [column, value] of Object.entries(values)) over[column] = seeder.wrap(check.table, column, value)
      await seeder.row(check.table, A, over)
    }

    async function object(table: string, org: string): Promise<string> {
      const key = seeder.keyColumn(table, 'id')
      const row = await seeder.row(table, org, { [key]: seeder.value(catalog.get(table)!.get(key)!) })
      return String(row[key])
    }

    const orgChecks = HARD_RULE_SPEC.checks.filter((c): c is Extract<ScanCheck, { kind: 'org' }> => c.kind === 'org')
    it.each(orgChecks.map(c => [c.id, c] as const))('%s', async (_id, check) => {
      // A registered organization is fine; an unregistered one is not.
      const bad = await planted(check, async () => { await seeder.insert(check.table, { [check.column]: 'mo-h0-unregistered' }) })
      expect(bad.violations).toBe(1)
      const good = await planted(check, async () => { await seeder.insert(check.table, { [check.column]: A }) })
      expect(good).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    })

    it.each([
      ['elearning_onboarding_batches', 'assignment_id', 'elearning_assignments'],
      ['elearning_onboarding_followups', 'assignment_id', 'elearning_assignments'],
      ['elearning_onboarding_rules', 'course_version_id', 'elearning_course_versions'],
    ] as const)('checks a registered organization against the onboarding parent of %s', async (table, column, parent) => {
      // The scratch schema allows an inconsistent import that the composite FK normally rejects.
      await proves(checkOf(`org:${table}.org_id`), async org => {
        await seeder.insert(table, { org_id: A, [column]: await object(parent, org) })
      })
    })

    const referenceChecks = HARD_RULE_SPEC.checks.filter((c): c is Extract<ScanCheck, { kind: 'x' }> => c.kind === 'x')
    it.each(referenceChecks.map(c => [c.id, c] as const))('%s', async (_id, check) => {
      const { target } = check
      const ownOrg = hasOrg(check.table)
      const sibling = siblingsOf(check)[0]
      /** Puts an organization A sibling beside the reference when the row's own table has none. */
      const beside = async (): Promise<Row> => {
        if (ownOrg || !sibling) return {}
        const t = sibling.target as Extract<ScanTarget, { kind: 'table' }>
        return targetRow(t, sibling.column, A)
      }

      if (target.kind === 'table') {
        const overlaps = scanIdentifyingPairs(target.table, target.on).some(([column]) => chainColumns(check.table).includes(column))
        if (overlaps || !hasOrg(target.table) || (!ownOrg && !sibling)) {
          // The reference is what gives the row its organization, or one side has none: only a missing row can be wrong.
          const bad = await planted(check, async () => {
            const over: Row = {}
            for (const [column] of scanIdentifyingPairs(target.table, target.on)) over[column] = seeder.wrap(check.table, column, seeder.value(catalog.get(check.table)!.get(column)!.replace(/^_/, '').replace(/^jsonb?$/, 'text')))
            await seeder.insert(check.table, over)
          })
          expect(bad.dangling, `${check.id}: dangling`).toBeGreaterThanOrEqual(1)
          return
        }
        await proves(check, async other => { await source(check, { ...(await beside()), ...(await targetRow(target, check.column, other)) }) })
        return
      }
      if (target.kind === 'object') {
        await proves(check, async other => { await source(check, { ...(await beside()), [check.column]: await object('meta_sheets', other) }) })
        return
      }
      if (target.kind === 'project-handle') {
        await proves(check, async other => { await source(check, { [check.column]: `${other}:integration-core` }) })
        return
      }
      if (target.kind === 'object-handle') {
        await proves(check, async other => {
          const sheet = await object('meta_sheets', other)
          const handle = `h0-object-${other}`
          const project = 'projectColumn' in target ? 'h0-project' : `${A}:${target.plugin}`
          await seeder.insert('plugin_multitable_object_registry', { sheet_id: sheet, project_id: project, object_id: handle })
          await source(check, { ...('projectColumn' in target ? { [target.projectColumn]: project } : {}), [check.column]: handle })
        })
        return
      }
      if (target.kind === 'shared-handle') {
        await proves(check, async other => {
          await seeder.row(check.table, A, { [check.column]: 'h0-shared' })
          await seeder.row(check.table, other, { [check.column]: 'h0-shared' })
        }, { violations: 2 })
        return
      }
      for (const [value, one] of Object.entries(target.cases)) {
        if (one === null) continue
        await proves(check, async other => {
          if (one.kind === 'person') await source(check, { [target.by]: value, [check.column]: await seeder.person([other]) })
          else if (one.kind === 'table') {
            const [, remote] = one.on[0]
            const id = await targetRow({ ...one, on: [[check.column, remote]] }, check.column, other)
            await source(check, { [target.by]: value, ...id })
          } else throw new Error(`${check.id}: case ${one.kind}`)
        })
      }
    })

    it('counts a kind that no case declares as unresolved, never as nothing', async () => {
      const polymorphic = referenceChecks.filter(check => check.target.kind === 'polymorphic')
      expect(polymorphic.map(check => check.id)).toContain('x:task_notification_deliveries.source_id')
      for (const check of polymorphic) {
        const by = (check.target as Extract<ScanTarget, { kind: 'polymorphic' }>).by
        const found = await planted(check, () => source(check, {
          [by]: 'mo-h0-kind', [check.column]: seeder.value(catalog.get(check.table)!.get(check.column)!),
        }))
        expect(found, check.id).toEqual({ violations: 0, dangling: 0, unresolved: 1, listed: 0 })
      }
    })

    it('lists what became of the rule and the record of a sent message, and holds nothing up for it', async () => {
      const history = referenceChecks.filter(check => check.history)
      expect(history.map(check => check.id).sort()).toEqual(['x:dingtalk_person_deliveries.automation_rule_id', 'x:dingtalk_person_deliveries.record_id'])
      for (const check of history) {
        const target = check.target as Extract<ScanTarget, { kind: 'table' }>
        for (const [name, org, other] of [['gone', A, null], ['elsewhere by now', A, B], ['of a message that says nobody', null, B]] as const) {
          const found = await planted(check, async () => {
            const named = other ? (await targetRow(target, check.column, other))[check.column] : 'h0-gone'
            await seeder.insert(check.table, { org_id: org, [check.column]: named })
          })
          expect(found, `${check.id}: ${name}`).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 1 })
        }
      }
    })

    it('reads the people of a replaced scope revision as history, and of the current one as live', async () => {
      const check = referenceChecks.find(one => one.id === 'x:elearning_scope_revision_rules.subject_ref')!
      const rule = (current: boolean): Promise<HardRuleCounts> => planted(check, async () => {
        const [scope, revision, newer] = [randomUUID(), randomUUID(), randomUUID()]
        // The head first: planting a revision plants a missing head, which would name no current one.
        await seeder.row('elearning_scopes', A, { id: scope, active_revision_id: current ? revision : newer })
        await seeder.row('elearning_scope_revisions', A, { id: revision, scope_id: scope })
        await source(check, { subject_type: 'user', subject_ref: await seeder.person([B]), scope_revision_id: revision })
      })
      expect(await rule(true)).toEqual({ violations: 1, dangling: 0, unresolved: 0, listed: 0 })
      expect(await rule(false)).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 1 })
    })

    const personChecks = HARD_RULE_SPEC.checks.filter((c): c is Extract<ScanCheck, { kind: 'p-live' }> => c.kind === 'p-live')
    it.each(personChecks.map(c => [c.id, c] as const))('%s', async (_id, check) => {
      const anchor = HARD_RULE_SPEC.anchors[check.table]
      const sibling = siblingsOf(check)[0]
      const judged = hasOrg(check.table) || Boolean(anchor && anchor !== check.column) || Boolean(sibling)
      const holding = async (user: string): Promise<void> => {
        let value = user
        if (check.person.kind === 'row') {
          value = String(seeder.value(catalog.get(check.person.table)!.get(check.person.key)!))
          await seeder.insert(check.person.table, { [check.person.key]: value, [check.person.userColumn]: user })
        }
        const over: Row = { [check.column]: value }
        if (check.when) over[check.when.column] = check.when.value
        if (!hasOrg(check.table)) {
          if (anchor && anchor !== check.column) over[anchor] = await seeder.person([A])
          else if (sibling) Object.assign(over, await targetRow(sibling.target as Extract<ScanTarget, { kind: 'table' }>, sibling.column, A))
        }
        await source(check, over)
      }
      // A member of no organization is listed, never a violation.
      const nobody = await planted(check, async () => { await holding(await seeder.person([])) })
      expect(nobody.listed, `${check.id}: listed`).toBe(1)
      expect(nobody.violations).toBe(0)
      if (judged) await proves(check, async other => { await holding(await seeder.person([other])) })
      if (check.group && check.when) {
        await proves(check, async other => {
          const group = await object('platform_member_groups', other)
          await source(check, { [check.column]: group, [check.when!.column]: check.group!.value })
        })
      }
    })

    // The hand-written checks: what each counts, and the same shape inside one organization.
    const sqlCases: Record<string, { bad: () => Promise<void>; good: () => Promise<void>; expected: Plant }> = {
      'v:V-04.sheet-not-recorded': {
        bad: async () => { await seeder.insert('formula_dependencies', { sheet_id: 's', depends_on_sheet_id: null }) },
        good: async () => { await seeder.insert('formula_dependencies', { sheet_id: 's', depends_on_sheet_id: 's' }) },
        expected: { unresolved: 1 },
      },
      'v:V-04.expression': {
        bad: async () => { await formulas(B) },
        good: async () => { await formulas(A) },
        expected: { violations: 2 },
      },
      'v:V-04.expression-of-conversion': {
        bad: async () => { await conversions(B) },
        good: async () => { await conversions(A) },
        expected: { violations: 2 },
      },
      'v:V-18.plugin-table-on-shared-base': {
        bad: async () => { await pluginSheet(B) },
        good: async () => { await pluginSheet('default') },
        expected: { violations: 1 },
      },
      'v:V-29.template-used-by-several-organizations': {
        bad: async () => { await instances([A, B]) },
        good: async () => { await instances([A, A]) },
        expected: { violations: 1 },
      },
      'v:V-36.person-in-several-organizations': {
        bad: async () => { await seeder.person([A, B]) },
        good: async () => { await seeder.person([A]) },
        expected: { violations: 1 },
      },
      'v:V-36.active-person-without-organization': {
        bad: async () => { await seeder.insert('users', { id: 'h0-nobody', is_active: true }) },
        good: async () => { await seeder.insert('users', { id: 'h0-nobody', is_active: false }) },
        expected: { listed: 1 },
      },
      'v:V-36.made-role-without-organization': {
        bad: async () => { await seeder.insert('roles', { id: 'stock-prep_c_0000000a' }) },
        good: async () => {
          await seeder.insert('roles', { id: 'stock-prep_c_0000000b' })
          await seeder.insert('role_home_org', { role_id: 'stock-prep_c_0000000b', org_id: A })
          await seeder.insert('roles', { id: 'h0-catalog-role' })
        },
        expected: { unresolved: 1 },
      },
      'v:V-37.scope-template-spanning-organizations': {
        bad: async () => { await scopeTemplate([A, B]); await scopeTemplate([A], B); await scopeTemplate([], A, B) },
        good: async () => { await scopeTemplate([A, A], A); await scopeTemplate([], B, B) },
        expected: { violations: 3 },
      },
      'v:V-44.legacy-audit-after-switch': {
        bad: async () => { await audit('legacy') },
        good: async () => { await audit('org') },
        expected: { violations: 1 },
      },
      'v:V-14.chart-view-of-another-sheet': {
        bad: async () => { await viewChart('h0-sheet-two') },
        good: async () => { await viewChart('h0-sheet-one') },
        expected: { violations: 1 },
      },
      'v:V-14.chart-field-of-another-sheet': {
        bad: async () => { await fieldChart('h0-sheet-two') },
        good: async () => { await fieldChart('h0-sheet-one') },
        expected: { violations: 1 },
      },
      'v:V-14.panel-chart-or-field-of-another-sheet': {
        bad: async () => { await panel('h0-sheet-two') },
        good: async () => { await panel('h0-sheet-one') },
        expected: { violations: 2 },
      },
      // A revoked token and a purged file need an organization as much as a live one does.
      'v:V-20.token-without-organization': {
        bad: async () => {
          await seeder.insert('multitable_api_tokens', { revoked: false })
          await seeder.insert('multitable_api_tokens', { revoked: true })
        },
        good: async () => {
          await seeder.insert('multitable_api_tokens', { org_id: A, revoked: false })
          await seeder.insert('multitable_api_tokens', { org_id: A, revoked: true })
        },
        expected: { unresolved: 2 },
      },
      'v:V-21.webhook-without-organization': {
        bad: async () => {
          await seeder.insert('multitable_webhooks', { active: true })
          await seeder.insert('multitable_webhooks', { active: false })
        },
        good: async () => {
          await seeder.insert('multitable_webhooks', { org_id: A, active: true })
          await seeder.insert('multitable_webhooks', { org_id: A, active: false })
        },
        expected: { unresolved: 2 },
      },
      'v:V-35.file-without-organization': {
        bad: async () => {
          await seeder.insert('files', {})
          await seeder.insert('files', { blob_purged_at: new Date().toISOString() })
        },
        good: async () => {
          await seeder.insert('files', { org_id: A })
          await seeder.insert('files', { org_id: A, blob_purged_at: new Date().toISOString() })
        },
        expected: { unresolved: 2 },
      },
      'v:V-29.template-attributed-legacy': {
        bad: async () => { await seeder.insert('approval_templates', { org_attribution: 'legacy' }) },
        good: async () => { await seeder.insert('approval_templates', { org_attribution: 'org' }) },
        expected: { violations: 1 },
      },
      'v:V-29.system-template-not-built-in': {
        bad: async () => { await seeder.insert('approval_templates', { org_attribution: 'system', key: 'h0-not-built-in' }) },
        good: async () => { await client.query(`UPDATE approval_templates SET org_attribution = 'system' WHERE id = $1`, [CANCEL_ROUND_TEMPLATE_ID]) },
        expected: { violations: 1 },
      },
    }

    /** Two formulas of A that name a field of `org`, in braces and as an argument of a relation call. */
    async function formulas(org: string, recorded = true): Promise<void> {
      const sheet = await object('meta_sheets', A)
      await seeder.row('meta_fields', org, { id: 'fld_h0-named', type: 'string', property: '{}' })
      for (const [id, expression] of [['fld_h0-sum', '={fld_h0-named}+1+{fld_h0-gone}'], ['fld_h0-rel', '=RELCOUNTIF("fld_h0-gone", "fld_h0-named", "is", 1)']] as const) {
        await seeder.insert('meta_fields', { id, sheet_id: sheet, type: 'formula', property: JSON.stringify({ expression }) })
        if (recorded) await seeder.insert('formula_dependencies', { sheet_id: sheet, field_id: id, depends_on_field_id: 'fld_h0-named', depends_on_sheet_id: sheet })
      }
    }
    /** Two conversions of a field of A, from and to a formula that names a field of `org`; text of another type names none. */
    async function conversions(org: string): Promise<void> {
      const sheet = await object('meta_sheets', A)
      await seeder.row('meta_fields', org, { id: 'fld_h0-named', type: 'string', property: '{}' })
      const formula = ['formula', JSON.stringify({ expression: '={fld_h0-named}+{fld_h0-gone}' })] as const
      const text = ['string', JSON.stringify({ expression: '={fld_h0-named}' })] as const
      for (const [source, target] of [[formula, text], [text, formula]]) {
        await seeder.insert('meta_field_retype_conversions', { convert_revision_id: randomUUID(), sheet_id: sheet, field_id: 'fld_h0-converted', record_count: 0,
          source_type: source[0], source_property: source[1], target_type: target[0], target_property: target[1] })
      }
    }
    /** A chart of `h0-sheet-one` showing a view of `sheet`. */
    async function viewChart(sheet: string): Promise<void> {
      await seeder.insert('meta_views', { id: 'h0-view', sheet_id: sheet })
      await seeder.insert('multitable_charts', { sheet_id: 'h0-sheet-one', view_id: 'h0-view' })
    }
    /** A chart of `h0-sheet-one` grouping by a field of `sheet`. */
    async function fieldChart(sheet: string): Promise<void> {
      await seeder.insert('meta_fields', { id: 'h0-field', sheet_id: sheet })
      await seeder.insert('multitable_charts', { sheet_id: 'h0-sheet-one', data_source: JSON.stringify({ groupByFieldId: 'h0-field', filterValue: 'h0' }) })
    }
    /** A panel of a dashboard of `h0-sheet-one` with a chart and a value field of `sheet`. */
    async function panel(sheet: string): Promise<void> {
      await seeder.insert('meta_fields', { id: 'h0-panel-field', sheet_id: sheet })
      await seeder.insert('multitable_charts', { id: 'h0-panel-chart', sheet_id: sheet })
      await seeder.insert('multitable_dashboards', {
        sheet_id: 'h0-sheet-one', panels: JSON.stringify([{ chartId: 'h0-panel-chart', metricConfig: { valueFieldId: 'h0-panel-field' } }]),
      })
    }

    async function pluginSheet(org: string): Promise<void> {
      const sheet = `h0-plugin-sheet-${org}`
      await seeder.insert('meta_sheets', { id: sheet, base_id: 'base_legacy' })
      await seeder.insert('plugin_multitable_object_registry', { sheet_id: sheet, project_id: `${org}:integration-core`, object_id: 'h0' })
    }
    async function instances(orgs: string[]): Promise<void> {
      const template = randomUUID()
      for (const org of orgs) await seeder.insert('approval_instances', { template_id: template, org_id: org })
    }
    async function scopeTemplate(orgs: string[], ...groupOrgs: string[]): Promise<void> {
      const template = randomUUID()
      for (const org of orgs) {
        const department = await object('directory_departments', org)
        await seeder.insert('delegated_role_scope_template_departments', { template_id: template, directory_department_id: department })
      }
      for (const org of groupOrgs) {
        const group = await object('platform_member_groups', org)
        await seeder.insert('delegated_role_scope_template_member_groups', { template_id: template, group_id: group })
      }
    }
    async function audit(attribution: string): Promise<void> {
      await client.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_at = now() - interval '1 hour' WHERE rule = 'isolation'`)
      await seeder.insert('operation_audit_logs', { org_attribution: attribution, created_at: new Date().toISOString() })
    }

    const sqlChecks = HARD_RULE_SPEC.checks.filter((c): c is Extract<ScanCheck, { kind: 'sql' }> => c.kind === 'sql')
    it('every hand-written count has a seeded case', () => {
      expect(Object.keys(sqlCases).sort()).toEqual(sqlChecks.map(check => check.id).sort())
    })
    it.each(sqlChecks.map(c => [c.id, c] as const))('%s', async (id, check) => {
      const seeded = sqlCases[id]
      const bad = await planted(check, seeded.bad)
      for (const [name, n] of Object.entries(seeded.expected)) expect(bad[name as keyof HardRuleCounts], `${id}: ${name}`).toBe(n)
      const good = await planted(check, seeded.good)
      expect(good, `${id}: the same plant where nothing is wrong`).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    })

    it('lists a formula whose dependencies were never recorded, and holds nothing up for it', async () => {
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'v:V-04.expression')!
      expect(await planted(check, () => formulas(A, false))).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 2 })
      // Text of another function that happens to look like an id names nothing.
      expect(await planted(check, async () => {
        const sheet = await object('meta_sheets', A)
        await seeder.row('meta_fields', B, { id: 'fld_h0-named', type: 'string', property: '{}' })
        await seeder.insert('meta_fields', { id: 'fld_h0-text', sheet_id: sheet, type: 'formula', property: JSON.stringify({ expression: '=CONCAT("fld_h0-named")' }) })
      })).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    })

    it('takes only the arguments of a relation call that are fields, as the parser of formulas does', async () => {
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'v:V-04.expression')!
      const [link, target, match, text] = ['fld_h0-link', 'fld_h0-target', 'fld_h0-match', 'fld_h0-value']
      // The operator and the value compared with are text: they may be spelled like the id of a field.
      for (const [expression, fields] of [
        [`=RELSUMIF("${link}","${target}","${match}","is","${text}")`, [link, target, match]],
        [`= relavgif ( "${link}" , "${target}" , "${match}" , "${text}" , 1 ) `, [link, target, match]],
        [`=RELLOOKUP("${link}","${target}","${match}","is",{${text}})`, [link, target, match, text]],
        [`=RELVALUES("${link}","${target}","${match}","is","a, (${text})")`, [link, target, match]],
        [`=RELCOUNTIF("${link}","${match}","is","${text}")`, [link, match]],
        [`=RELCOUNTIF("${link}","${match}","${text}","${target}")`, [link, match]],
        // No relation call: too many or too few arguments, a call inside, another function.
        [`=RELCOUNTIF("${link}","${target}","${match}","is",1)`, []],
        [`=RELSUMIF("${link}","${target}","${match}","is")`, []],
        [`=RELSUMIF("${link}","${target}","${match}","is",SUM(1))`, []],
        [`=CONCAT("${link}","${target}","${match}","is","${text}")`, []],
      ] as const) {
        const call = parseRelationAggregationCall(expression.slice(1))
        const parsed = [...extractFormulaRefs(expression), ...(call ? [call.linkFieldId, call.targetFieldId, call.criteria.fieldId] : [])]
        expect([...new Set(parsed)].sort(), expression).toEqual([...fields].sort())
        const found = await planted(check, async () => {
          const sheet = await object('meta_sheets', A)
          for (const id of [link, target, match, text]) await seeder.row('meta_fields', B, { id, type: 'string', property: '{}' })
          await seeder.insert('meta_fields', { id: 'fld_h0-formula', sheet_id: sheet, type: 'formula', property: JSON.stringify({ expression }) })
        })
        expect.soft(found, expression).toEqual({ violations: fields.length, dangling: 0, unresolved: 0, listed: fields.length })
      }
    })

    it('counts a value that two paths of one row find only once', async () => {
      // `meta_views.config` reads `foreignSheetId` both as a sheet and, through `$.*`, as a value of unknown kind.
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'json:meta_views.config')!
      const found = await planted(check, async () => {
        await seeder.row('meta_views', A, { config: JSON.stringify({ foreignSheetId: await object('meta_sheets', B) }) })
      })
      expect(found.violations).toBe(1)
    })

    // A row that has ended for good: its holder of another organization is listed, never counted as a violation.
    const endedCases = HARD_RULE_SPEC.checks
      .filter((c): c is Extract<ScanCheck, { kind: 'p-live' }> => c.kind === 'p-live' && Boolean(c.retired))
      .flatMap(check => check.retired!.map(condition => [check.id, condition.column, condition, check] as const))
    const ENDED: Record<string, unknown> = { set: '2020-01-01T00:00:00Z', true: true, false: false, past: '2020-01-01T00:00:00Z', 'past-ms': 1 }
    it.each(endedCases)('%s: a row ended by %s is history', async (_id, _column, condition, check) => {
      const sibling = siblingsOf(check)[0]
      const found = await planted(check, async () => {
        const user = await seeder.person([B])
        let value = user
        if (check.person.kind === 'row') {
          value = String(seeder.value(catalog.get(check.person.table)!.get(check.person.key)!))
          await seeder.insert(check.person.table, { [check.person.key]: value, [check.person.userColumn]: user })
        }
        const over: Row = { [check.column]: seeder.wrap(check.table, check.column, value), [condition.column]: ENDED[condition.is] }
        // finished_at is generated. Plant the inputs that make PostgreSQL set it.
        if (check.table === 'approval_personal_notices' && condition.column === 'finished_at') {
          over.status = 'sent'
          over.updated_at = ENDED.set
        }
        if (check.when) over[check.when.column] = check.when.value
        if (!hasOrg(check.table) && sibling) Object.assign(over, await targetRow(sibling.target as Extract<ScanTarget, { kind: 'table' }>, sibling.column, A))
        await seeder.row(check.table, A, over)
      })
      expect(found.violations, `${check.id}: ${condition.column}`).toBe(0)
      if (hasOrg(check.table) || sibling) expect(found.listed, `${check.id}: ${condition.column}`).toBe(1)
    })

    it.each([
      ['pending', true], ['preparing', true], ['sending', true],
      ['sent', false], ['skipped', false], ['failed', false], ['outcome_unknown', false],
    ] as const)('checks a %s approval notice recipient only while delivery remains live', async (status, live) => {
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'p-live:approval_personal_notices.recipient_user_id')!
      const found = await planted(check, async () => {
        const row = await seeder.row(check.table, A, {
          recipient_user_id: await seeder.person([B]), status, updated_at: ENDED.set,
        })
        expect(row.finished_at).toEqual(live ? null : new Date(String(ENDED.set)))
      })
      expect(found).toEqual({ violations: live ? 1 : 0, dangling: 0, unresolved: 0, listed: live ? 0 : 1 })
    })

    it('counts a completed approval seat as history, a queued one as live, and a role seat as no person', async () => {
      const check = HARD_RULE_SPEC.checks.find(one => one.id === 'p-live:approval_assignments.assignee_id')!
      const seat = (over: Row) => planted(check, async () => {
        await seeder.row('approval_assignments', A, { assignee_id: await seeder.person([B]), assignment_type: 'user', ...over })
      })
      expect(await seat({ is_active: true })).toMatchObject({ violations: 1, listed: 0 })
      expect(await seat({ is_active: false, metadata: '{}' })).toMatchObject({ violations: 0, listed: 1 })
      expect(await seat({ is_active: false, metadata: '{"sequentialQueue":{"state":"completed"}}' })).toMatchObject({ violations: 0, listed: 1 })
      // Waiting for its turn in a sequential approval: the seat will be activated, so it is a live capability.
      expect(await seat({ is_active: false, metadata: '{"sequentialQueue":{"state":"queued"}}' })).toMatchObject({ violations: 1, listed: 0 })
      expect(await seat({ is_active: true, assignment_type: 'role' })).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    })

    const NOTHING = { violations: 0, dangling: 0, unresolved: 0, listed: 0 }
    const checkOf = (id: string): ScanCheck => HARD_RULE_SPEC.checks.find(one => one.id === id)!

    it('treats the built-in approval template, and only that identity, as shared by every organization', async () => {
      const use = async (): Promise<void> => {
        for (const org of [A, B]) await seeder.insert('approval_instances', { template_id: CANCEL_ROUND_TEMPLATE_ID, org_id: org })
      }
      expect(await planted(checkOf('x:approval_instances.template_id'), use)).toEqual(NOTHING)
      expect(await planted(checkOf('v:V-29.template-used-by-several-organizations'), use)).toEqual(NOTHING)
      // The same id under another key is a business template: two organizations may not share it.
      const renamed = async (): Promise<void> => {
        await client.query(`UPDATE approval_templates SET key = 'h0-renamed' WHERE id = $1`, [CANCEL_ROUND_TEMPLATE_ID])
        await use()
      }
      expect((await planted(checkOf('v:V-29.template-used-by-several-organizations'), renamed)).violations).toBe(1)
      expect((await planted(checkOf('x:approval_instances.template_id'), renamed)).unresolved).toBe(2)
    })

    it.each([
      ['x:approval_templates.active_version_id', 'active_version_id'],
      ['x:approval_templates.latest_version_id', 'latest_version_id'],
    ])('%s: the built-in template may point only at a version of its own', async (id, column) => {
      const point = async (version: string): Promise<void> => {
        await client.query(`UPDATE approval_templates SET "${column}" = $1 WHERE id = $2`, [version, CANCEL_ROUND_TEMPLATE_ID])
      }
      expect(await planted(checkOf(id), () => point(CANCEL_ROUND_TEMPLATE_VERSION_ID))).toEqual(NOTHING)
      // A version of organization A's template, pointed at by the template every organization shares.
      const business = await planted(checkOf(id), async () => {
        const template = await object('approval_templates', A)
        const version = randomUUID()
        await seeder.insert('approval_template_versions', { id: version, template_id: template })
        await point(version)
      })
      // The shipped pointer was right (nothing counted); the wrong one is the one violation.
      expect(business).toEqual({ ...NOTHING, violations: 1 })
    })

    it('counts a built-in published definition that points at a business template version', async () => {
      const found = await planted(checkOf('x:approval_published_definitions.template_version_id'), async () => {
        const template = await object('approval_templates', A)
        const version = randomUUID()
        await seeder.insert('approval_template_versions', { id: version, template_id: template })
        // Inactive: the shipped definition is the template's one active definition.
        await seeder.insert('approval_published_definitions', { template_id: CANCEL_ROUND_TEMPLATE_ID, template_version_id: version, is_active: false })
      })
      expect(found).toEqual({ ...NOTHING, violations: 1 })
    })

    it('reads people and attachments held in form arrays and detail rows', async () => {
      const draft = (org: string) => planted(checkOf('json:approval_form_drafts.data'), async () => {
        const people = [await seeder.person([org]), await seeder.person([org]), await seeder.person([org])]
        const attachment = await object('approval_attachments', org)
        // As a submitted form holds them: a multi-person field, an attachment field, a detail field of rows.
        await seeder.row('approval_form_drafts', A, { data: JSON.stringify({
          fld_reviewers: [people[0]], fld_files: [attachment], fld_lines: [{ fld_owner: people[1] }, { fld_helpers: [people[2]] }],
        }) })
      })
      expect((await draft(B)).violations).toBe(4)
      expect(await draft(A)).toMatchObject({ violations: 0, unresolved: 0 })
      const snapshot = await planted(checkOf('json:approval_instances.form_snapshot'), async () => {
        await seeder.row('approval_instances', A, { form_snapshot: JSON.stringify({ fld_reviewers: [await seeder.person([B])] }) })
      })
      expect(snapshot).toMatchObject({ violations: 0, listed: 1 })
    })

    it('reads the accounts, people and organization a sync run records about its deprovisioning', async () => {
      const run = (org: string) => planted(checkOf('json:directory_sync_runs.stats'), async () => {
        const entry = async () => ({ directoryAccountId: await object('directory_accounts', org), localUserId: await seeder.person([org]) })
        // As a completed sync stores it: counters, the diagnostics' provider ids, and the two lists of platform ids.
        await seeder.row('directory_sync_runs', A, { stats: JSON.stringify({
          accountsSynced: 2,
          sampledRootDepartmentUsers: [{ userId: 'h0-provider-user', name: 'h0' }],
          deprovisionAffected: [{ ...(await entry()), policy: 'mark_inactive', globallyClear: true }],
          deprovisionManualReviewPending: [{ ...(await entry()), orgId: org }],
        }) })
      })
      // Two accounts and the organization cross; the two people are what the run did then, so they are listed.
      expect(await run(B)).toEqual({ ...NOTHING, violations: 3, listed: 2 })
      expect(await run(A)).toEqual(NOTHING)
    })

    // A stored id is a reference whatever its JSON type. Persons get digit ids here, as a number can only spell those.
    let numbered = 900_000
    async function numberedPerson(org: string): Promise<string> {
      const id = String(++numbered)
      await seeder.insert('users', { id })
      await seeder.insert('user_orgs', { user_id: id, org_id: org, is_active: true })
      return id
    }
    it.each([
      ['json:approval_form_drafts.data', 'approval_form_drafts', 'data', (user: unknown) => ({ fld_assignee: user })],
      ['json:meta_views.config', 'meta_views', 'config', (user: unknown) => ({ publicForm: { allowedUserIds: [user] } })],
    ] as const)('%s: counts a person of another organization whose id is stored as a number', async (id, table, column, document) => {
      const run = (org: string, spell: (id: string) => unknown) => planted(checkOf(id), async () => {
        await seeder.row(table, A, { [column]: JSON.stringify(document(spell(await numberedPerson(org)))) })
      })
      expect(await run(B, String)).toEqual({ ...NOTHING, violations: 1 })
      expect(await run(B, Number)).toEqual({ ...NOTHING, violations: 1 })
      expect(await run(A, Number)).toEqual(NOTHING)
    })

    it.each([
      ['x:meta_views.hidden_field_ids', 'meta_views', 'hidden_field_ids'],
      ['json:meta_views.hidden_field_ids', 'meta_views', 'hidden_field_ids'],
    ])('%s: counts a field of another organization whose id is stored as a number', async (id, table, column) => {
      const run = (org: string) => planted(checkOf(id), async () => {
        await seeder.row('meta_fields', org, { id: '900123' })
        await seeder.row(table, A, { [column]: JSON.stringify([900123]) })
      })
      expect(await run(B)).toEqual({ ...NOTHING, violations: 1 })
      expect(await run(A)).toEqual(NOTHING)
    })

    // One value, two kinds of object, two organizations: whichever the row means, one of them is not its own.
    it.each([
      ['its own sheet beside another organization’s dashboard', A, B, 1],
      ['its own dashboard beside another organization’s sheet', B, A, 1],
      ['a sheet and a dashboard of its own', A, A, 0],
    ] as const)('judges a value that names two objects, %s', async (_name, sheetOrg, dashboardOrg, violations) => {
      const found = await planted(checkOf('x:audit_logs.resource_id'), async () => {
        await seeder.row('meta_sheets', sheetOrg, { id: 'h0-two-kinds' })
        await seeder.row('multitable_dashboards', dashboardOrg, { id: 'h0-two-kinds' })
        await seeder.row('audit_logs', A, { resource_id: 'h0-two-kinds' })
      })
      expect(found).toEqual({ ...NOTHING, violations })
    })

    it('reads the connection a branch step reads through, in the action list and in the single-action pair', async () => {
      // A call-connection step as a branch rule stores it: a shared connection, its read config and the binding.
      const step = async (org: string): Promise<unknown> => ({ type: 'call_connection', config: {
        operation: { kind: 'read_source_config', configId: await object('integration_read_source_configs', org), workspaceId: null },
        connection: { systemId: await object('integration_external_systems', org), grantId: await object('integration_connection_shares', org) },
        binding: { tenantId: org, principalId: await seeder.person([org]) },
      } })
      const branched = async (org: string): Promise<unknown> => ({
        branches: [{ key: 'a', conditions: { conjunction: 'AND', conditions: [] }, actions: [await step(org)] }],
        defaultBranch: { key: 'd', actions: [await step(org)] },
      })
      const forms: Array<[string, string, (org: string) => Promise<unknown>]> = [
        ['json:automation_rules.actions', 'actions', async org => [{ type: 'condition_branch', config: await branched(org) }]],
        ['json:automation_rules.action_config', 'action_config', branched],
      ]
      for (const [id, column, stored] of forms) {
        const run = (org: string) => planted(checkOf(id), async () => {
          await seeder.row('automation_rules', A, { [column]: JSON.stringify(await stored(org)) })
        })
        // Config, system, grant and person of each of the two branches, and the one organization both bindings name.
        expect(await run(B), id).toEqual({ ...NOTHING, violations: 9 })
        expect(await run(A), id).toEqual(NOTHING)
      }
    })

    it('reads the assignees of a role node as roles, not as people, and compares those that somebody made', async () => {
      const approvers = (roleId: string, org?: string) => planted(checkOf('json:approval_published_definitions.runtime_graph'), async () => {
        if (org) await seeder.insert('role_home_org', { role_id: roleId, org_id: org })
        await seeder.row('approval_published_definitions', A, {
          runtime_graph: JSON.stringify({ nodes: [
            { config: { assigneeType: 'role', assigneeIds: [roleId] } },
            { config: { targetType: 'role', targetIds: [roleId] } },
          ] }),
        })
      })
      expect(await approvers('h0-role-finance')).toEqual(NOTHING)
      expect(await approvers('stock-prep_c_0000000c')).toEqual(NOTHING)
      expect(await approvers('stock-prep_c_0000000c', A)).toEqual(NOTHING)
      expect(await approvers('stock-prep_c_0000000c', B)).toEqual({ ...NOTHING, violations: 1 })
    })

    it('says nothing about a grant to a member group once the grant has ended', async () => {
      const check = checkOf('p-live:meta_history_audit_grants.subject_id')
      const grant = (over: Row) => planted(check, async () => {
        const group = await object('platform_member_groups', B)
        await seeder.row('meta_history_audit_grants', A, { subject_type: 'member-group', subject_id: group, ...over })
      })
      expect((await grant({})).violations).toBe(1)
      expect((await grant({ revoked_at: '2020-01-01T00:00:00Z' })).violations).toBe(0)
      expect((await grant({ expires_at: '2020-01-01T00:00:00Z' })).violations).toBe(0)
    })

    it('does not count a deactivated membership as membership', async () => {
      const found = await planted(checkOf('p-live:approval_assignments.assignee_id'), async () => {
        const user = await seeder.person([B])
        await seeder.insert('user_orgs', { user_id: user, org_id: A, is_active: false })
        await seeder.row('approval_assignments', A, { assignee_id: user, assignment_type: 'user', is_active: true })
      })
      expect(found).toMatchObject({ violations: 1, listed: 0 })
    })

    it('judges a delegated administrator scope by the one organization of the administrator', async () => {
      const scope = (orgs: string[]) => planted(checkOf('x:delegated_role_admin_scopes.directory_department_id'), async () => {
        const admin = await seeder.person(orgs)
        await seeder.insert('delegated_role_admin_scopes', { admin_user_id: admin, directory_department_id: await object('directory_departments', B) })
      })
      expect((await scope([A])).violations).toBe(1)
      expect(await scope([B])).toMatchObject({ violations: 0, unresolved: 0 })
      // Two memberships name no home organization: the row cannot be judged, and says so.
      expect(await scope([A, B])).toMatchObject({ violations: 0, unresolved: 1 })
    })

    it('reads the organization of a project id up to its last colon', async () => {
      const inner = `${A}:inner`
      const project_id = `${inner}:integration-core`
      const pipeline = (org: string) => seeder.row('integration_pipelines', org, { project_id })
      const approval = (org: string) => seeder.row('approval_instances', org, { metadata: JSON.stringify({ projectId: project_id }) })
      for (const [id, plant] of [['x:integration_pipelines.project_id', pipeline], ['json:approval_instances.metadata', approval]] as const) {
        const heldBy = (org: string) => planted(checkOf(id), async () => { await plant(org) })
        expect(await heldBy(inner), id).toEqual(NOTHING)
        expect((await heldBy(A)).violations, id).toBe(1)
      }
      const shared = await planted(checkOf('v:V-18.plugin-table-on-shared-base'), () => pluginSheet('default:inner'))
      expect(shared.violations).toBe(1)
    })

    it('counts a reference between two rows that both lack an organization as unresolved, once', async () => {
      const found = await planted(checkOf('x:approval_attachments.instance_id'), async () => {
        await seeder.insert('approval_instances', { id: 'h0-without-org', org_id: null })
        await seeder.insert('approval_attachments', { instance_id: 'h0-without-org', org_id: null })
      })
      expect(found).toEqual({ violations: 0, dangling: 0, unresolved: 1, listed: 0 })
    })

    // Rows that no slice will ever attribute are listed; any other row without an organization is a gap.
    it.each([
      ['approval_instances', { id: 'plm:h0-mirror' }, { id: 'h0-unattributed' }],
      ['security_events', { scope_kind: 'system' }, { scope_kind: 'organization' }],
      ['directory_deprovision_effects', { effect_type: 'user_changed' }, { effect_type: 'membership_changed' }],
    ] as const)('%s: a row with no organization by design is listed, another one is unresolved', async (table, marked, other) => {
      const check = checkOf(`org:${table}.org_id`)
      const found = (row: Row) => planted(check, async () => { await seeder.insert(table, { ...row, org_id: null }) })
      expect(await found(marked)).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 1 })
      expect(await found(other)).toEqual({ violations: 0, dangling: 0, unresolved: 1, listed: 0 })
    })

    it('asks nothing of a row that hangs under a by-design row, or points at one', async () => {
      const seat = (id: string) => planted(checkOf('p-live:approval_assignments.assignee_id'), async () => {
        await seeder.insert('approval_instances', { id, org_id: null })
        await seeder.insert('approval_assignments', { instance_id: id, assignee_id: await seeder.person([A]), assignment_type: 'user' })
      })
      const link = (id: string) => planted(checkOf('x:approval_attachments.instance_id'), async () => {
        await seeder.insert('approval_instances', { id, org_id: null })
        await seeder.insert('approval_attachments', { instance_id: id, org_id: A })
      })
      for (const read of [seat, link]) {
        expect(await read('plm:h0-mirror')).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
        expect((await read('h0-unattributed')).unresolved).toBe(1)
      }
    })

    it('counts no gap where an optional organization reference is simply empty', async () => {
      const found = await planted(checkOf('org:approval_metrics.sla_calendar_org_id'), async () => {
        await seeder.insert('approval_metrics', { sla_calendar_org_id: null })
      })
      expect(found).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    })

    // The two internal routes a notice of an approval ends in (approval-remind and batch filling).
    it.each([
      ['the detail page', (id: string) => approvalDetailPath(id)],
      ['the batch filling page', (id: string) => batchPostPath('h0 sheet', id)],
    ] as const)('reads the approval of a notice that links to %s', async (_route, link) => {
      const notice = (org: string) => planted(checkOf('p-live:meta_record_subscription_notifications.user_id'), async () => {
        const instance = await object('approval_instances', org)
        await seeder.insert('meta_record_subscription_notifications', {
          sheet_id: '', record_id: '', event_type: 'notification.sent', message: `待办\n${link(instance)}`, user_id: await seeder.person([A]),
        })
      })
      expect(await notice(A)).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
      expect(await notice(B)).toEqual({ violations: 1, dangling: 0, unresolved: 0, listed: 0 })
    })

    it.each([
      ['elearning_assignments', '学习任务\n/learn'],
      ['elearning_assignments', '已有学员完成培训，请查看培训记录。\n/admin/elearning'],
      ['elearning_course_versions', '新人培训规则执行异常，请检查课程及规则设置。\n/admin/elearning'],
      ['elearning_course_versions', '新人培训催办或跟进通知发送失败，系统会自动重试，请检查培训记录。\n/admin/elearning'],
      ['elearning_course_versions', '新人培训钉钉通知发送失败或结果待确认，请检查通知配置和培训记录。\n/admin/elearning'],
    ] as const)('checks the recipient and record of a sheetless %s notice: %s', async (table, message) => {
      const other = table === 'elearning_assignments' ? 'elearning_course_versions' : 'elearning_assignments'
      const notice = async (org: string) => {
        const id = await object(table, org)
        // Same identifier, different kind and organization: the other row must not decide ownership.
        await seeder.row(other, org === A ? B : A, { id })
        await seeder.insert('meta_record_subscription_notifications', {
          sheet_id: '', record_id: id, event_type: 'notification.sent', message, user_id: await seeder.person([A]),
        })
      }
      await proves(checkOf('p-live:meta_record_subscription_notifications.user_id'), notice)
      const record = checkOf('x:meta_record_subscription_notifications.record_id')
      expect(await planted(record, () => notice(A))).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
      expect(await planted(record, async () => {
        await seeder.insert('meta_record_subscription_notifications', {
          sheet_id: '', record_id: await object(other, A), event_type: 'notification.sent', message,
        })
      })).toMatchObject({ dangling: 1 })
    })

    it('leaves the inbox checks pending when a base has no organization column, instead of counting nothing', async () => {
      const without = new Map(catalog)
      const bases = new Map(catalog.get('meta_bases')!)
      bases.delete('org_id')
      without.set('meta_bases', bases)
      for (const id of ['p-live:meta_record_subscription_notifications.user_id', 'x:meta_record_subscription_notifications.record_id']) {
        const check = checkOf(id)
        expect(await runHardRuleCheck(query, HARD_RULE_SPEC, without, check))
          .toEqual({ state: 'pending', slice: check.owner, missing: 'meta_bases.org_id' })
      }
    })

    it('does not resolve an invalid learning route or malformed UUID to an organization', async () => {
      const malformed = async () => {
        const user = await seeder.person([A])
        for (const [id, message] of [[await object('elearning_assignments', A), 'task\n/learn-other'], ['not-a-uuid', 'task\n/learn']]) {
          await seeder.insert('meta_record_subscription_notifications', {
            sheet_id: '', record_id: id, event_type: 'notification.sent', message, user_id: user,
          })
        }
      }
      expect(await planted(checkOf('p-live:meta_record_subscription_notifications.user_id'), malformed)).toMatchObject({ unresolved: 2 })
      expect(await planted(checkOf('x:meta_record_subscription_notifications.record_id'), malformed)).toMatchObject({ dangling: 2 })
    })

    // The detail route carries its id as `encodeURIComponent` wrote it.
    it.each(['h0:colon', 'h0 space', 'h0/slash%25'])('reads the approval of a detail link whose id is written escaped (%s)', async (id) => {
      const notice = (org: string) => planted(checkOf('p-live:meta_record_subscription_notifications.user_id'), async () => {
        await seeder.insert('approval_instances', { id, org_id: org })
        await seeder.insert('meta_record_subscription_notifications', {
          sheet_id: '', record_id: '', event_type: 'notification.sent',
          message: `催办\n${approvalDetailPath(id)}`, user_id: await seeder.person([A]),
        })
      })
      expect(approvalDetailPath(id)).toContain('%')
      expect(await notice(A)).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
      expect(await notice(B)).toEqual({ violations: 1, dangling: 0, unresolved: 0, listed: 0 })
    })

    it('reads the person of a role confirmation from its key, and says when a key holds none', async () => {
      const check = checkOf('json:directory_phone_policies.group_bindings')
      const bound = (key: () => Promise<string>) => planted(check, async () => {
        await seeder.row('directory_phone_policies', A, { group_bindings: JSON.stringify({ [await key()]: 'h0-stamp' }) })
      })
      expect(await bound(async () => JSON.stringify(['h0-role', await seeder.person([A])]))).toMatchObject({ violations: 0, unresolved: 0 })
      expect((await bound(async () => JSON.stringify(['h0-role', await seeder.person([B])]))).violations).toBe(1)
      expect((await bound(async () => JSON.stringify(['h0-role', 'h0-nobody-at-all']))).dangling).toBe(1)
      expect((await bound(async () => 'h0-not-a-pair')).unresolved).toBe(1)

      // The writer is `JSON.stringify`: a quote or a backslash in an id is escaped in the key, not part of the id.
      const escaped = async (org: string): Promise<string> => {
        const id = `h0-"quoted"\\${org}`
        await seeder.insert('users', { id })
        await seeder.insert('user_orgs', { user_id: id, org_id: org, is_active: true })
        return JSON.stringify(['h0-role', id])
      }
      expect(await bound(() => escaped(A))).toMatchObject({ violations: 0, dangling: 0, unresolved: 0 })
      expect(await bound(() => escaped(B))).toMatchObject({ violations: 1, dangling: 0, unresolved: 0 })
      // Not a key the writer can write: unresolved, and the scan goes on.
      for (const key of [
        '["h0-role","bad\\q"]', '["h0-role","\\u0000"]', '["h0-role","\\ud800"]', '["h0-role","raw\ttab"]',
        '["h0-role","one","two"]',
      ]) {
        expect(await bound(async () => key), key).toMatchObject({ violations: 0, dangling: 0, unresolved: 1 })
      }
    })

    // A `keyvalue()` over several elements raises on the first that is not an object; under `silent` that dropped the rest.
    it('reads the keys of every object in a list, whatever stands before it', async () => {
      const check = checkOf('json:integration_stock_prep_change_plan.record_set')
      for (const before of [null, 'text', 7]) {
        const found = await planted(check, async () => {
          const field = await object('meta_fields', B)
          await seeder.row(check.table as string, A, { record_set: JSON.stringify([{ fields: before }, { fields: { [field]: 1 } }]) })
        })
        expect(found.violations, String(before)).toBe(1)
      }
    })

    // A chat destination of one sheet keeps `org_id` empty by constraint: the sheet's organization owns it.
    const sheetDestination = async (sheet: string): Promise<string> =>
      String((await seeder.insert('dingtalk_group_destinations', { sheet_id: sheet, org_id: null })).id)

    it('holds a rule to the organization of the sheet a one-sheet destination belongs to', async () => {
      const rule = (sheet: () => Promise<string>) => planted(checkOf('json:automation_rules.actions'), async () => {
        const destinationId = await sheetDestination(await sheet())
        await seeder.row('automation_rules', A, {
          actions: JSON.stringify([{ type: 'send_dingtalk_group_message', config: { destinationId } }]),
        })
      })
      expect(await rule(() => object('meta_sheets', A))).toEqual(NOTHING)
      expect(await rule(() => object('meta_sheets', B))).toEqual({ ...NOTHING, violations: 1 })
      // Whose it is cannot be told: that is said, never passed over.
      expect(await rule(async () => 'h0-gone-sheet')).toEqual({ ...NOTHING, unresolved: 1 })
    })

    it.each([
      ['x:dingtalk_group_deliveries.record_id', 'record_id', 'meta_records'],
      ['x:dingtalk_group_deliveries.automation_rule_id', 'automation_rule_id', 'automation_rules'],
    ] as const)('%s: a delivery to a one-sheet destination is of the organization of that sheet', async (id, column, table) => {
      const delivery = (org: string) => planted(checkOf(id), async () => {
        await seeder.insert('dingtalk_group_deliveries', {
          destination_id: await sheetDestination(await object('meta_sheets', org)), [column]: await object(table, A),
        })
      })
      expect(await delivery(A)).toEqual(NOTHING)
      expect(await delivery(B)).toEqual({ ...NOTHING, violations: 1 })
    })

    // A mirrored approval has no organization by design. The template it uses still has to be no organization's.
    const templateOf = async (org: string | null): Promise<Record<'template' | 'version' | 'definition', unknown>> => {
      const template = (await seeder.insert('approval_templates', { org_id: org, org_attribution: org === null ? 'system' : 'org' })).id
      const version = (await seeder.insert('approval_template_versions', { template_id: template })).id
      const definition = (await seeder.insert('approval_published_definitions', {
        template_id: template, template_version_id: version, is_active: false,
      })).id
      return { template, version, definition }
    }
    it.each([
      ['x:approval_instances.template_id', (used: Record<string, unknown>) => ({ template_id: used.template })],
      ['x:approval_instances.template_version_id', (used: Record<string, unknown>) => ({ template_version_id: used.version })],
      ['x:approval_instances.published_definition_id', (used: Record<string, unknown>) => ({ published_definition_id: used.definition })],
      ['json:approval_instances.subject_snapshot', (used: Record<string, unknown>) => ({ subject_snapshot: JSON.stringify({ templateId: used.template }) })],
    ] as const)('%s: a mirrored approval may use a system template, not the template of an organization', async (id, using) => {
      const mirror = (owner?: string | null) => planted(checkOf(id), async () => {
        const used = owner === undefined ? {} : using(await templateOf(owner))
        await seeder.insert('approval_instances', { id: 'plm:h0-mirror', org_id: null, ...used })
      })
      expect(await mirror(), 'no template').toEqual(NOTHING)
      expect(await mirror(null), 'a system template').toEqual(NOTHING)
      expect(await mirror(A), 'the template of an organization').toEqual({ ...NOTHING, violations: 1 })
    })

    // A source or a target that is no row of the table first guessed for it is no broken reference.
    it('reads the source and the target of a security event by their kinds', async () => {
      const event = (column: 'source' | 'target', kind: string) => planted(checkOf(`x:security_events.${column}_id`), async () => {
        await seeder.insert('security_events', { org_id: A, scope_kind: 'organization', [`${column}_kind`]: kind, [`${column}_id`]: 'h0-no-row' })
      })
      for (const kind of ['runtime_probe', 'request_window', 'auth_operation']) expect(await event('source', kind), kind).toEqual(NOTHING)
      for (const kind of ['user', 'component', 'grant']) expect(await event('target', kind), kind).toEqual(NOTHING)
      expect(await event('source', 'sync_run')).toEqual({ ...NOTHING, dangling: 1 })
      expect(await event('target', 'run')).toEqual({ ...NOTHING, dangling: 1 })
    })

    // A grant or user change carries no organization of its own: it is of the one of its deprovision event.
    it.each(['grant_changed', 'user_changed'])('takes a %s effect as of the organization of its deprovision event', async (effect) => {
      const recorded = (event: () => Promise<string>) => planted(checkOf('x:security_events.source_id'), async () => {
        const source = (await seeder.insert('directory_deprovision_effects', { effect_type: effect, org_id: null, event_id: await event() })).id
        await seeder.insert('security_events', {
          org_id: A, scope_kind: 'organization', event_type: 'deprovision.effect_applied', source_step: 'applied',
          source_kind: 'deprovision_effect', source_id: source,
        })
      })
      expect(await recorded(() => object('directory_deprovision_events', A)), 'an event of the same organization').toEqual(NOTHING)
      expect(await recorded(() => object('directory_deprovision_events', B)), 'an event of another').toEqual({ ...NOTHING, violations: 1 })
      expect(await recorded(async () => randomUUID()), 'no such event').toEqual({ ...NOTHING, unresolved: 1 })
    })

    // The source of an event is what the product writes for it, which is not always a row of its kind's table.
    it('reads the key of a strict revocation by its parts, not as an effect', async () => {
      type Over = { run?: string; account?: string; named?: string; key?: string; broken?: (key: string) => string }
      const revocation = (over: Over) => planted(checkOf('x:security_events.source_id'), async () => {
        const run = over.run === 'gone' ? randomUUID() : await object('directory_sync_runs', over.run ?? A)
        const account = await object('directory_accounts', over.account ?? A)
        const user = await seeder.person([A])
        await seeder.insert('security_events', {
          org_id: A, scope_kind: 'organization', event_type: 'deprovision.strict_grant_revoked', source_step: 'strict_revoked',
          source_kind: 'deprovision_effect', subject_user_id: user,
          source_id: over.key ?? (over.broken ?? (key => key))(strictRevocationSource(run, account, over.named ?? A, user)),
        })
      })
      expect(await revocation({})).toEqual(NOTHING)
      expect(await revocation({ run: B }), 'the run of another organization').toEqual({ ...NOTHING, violations: 1 })
      expect(await revocation({ account: B }), 'the account of another').toEqual({ ...NOTHING, violations: 1 })
      expect(await revocation({ named: B }), 'a key that names another').toEqual({ ...NOTHING, violations: 1 })
      expect(await revocation({ run: 'gone' })).toEqual({ ...NOTHING, dangling: 1 })
      expect(await revocation({ key: 'h0-not-a-key' })).toEqual({ ...NOTHING, unresolved: 1 })
      // A key that is not whole says nothing about its organization: cut short, without its last part, or with more.
      for (const [name, broken] of [
        ['cut inside the last part', (key: string) => key.slice(0, -1)],
        ['cut inside the organization', (key: string) => key.slice(0, 78 + 4)],
        ['no last part', (key: string) => key.replace(/[1-9]\d*:[^:]*$/, '')],
        ['something after it', (key: string) => `${key}x`],
      ] as const) expect(await revocation({ broken }), name).toEqual({ ...NOTHING, unresolved: 1 })
    })

    it('lets a governance observation of system scope name the sync run that saw it', async () => {
      const observed = (type: string, step: string, run: () => Promise<string>) => planted(checkOf('x:security_events.source_id'), async () => {
        await seeder.insert('security_events', {
          org_id: null, scope_kind: 'system', event_type: type, source_step: step, source_kind: 'sync_run', source_id: await run(),
        })
      })
      const ofA = () => object('directory_sync_runs', A)
      for (const step of ['governance_roles', 'governance_admissions', 'projected_groups_created', 'projected_groups_synced', 'projected_memberships']) {
        expect(await observed('directory.projection_observed', step, ofA), step).toEqual(NOTHING)
      }
      expect(await observed('directory.projection_observed', 'governance_roles', async () => randomUUID())).toEqual({ ...NOTHING, dangling: 1 })
      // Any other event of system scope that names an organization's run is still a crossing.
      expect(await observed('directory.sync_failed', 'failed', ofA)).toEqual({ ...NOTHING, violations: 1 })
    })

    it('lets a system security event be about the integration of no organization', async () => {
      const event = (scope: string, org: string | null) => planted(checkOf('x:security_events.target_id'), async () => {
        await seeder.insert('security_events', {
          scope_kind: scope, org_id: org, target_kind: 'integration', target_id: await object('directory_integrations', A),
        })
      })
      expect(await event('system', null)).toEqual({ ...NOTHING, violations: 1 })
      expect(await event('organization', A)).toEqual(NOTHING)
    })

    const jsonCases = HARD_RULE_SPEC.checks
      .filter((c): c is Extract<ScanCheck, { kind: 'json' }> => c.kind === 'json')
      .flatMap(check => check.paths.map(([jsonPath, kind]) => [check.id, jsonPath, kind, check] as const))

    it.each(jsonCases)('%s at %s (%s)', async (_id, jsonPath, kind, check) => {
      const ownOrg = hasOrg(check.table)
      const put = async (value: string, beside?: string): Promise<void> => {
        const written = (held: string): string => (kind === 'pairUser' ? JSON.stringify(['h0-role', held]) : held)
        let doc = documentFor(jsonPath, written(value))
        // A row of a global table is wrong when its document names two organizations.
        if (beside !== undefined) {
          const second = documentFor(jsonPath, written(beside))
          // A member step reads through an array (lax mode); an element step needs one array holding both.
          doc = Array.isArray(doc) ? [...doc, ...(second as unknown[])] : [doc, second]
        }
        await seeder.row(check.table, A, { [check.column]: JSON.stringify(doc) })
      }
      const personKind = kind === 'user' || kind === 'actor' || kind === 'pairUser'
      const idFor = async (org: string): Promise<string> => {
        if (personKind) return seeder.person([org])
        if (kind === 'org') return org
        if (kind === 'projectHandle') return `${org}:integration-core`
        if (kind === 'any' || kind === 'anyHistory') return object('meta_sheets', org)
        return object(KIND_TABLES[kind], org)
      }
      if (!personKind && kind !== 'org' && kind !== 'projectHandle' && !hasOrg(KIND_TABLES[kind] ?? 'meta_sheets')) {
        // A target of a deployment-global table: only a missing row can be wrong.
        const bad = await planted(check, async () => { await put(String(seeder.value('uuid'))) })
        expect(bad.dangling, `${check.id} ${jsonPath}`).toBeGreaterThanOrEqual(1)
        return
      }
      if (!ownOrg) {
        // No organization of its own: nothing to compare one value with. Two values of two organizations must count;
        // a person-only path in such a row can only be listed.
        if (personKind || kind === 'org') {
          const listed = await planted(check, async () => {
            if (kind === 'org') await put('mo-h0-unregistered')
            else await put(await seeder.person([]))
          })
          expect(kind === 'org' ? listed.violations : listed.listed, `${check.id} ${jsonPath}`).toBeGreaterThanOrEqual(1)
          return
        }
        await proves(check, async other => {
          const first = await idFor(A)
          await put(await idFor(other), first)
        })
        return
      }
      if (kind === 'actor') {
        // Who acted then: listed, never a violation.
        const bad = await planted(check, async () => { await put(await seeder.person([B])) })
        expect(bad).toMatchObject({ violations: 0 })
        expect(bad.listed, `${check.id} ${jsonPath}: listed`).toBeGreaterThanOrEqual(1)
        const good = await planted(check, async () => { await put(await seeder.person([A])) })
        expect(good).toMatchObject({ violations: 0, listed: 0 })
        return
      }
      await proves(check, async other => { await put(await idFor(other)) })
    })
  })

  // Runs last: it gives this scratch database triggers of its own.
  describe('the multi-organization run of the integration suite', () => {
    let writer: Client

    beforeAll(async () => {
      writer = new Client({ connectionString: scratchUrl })
      await writer.connect()
    })

    afterAll(async () => { await writer?.end() })

    it('refuses a database that is not disposable by its name', () => {
      expect(isDisposableDatabase('metasheet')).toBe(false)
      expect(isDisposableDatabase('metasheet_v2')).toBe(false)
      expect(isDisposableDatabase('ms2t_multiorg_1')).toBe(true)
    })

    it('adds a second organization, enforces isolation and counts inserts that bring no organization', async () => {
      const { recorded } = await installMultiOrgRecorder(writer)
      expect(recorded).toContain('dingtalk_group_destinations')
      expect(recorded.length).toBeGreaterThan(100)
      const state = await writer.query(`SELECT (SELECT count(*) FROM orgs WHERE org_id = $1) AS second,
        (SELECT mode FROM org_isolation_rules WHERE rule = 'isolation') AS isolation,
        (SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data') AS latch`, [SECOND_ORG])
      expect(state.rows[0]).toEqual({ second: '1', isolation: 'enforcing', latch: 'absent' })
      // Suites register organizations of their own as they go. None of that latches multi-organization data, or the
      // application under test would answer 503 to every business route from then on.
      await writer.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('mo-h0-registered-later', 'auto', 'test')`)
      expect((await writer.query(`SELECT mode FROM org_isolation_rules WHERE rule = 'multi_org_data'`)).rows[0].mode).toBe('absent')

      const before = (await readMissingOrgCounts(writer)).dingtalk_group_destinations ?? 0
      const insert = (id: string, org: string | null) => writer.query(`INSERT INTO dingtalk_group_destinations (id, owner_org_id, org_id) VALUES ($1, $2, $3)`, [id, org, SECOND_ORG])
      await insert('h0-recorded-with', SECOND_ORG)
      await insert('h0-recorded-without', null)
      await writer.query('BEGIN')
      await insert('h0-recorded-rolled-back', null)
      await writer.query('ROLLBACK')
      // Both inserts without an organization are counted, the rolled-back one too; the one with it is not.
      expect((await readMissingOrgCounts(writer)).dingtalk_group_destinations).toBe(before + 2)
    })

    it('tells the writing connection which statement brought no organization, rolled back or not', async () => {
      const seen: RecordedWrite[] = []
      const restore = watchClients(write => seen.push(write))
      const watched = new Client({ connectionString: scratchUrl })
      try {
        await watched.connect()
        const insert = 'INSERT INTO dingtalk_group_destinations (id, owner_org_id, org_id) VALUES ($1, $2, $3)'
        await watched.query('BEGIN')
        await watched.query(insert, ['h0-traced', null, SECOND_ORG])
        await watched.query('ROLLBACK')
        await watched.query(insert, ['h0-traced-with', SECOND_ORG, SECOND_ORG])
      } finally {
        restore()
        await watched.end()
      }
      expect(seen).toEqual([{
        database: scratchName, table: 'dingtalk_group_destinations',
        statement: 'INSERT INTO dingtalk_group_destinations (id, owner_org_id, org_id) VALUES ($?, $?, $?)', origin: 'fixture',
      }])
    })

    it('keeps the writes of another database, and who issued them, out of the report of this one', async () => {
      // A database of its own, as suites make them, with the same trigger on a table of the same name.
      const otherName = `${scratchName}_other`
      assertSafeScratchDatabaseName(otherName)
      await admin.query(`CREATE DATABASE ${otherName}`)
      const url = new URL(scratchUrl)
      url.pathname = `/${otherName}`
      const lines: string[] = []
      const restore = watchClients(write => lines.push(JSON.stringify(write)))
      const here = new Client({ connectionString: scratchUrl })
      const other = new Client({ connectionString: url.toString() })
      const pooled = new Pool({ connectionString: scratchUrl, max: 1 })
      // A caller whose frame reads as application code: a source file outside the tests.
      const application = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-h0-app-'))
      fs.mkdirSync(path.join(application, 'src'))
      fs.writeFileSync(path.join(application, 'src/writer.cjs'), 'module.exports = (client, sql, values) => client.query(sql, values)\n')
      const asApplication = createRequire(__filename)(path.join(application, 'src/writer.cjs')) as
        (client: Client | Pool, sql: string, values: unknown[]) => Promise<unknown>
      try {
        await here.connect()
        await other.connect()
        await other.query('CREATE SCHEMA mo_h0')
        await other.query('CREATE SEQUENCE mo_h0.missing_0')
        await other.query(RECORD_MISSING_ORG_FUNCTION)
        await other.query('CREATE TABLE dingtalk_group_destinations (id text, owner_org_id text, org_id text)')
        await other.query(`CREATE TRIGGER aaa_mo_h0_record BEFORE INSERT ON dingtalk_group_destinations FOR EACH ROW
          EXECUTE FUNCTION mo_h0.record_missing_org('owner_org_id', 'mo_h0.missing_0', 'dingtalk_group_destinations')`)
        const count = async (): Promise<number> => (await readMissingOrgCounts(writer)).dingtalk_group_destinations ?? 0
        const before = await count()
        const insert = 'INSERT INTO dingtalk_group_destinations (id, owner_org_id, org_id) VALUES ($1, $2, $3)'
        // The other database's fixture runs the statement first, then the application runs the same one here.
        await other.query(insert, ['h0-there', null, SECOND_ORG])
        await asApplication(here, insert, ['h0-here', null, SECOND_ORG])
        await asApplication(pooled, insert, ['h0-here-pooled', null, SECOND_ORG])
        await other.query('BEGIN')
        await other.query(insert, ['h0-there-rolled-back', null, SECOND_ORG])
        await other.query('ROLLBACK')
        const counted = { dingtalk_group_destinations: (await count()) - before }
        // All four reach this worker, each with the origin of its own database.
        expect(lines.map(line => JSON.parse(line) as RecordedWrite).map(write => [write.database, write.origin])).toEqual([
          [otherName, 'fixture'], [scratchName, 'business'], [scratchName, 'business'], [otherName, 'fixture'],
        ])
        // Only this database's own are set against this database's count.
        expect(reportOfDatabase(scratchName, counted, lines)).toMatchObject({
          inserts: 2, attributed: 2, unattributed: 0, otherDatabases: 2, overcounted: [],
          byOrigin: { business: 2, fixture: 0, mixed: 0, unknown: 0 },
        })
      } finally {
        restore()
        await here.end()
        await other.end()
        await pooled.end()
        fs.rmSync(application, { recursive: true, force: true })
        await dropScratchDatabase(admin, otherName)
      }
    }, 60_000)
  })
})
