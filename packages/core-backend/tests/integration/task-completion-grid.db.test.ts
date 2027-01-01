import '../helpers/assert-rbac-optional-off'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { completeTask, createTask, listTaskQueryPage, listTasksPage, reopenTask } from '../../src/services/task-records'
import { orgMemberSeeds } from '../helpers/task-m4-fixtures'

if (process.env.EXPECT_DB !== '1') {
  throw new Error('task-completion-grid.db.test.ts requires EXPECT_DB=1')
}

const ORG_PREFIX = 'org_g3_'

// RULED(2026-10-07): [N2] an assignee other than the creator must be an active member of the
// org (design §4.6), so a cell that names one seeds it here; afterAll drops exactly those rows.
const orgMembers = orgMemberSeeds()

async function assigned(orgId: string, actorId: string) {
  return (await listTasksPage({ orgId, actorId, view: 'assigned' })).items
}

async function statusOf(id: string): Promise<string> {
  const result = await poolManager.get().query<{ status: string }>(
    'SELECT status FROM tasks WHERE id = $1',
    [id],
  )
  return result.rows[0]?.status ?? ''
}

async function assigneeCount(id: string): Promise<string> {
  const result = await poolManager.get().query<{ n: string }>(
    'SELECT count(*)::text AS n FROM task_assignees WHERE task_id = $1',
    [id],
  )
  return result.rows[0]?.n ?? '0'
}

async function anyRow(id: string): Promise<{ status: string; completion_mode: string; stamped: string } | undefined> {
  const result = await poolManager.get().query<{ status: string; completion_mode: string; stamped: string }>(
    `SELECT status, completion_mode,
            (SELECT count(*) FROM task_assignees a
              WHERE a.task_id = tasks.id AND a.completed_at IS NOT NULL)::text AS stamped
     FROM tasks WHERE id = $1`,
    [id],
  )
  return result.rows[0]
}

// §6.2: open + any ⇒ no non-empty completed_at. A done any task makes the implication true.
async function assertAnyInvariant(id: string): Promise<void> {
  const row = await anyRow(id)
  expect(row?.completion_mode).toBe('any')
  if (row?.status === 'open') expect(row.stamped).toBe('0')
  else expect(row?.status).toBe('done')
}

async function assertAnyOpenInvariant(id: string): Promise<void> {
  const row = await anyRow(id)
  expect(row?.status).toBe('open')
  expect(row?.completion_mode).toBe('any')
  expect(row?.stamped).toBe('0')
}

