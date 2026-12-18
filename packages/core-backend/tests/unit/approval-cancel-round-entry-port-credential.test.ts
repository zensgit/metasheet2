import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'

/**
 * AOI-12 — what the cancel-round entry port hands the approval service, seen from the service's side.
 *
 * Under session-org enforcement the service decides a cancel round over an attendance request only
 * for a request object the entry port registered for that round's own instance. This pins the port's
 * half: at the moment the service is called (read synchronously, before the service awaits anything)
 * the request is registered for exactly the instance being dispatched, it is a fresh object per
 * dispatch, and it carries nothing but `action` and an optional `comment`, so the registration is not
 * a property that a spread or a serialised copy could carry along.
 */

type SeenDispatch = {
  engineInstanceId: unknown
  request: unknown
  argumentCount: number
  registeredAtCall: boolean
  registeredForAnotherInstance: boolean
}

const seen = vi.hoisted(() => ({ dispatches: [] as SeenDispatch[] }))

vi.mock('../../src/services/ApprovalProductService', async () => {
  const gate = await import('../../src/approvals/approval-cancel-round-central-decision-gate')
  return {
    ApprovalProductService: class {
      // Not `async`: the registration is read in the same tick as the call.
      dispatchAction(...args: unknown[]) {
        const [engineInstanceId, request] = args
        seen.dispatches.push({
          engineInstanceId,
          request,
          argumentCount: args.length,
          registeredAtCall: gate.isCancelRoundEntryPortDispatchV1(request, String(engineInstanceId)),
          registeredForAnotherInstance: gate.isCancelRoundEntryPortDispatchV1(request, 'engine-other'),
        })
        return Promise.resolve({})
      }
    },
  }
})

import { dispatchOnLatestCancelRound } from '../../src/approvals/approval-cancel-round-entry-port'
import { isCancelRoundEntryPortDispatchV1 } from '../../src/approvals/approval-cancel-round-central-decision-gate'

const actor = {
  userId: 'actor-1',
  userName: 'Actor One',
  roles: ['attendance_approver'],
  ip: null,
  userAgent: 'unit-test-agent',
}

/** The two reads `dispatchOnLatestCancelRound` issues without a publisher: the round, then its outcome. */
function roundQuery(engineInstanceId = 'engine-1'): Queryable {
  return {
    async query(sql: string) {
      if (sql.includes('FROM approval_rounds r')) {
        return {
          rows: [{ round_id: 'round-1', engine_instance_id: engineInstanceId, outcome: 'pending' }],
          rowCount: 1,
        }
      }
      if (sql.startsWith('SELECT outcome FROM approval_rounds')) {
        return { rows: [{ outcome: 'applied' }], rowCount: 1 }
      }
      throw new Error(`unexpected query in this unit test: ${sql.slice(0, 60)}`)
    },
  } as unknown as Queryable
}

describe('AOI-12 cancel-round entry port — the request handed to the service is the registered one', () => {
  beforeEach(() => {
    seen.dispatches.length = 0
  })

  it.each(['approve', 'reject', 'revoke'] as const)(
    'a dispatched %s is registered for the round instance at call time, and carries only action and comment',
    async (action) => {
      for (const [comment, keys] of [
        [null, ['action']],
        [undefined, ['action']],
        ['a note', ['action', 'comment']],
      ] as const) {
        seen.dispatches.length = 0
        const result = await dispatchOnLatestCancelRound(roundQuery(), 'doc-1', actor, action, comment)
        expect(result).toMatchObject({ ok: true, round: { roundId: 'round-1' } })
        expect(seen.dispatches).toHaveLength(1)
        const [dispatch] = seen.dispatches
        expect(dispatch.engineInstanceId).toBe('engine-1')
        expect(dispatch.argumentCount).toBe(3)
        expect(dispatch.registeredAtCall).toBe(true)
        expect(dispatch.registeredForAnotherInstance).toBe(false)
        // String and symbol keys alike: nothing on the object marks it.
        expect(Reflect.ownKeys(dispatch.request as object)).toEqual([...keys])
        expect(dispatch.request).toEqual(comment ? { action, comment } : { action })
        expect(Object.getPrototypeOf(dispatch.request)).toBe(Object.prototype)
      }
    },
  )

  it('each dispatch builds its own request: a registration is not shared across dispatches or instances', async () => {
    await dispatchOnLatestCancelRound(roundQuery('engine-1'), 'doc-1', actor, 'reject', 'first')
    await dispatchOnLatestCancelRound(roundQuery('engine-2'), 'doc-2', actor, 'reject', 'first')
    expect(seen.dispatches).toHaveLength(2)
    const [first, second] = seen.dispatches
    expect(first.request).not.toBe(second.request)
    expect(first.request).toEqual(second.request)
    expect([first.registeredAtCall, second.registeredAtCall]).toEqual([true, true])
    expect(isCancelRoundEntryPortDispatchV1(first.request, 'engine-2')).toBe(false)
    expect(isCancelRoundEntryPortDispatchV1(second.request, 'engine-1')).toBe(false)
    expect(isCancelRoundEntryPortDispatchV1({ ...(first.request as object) }, 'engine-1')).toBe(false)
  })

  it('nothing is registered when there is no round to dispatch on', async () => {
    const noRound = {
      async query() {
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Queryable
    expect(await dispatchOnLatestCancelRound(noRound, 'doc-1', actor, 'approve', null)).toEqual({ ok: false, noRound: true })
    expect(seen.dispatches).toEqual([])
  })
})
