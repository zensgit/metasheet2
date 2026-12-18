import '../helpers/assert-rbac-optional-off'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { completeTask, createTask, getTask, listPending, listTasksPage, reopenTask } from '../../src/services/task-records'
import { computeDueAt } from '../../src/tasks/task-dates'
import { taskStructureLockKey } from '../../src/tasks/task-lock-keys'
import { orgMemberSeeds } from '../helpers/task-m4-fixtures'

if (process.env.EXPECT_DB !== '1') {
  throw new Error('task-p0a.db.test.ts requires EXPECT_DB=1')
}

const ORG_PREFIX = 'org_tasks_p0a_'

// RULED(2026-10-07): [N2] an assignee other than the creator must be an active member of the
// org (design §4.6), so a cell that names one seeds it here; afterAll drops exactly those rows.
const orgMembers = orgMemberSeeds()

function ids(label: string): { orgId: string; userA: string; userB: string; outsider: string } {
  const stamp = randomUUID()
  return {
    orgId: `${ORG_PREFIX}${label}_${stamp}`,
    userA: `usrA_${label}_${stamp}`,
    userB: `usrB_${label}_${stamp}`,
    outsider: `usrO_${label}_${stamp}`,
  }
}

async function taskRow(taskId: string): Promise<{ status: string; version: number; title?: string }> {
  const result = await poolManager.get().query<{ status: string; version: number; title: string }>(
    'SELECT status, version, title FROM tasks WHERE id = $1',
    [taskId],
  )
  const row = result.rows[0]
  if (!row) throw new Error('task missing')
  return { status: row.status, version: Number(row.version), title: row.title }
}

async function assigneeRows(taskId: string): Promise<Array<{ user_id: string; completed_at: Date | null; xmin: string }>> {
  const result = await poolManager.get().query<{ user_id: string; completed_at: Date | null; xmin: string }>(
    'SELECT user_id, completed_at, xmin::text AS xmin FROM task_assignees WHERE task_id = $1 ORDER BY user_id',
    [taskId],
  )
  return result.rows
}

