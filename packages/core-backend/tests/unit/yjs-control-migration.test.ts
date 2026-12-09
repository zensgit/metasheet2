/**
 * The migration that adds the control row of a realtime record document, statement by statement.
 *
 * The statements are the ones the migration issues against a recording driver, so the assertions
 * read what would be sent, not the source text. Whether PostgreSQL accepts them is proved by the
 * real-database file of the same name.
 */
import { describe, expect, it } from 'vitest'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { AUTHORIZATION_OPERATION_FENCE_TABLES } from '../../src/admin/authorization-operation-fence'
import {
  YJS_CONTROL_PREREQUISITE_CODE,
  down,
  up,
} from '../../src/db/migrations/zzzz20261122190000_create_meta_record_yjs_control'

/** The tables the identity maintenance lock covers. */
const IDENTITY_TABLES = [
  'users', 'user_roles', 'user_permissions', 'user_namespace_admissions', 'user_orgs',
  'user_external_auth_grants', 'directory_account_links', 'user_external_identities',
  'directory_accounts', 'directory_integrations', 'roles', 'role_permissions', 'permissions',
]
const OWN_TABLES = ['meta_record_yjs_control', 'meta_record_yjs_states', 'meta_record_yjs_updates']

type Answers = { states?: boolean; updates?: boolean }

function recordingDb(answers: Answers = {}) {
  const log: string[] = []
  class RecordingConnection implements DatabaseConnection {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const text = compiled.sql.replace(/\s+/g, ' ').trim()
      log.push(text)
      if (/current_setting\('lock_timeout'\)/.test(text)) return { rows: [{ lock_timeout: '1s', statement_timeout: '2s' } as R] }
      if (/AS states,/.test(text)) return { rows: [{ states: answers.states ?? true, updates: answers.updates ?? true } as R] }
      return { rows: [] }
    }
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('no stream')
    }
  }
  class RecordingDriver implements Driver {
    async init(): Promise<void> {}
    async acquireConnection(): Promise<DatabaseConnection> {
      return new RecordingConnection()
    }
    async beginTransaction(): Promise<void> {}
    async commitTransaction(): Promise<void> {}
    async rollbackTransaction(): Promise<void> {}
    async releaseConnection(): Promise<void> {}
    async destroy(): Promise<void> {}
  }
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new RecordingDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, log }
}

/** Statements that change the schema or the data, without the timeout bookkeeping. */
const work = (log: string[]) => log.filter((text) => !/set_config|current_setting|to_regclass/.test(text))
/** The tables a statement names: the list of a LOCK, or the one table of any other statement. */
const tablesNamedIn = (text: string) => {
  const locked = /^LOCK TABLE (.+?) IN /.exec(text)
  if (locked) return locked[1].split(',').map((name) => name.trim())
  const single = /^(?:CREATE TABLE|ALTER TABLE|DROP TABLE IF EXISTS|DELETE FROM) ([a-z_][a-z0-9_]*)/.exec(text)
  return single ? [single[1]] : []
}

