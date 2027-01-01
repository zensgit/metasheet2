import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { ConnectionPool, poolManager } from '../../src/integration/db/connection-pool'
import { listTaskListGroups, listTaskListGroupItems } from '../../src/services/task-group-records'
import { listTaskListItems } from '../../src/services/task-list-records'
import { listTaskQueryPage, listTasksPage } from '../../src/services/task-records'

type PageKind = 'named' | 'personal' | 'groups' | 'placements'
const actorId = 'snapshot_reader'
const listOwnerId = 'snapshot_list_owner'
const orgId = 'snapshot_org'
const listId = 'tlst_snapshot'

/** Wait for the reader to block on the writer's lock on the fixture's private tasks table. */
async function waitForReader(writer: pg.Client, readerPid: number) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const result = await writer.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting', [readerPid])
    if (result.rows[0]?.waiting) return
    await delay(10)
  }
  throw new Error('SNAPSHOT_FIXTURE_READER_NOT_BLOCKED')
}

/** The helper only operates on synthetic copies of the migrated tables in a random schema.
 * The participating reader owns both synthetic tasks independently of list membership. Only the
 * positive, verified read-only snapshot case changes the reader's membership during the page.
 * The isolation and connection controls operate on fully authorized fixture rows. */
export async function observeTaskPage(kind: PageKind, { changeMembership = false, afterMembership = false, withSort = false } = {}) {
  if (changeMembership && kind !== 'named') throw new Error('SNAPSHOT_FIXTURE_EXPECTED_NAMED_LIST')
  if (process.env.EXPECT_DB !== '1' || process.env.NODE_ENV !== 'test' || !process.env.DATABASE_URL) {
    throw new Error('SNAPSHOT_FIXTURE_REQUIRES_TEST_DB')
  }
  const groupPage = kind === 'groups' || kind === 'placements'
  const membershipBarrier = groupPage || afterMembership || changeMembership
  const lockTasks = kind === 'named' && !membershipBarrier
  const schema = 'task_snapshot_' + randomUUID().replaceAll('-', '')
  const connectionString = process.env.DATABASE_URL
  const writer = new pg.Client({ connectionString, statement_timeout: 15000 })
  const reader = new ConnectionPool({
    connectionString,
    name: 'snapshot-test',
    max: 1,
    statement_timeout: 15000,
    options: '-c search_path=' + schema,
  })
  const originalGet = poolManager.get
  await writer.connect()
  try {
    await writer.query('CREATE SCHEMA ' + schema)
    await writer.query('SET search_path TO ' + schema)
    const tables = ['tasks', 'task_lists', 'task_list_members', 'task_list_items']
    if (groupPage) tables.push('task_groups', 'task_group_items')
    else tables.push('task_assignees', 'task_followers')
    // The list page also names the assignees of its rows.
    if (kind === 'named') tables.push('users', 'user_orgs')
    for (const table of tables) {
      await writer.query('CREATE TABLE ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)')
    }
    await writer.query(
      "INSERT INTO tasks (id, org_id, created_by, title) SELECT 'tsk_' || lpad(i::text, 3, '0'), $1, $2, 'seed' FROM generate_series(1, $3) AS i",
      [orgId, actorId, kind === 'personal' ? 101 : 2],
    )
    if (kind !== 'personal') {
      await writer.query("INSERT INTO task_lists (id, org_id, created_by, name) VALUES ($1, $2, $3, 'seed')", [listId, orgId, listOwnerId])
      await writer.query(
        "INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'read')",
        [listId, listOwnerId, actorId],
      )
      await writer.query("INSERT INTO task_list_items (list_id, task_id, org_id) VALUES ($1, 'tsk_001', $2)", [listId, orgId])
    }
    const addItem = () => writer.query("INSERT INTO task_list_items (list_id, task_id, org_id) VALUES ($1, 'tsk_002', $2)", [listId, orgId])
    const addGroup = (id: string, position: number) => writer.query(
      "INSERT INTO task_groups (id, org_id, scope, list_id, name, position) VALUES ($1, $2, 'list', $3, $1, $4)",
      [id, orgId, listId, position],
    )
    const placeTask = (id: string, position: number) => writer.query(
      "INSERT INTO task_group_items (group_id, task_id, org_id, position) VALUES ('tgrp_1', $1, $2, $3)",
      [id, orgId, position],
    )
    if (groupPage) {
      await addGroup('tgrp_1', 0)
      if (kind === 'placements') {
        await addItem()
        await placeTask('tsk_001', 0)
      }
    }
    const [{ rows: [r] }, { rows: [w] }] = await Promise.all([
      reader.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    ])
    if (r.pid === w.pid) throw new Error('SNAPSHOT_FIXTURE_REQUIRES_TWO_SESSIONS')
    await writer.query('BEGIN')
    if (lockTasks) await writer.query('LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE')

    let membershipInTransaction = false
    let barrierReached = false
    const commitPageChange = async () => {
      if (kind === 'groups') await addGroup('tgrp_2', 1)
      else if (kind === 'placements') await placeTask('tsk_002', 1)
      else await addItem()
      await writer.query('COMMIT')
    }

    // Pause after PostgreSQL returned the membership result, before the service receives it.
    // The out-of-transaction control keeps membership stable while the writer adds one synthetic row.
    const poolQuery: ConnectionPool['query'] = reader.query.bind(reader)
    reader.query = async <T extends pg.QueryResultRow>(...args: Parameters<typeof poolQuery>) => {
      const result = await poolQuery<T>(...args)
      if (membershipBarrier && !barrierReached && args[0].includes('FROM task_lists WHERE')) {
        if (changeMembership) throw new Error('SNAPSHOT_FIXTURE_MISSING_READ_BOUNDARY')
        barrierReached = true
        await commitPageChange()
      }
      return result
    }
    const transact: ConnectionPool['transaction'] = reader.transaction.bind(reader)
    reader.transaction = (read) => transact((client) => {
      const query = client.query
      client.query = <T extends pg.QueryResultRow>(...args: Parameters<typeof query>) => {
        const [statement] = args
        const sql = typeof statement === 'string' ? statement : statement.text
        const run = () => query<T>(...args)
        if (sql.includes('FROM task_lists WHERE')) {
          membershipInTransaction = true
          if (membershipBarrier && !barrierReached) {
            return run().then(async (membership) => {
              barrierReached = true
              if (changeMembership) {
                const state = await query<{ isolation: string; read_only: string }>(
                  "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only",
                )
                if (state.rows[0]?.isolation !== 'repeatable read' || state.rows[0]?.read_only !== 'on') {
                  throw new Error('SNAPSHOT_FIXTURE_MISSING_READ_BOUNDARY')
                }
                await writer.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [listId, actorId])
              }
              await commitPageChange()
              return membership
            })
          }
        }
        if (lockTasks && sql.includes('FROM tasks WHERE') && sql.includes('ORDER BY')) {
          barrierReached = true
          const unlock = async () => {
            try {
              await waitForReader(writer, r.pid)
              await commitPageChange()
            } catch (error) {
              await writer.query('ROLLBACK')
              throw error
            }
          }
          return Promise.all([run(), unlock()]).then(([result]) => result)
        }
        if (kind === 'personal' && sql.startsWith('SELECT count(*)::text AS n FROM tasks')) {
          barrierReached = true
          return writer.query("UPDATE tasks SET deleted_at = now() WHERE id = 'tsk_101'")
            .then(() => writer.query('COMMIT'))
            .then(run)
        }
        return run()
      }
      return read(client)
    })
    poolManager.get = () => reader
    const input = { orgId, actorId, listId, query: {} }
    const listPages = { named: listTaskListItems, groups: listTaskListGroups, placements: listTaskListGroupItems }
    const personalPage = () => (withSort
      ? listTaskQueryPage({ orgId, actorId, view: 'created', sort: 'updated_desc', due: 'none', viewerTz: null, page: {} })
      : listTasksPage({ orgId, actorId, view: 'created' }))
    const response = kind === 'personal' ? await personalPage() : await listPages[kind](input)
    if (!barrierReached) throw new Error('SNAPSHOT_FIXTURE_MISSED_READ_BOUNDARY')
    const countSql = {
      named: 'SELECT count(*)::int AS n FROM task_list_items',
      groups: 'SELECT count(*)::int AS n FROM task_groups',
      placements: 'SELECT count(*)::int AS n FROM task_group_items',
      personal: 'SELECT count(*)::int AS n FROM tasks WHERE deleted_at IS NULL',
    }
    const after = await writer.query(countSql[kind])
    const original = { named: 'tsk_001', groups: 'tgrp_1', placements: 'tsk_001', personal: 'tsk_101' }[kind]
    const membershipInPage = membershipInTransaction
    let unavailableAfterRemoval = false
    if (kind === 'named') {
      if (!changeMembership) {
        await writer.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [listId, actorId])
      }
      try {
        await listTaskListItems({ orgId, actorId, listId, query: {} })
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 404 || error.message !== 'NOT_FOUND') throw error
        unavailableAfterRemoval = true
      }
    }
    return {
      unavailableAfterRemoval,
      rows: response.items.length,
      total: response.total,
      currentCount: after.rows[0].n as number,
      containsOriginal: response.items.some((item) => ('id' in item ? item.id : item.taskId) === original),
      membershipInTransaction: membershipInPage,
    }
  } finally {
    poolManager.get = originalGet
    reader.stopMetricsCollection()
    try {
      await writer.query('ROLLBACK')
      await reader.getInternalPool().end()
      await writer.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
    } finally {
      await writer.end()
    }
  }
}

/** Both controls expose the second committed row to an already-authorized reader. */
export async function assertChangedGroupPages(membershipInTransaction: boolean) {
  for (const kind of ['groups', 'placements'] as const) {
    assert.deepEqual(await observeTaskPage(kind), {
      rows: 2,
      total: 2,
      currentCount: 2,
      containsOriginal: true,
      membershipInTransaction,
      unavailableAfterRemoval: false,
    }, kind)
  }
}