describe('tasks P0-A real db', () => {
  afterAll(async () => {
    await poolManager.get().query('DELETE FROM tasks WHERE org_id LIKE $1', [`${ORG_PREFIX}%`])
    await orgMembers.drop()
  })

  it('creates a task with a tev_ event and lists it for the creator', async () => {
    const { orgId, userA } = ids('list')
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: undefined,
    })
    expect(created.id.startsWith('tsk_')).toBe(true)
    const events = await poolManager.get().query<{ id: string }>(
      'SELECT id FROM task_events WHERE task_id = $1',
      [created.id],
    )
    expect(events.rows[0]?.id.startsWith('tev_')).toBe(true)
    const { items: rows } = await listTasksPage({ orgId, actorId: userA, view: 'created' })
    expect(rows.map((row) => row.id)).toContain(created.id)
  })

  it('stores a trimmed title and holds the structure lock during insert', async () => {
    const { orgId, userA } = ids('title')
    const pool = poolManager.get()
    await pool.query('DROP TRIGGER IF EXISTS tasks_p0a_assert_structure_lock ON tasks')
    await pool.query('DROP FUNCTION IF EXISTS tasks_p0a_assert_structure_lock()')
    await pool.query(`
      CREATE FUNCTION tasks_p0a_assert_structure_lock()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $fn$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        ) THEN
          RAISE EXCEPTION 'structure lock not held';
        END IF;
        RETURN NEW;
      END
      $fn$
    `)
    await pool.query(`
      CREATE TRIGGER tasks_p0a_assert_structure_lock
      BEFORE INSERT ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION tasks_p0a_assert_structure_lock()
    `)
    try {
      const created = await createTask({
        orgId,
        creatorId: userA,
        title: '  备料复核  ',
        assignees: undefined,
      })
      const row = await taskRow(created.id)
      expect(row.title).toBe('备料复核')
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS tasks_p0a_assert_structure_lock ON tasks')
      await pool.query('DROP FUNCTION IF EXISTS tasks_p0a_assert_structure_lock()')
    }
  })

  it('reopen clears only the actor and does not bump version until status changes', async () => {
    const { orgId, userA, userB } = ids('reopen')
    await orgMembers.seed(orgId, [userB])
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'all',
    })
    const before = await assigneeRows(created.id)
    const xminB = before.find((row) => row.user_id === userB)?.xmin
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    const afterA = await assigneeRows(created.id)
    expect(afterA.find((row) => row.user_id === userA)?.completed_at).toBeTruthy()
    expect(afterA.find((row) => row.user_id === userB)?.completed_at).toBeNull()
    expect(afterA.find((row) => row.user_id === userB)?.xmin).toBe(xminB)
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 1 })

    await completeTask({ orgId, actorId: userB, taskId: created.id })
    const done = await taskRow(created.id)
    expect(done).toMatchObject({ status: 'done', version: 2 })
    const stamped = await assigneeRows(created.id)
    const rowB = stamped.find((row) => row.user_id === userB)
    expect(rowB?.completed_at).toBeTruthy()

    await reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'self' })
    const reopened = await assigneeRows(created.id)
    expect(reopened.find((row) => row.user_id === userA)?.completed_at).toBeNull()
    const kept = reopened.find((row) => row.user_id === userB)
    expect(kept?.completed_at?.toISOString()).toBe(rowB?.completed_at?.toISOString())
    expect(kept?.xmin).toBe(rowB?.xmin)
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 3 })
    const events = await poolManager.get().query<{ event_type: string }>(
      `SELECT event_type FROM task_events WHERE task_id = $1 AND event_type = 'self_reopened'`,
      [created.id],
    )
    expect(events.rows).toHaveLength(1)
  })

  it('serializes two completes that start while the structure lock is held', async () => {
    const { orgId, userA, userB } = ids('race')
    await orgMembers.seed(orgId, [userB])
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'all',
    })
    const pool = poolManager.get().getInternalPool()
    const holder = await pool.connect()
    let pending: Promise<unknown> | undefined
    let stopWaiting = false
    try {
      if (!holder.processID) throw new Error('holder pid missing')
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskStructureLockKey(orgId)])
      pending = Promise.all([
        completeTask({ orgId, actorId: userA, taskId: created.id }),
        completeTask({ orgId, actorId: userB, taskId: created.id }),
      ])
      const outcome = await Promise.race([
        waitUntilBlocked(holder.processID, 2, () => stopWaiting).then(() => 'waiting' as const),
        pending.then(() => 'finished' as const),
      ])
      expect(outcome).toBe('waiting')
      await holder.query('COMMIT')
      await pending
    } finally {
      stopWaiting = true
      try {
        await holder.query('ROLLBACK')
      } catch {
        // The holder transaction was already committed.
      }
      if (pending) await pending.catch(() => undefined)
      holder.release()
    }
    const rows = await assigneeRows(created.id)
    expect(rows.every((row) => row.completed_at !== null)).toBe(true)
    expect(await taskRow(created.id)).toMatchObject({ status: 'done', version: 2 })
    const events = await poolManager.get().query<{ event_type: string }>(
      `SELECT event_type FROM task_events
       WHERE task_id = $1 AND event_type IN ('self_completed', 'completed')
       ORDER BY event_type`,
      [created.id],
    )
    expect(events.rows.map((row) => row.event_type)).toEqual(['completed', 'self_completed'])
  })

  it('returns one task to a participant and 404 to everyone else', async () => {
    const { orgId, userA, outsider } = ids('get')
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA],
    })
    const visible = await getTask({ orgId, actorId: userA, taskId: created.id })
    expect(visible).toMatchObject({ id: created.id, title: '备料复核', status: 'open' })
    await expect(getTask({ orgId, actorId: outsider, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(getTask({
      orgId: `${ORG_PREFIX}other_${randomUUID()}`,
      actorId: userA,
      taskId: created.id,
    })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(getTask({ orgId, actorId: userA, taskId: 'tsk_missing' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  it('hides complete and reopen from a follower, an outsider, and another org', async () => {
    const { orgId, userA, outsider } = ids('guard')
    const follower = `usrF_guard_${randomUUID()}`
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA],
    })
    await poolManager.get().query(
      'INSERT INTO task_followers (task_id, user_id) VALUES ($1, $2)',
      [created.id, follower],
    )
    await expect(completeTask({ orgId, actorId: follower, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(reopenTask({ orgId, actorId: follower, taskId: created.id, scope: 'self' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(completeTask({ orgId, actorId: outsider, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(reopenTask({ orgId, actorId: outsider, taskId: created.id, scope: 'self' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    const otherOrg = `${ORG_PREFIX}other_${randomUUID()}`
    await expect(completeTask({ orgId: otherOrg, actorId: userA, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(reopenTask({ orgId: otherOrg, actorId: userA, taskId: created.id, scope: 'self' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 1 })
  })

  it('does not bump version when reopen leaves the task open', async () => {
    const { orgId, userA, userB } = ids('noop')
    await orgMembers.seed(orgId, [userB])
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'all',
    })
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 1 })
    await reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'self' })
    const rows = await assigneeRows(created.id)
    expect(rows.find((row) => row.user_id === userA)?.completed_at).toBeNull()
    expect(rows.find((row) => row.user_id === userB)?.completed_at).toBeNull()
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 1 })
  })

  it('queues complete before reopen so an all-mode task stays open', async () => {
    const { orgId, userA, userB } = ids('reopen-race')
    await orgMembers.seed(orgId, [userB])
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'all',
    })
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    const pool = poolManager.get().getInternalPool()
    const holder = await pool.connect()
    let completePending: Promise<unknown> | undefined
    let reopenPending: Promise<unknown> | undefined
    let stopWaiting = false
    try {
      if (!holder.processID) throw new Error('holder pid missing')
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskStructureLockKey(orgId)])
      completePending = completeTask({ orgId, actorId: userB, taskId: created.id })
      await waitUntilBlocked(holder.processID, 1, () => stopWaiting)
      reopenPending = reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'self' })
      await waitUntilBlocked(holder.processID, 2, () => stopWaiting)
      await holder.query('COMMIT')
      await completePending
      await reopenPending
    } finally {
      stopWaiting = true
      try {
        await holder.query('ROLLBACK')
      } catch {
        // The holder transaction was already committed.
      }
      if (completePending) await completePending.catch(() => undefined)
      if (reopenPending) await reopenPending.catch(() => undefined)
      holder.release()
    }
    const rows = await assigneeRows(created.id)
    expect(rows.find((row) => row.user_id === userA)?.completed_at).toBeNull()
    expect(rows.find((row) => row.user_id === userB)?.completed_at).toBeTruthy()
    expect((await taskRow(created.id)).status).toBe('open')
  })

  it('queues complete before reopen-all so both assignee rows are cleared', async () => {
    const { orgId, userA, userB } = ids('reopen-all')
    await orgMembers.seed(orgId, [userB])
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'all',
    })
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    const pool = poolManager.get().getInternalPool()
    const holder = await pool.connect()
    let completePending: Promise<unknown> | undefined
    let reopenPending: Promise<unknown> | undefined
    let stopWaiting = false
    try {
      if (!holder.processID) throw new Error('holder pid missing')
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskStructureLockKey(orgId)])
      completePending = completeTask({ orgId, actorId: userB, taskId: created.id })
      await waitUntilBlocked(holder.processID, 1, () => stopWaiting)
      reopenPending = reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'all' })
      await waitUntilBlocked(holder.processID, 2, () => stopWaiting)
      await holder.query('COMMIT')
      await completePending
      await reopenPending
    } finally {
      stopWaiting = true
      try {
        await holder.query('ROLLBACK')
      } catch {
        // The holder transaction was already committed.
      }
      if (completePending) await completePending.catch(() => undefined)
      if (reopenPending) await reopenPending.catch(() => undefined)
      holder.release()
    }
    const rows = await assigneeRows(created.id)
    expect(rows.find((row) => row.user_id === userA)?.completed_at).toBeNull()
    expect(rows.find((row) => row.user_id === userB)?.completed_at).toBeNull()
  })

  it('keeps one completed and one reopened event when a zero-assignee task is repeated', async () => {
    const { orgId, userA } = ids('zero')
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [],
    })
    expect(await assigneeRows(created.id)).toEqual([])
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    await completeTask({ orgId, actorId: userA, taskId: created.id })
    await reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'self' })
    await reopenTask({ orgId, actorId: userA, taskId: created.id, scope: 'self' })
    const events = await poolManager.get().query<{ event_type: string; n: string }>(
      `SELECT event_type, count(*)::text AS n
       FROM task_events
       WHERE task_id = $1 AND event_type IN ('completed', 'reopened')
       GROUP BY event_type
       ORDER BY event_type`,
      [created.id],
    )
    expect(events.rows).toEqual([
      { event_type: 'completed', n: '1' },
      { event_type: 'reopened', n: '1' },
    ])
    expect(await taskRow(created.id)).toMatchObject({ status: 'open', version: 3 })
  })

  it('records one completed event when two creator completes wait on the structure lock', async () => {
    const { orgId, userA } = ids('zero-lock')
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [],
    })
    const pool = poolManager.get().getInternalPool()
    const holder = await pool.connect()
    let pending: Promise<unknown> | undefined
    let stopWaiting = false
    try {
      if (!holder.processID) throw new Error('holder pid missing')
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskStructureLockKey(orgId)])
      pending = Promise.all([
        completeTask({ orgId, actorId: userA, taskId: created.id }),
        completeTask({ orgId, actorId: userA, taskId: created.id }),
      ])
      const outcome = await Promise.race([
        waitUntilBlocked(holder.processID, 2, () => stopWaiting).then(() => 'waiting' as const),
        pending.then(() => 'finished' as const),
      ])
      expect(outcome).toBe('waiting')
      await holder.query('COMMIT')
      await pending
    } finally {
      stopWaiting = true
      try {
        await holder.query('ROLLBACK')
      } catch {
        // The holder transaction was already committed.
      }
      if (pending) await pending.catch(() => undefined)
      holder.release()
    }
    const events = await poolManager.get().query<{ n: string }>(
      `SELECT count(*)::text AS n FROM task_events WHERE task_id = $1 AND event_type = 'completed'`,
      [created.id],
    )
    expect(events.rows[0]?.n).toBe('1')
    expect(await taskRow(created.id)).toMatchObject({ status: 'done', version: 2 })
  })

  it('shows a non-creator assignee and a follower the same detail, without complete for the follower', async () => {
    const { orgId, userA, userB, outsider } = ids('detail')
    await orgMembers.seed(orgId, [userB])
    const follower = `usrF_detail_${randomUUID()}`
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userB],
    })
    await poolManager.get().query(
      'INSERT INTO task_followers (task_id, user_id) VALUES ($1, $2)',
      [created.id, follower],
    )
    const asAssignee = await getTask({ orgId, actorId: userB, taskId: created.id })
    expect(asAssignee).toEqual({
      id: created.id,
      title: '备料复核',
      status: 'open',
      completionMode: 'all',
      createdBy: userA,
      dueAt: null,
      dueDate: null,
      dueTime: null,
      timeZone: null,
      assignees: [{ userId: userB, completedAt: null }],
      canComplete: true,
      canReopen: true,
      // M3 additions (task-m3-backend-design-20260928.md §3.2).
      followers: [follower],
      canEdit: true,
      canDelete: false,
      canComment: true,
      canLeave: false,
      version: 1,
      parentId: null,
      depth: 0,
      children: [],
      // M4 PR-3a additions (task-m4-pr3a-backend-design-20260930.md §5.5).
      description: null,
      startDate: null,
      startTime: null,
      remindAt: null,
      // S7 (§5.5): the task is in no list.
      listIds: [],
      // [own-53] (§5.5): assignee and follower changes take a direct role; the assignee has one.
      canManageMembers: true,
    })
    const asCreator = await getTask({ orgId, actorId: userA, taskId: created.id })
    expect(asCreator.canComplete).toBe(true)
    expect(asCreator.canReopen).toBe(true)
    expect(asCreator.canManageMembers).toBe(true)
    expect(asCreator.assignees).toEqual([{ userId: userB, completedAt: null }])
    const asFollower = await getTask({ orgId, actorId: follower, taskId: created.id })
    expect(asFollower.canComplete).toBe(false)
    expect(asFollower.canReopen).toBe(false)
    expect(asFollower.canManageMembers).toBe(false)
    expect(asFollower.assignees).toEqual([{ userId: userB, completedAt: null }])
    await expect(getTask({ orgId, actorId: outsider, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  it('reads an all-day due_date as that calendar day when the process is east of UTC', async () => {
    const { orgId, userA } = ids('duedate')
    const created = await createTask({
      orgId,
      creatorId: userA,
      title: '备料复核',
      assignees: [userA],
    })
    await poolManager.get().query(
      `UPDATE tasks
       SET due_date = '2026-09-28', due_time = NULL, due_at = NULL, time_zone = 'Asia/Shanghai'
       WHERE id = $1`,
      [created.id],
    )
    const previousTz = process.env.TZ
    process.env.TZ = 'Asia/Shanghai'
    try {
      const detail = await getTask({ orgId, actorId: userA, taskId: created.id })
      expect(detail.dueDate).toBe('2026-09-28')
      expect(detail.dueAt).toBeNull()
      expect(detail.timeZone).toBe('Asia/Shanghai')
      const items = await listPending({ orgId, actorId: userA, viewerTz: null })
      const item = items.find((row) => row.id === created.id)
      expect(item?.dueAt).toBe(computeDueAt({
        dueDate: '2026-09-28',
        dueTime: null,
        timeZone: 'Asia/Shanghai',
      }).toISOString())
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('C3 replays normalized full inputs with the original id/current version and no duplicated effects', async () => {
    const { orgId, userA, userB } = ids('c3-replay')
    await orgMembers.seed(orgId, [userB])
    const createKey = randomUUID()
    const first = await createTask({
      orgId,
      creatorId: userA,
      createKey,
      title: '  备料复核  ',
      assignees: [userB, userA, userB],
      completionMode: 'any',
      dueDate: '2031-03-15',
      dueTime: '08:45',
      startDate: '2031-03-14',
      startTime: '09:00',
      timeZone: 'asia/shanghai',
      remindAt: '2031-03-14T08:00:00+08:00',
    })
    await poolManager.get().query('UPDATE tasks SET version = 4 WHERE id = $1', [first.id])
    const replay = await createTask({
      orgId,
      creatorId: userA,
      createKey,
      title: '备料复核',
      assignees: [userA, userB],
      completionMode: 'any',
      dueDate: '2031-03-15',
      dueTime: '08:45:00',
      startDate: '2031-03-14',
      startTime: '09:00:00',
      timeZone: 'Asia/Shanghai',
      remindAt: '2031-03-14T00:00:00.000Z',
    })
    expect(replay).toEqual({ id: first.id, version: 4 })
    const effects = await poolManager.get().query<{ tasks: string; events: string; deliveries: string }>(
      `SELECT
         (SELECT count(*) FROM tasks WHERE org_id = $1)::text AS tasks,
         (SELECT count(*) FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.org_id = $1)::text AS events,
         (SELECT count(*) FROM task_notification_deliveries WHERE org_id = $1)::text AS deliveries`,
      [orgId],
    )
    expect(effects.rows[0]).toEqual({ tasks: '1', events: '1', deliveries: '0' })
  })

  it('C3 serializes concurrent identical retries into one task and one created event', async () => {
    const { orgId, userA } = ids('c3-concurrent')
    const createKey = randomUUID()
    const input = { orgId, creatorId: userA, createKey, title: '备料复核', assignees: [userA] }
    const pool = poolManager.get().getInternalPool()
    const holder = await pool.connect()
    let pending: Promise<Array<{ id: string; version: number }>> | undefined
    let stopWaiting = false
    try {
      if (!holder.processID) throw new Error('holder pid missing')
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskStructureLockKey(orgId)])
      pending = Promise.all([createTask(input), createTask(input)])
      await waitUntilBlocked(holder.processID, 2, () => stopWaiting)
      await holder.query('COMMIT')
      const [first, replay] = await pending
      expect(replay).toEqual(first)
      expect(first).toMatchObject({ version: 1 })
    } finally {
      stopWaiting = true
      try { await holder.query('ROLLBACK') } catch { /* already committed */ }
      if (pending) await pending.catch(() => undefined)
      holder.release()
    }
    const counts = await poolManager.get().query<{ tasks: string; events: string }>(
      `SELECT (SELECT count(*) FROM tasks WHERE org_id = $1)::text AS tasks,
              (SELECT count(*) FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.org_id = $1)::text AS events`,
      [orgId],
    )
    expect(counts.rows[0]).toEqual({ tasks: '1', events: '1' })
  })

  it('C3 conflicts on changed data or a deleted item, while fresh and keyless creates stay independent', async () => {
    const { orgId, userA } = ids('c3-conflict')
    const createKey = randomUUID()
    const input = { orgId, creatorId: userA, createKey, title: '备料复核', assignees: [userA] }
    const first = await createTask(input)
    await expect(createTask({ ...input, title: '不同意图' })).rejects.toMatchObject({ status: 409, code: 'CREATE_KEY_CONFLICT' })
    await poolManager.get().query('UPDATE tasks SET deleted_at = now() WHERE id = $1', [first.id])
    await expect(createTask(input)).rejects.toMatchObject({ status: 409, code: 'CREATE_KEY_CONFLICT' })
    const fresh = await createTask({ ...input, createKey: randomUUID() })
    const keyless = await createTask({ ...input, createKey: undefined })
    expect(new Set([first.id, fresh.id, keyless.id]).size).toBe(3)
    const count = await poolManager.get().query<{ n: string }>('SELECT count(*)::text AS n FROM tasks WHERE org_id = $1', [orgId])
    expect(count.rows[0]?.n).toBe('3')
  })

  it('C3 scopes one key by organization and creator without exposing another scope', async () => {
    const { orgId, userA, userB } = ids('c3-scope')
    const createKey = randomUUID()
    const first = await createTask({ orgId, creatorId: userA, createKey, title: '备料复核', assignees: [] })
    const otherCreator = await createTask({ orgId, creatorId: userB, createKey, title: '备料复核', assignees: [] })
    const otherOrg = await createTask({ orgId: `${orgId}_other`, creatorId: userA, createKey, title: '备料复核', assignees: [] })
    expect(new Set([first.id, otherCreator.id, otherOrg.id]).size).toBe(3)
  })

  it('C3 rolls back a failed first attempt and rechecks assignee authorization on replay', async () => {
    const { orgId, userA, userB, outsider } = ids('c3-authz')
    const createKey = randomUUID()
    await expect(createTask({ orgId, creatorId: userA, createKey, title: '备料复核', assignees: [outsider] }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    await orgMembers.seed(orgId, [userB])
    const input = { orgId, creatorId: userA, createKey, title: '备料复核', assignees: [userB] }
    const first = await createTask(input)
    const pool = poolManager.get()
    const admission = `UPDATE user_namespace_admissions SET enabled = $2 WHERE user_id = $1 AND namespace = 'tasks'`
    await pool.query(admission, [userB, false])
    await expect(createTask(input)).rejects.toMatchObject({ status: 422, code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' })
    await pool.query(admission, [userB, true])
    await pool.query('UPDATE user_orgs SET is_active = FALSE WHERE org_id = $1 AND user_id = $2', [orgId, userB])
    await expect(createTask(input)).rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    await pool.query('UPDATE user_orgs SET is_active = TRUE WHERE org_id = $1 AND user_id = $2', [orgId, userB])
    expect(await createTask(input)).toEqual(first)
    const counts = await poolManager.get().query<{ tasks: string; events: string }>(
      `SELECT (SELECT count(*) FROM tasks WHERE org_id = $1)::text AS tasks,
              (SELECT count(*) FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.org_id = $1)::text AS events`,
      [orgId],
    )
    expect(counts.rows[0]).toEqual({ tasks: '1', events: '1' })
    expect(first.id.startsWith('tsk_')).toBe(true)
  })
})

async function waitUntilBlocked(holderPid: number, min: number, stopped: () => boolean): Promise<void> {
  const deadline = Date.now() + 8000
  for (;;) {
    if (stopped()) return
    const result = await poolManager.get().query<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND $1 = ANY (pg_blocking_pids(pid))`,
      [holderPid],
    )
    if (stopped()) return
    if (Number(result.rows[0]?.n ?? 0) >= min) return
    if (Date.now() > deadline) throw new Error(`expected ${min} backends blocked by ${holderPid}`)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}
