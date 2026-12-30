import type { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchAttendanceResultEventOutboxV1 } from '../../src/attendance/w4c2-outbox-dispatcher'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import * as rbac from '../../src/rbac/service'
import type { PluginContext } from '../../src/types/plugin'

// S7-2 precursor (owner P3 on #4415, RATIFIED S7 lock OD-S7-5=d): the approval-assignee resolver port
// is a CAPABILITY BOUNDARY, not a type description — the host injects it into plugin-attendance ONLY.
// Behavior-anchored: we build real plugin contexts through the same private builder the loader uses
// (constructor-initialized injector; no server start, no DB touch on this path) and observe the
// services surface a plugin would actually receive. The positive control (attendance HAS the port,
// with the host-resolved max) keeps the negative leg from passing vacuously if the builder ever
// stops injecting the port at all.

type ContextBuilder = { createPluginContext: (loaded: unknown) => PluginContext }

function contextFor(name: string): PluginContext {
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1' })
  return (server as unknown as ContextBuilder).createPluginContext({
    manifest: { name, version: '0.0.0' },
    path: `/nonexistent/${name}`,
  })
}

describe('attendance outbox connection ownership', () => {
  afterEach(() => vi.restoreAllMocks())

  function failingTransaction(statement: string, rejected: boolean) {
    const original = new Error('transaction failed')
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.startsWith('SAVEPOINT')) throw Object.assign(new Error('idle'), { code: '25P01' })
      if (sql === statement) throw original
      if (sql === 'ROLLBACK' && rejected) throw new Error('rollback timeout')
      return { rows: [] }
    })
    return { original, client: { query, release: vi.fn() } }
  }

  describe.each(['BEGIN', 'COMMIT'])('failed %s', statement => {
    it.each([false, true])('preserves the error and releases once (rollback rejected: %s)', async rejected => {
      const port = contextFor('plugin-attendance').services!.attendanceW4SegmentCalculation!
      const { original, client } = failingTransaction(statement, rejected)
      const pool = { connect: async () => client }
      vi.spyOn(poolManager.get(), 'getInternalPool').mockReturnValue(pool as unknown as Pool)
      await expect(port.drainResultEventOutbox({ emit: vi.fn() })).rejects.toBe(original)
      expect(client.query.mock.calls.filter(([sql]) => sql === 'ROLLBACK')).toEqual([['ROLLBACK', []]])
      expect(client.release.mock.calls).toStrictEqual(rejected ? [[true]] : [[]])
    })
  })

  it('leaves release to the caller when dispatching directly on a supplied connection', async () => {
    const { original, client } = failingTransaction('COMMIT', true)
    await expect(dispatchAttendanceResultEventOutboxV1(client, { emit: vi.fn() })).rejects.toBe(original)
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK', [])
    expect(client.release).not.toHaveBeenCalled()
  })
})

describe('attendance approval inbox access', () => {
  afterEach(() => vi.restoreAllMocks())

  it('exposes the permission check only to the attendance plugin', () => {
    expect(typeof contextFor('plugin-attendance').services?.getAttendanceApprovalInboxAccess).toBe('function')
    expect(contextFor('plugin-integration-core').services?.getAttendanceApprovalInboxAccess).toBeUndefined()
  })

  it('checks the current effective permission for each tab, including the delegated admin grant', async () => {
    const grant = new Set(['attendance:read'])
    vi.spyOn(rbac, 'isAdmin').mockResolvedValue(false)
    vi.spyOn(rbac, 'userHasPermission').mockImplementation(async (_id, code) => grant.has(code))
    const access = contextFor('plugin-attendance').services!.getAttendanceApprovalInboxAccess!
    expect(await access('employee', 'mine')).toEqual({ fullAdmin: false })
    expect(await access('employee', 'pending')).toBeNull()
    grant.add('attendance:approve')
    expect(await access('employee', 'pending')).toEqual({ fullAdmin: false })
    grant.add('attendance:admin')
    expect(await access('employee', 'processed')).toEqual({ fullAdmin: true })
    grant.clear()
    expect(await access('employee', 'processed')).toBeNull()
  })
})

describe('keepOrgMembers is scoped to plugin-after-sales', () => {
  it('keeps everybody in compatibility mode, without a statement, and no other plugin receives it', async () => {
    const keep = contextFor('plugin-after-sales').services?.keepOrgMembers
    expect(await keep!('org:after-sales', 'another', ['one', 'two'])).toEqual(['one', 'two'])
    for (const name of ['plugin-attendance', 'plugin-integration-core', 'plugin-some-other']) {
      expect(contextFor(name).services?.keepOrgMembers).toBeUndefined()
    }
  })
})

