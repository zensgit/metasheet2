import { describe, expect, it } from 'vitest'
import { assertAnyModeInvariant, type TaskAssigneeRow } from '../../src/tasks/task-completion'
import {
  TASK_ASSIGNEE_SOFT_LIMIT,
  TASK_FOLLOWER_SOFT_LIMIT,
  applyAddAssignee,
  applyAddFollower,
  applyRemoveAssignee,
  applyRemoveFollower,
  applyReplaceAssignee,
  applySwitchCompletionMode,
  type TaskMembershipStatus,
} from '../../src/tasks/task-membership'

const NOW = new Date('2026-09-28T09:00:00.000Z')
const ACTOR = 'actor'

function row(userId: string, completedAt: Date | null): TaskAssigneeRow {
  return { userId, completedAt }
}

/** §6.2 invariant, asserted after every transition that can touch rows/status/mode. */
function expectInvariant(status: TaskMembershipStatus, mode: 'all' | 'any', rows: TaskAssigneeRow[]): void {
  expect(assertAnyModeInvariant(status, mode, rows)).toBe(true)
}

describe('task-membership', () => {
  describe('applyAddAssignee', () => {
    it('already an assignee -> noop, no event', () => {
      const rows = [row('a', null)]
      const result = applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'a' })
      expect(result).toEqual({ ok: true, rows: [row('a', null)], status: 'open', events: [] })
      expectInvariant('open', 'all', result.ok ? result.rows : [])
    })
    it('new assignee gets completedAt: null, all mode stays open when task was open', () => {
      const rows = [row('a', NOW)]
      const result = applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'b' })
      expect(result).toEqual({
        ok: true,
        rows: [row('a', NOW), row('b', null)],
        status: 'open',
        events: [{ type: 'assignee_added', userId: ACTOR, targetUserId: 'b' }],
      })
    })
    it('all mode: adding to an already-done task reopens it (§5-4) and records reopened after assignee_added, by the operator (RULED(2026-10-07): [N1])', () => {
      const rows = [row('a', NOW)]
      const result = applyAddAssignee({ mode: 'all', status: 'done', rows, now: NOW, actorId: ACTOR, userId: 'b' })
      expect(result).toEqual({
        ok: true,
        rows: [row('a', NOW), row('b', null)],
        status: 'open',
        events: [
          { type: 'assignee_added', userId: ACTOR, targetUserId: 'b' },
          { type: 'reopened', userId: ACTOR },
        ],
      })
    })
    it('[N1] the reopened event carries no target and no instant of its own (the writer stamps the batch instant)', () => {
      const result = applyAddAssignee({ mode: 'all', status: 'done', rows: [row('a', NOW)], now: NOW, actorId: ACTOR, userId: 'b' })
      if (!result.ok) throw new Error('unreachable')
      const reopened = result.events.find((event) => event.type === 'reopened')
      expect(reopened).toEqual({ type: 'reopened', userId: ACTOR })
      expect(Object.keys(reopened ?? {}).sort()).toEqual(['type', 'userId'])
    })
    it('[N1] no flip, no status event: an open all task, a re-add, and a done any task record no reopened', () => {
      const open = applyAddAssignee({ mode: 'all', status: 'open', rows: [row('a', null)], now: NOW, actorId: ACTOR, userId: 'b' })
      const again = applyAddAssignee({ mode: 'all', status: 'done', rows: [row('a', NOW)], now: NOW, actorId: ACTOR, userId: 'a' })
      const anyDone = applyAddAssignee({ mode: 'any', status: 'done', rows: [row('a', NOW)], now: NOW, actorId: ACTOR, userId: 'b' })
      for (const result of [open, again, anyDone]) {
        if (!result.ok) throw new Error('unreachable')
        expect(result.events.some((event) => event.type === 'reopened')).toBe(false)
      }
    })
    it('A1: any mode: adding to an already-done task leaves it done', () => {
      const rows = [row('a', NOW)]
      const result = applyAddAssignee({ mode: 'any', status: 'done', rows, now: NOW, actorId: ACTOR, userId: 'b' })
      expect(result).toEqual({
        ok: true,
        rows: [row('a', NOW), row('b', null)],
        status: 'done',
        events: [{ type: 'assignee_added', userId: ACTOR, targetUserId: 'b' }],
      })
      // 'done' status means the §6.2 invariant (which only constrains 'open') does not apply.
      expectInvariant('done', 'any', result.ok ? result.rows : [])
    })
    it('limit: at the soft cap, adding a NEW assignee is rejected', () => {
      const rows = Array.from({ length: TASK_ASSIGNEE_SOFT_LIMIT }, (_, i) => row(`u${i}`, null))
      const result = applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'new' })
      expect(result).toEqual({ ok: false, reason: 'limit' })
    })
    it('limit: one below the cap still allows the add', () => {
      const rows = Array.from({ length: TASK_ASSIGNEE_SOFT_LIMIT - 1 }, (_, i) => row(`u${i}`, null))
      const result = applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'new' })
      expect(result.ok).toBe(true)
    })
    it('limit: re-adding an EXISTING assignee at the cap is still a noop, not a rejection', () => {
      const rows = Array.from({ length: TASK_ASSIGNEE_SOFT_LIMIT }, (_, i) => row(`u${i}`, null))
      const result = applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'u0' })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.events).toEqual([])
    })
    it('does not mutate the input rows array', () => {
      const rows = [row('a', NOW)]
      const before = rows.map((r) => ({ ...r }))
      applyAddAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'b' })
      expect(rows).toEqual(before)
    })
  })

  describe('applyRemoveAssignee', () => {
    it('not an assignee -> noop, no event', () => {
      const rows = [row('a', null)]
      const result = applyRemoveAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'ghost' })
      expect(result).toEqual({ rows: [row('a', null)], status: 'open', events: [] })
    })
    it('all mode: removing the last incomplete row PROMOTES to done and records completed after assignee_removed, by the operator, at now (RULED(2026-10-07): [N1])', () => {
      const rows = [row('a', NOW), row('b', null)]
      const result = applyRemoveAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'b' })
      expect(result).toEqual({
        rows: [row('a', NOW)],
        status: 'done',
        events: [
          { type: 'assignee_removed', userId: ACTOR, targetUserId: 'b' },
          { type: 'completed', userId: ACTOR, occurredAt: NOW },
        ],
      })
      expectInvariant(result.status, 'all', result.rows)
    })
    it('[N1] no flip, no status event: an already-done all task losing a completed row while the rest stay complete records assignee_removed only', () => {
      const rows = [row('a', NOW), row('b', NOW)]
      const result = applyRemoveAssignee({ mode: 'all', status: 'done', rows, now: NOW, actorId: ACTOR, userId: 'a' })
      expect(result).toEqual({ rows: [row('b', NOW)], status: 'done', events: [{ type: 'assignee_removed', userId: ACTOR, targetUserId: 'a' }] })
    })
    it('all mode: removing a row while others remain incomplete keeps status as passed (open)', () => {
      const rows = [row('a', null), row('b', null)]
      const result = applyRemoveAssignee({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, userId: 'a' })
      expect(result).toEqual({ rows: [row('b', null)], status: 'open', events: [{ type: 'assignee_removed', userId: ACTOR, targetUserId: 'a' }] })
    })
    it('all mode: removing down to zero rows leaves status UNCHANGED (not forced open or done)', () => {
      const rows = [row('a', NOW)]
      const resultFromDone = applyRemoveAssignee({ mode: 'all', status: 'done', rows, now: NOW, actorId: ACTOR, userId: 'a' })
      expect(resultFromDone).toEqual({ rows: [], status: 'done', events: [{ type: 'assignee_removed', userId: ACTOR, targetUserId: 'a' }] })
      const resultFromOpen = applyRemoveAssignee({
        mode: 'all',
        status: 'open',
        rows: [row('a', null)],
        now: NOW, actorId: ACTOR,
        userId: 'a',
      })
      expect(resultFromOpen).toEqual({ rows: [], status: 'open', events: [{ type: 'assignee_removed', userId: ACTOR, targetUserId: 'a' }] })
    })
    it('any mode: status is never recomputed by this function', () => {
      const rows = [row('a', NOW), row('b', null)]
      const result = applyRemoveAssignee({ mode: 'any', status: 'done', rows, now: NOW, actorId: ACTOR, userId: 'a' })
      // Removing the ONLY completed row leaves [b: null] — an "any" recompute would say NOT done,
      // but this function must not touch status for `any` mode at all.
      expect(result).toEqual({ rows: [row('b', null)], status: 'done', events: [{ type: 'assignee_removed', userId: ACTOR, targetUserId: 'a' }] })
    })
    it('PROMOTE-ONLY regression (advisor-pinned): a done task reached via any->all must not be silently reopened by a later remove', () => {
      // any mode, [a: done, b: done] -> status done.
      let rows: TaskAssigneeRow[] = [row('a', NOW), row('b', NOW)]
      let status: TaskMembershipStatus = 'done'
      expectInvariant(status, 'any', rows) // vacuous: status is 'done', not 'open'

      // Add assignee c (still incomplete) — A1: any-mode done task stays done.
      const added = applyAddAssignee({ mode: 'any', status, rows, now: NOW, actorId: ACTOR, userId: 'c' })
      expect(added.ok).toBe(true)
      if (!added.ok) throw new Error('unreachable')
      rows = added.rows
      status = added.status
      expect(status).toBe('done')

      // Switch any -> all: §5-4 preserves rows and the done status untouched.
      const switched = applySwitchCompletionMode({ mode: 'any', status, rows, now: NOW, actorId: ACTOR, to: 'all' })
      rows = switched.rows
      status = switched.status
      expect(status).toBe('done')
      expect(rows).toEqual([row('a', NOW), row('b', NOW), row('c', null)])

      // Remove the ORIGINAL completed row `a`. Remaining rows [b: done, c: null] are NOT all
      // complete — a naive "recompute unconditionally" reading would silently reopen. Promote-only
      // must leave `status` exactly as passed in ('done').
      const removed = applyRemoveAssignee({ mode: 'all', status, rows, now: NOW, actorId: ACTOR, userId: 'a' })
      expect(removed.status).toBe('done')
      expect(removed.rows).toEqual([row('b', NOW), row('c', null)])
    })
  })

  describe('applyReplaceAssignee', () => {
    const now = new Date('2026-12-27T00:00:00.000Z')
    const row = (userId: string, done = false) => ({ userId, completedAt: done ? new Date(0) : null })
    const replace = (rows: ReturnType<typeof row>[], opts: { mode?: 'all' | 'any'; status?: 'open' | 'done' } = {}) =>
      applyReplaceAssignee({ mode: opts.mode ?? 'all', status: opts.status ?? 'open', rows, now, actorId: 'c', fromUserId: 'a', toUserId: 'z' })

    it.each(['all', 'any'] as const)('%s: hands the open part over and keeps the others and the status', (mode) => {
      const others = mode === 'all' ? [row('b', true), row('d', true)] : [row('b')]
      expect(replace([row('a'), ...others], { mode })).toEqual({
        ok: true, rows: [...others, row('z')], status: 'open',
        events: [
          { type: 'assignee_added', userId: 'c', targetUserId: 'z' },
          { type: 'assignee_removed', userId: 'c', targetUserId: 'a' },
        ],
      })
    })

    it('works with as many assignees as the limit allows', () => {
      const rows = ['a', ...Array.from({ length: TASK_ASSIGNEE_SOFT_LIMIT - 1 }, (_, i) => `u${i}`)].map((id) => row(id))
      const result = replace(rows)
      expect(result.ok && result.rows).toHaveLength(TASK_ASSIGNEE_SOFT_LIMIT)
    })

    it('is a noop when the change is already there, on a done task too', () => {
      expect(replace([row('z', true)], { status: 'done' })).toEqual({ ok: true, rows: [row('z', true)], status: 'done', events: [] })
    })

    it.each([
      ['the person is gone', [row('b')], 'open', 'changed'],
      ['the new person is on the task already', [row('a'), row('z')], 'open', 'changed'],
      ['the person has completed their part', [row('a', true), row('b')], 'open', 'completed'],
      ['the task is done', [row('a'), row('b', true)], 'done', 'completed'],
    ] as const)('refuses when %s', (_name, rows, status, reason) => {
      expect(replace([...rows], { status })).toEqual({ ok: false, reason })
    })
  })

  describe('applySwitchCompletionMode', () => {
    it('same mode -> noop, no event', () => {
      const rows = [row('a', null)]
      const result = applySwitchCompletionMode({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, to: 'all' })
      expect(result).toEqual({ rows: [row('a', null)], status: 'open', events: [] })
    })
    it('all -> any, nobody completed: only completion_mode_changed, task stays open', () => {
      const rows = [row('a', null), row('b', null)]
      const result = applySwitchCompletionMode({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, to: 'any' })
      expect(result).toEqual({
        rows: [row('a', null), row('b', null)],
        status: 'open',
        events: [{ type: 'completion_mode_changed', userId: ACTOR }],
      })
      expectInvariant(result.status, 'any', result.rows)
    })
    it('all -> any, someone completed: stamps every OTHER open row to the SAME now, records both events', () => {
      const earlier = new Date('2026-09-27T08:00:00.000Z')
      const rows = [row('a', earlier), row('b', null), row('c', null)]
      const result = applySwitchCompletionMode({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, to: 'any' })
      expect(result.status).toBe('done')
      // a keeps its own earlier instant; only the open rows are stamped with the switch's now.
      expect(result.rows).toEqual([row('a', earlier), row('b', NOW), row('c', NOW)])
      expect(result.events).toEqual([{ type: 'completion_mode_changed', userId: ACTOR }, { type: 'completed_by_any', userId: ACTOR, occurredAt: NOW }])
    })
    it('all -> any, EVERYONE already completed: suppresses the phantom completed_by_any', () => {
      const earlier = new Date('2026-01-01T00:00:00.000Z')
      const rows = [row('a', earlier), row('b', earlier)]
      const result = applySwitchCompletionMode({ mode: 'all', status: 'done', rows, now: NOW, actorId: ACTOR, to: 'any' })
      expect(result.status).toBe('done')
      // No row is re-stamped — the original (earlier) instants are preserved.
      expect(result.rows).toEqual([row('a', earlier), row('b', earlier)])
      expect(result.events).toEqual([{ type: 'completion_mode_changed', userId: ACTOR }])
    })
    it('any -> all: rows and status are carried over untouched, including a partially-done task', () => {
      const rows = [row('a', NOW), row('b', null)]
      const result = applySwitchCompletionMode({ mode: 'any', status: 'done', rows, now: NOW, actorId: ACTOR, to: 'all' })
      expect(result).toEqual({
        rows: [row('a', NOW), row('b', null)],
        status: 'done',
        events: [{ type: 'completion_mode_changed', userId: ACTOR }],
      })
    })
    it('does not mutate the input rows array', () => {
      const rows = [row('a', null)]
      const before = rows.map((r) => ({ ...r }))
      applySwitchCompletionMode({ mode: 'all', status: 'open', rows, now: NOW, actorId: ACTOR, to: 'any' })
      expect(rows).toEqual(before)
    })
  })

  describe('applyAddFollower', () => {
    it('already following -> noop, no event', () => {
      const result = applyAddFollower({ followers: ['a'], userId: 'a', actorId: ACTOR })
      expect(result).toEqual({ ok: true, followers: ['a'], events: [] })
    })
    it('new follower -> event follower_added', () => {
      const result = applyAddFollower({ followers: ['a'], userId: 'b', actorId: ACTOR })
      expect(result).toEqual({ ok: true, followers: ['a', 'b'], events: [{ type: 'follower_added', userId: ACTOR, targetUserId: 'b' }] })
    })
    it('limit: at the soft cap, adding a NEW follower is rejected', () => {
      const followers = Array.from({ length: TASK_FOLLOWER_SOFT_LIMIT }, (_, i) => `u${i}`)
      const result = applyAddFollower({ followers, userId: 'new', actorId: ACTOR })
      expect(result).toEqual({ ok: false, reason: 'limit' })
    })
    it('limit: re-adding an EXISTING follower at the cap is still a noop', () => {
      const followers = Array.from({ length: TASK_FOLLOWER_SOFT_LIMIT }, (_, i) => `u${i}`)
      const result = applyAddFollower({ followers, userId: 'u0', actorId: ACTOR })
      expect(result).toEqual({ ok: true, followers, events: [] })
    })
  })

  describe('applyRemoveFollower', () => {
    it('not following -> noop, no event', () => {
      const result = applyRemoveFollower({ followers: ['a'], userId: 'ghost', actorId: 'a' })
      expect(result).toEqual({ followers: ['a'], events: [] })
    })
    it('actor removes THEMSELVES -> event left', () => {
      const result = applyRemoveFollower({ followers: ['a', 'b'], userId: 'a', actorId: 'a' })
      expect(result).toEqual({ followers: ['b'], events: [{ type: 'left', userId: 'a', targetUserId: 'a' }] })
    })
    it('actor removes someone else -> event follower_removed', () => {
      const result = applyRemoveFollower({ followers: ['a', 'b'], userId: 'a', actorId: 'admin' })
      expect(result).toEqual({ followers: ['b'], events: [{ type: 'follower_removed', userId: 'admin', targetUserId: 'a' }] })
    })
  })
})

