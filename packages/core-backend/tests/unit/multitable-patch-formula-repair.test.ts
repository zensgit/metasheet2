import { AsyncLocalStorage } from 'node:async_hooks'
import type { Request } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveRequestAccess } from '../../src/multitable/access'
import { retryStalePatchReads } from '../../src/multitable/derived-write-fence'
import {
  createPatchFormulaRepairQueue, patchFormulaActor, type PatchFormulaRepair,
} from '../../src/multitable/patch-formula-repair'

function target(id: string, expression = '=1') {
  return { field: { id, type: 'formula', name: id, property: { expression } }, inputIds: [id] }
}

function repair(overrides: Partial<PatchFormulaRepair> = {}): PatchFormulaRepair {
  return {
    actor: { user: { id: 'editor', perms: ['multitable:write'] }, authenticatedTenantId: 'tenant' },
    limit: { mode: 'limited', digests: ['editor-grant'] },
    sheetId: 'summary', recordId: 'report', targets: [target('sum')],
    ...overrides,
  }
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

describe('ordinary PATCH formula repairs', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps an independent actor identity without the request body, headers or extra claims', async () => {
    const roles = [' member ']
    const permissions = [' multitable:read ']
    const req = {
      user: { sub: 'editor', permissions, roles, extra: 'private' },
      authenticatedTenantId: ' tenant ', headers: { cookie: 'private' }, body: { cell: 'private' },
    } as unknown as Request
    const before = await resolveRequestAccess(req)
    const actor = patchFormulaActor(req)
    roles.push('admin')
    permissions.push('*:*')
    expect(await resolveRequestAccess(actor as Request)).toEqual(before)
    expect(JSON.stringify(actor)).not.toContain('private')
    expect(patchFormulaActor({} as Request)).toBeNull()
  })

  it('preserves the request access resolver’s alternate user IDs and explicit role', async () => {
    for (const user of [{ id: 7, role: ' admin ' }, { userId: 'other', perms: ['multitable:read'] }]) {
      const req = { user } as Request
      const actor = patchFormulaActor(req)
      expect(await resolveRequestAccess(actor as Request)).toEqual(await resolveRequestAccess(req))
    }
  })

  it('merges duplicate fields, retains the newer definition and leaves the request context', async () => {
    const context = new AsyncLocalStorage<string>()
    const observed: Array<string | undefined> = []
    const run = vi.fn(async (_work: PatchFormulaRepair) => {
      observed.push(context.getStore())
      return 'done' as const
    })
    const { enqueue } = createPatchFormulaRepairQueue(run)
    context.run('request', () => {
      enqueue(repair({ targets: [] }))
      enqueue(repair())
      enqueue(repair({ targets: [target('sum', '=2'), target('double')] }))
    })
    expect(run).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0].targets).toEqual([target('sum', '=2'), target('double')])
    expect(observed).toEqual([undefined])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('separates actors, permissions, tenants, sheets and one-hop work, with at most two runners', async () => {
    const { wait, open } = gate()
    const calls: PatchFormulaRepair[] = []
    const { enqueue } = createPatchFormulaRepairQueue(async work => {
      calls.push(work)
      await wait
      return 'done'
    })
    const { actor } = repair()
    const inputs = [
      repair(), repair({ fromSheetId: 'summary' }), repair({ fromSheetId: 'orders' }),
      repair({ sheetId: 'another' }), repair({ recordId: 'second' }),
      repair({ actor: { ...actor, authenticatedTenantId: 'other' } }),
      repair({ actor: { ...actor, user: { ...actor.user, id: 'another' } } }),
      repair({ actor: { ...actor, user: { ...actor.user, perms: ['multitable:read'] } } }),
      repair({ actor: { ...actor, apiTokenId: 'test-token-id' } }),
      repair({ limit: { mode: 'limited', digests: ['different-grant'] } }),
    ]
    inputs.forEach(enqueue)
    await vi.advanceTimersByTimeAsync(25)
    expect(calls).toHaveLength(2)
    open()
    await vi.runAllTimersAsync()
    expect(calls).toEqual(inputs)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['done', 'busy', 'failure'] as const)('does not lose edits that arrive during a %s attempt', async first => {
    const { wait, open } = gate()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen: PatchFormulaRepair[] = []
    const { enqueue } = createPatchFormulaRepairQueue(async work => {
      seen.push(work)
      if (seen.length > 1) return 'done'
      await wait
      if (first === 'failure') throw new Error('private')
      return first
    })
    enqueue(repair({ targets: [target('sum'), target('other')] }))
    await vi.advanceTimersByTimeAsync(25)
    enqueue(repair({ targets: [target('sum', '=3')] }))
    await vi.advanceTimersByTimeAsync(500)
    expect(seen).toHaveLength(1)
    open()
    await vi.runAllTimersAsync()
    expect(seen).toHaveLength(2)
    expect(seen[0].targets).toEqual([target('sum'), target('other')])
    expect(seen[1].targets).toEqual(first === 'busy' ? [target('sum', '=3'), target('other')] : [target('sum', '=3')])
    expect(warn).toHaveBeenCalledTimes(first === 'failure' ? 1 : 0)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('backs off while the lock persists, drains, and accepts a later independent edit', async () => {
    const times: number[] = []
    const start = Date.now()
    const { enqueue } = createPatchFormulaRepairQueue(async () => {
      times.push(Date.now() - start)
      return times.length < 10 ? 'busy' : 'done'
    })
    enqueue(repair())
    await vi.runAllTimersAsync()
    expect(times).toEqual([25, 75, 175, 375, 775, 1575, 3175, 5175, 7175, 9175])
    expect(vi.getTimerCount()).toBe(0)
    enqueue(repair())
    await vi.advanceTimersByTimeAsync(25)
    expect(times.at(-1)).toBe(9200)
  })

  it('shares backoff only for a confirmed busy field and retains every pending generation', async () => {
    const probes: number[] = []
    const completed: PatchFormulaRepair[] = []
    const start = Date.now()
    let held = true
    const queue = createPatchFormulaRepairQueue(async work => {
      if (held && work.sheetId === 'summary' && work.targets.some(t => t.inputIds.includes('link'))) {
        probes.push(Date.now() - start)
        return { busyFieldId: 'link' }
      }
      completed.push(work)
      return 'done'
    })
    const item = (i: number, ticket = String(i)) => repair({
      recordId: 'row-' + i,
      targets: [{ ...target('sum'), inputIds: ['sum', 'link'], ticket }],
    })
    for (let i = 0; i < 128; i++) queue.enqueue(item(i))
    const idle = vi.fn()
    const draining = queue.drain().then(idle)
    await vi.advanceTimersByTimeAsync(30)
    queue.enqueue(item(0, 'replacement'))
    queue.enqueue({ ...item(129), sheetId: 'other' })
    queue.enqueue(repair({ recordId: 'independent' }))
    await vi.advanceTimersByTimeAsync(300)
    expect([...new Set(probes)]).toEqual([25, 75, 175])
    for (const time of new Set(probes)) expect(probes.filter(t => t === time).length).toBeLessThanOrEqual(2)
    expect(completed.map(work => work.recordId)).toEqual(['row-129', 'independent'])
    expect(queue.tickets()).toEqual(['replacement', ...Array.from({ length: 127 }, (_, i) => String(i + 1))])
    expect(idle).not.toHaveBeenCalled()
    held = false
    await vi.runAllTimersAsync()
    await draining
    expect(completed).toHaveLength(130)
    expect(new Set(completed.map(work => work.recordId)).size).toBe(130)
    expect(completed.find(work => work.recordId === 'row-0')?.targets[0].ticket).toBe('replacement')
    expect(idle).toHaveBeenCalledOnce()
    expect(queue.tickets()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares a field timer without mixing actors, tenants, permission limits or tickets', async () => {
    let held = true
    const completed: PatchFormulaRepair[] = []
    const queue = createPatchFormulaRepairQueue(async work => {
      if (held) return { busyFieldId: 'sum' }
      completed.push(work)
      return 'done'
    })
    const { actor } = repair()
    const jobs = [
      repair(),
      repair({ actor: { ...actor, user: { ...actor.user, id: 'other' } } }),
      repair({ actor: { ...actor, authenticatedTenantId: 'other' } }),
      repair({ limit: { mode: 'limited', digests: ['other-grant'] } }),
    ].map((work, i) => ({ ...work, targets: [{ ...target('sum'), ticket: String(i) }] }))
    queue.enqueue(jobs[0])
    await vi.advanceTimersByTimeAsync(25)
    jobs.slice(1).forEach(queue.enqueue)
    await vi.advanceTimersByTimeAsync(25)
    expect(vi.getTimerCount()).toBe(1)
    expect(queue.tickets()).toEqual(['0', '1', '2', '3'])
    expect(completed).toEqual([])
    held = false
    await vi.advanceTimersByTimeAsync(25)
    expect(completed).toEqual(jobs)
    expect(queue.tickets()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    await queue.drain()
  })

  it('does not suspend a replacement that no longer uses the busy input', async () => {
    const { wait, open } = gate()
    const seen: string[] = []
    const queue = createPatchFormulaRepairQueue(async work => {
      seen.push(work.targets[0].inputIds.join(','))
      if (seen.length === 1) {
        await wait
        return { busyFieldId: 'old' }
      }
      return 'done'
    })
    queue.enqueue(repair({ targets: [{ ...target('sum'), inputIds: ['sum', 'old'] }] }))
    await vi.advanceTimersByTimeAsync(25)
    queue.enqueue(repair())
    open()
    await vi.advanceTimersByTimeAsync(25)
    expect(seen).toEqual(['sum,old', 'sum'])
    await queue.drain()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits through backoff, a running source and a follow-up summary before reporting idle', async () => {
    const { wait, open } = gate()
    const calls: string[] = []
    const { enqueue, drain } = createPatchFormulaRepairQueue(async work => {
      calls.push(work.recordId)
      if (calls.length === 1) return 'busy'
      if (work.recordId === 'source') {
        await wait
        enqueue(repair({ fromSheetId: 'orders' }))
      }
      return 'done'
    })
    await drain()
    enqueue(repair({ recordId: 'source' }))
    const idle = vi.fn()
    const pending = drain().then(idle)
    await vi.advanceTimersByTimeAsync(25)
    expect(calls).toEqual(['source'])
    expect(idle).not.toHaveBeenCalled()
    const second = drain().then(idle)
    await vi.advanceTimersByTimeAsync(50)
    expect(calls).toEqual(['source', 'source'])
    expect(idle).not.toHaveBeenCalled()
    open()
    await vi.advanceTimersByTimeAsync(0)
    expect(idle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(25)
    await Promise.all([pending, second])
    expect(calls).toEqual(['source', 'source', 'report'])
    expect(idle).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    await drain()
  })

  it('preserves only a confirmed busy group if a later calculation throws', async () => {
    const enqueue = vi.fn()
    const failure = new Error('independent calculation failed')
    const targets = new Map(['sum', 'other'].map(id => [id, target(id)]))
    await expect(retryStalePatchReads(vi.fn(), { count: 1 }, async (_query, reads) => {
      const read = { sheetId: 'summary', version: 1, xmin: '11', targets }
      reads.set('busy', { ...read, busyFields: new Set(['sum']) })
      reads.set('unrelated', read)
      throw failure
    }, new Map(), enqueue)).rejects.toBe(failure)
    expect(enqueue.mock.calls).toEqual([['busy', 'summary', [target('sum')]]])
  })
})