describe('S7-2 precursor — approvalAssigneeResolver port is scoped to plugin-attendance', () => {
  it('plugin-attendance receives the port (positive control, host-resolved max present, direct_manager implemented)', () => {
    const services = contextFor('plugin-attendance').services as {
      approvalAssigneeResolver?: { maxManagerChainLevels: number; implementedKinds: readonly string[] }
    }
    expect(services.approvalAssigneeResolver).toBeDefined()
    expect(typeof services.approvalAssigneeResolver?.maxManagerChainLevels).toBe('number')
    expect(services.approvalAssigneeResolver?.maxManagerChainLevels).toBeGreaterThanOrEqual(1)
    expect(Array.isArray(services.approvalAssigneeResolver?.implementedKinds)).toBe(true)
    // S7-2/S7-3/S7-4: direct_manager + dept_head + manager_at_level implemented; continuous_managers OUT.
    expect(services.approvalAssigneeResolver?.implementedKinds).toContain('direct_manager')
    expect(services.approvalAssigneeResolver?.implementedKinds).toContain('dept_head')
    expect(services.approvalAssigneeResolver?.implementedKinds).toContain('manager_at_level')
    expect(services.approvalAssigneeResolver?.implementedKinds).not.toContain('continuous_managers')
  })

  it('a non-attendance plugin does NOT receive the port', () => {
    const services = contextFor('plugin-some-other').services as { approvalAssigneeResolver?: unknown }
    expect(services.approvalAssigneeResolver).toBeUndefined()
  })

  it('plugin-integration-core (the other allowlisted capability holder) does NOT receive this port', () => {
    const services = contextFor('plugin-integration-core').services as { approvalAssigneeResolver?: unknown }
    expect(services.approvalAssigneeResolver).toBeUndefined()
  })

  it('scoping removes ONLY the resolver port — other shared services stay present for other plugins', () => {
    const services = contextFor('plugin-some-other').services as Record<string, unknown>
    expect(services.workdayCalendar).toBeDefined()
    expect(services.attendanceScheduler).toBeDefined()
    expect(services.notification).toBeDefined()
  })
})

// Approval change-request lock v5.9, product entry v2 phase A: the cancel-round entry port lends a
// plugin the dedicated cancel-round creation path, so it carries the same least-privilege posture as
// the resolver port above — plugin-attendance ONLY. Same builder, same three legs; the positive
// control keeps the negatives from passing vacuously.
describe('product entry phase A + A2 — approvalCancelRoundEntry port is scoped to plugin-attendance', () => {
  type EntryPort = {
    canReadDocument?: unknown
    readRoundSummary?: unknown
    launch?: unknown
    decide?: unknown
    withdraw?: unknown
    listSeatedPendingRounds?: unknown
  }

  it('plugin-attendance receives the port with all six methods (positive control)', () => {
    const services = contextFor('plugin-attendance').services as { approvalCancelRoundEntry?: EntryPort }
    expect(services.approvalCancelRoundEntry).toBeDefined()
    expect(typeof services.approvalCancelRoundEntry?.canReadDocument).toBe('function')
    expect(typeof services.approvalCancelRoundEntry?.readRoundSummary).toBe('function')
    expect(typeof services.approvalCancelRoundEntry?.launch).toBe('function')
    // A2: the approver's approve / reject and the requester's withdraw.
    expect(typeof services.approvalCancelRoundEntry?.decide).toBe('function')
    expect(typeof services.approvalCancelRoundEntry?.withdraw).toBe('function')
    // C2: the approver's 「cancellations waiting for me」 list.
    expect(typeof services.approvalCancelRoundEntry?.listSeatedPendingRounds).toBe('function')
  })

  it('a non-attendance plugin does NOT receive the port', () => {
    const services = contextFor('plugin-some-other').services as { approvalCancelRoundEntry?: unknown }
    expect(services.approvalCancelRoundEntry).toBeUndefined()
  })

  it('plugin-integration-core (the other allowlisted capability holder) does NOT receive the port', () => {
    const services = contextFor('plugin-integration-core').services as { approvalCancelRoundEntry?: unknown }
    expect(services.approvalCancelRoundEntry).toBeUndefined()
  })
})