describe('task-c review round 1', () => {
  it('applySwitchCompletionMode rejects an invalid target mode', () => {
    expect(() =>
      applySwitchCompletionMode({ mode: 'all', status: 'open', rows: [], now: NOW, actorId: ACTOR, to: 'bogus' as never }),
    ).toThrow(TypeError)
  })
  it('follower limit: 49 existing -> add ok, 50 existing -> add rejected', () => {
    const below = Array.from({ length: TASK_FOLLOWER_SOFT_LIMIT - 1 }, (_, i) => `u${i}`)
    const okResult = applyAddFollower({ followers: below, userId: 'new', actorId: ACTOR })
    expect(okResult.ok).toBe(true)
    const full = Array.from({ length: TASK_FOLLOWER_SOFT_LIMIT }, (_, i) => `u${i}`)
    expect(applyAddFollower({ followers: full, userId: 'new', actorId: ACTOR })).toEqual({ ok: false, reason: 'limit' })
  })
  it('done any task + added assignee -> switch to all -> switch back to any: no second completed_by_any, no stamping', () => {
    const start = [row('a', NOW)]
    const added = applyAddAssignee({ mode: 'any', status: 'done', rows: start, now: NOW, actorId: ACTOR, userId: 'b' })
    if (!added.ok) throw new Error('add failed')
    const toAll = applySwitchCompletionMode({ mode: 'any', status: added.status, rows: added.rows, now: NOW, actorId: ACTOR, to: 'all' })
    expect(toAll.status).toBe('done')
    const later = new Date('2026-09-28T10:00:00.000Z')
    const backToAny = applySwitchCompletionMode({ mode: 'all', status: toAll.status, rows: toAll.rows, now: later, actorId: ACTOR, to: 'any' })
    expect(backToAny.events).toEqual([{ type: 'completion_mode_changed', userId: ACTOR }])
    expect(backToAny.rows).toEqual([row('a', NOW), row('b', null)])
    expect(backToAny.status).toBe('done')
  })
  it('stuck-done path: done any task + added assignee still reopens and can complete again', async () => {
    const { applyReopen: reopen, applyComplete: complete } = await import('../../src/tasks/task-completion')
    const added = applyAddAssignee({ mode: 'any', status: 'done', rows: [], now: NOW, actorId: ACTOR, userId: 'b' })
    expect(added.ok && added.status).toBe('done')
    if (!added.ok) return
    const reopened = reopen({ mode: 'any', rows: added.rows, actorId: 'creator1', createdBy: 'creator1', wasDone: true })
    expect(reopened.events).toEqual([{ type: 'reopened', userId: 'creator1' }])
    const completedAgain = complete({ mode: 'any', rows: reopened.rows, actorId: 'b', createdBy: 'creator1', now: NOW, wasDone: false })
    expect(completedAgain.events).toEqual([{ type: 'completed_by_any', userId: 'b', occurredAt: NOW }])
  })
})
