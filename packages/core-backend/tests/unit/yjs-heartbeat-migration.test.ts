/**
 * The migration that adds the heartbeat rows of the instances that serve realtime record documents,
 * statement by statement.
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
  YJS_HEARTBEAT_PREREQUISITE_CODE,
  down,
  up,
} from '../../src/db/migrations/zzzz20261122210000_create_yjs_instance_heartbeats'

/** The tables the identity maintenance lock covers. */
const IDENTITY_TABLES = [
  'users', 'user_roles', 'user_permissions', 'user_namespace_admissions', 'user_orgs',
  'user_external_auth_grants', 'directory_account_links', 'user_external_identities',
  'directory_accounts', 'directory_integrations', 'roles', 'role_permissions', 'permissions',
]
const OWN_TABLES = ['yjs_instance_heartbeats', 'meta_record_yjs_control']

type Answers = { control?: boolean }

function recordingDb(answers: Answers = {}) {
  const log: string[] = []
  class RecordingConnection implements DatabaseConnection {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const text = compiled.sql.replace(/\s+/g, ' ').trim()
      log.push(text)
      if (/current_setting\('lock_timeout'\)/.test(text)) return { rows: [{ lock_timeout: '1s', statement_timeout: '2s' } as R] }
      if (/AS control$/.test(text)) return { rows: [{ control: answers.control ?? true } as R] }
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
  const index = /^CREATE INDEX [a-z_]+ ON ([a-z_][a-z0-9_]*) /.exec(text)
  if (index) return [index[1]]
  if (/^DROP INDEX IF EXISTS meta_record_yjs_control_owner_idx$/.test(text)) return ['meta_record_yjs_control']
  const single = /^(?:CREATE TABLE|DROP TABLE IF EXISTS) ([a-z_][a-z0-9_]*)/.exec(text)
  return single ? [single[1]] : []
}

describe('up', () => {
  it('creates the heartbeat table keyed by the instance id, then the index of held documents by holder', async () => {
    const { db, log } = recordingDb()
    await up(db)
    expect(work(log)).toEqual([
      "CREATE TABLE yjs_instance_heartbeats ( instance_id text PRIMARY KEY, beat_at timestamptz NOT NULL, CONSTRAINT yjs_instance_heartbeats_id_chk CHECK (instance_id <> '') )",
      'CREATE INDEX meta_record_yjs_control_owner_idx ON meta_record_yjs_control (owner_instance) WHERE owner_instance IS NOT NULL',
    ])
  })

  it('the heartbeat time has no default: the time is the one the writer takes from the database clock', async () => {
    const { db, log } = recordingDb()
    await up(db)
    expect(work(log)[0]).not.toMatch(/DEFAULT/i)
  })

  it('creates no foreign key, no function and no trigger, and names no table outside its own two', async () => {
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

  it('refuses and changes nothing when the control table is missing', async () => {
    const { db, log } = recordingDb({ control: false })
    await expect(up(db)).rejects.toMatchObject({ code: YJS_HEARTBEAT_PREREQUISITE_CODE })
    expect(work(log)).toEqual([])
  })

  it('puts back the timeout settings it read', async () => {
    const { db, log } = recordingDb()
    await up(db)
    expect(log[log.length - 1]).toMatch(/set_config\('lock_timeout'/)
    expect(log.filter((text) => /set_config/.test(text))).toHaveLength(2)
  })
})

describe('down', () => {
  it('drops the index, then the table', async () => {
    const { db, log } = recordingDb()
    await down(db)
    expect(work(log)).toEqual([
      'DROP INDEX IF EXISTS meta_record_yjs_control_owner_idx',
      'DROP TABLE IF EXISTS yjs_instance_heartbeats',
    ])
  })
})