describe('gate 3 surviving completion cells', () => {
  afterAll(async () => {
    await poolManager.get().query('DELETE FROM tasks WHERE org_id LIKE $1', [`${ORG_PREFIX}%`])
    await orgMembers.drop()
  })

  it('all x 0: an explicit empty assignee list stays empty and the creator complete marks done', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}all0_${stamp}`
    const creator = `usr_${stamp}`
    const created = await createTask({ orgId, creatorId: creator, title: '备料复核', assignees: [], completionMode: 'all' })
    expect(await assigneeCount(created.id)).toBe('0')
    const stranger = `usrS_${stamp}`
    await expect(completeTask({ orgId, actorId: stranger, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(await statusOf(created.id)).toBe('open')
    await completeTask({ orgId, actorId: creator, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
  })

  it('any x 0: an explicit empty assignee list stays empty and the creator complete marks done', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}any0_${stamp}`
    const creator = `usr_${stamp}`
    const created = await createTask({ orgId, creatorId: creator, title: '备料复核', assignees: [], completionMode: 'any' })
    expect(await assigneeCount(created.id)).toBe('0')
    const open = await poolManager.get().query<{ n: string }>(
      `SELECT count(*)::text AS n FROM task_assignees WHERE task_id = $1 AND completed_at IS NOT NULL`,
      [created.id],
    )
    expect(await statusOf(created.id)).toBe('open')
    expect(open.rows[0]?.n).toBe('0')
    await assertAnyOpenInvariant(created.id)
    const stranger = `usrS_${stamp}`
    await expect(completeTask({ orgId, actorId: stranger, taskId: created.id })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(await statusOf(created.id)).toBe('open')
    await assertAnyOpenInvariant(created.id)
    await completeTask({ orgId, actorId: creator, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
    await assertAnyInvariant(created.id)
    await reopenTask({ orgId, actorId: creator, taskId: created.id, scope: 'all' })
    expect(await statusOf(created.id)).toBe('open')
    await assertAnyOpenInvariant(created.id)
  })

  it('all x 1: omitting assignees inserts the creator, and that row completes the task', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}all1_${stamp}`
    const creator = `usr_${stamp}`
    const created = await createTask({ orgId, creatorId: creator, title: '备料复核', completionMode: 'all' })
    expect(await assigneeCount(created.id)).toBe('1')
    const who = await poolManager.get().query<{ user_id: string }>(
      'SELECT user_id FROM task_assignees WHERE task_id = $1',
      [created.id],
    )
    expect(who.rows[0]?.user_id).toBe(creator)
    await completeTask({ orgId, actorId: creator, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
  })

  it('any x 1: omitting assignees inserts the creator, and that row completes the task', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}any1_${stamp}`
    const creator = `usr_${stamp}`
    const created = await createTask({ orgId, creatorId: creator, title: '备料复核', completionMode: 'any' })
    expect(await assigneeCount(created.id)).toBe('1')
    await assertAnyOpenInvariant(created.id)
    await completeTask({ orgId, actorId: creator, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
    await assertAnyInvariant(created.id)
    await reopenTask({ orgId, actorId: creator, taskId: created.id, scope: 'all' })
    expect(await statusOf(created.id)).toBe('open')
    await assertAnyOpenInvariant(created.id)
  })

  it('assignee_progress keeps mixed modes separate on default and sorted pages', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}mixed_${stamp}`
    const creatorId = `usrC_${stamp}`
    const assignees = [`usrA_${stamp}`, `usrB_${stamp}`]
    await orgMembers.seed(orgId, assignees)
    const all = await createTask({ orgId, creatorId, title: 'All', assignees, completionMode: 'all' })
    const any = await createTask({ orgId, creatorId, title: 'Any', assignees, completionMode: 'any' })
    for (const { id } of [all, any]) await completeTask({ orgId, actorId: assignees[0], taskId: id })

    const query = { orgId, actorId: assignees[1], view: 'assigned' } as const
    const plain = await listTasksPage(query)
    const sorted = await listTaskQueryPage({ ...query, sort: 'created_desc', due: 'any', viewerTz: null, page: {} })
    for (const { items, total } of [plain, sorted]) {
      expect(total).toBe(2)
      expect(Object.fromEntries(items.map((row) => [row.id, row.assignee_progress]))).toEqual({
        [all.id]: { done: 1, total: 2 },
        [any.id]: { done: 2, total: 2 },
      })
    }
  })

  it('all x n: one of two assignees does not finish the task', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}alln_${stamp}`
    const creator = `usrC_${stamp}`
    const a = `usrA_${stamp}`
    const b = `usrB_${stamp}`
    await orgMembers.seed(orgId, [a, b])
    const created = await createTask({
      orgId, creatorId: creator, title: '备料复核', assignees: [a, b], completionMode: 'all',
    })
    expect(await assigneeCount(created.id)).toBe('2')
    await completeTask({ orgId, actorId: a, taskId: created.id })
    expect(await statusOf(created.id)).toBe('open')
    expect((await assigned(orgId, b))[0]?.assignee_progress).toEqual({ done: 1, total: 2 })
    await completeTask({ orgId, actorId: b, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
    expect(await assigned(orgId, a)).toMatchObject([{
      id: created.id, status: 'done', viewerCompleted: true, assignee_progress: { done: 2, total: 2 },
    }])
    await reopenTask({ orgId, actorId: a, taskId: created.id, scope: 'self' })
    expect(await assigned(orgId, a)).toMatchObject([{ id: created.id, status: 'open', viewerCompleted: false }])
    expect(await assigned(orgId, b)).toMatchObject([{ id: created.id, status: 'open', viewerCompleted: true }])
  })

  it('any x n: one of two assignees finishes the task', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}anyn_${stamp}`
    const creator = `usrC_${stamp}`
    const a = `usrA_${stamp}`
    const b = `usrB_${stamp}`
    await orgMembers.seed(orgId, [a, b])
    const created = await createTask({
      orgId, creatorId: creator, title: '备料复核', assignees: [a, b], completionMode: 'any',
    })
    expect(await assigneeCount(created.id)).toBe('2')
    await assertAnyOpenInvariant(created.id)
    expect(await assigned(orgId, b)).toMatchObject([{
      id: created.id, status: 'open', viewerCompleted: false, assignee_progress: { done: 0, total: 2 },
    }])
    await completeTask({ orgId, actorId: a, taskId: created.id })
    expect(await statusOf(created.id)).toBe('done')
    await assertAnyInvariant(created.id)
    expect(await assigned(orgId, b)).toMatchObject([{
      id: created.id, status: 'done', viewerCompleted: true, assignee_progress: { done: 2, total: 2 },
    }])
    await reopenTask({ orgId, actorId: a, taskId: created.id, scope: 'self' })
    expect(await statusOf(created.id)).toBe('open')
    await assertAnyOpenInvariant(created.id)
    expect(await assigned(orgId, b)).toMatchObject([{ id: created.id, status: 'open', viewerCompleted: false }])
  })

  it('refuses an unconfirmed any-mode write that covers someone else, and writes nothing', async () => {
    const stamp = randomUUID()
    const orgId = `${ORG_PREFIX}whole_${stamp}`
    const creator = `usrC_${stamp}`
    const a = `usrA_${stamp}`
    const b = `usrB_${stamp}`
    await orgMembers.seed(orgId, [a, b])
    const make = async (assignees: string[], completionMode: 'any' | 'all') =>
      (await createTask({ orgId, creatorId: creator, title: '备料复核', assignees, completionMode })).id
    const snapshot = async (id: string) => (await poolManager.get().query(
      `SELECT status, version, completed_at,
              (SELECT json_agg(a ORDER BY a.user_id) FROM task_assignees a WHERE a.task_id = tasks.id) AS rows,
              (SELECT count(*)::text FROM task_events e WHERE e.task_id = tasks.id) AS events
       FROM tasks WHERE id = $1`, [id])).rows[0]
    const unconfirmed = { status: 409, code: 'WHOLE_TASK_UNCONFIRMED' }
    const send = { orgId, actorId: a, wholeTaskConfirmed: false }

    const shared = await make([a, b], 'any')
    let before = await snapshot(shared)
    await expect(completeTask({ ...send, taskId: shared })).rejects.toMatchObject(unconfirmed)
    expect(await snapshot(shared)).toEqual(before)
    await expect(completeTask({ ...send, taskId: shared, wholeTaskConfirmed: 'yes' }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_WHOLE_TASK_CONFIRMED' })
    await completeTask({ ...send, taskId: shared, wholeTaskConfirmed: true })
    expect(await anyRow(shared)).toMatchObject({ status: 'done', stamped: '2' })
    before = await snapshot(shared)
    for (const scope of ['self', 'all'] as const) {
      await expect(reopenTask({ ...send, taskId: shared, scope })).rejects.toMatchObject(unconfirmed)
    }
    expect(await snapshot(shared)).toEqual(before)
    // Completing a done task changes nothing, so there is nothing to confirm.
    await expect(completeTask({ ...send, taskId: shared })).resolves.toMatchObject({ done: true })
    await reopenTask({ ...send, taskId: shared, wholeTaskConfirmed: true })
    await assertAnyOpenInvariant(shared)

    // The only assignee is somebody else: the creator is asked, the assignee is not.
    const theirs = await make([a], 'any')
    await expect(completeTask({ ...send, actorId: creator, taskId: theirs })).rejects.toMatchObject(unconfirmed)
    await completeTask({ ...send, taskId: theirs })
    await expect(reopenTask({ ...send, actorId: creator, taskId: theirs })).rejects.toMatchObject(unconfirmed)
    await reopenTask({ ...send, taskId: theirs })

    // In all mode only reopening for everyone reaches the part of someone else.
    const parts = await make([a, b], 'all')
    await expect(completeTask({ ...send, taskId: parts })).resolves.toMatchObject({ done: false })
    await reopenTask({ ...send, taskId: parts, scope: 'self' })
    await completeTask({ ...send, taskId: parts })
    await completeTask({ ...send, actorId: b, taskId: parts })
    before = await snapshot(parts)
    await expect(reopenTask({ ...send, taskId: parts, scope: 'all' })).rejects.toMatchObject(unconfirmed)
    expect(await snapshot(parts)).toEqual(before)
    await reopenTask({ ...send, taskId: parts, scope: 'self' })
    await reopenTask({ ...send, taskId: parts, scope: 'all', wholeTaskConfirmed: true })
    expect((await snapshot(parts)).rows).toMatchObject([{ completed_at: null }, { completed_at: null }])
  })
})