describe('up', () => {
  it('creates the control table and adds a generation and a sequence number to both content tables, in that order', async () => {
    const { db, log } = recordingDb()
    await up(db)
    const statements = work(log)
    expect(statements).toHaveLength(3)
    expect(statements[0]).toMatch(/^CREATE TABLE meta_record_yjs_control \(/)
    expect(statements[1]).toBe('ALTER TABLE meta_record_yjs_states ADD COLUMN epoch text, ADD COLUMN seq bigint')
    expect(statements[2]).toBe('ALTER TABLE meta_record_yjs_updates ADD COLUMN epoch text, ADD COLUMN seq bigint')
  })

  it('the control row is keyed by the record and holds the eight columns; the sequence numbers are ordered and a holder always has a claim', async () => {
    const { db, log } = recordingDb()
    await up(db)
    const create = work(log)[0]
    const columns = create.slice(create.indexOf('(') + 1, create.indexOf('CONSTRAINT')).split(',').map((part) => part.trim()).filter(Boolean)
    expect(columns).toEqual([
      'record_id text PRIMARY KEY',
      'epoch text NOT NULL',
      'written_seq bigint NOT NULL DEFAULT 0',
      'confirmed_seq bigint NOT NULL DEFAULT 0',
      'base_version bigint',
      'record_binding text',
      'owner_instance text',
      'claim_token text',
    ])
    expect(create).toContain('CHECK (confirmed_seq >= 0 AND written_seq >= confirmed_seq)')
    expect(create).toContain("CHECK (epoch <> '')")
    expect(create).toContain("CHECK (owner_instance IS NULL OR owner_instance <> '')")
    expect(create).toContain("CHECK ( (owner_instance IS NULL) = (claim_token IS NULL) AND (claim_token IS NULL OR claim_token <> ''))")
  })

  it('creates no foreign key, no function and no trigger, and names no table outside its own three', async () => {
    const { db, log } = recordingDb()
    await up(db)
    await down(db)
    for (const text of work(log)) {
      expect(text).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|\bFUNCTION\b|\bTRIGGER\b|\bPROCEDURE\b/i)
      const named = tablesNamedIn(text)
      expect(named.length).toBeGreaterThan(0)
      for (const table of named) {
        expect(OWN_TABLES).toContain(table)
        expect(AUTHORIZATION_OPERATION_FENCE_TABLES as readonly string[]).not.toContain(table)
        expect(IDENTITY_TABLES).not.toContain(table)
      }
    }
  })

  it('the added columns are nullable and have no default: no existing row is rewritten or given a generation', async () => {
    const { db, log } = recordingDb()
    await up(db)
    for (const text of work(log).filter((statement) => statement.startsWith('ALTER TABLE'))) {
      expect(text).not.toMatch(/NOT NULL|DEFAULT/i)
    }
  })

  it.each([
    ['the snapshot table', { states: false }],
    ['the update table', { updates: false }],
  ])('refuses and changes nothing when %s is missing', async (_label, answers) => {
    const { db, log } = recordingDb(answers)
    await expect(up(db)).rejects.toMatchObject({ code: YJS_CONTROL_PREREQUISITE_CODE })
    expect(work(log)).toEqual([])
  })

  it('puts back the timeout settings it read', async () => {
    const { db, log } = recordingDb()
    await up(db)
    const last = log[log.length - 1]
    expect(last).toMatch(/set_config\('lock_timeout'/)
    expect(log.filter((text) => /set_config/.test(text))).toHaveLength(2)
  })
})

describe('down', () => {
  it('locks the control table before the content tables, empties both content tables, then drops what up() added', async () => {
    const { db, log } = recordingDb()
    await down(db)
    expect(work(log)).toEqual([
      'LOCK TABLE meta_record_yjs_control, meta_record_yjs_states, meta_record_yjs_updates IN ACCESS EXCLUSIVE MODE',
      'DELETE FROM meta_record_yjs_states',
      'DELETE FROM meta_record_yjs_updates',
      'ALTER TABLE meta_record_yjs_updates DROP COLUMN IF EXISTS seq, DROP COLUMN IF EXISTS epoch',
      'ALTER TABLE meta_record_yjs_states DROP COLUMN IF EXISTS seq, DROP COLUMN IF EXISTS epoch',
      'DROP TABLE IF EXISTS meta_record_yjs_control',
    ])
  })

  it('no content row outlives the generation columns: both deletes come before the first drop', async () => {
    const { db, log } = recordingDb()
    await down(db)
    const statements = work(log)
    const firstDrop = statements.findIndex((text) => /DROP/.test(text))
    const deletes = statements.map((text, index) => (/^DELETE FROM/.test(text) ? index : -1)).filter((index) => index >= 0)
    expect(deletes).toHaveLength(2)
    for (const index of deletes) expect(index).toBeLessThan(firstDrop)
    for (const text of statements.filter((statement) => /^DELETE FROM/.test(statement))) expect(text).not.toMatch(/WHERE/i)
  })
})
