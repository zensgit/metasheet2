import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import {
  checkPatchRepair, collectPatchRepairs, createJournaledPatchRepairs,
} from '../../src/multitable/patch-formula-journal'
import { createPatchEditRecovery, PatchEditUnavailable, type PatchEditStage } from '../../src/multitable/patch-formula-edits'
import type { PatchFormulaRepair } from '../../src/multitable/patch-formula-repair'
import type { QueryFn } from '../../src/multitable/permission-service'

const req: PatchFormulaRepair['actor'] = { user: { id: 'editor', perms: ['multitable:write'] } }
const editAccess = { userId: 'editor', permissions: ['multitable:write'], isAdminRole: false }
const field = { id: 'total', name: 'Total', type: 'formula', property: { expression: '=123' } }
const target = { field, inputIds: ['total'] }

function saved(): PatchFormulaRepair {
  return {
    actor: { user: { id: 'editor' } }, sheetId: 'orders', recordId: 'first',
    limit: { mode: 'limited', digests: ['original-grant'] },
    targets: [{ ...target, ticket: 'original' }],
  }
}

function useJournal(execute: QueryFn) {
  const transaction = vi.fn((run: (tx: { query: QueryFn }) => Promise<unknown>) => run({
    query: (sql, params) => sql.startsWith('SET LOCAL') ? Promise.resolve({ rows: [] }) : execute(sql, params),
  }))
  vi.spyOn(poolManager, 'get').mockReturnValue({ transaction } as unknown as ReturnType<typeof poolManager.get>)
  return transaction
}

function deferred() {
  let resolve!: () => void
  const ready = new Promise<void>(open => { resolve = open })
  return { ready, resolve }
}

describe('ordinary PATCH formula repair journal', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const changes = new Map([['first', new Set(['qty'])]])
  const writer = async (sql: string) => ({ rows: sql.startsWith('INSERT INTO') ? [{ ticket: 'first-ticket' }] : [] })

  it('stages on the writer connection and acknowledges the exact tickets only after the post-commit work', async () => {
    const edits = createPatchEditRecovery(async () => true)
    const query = vi.fn(async (_sql: string, _args?: unknown[]) => ({ rows: [] }))
    const transaction = useJournal(query)
    const rows = new Map([...changes, ['second', new Set(['note'])], ['empty', new Set<string>()]] as const)
    const save = vi.fn(async (sql: string, _args?: unknown[]) => ({
      rows: sql.startsWith('INSERT') ? [{ ticket: 't1' }, { ticket: 't2' }] : [],
    }))
    const result = await edits.track(req, editAccess, async stage => {
      await stage.record(save, 'orders', rows, true)
      expect(transaction).not.toHaveBeenCalled()
      expect(save).toHaveBeenCalledTimes(2)
      const [sql, params] = save.mock.calls[1]
      expect(sql).toContain('INSERT INTO meta_patch_formula_edits')
      expect(JSON.parse(String(params?.[0]))).toEqual([{ id: 'first', fields: ['qty'] }, { id: 'second', fields: ['note'] }])
      expect(JSON.stringify(params)).not.toContain('multitable:write')
      return 42
    })
    expect(result).toBe(42)
    expect(transaction).toHaveBeenCalledOnce()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM meta_patch_formula_edits'), [['t1', 't2']])
  })

  it('does not open either journal for empty edits or plain records with no incoming formula links', async () => {
    const edits = createPatchEditRecovery(async () => true)
    const save = vi.fn(async () => ({ rows: [] }))
    const transaction = useJournal(save)
    await edits.track(req, editAccess, stage => stage.record(save, 'orders', new Map(), true))
    expect(save).not.toHaveBeenCalled()
    await edits.track(req, editAccess, stage => stage.record(save, 'orders', changes, false))
    expect(save).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledWith(expect.stringContaining('meta_links'), [['first']])
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each(['mismatched editor', 'missing editor', 'write error', 'short insert', 'missing ticket'])(
    'rejects an unprotected edit before the writer commits (%s)', async reason => {
      const request = reason === 'mismatched editor' ? { user: { id: 'other' } } : reason === 'missing editor' ? {} : req
      const edits = createPatchEditRecovery(async () => true)
      const transaction = useJournal(writer)
      const save = vi.fn(async () => {
        if (reason === 'write error') throw new Error('private')
        return { rows: reason === 'missing ticket' ? [{}] : [] }
      })
      await expect(edits.track(request, editAccess, stage => stage.record(save, 'orders', changes, true)))
        .rejects.toBeInstanceOf(PatchEditUnavailable)
      expect(transaction).not.toHaveBeenCalled()
      expect(console.warn).not.toHaveBeenCalled()
    },
  )

  it.each(['uncertain commit', 'incomplete calculation', 'memory only', 'actor changed'])(
    'leaves a recoverable receipt for %s and releases local ownership', async reason => {
      const edits = createPatchEditRecovery(async () => true)
      const enqueue = vi.fn()
      const query = vi.fn(async (sql: string) => {
        if (sql.includes('INSERT INTO meta_patch_formula_repairs')) throw new Error('private')
        return { rows: [] }
      })
      useJournal(query)
      const result = edits.track(req, editAccess, async stage => {
        await stage.record(writer, 'orders', changes, true)
        if (reason === 'uncertain commit') throw new Error('connection lost')
        if (reason === 'incomplete calculation') stage.handoff.incomplete = true
        else {
          const actor = reason === 'actor changed' ? { user: { id: 'another' } } : req
          await collectPatchRepairs({ enqueue }, actor, { editAccess, handoff: stage.handoff },
            async busy => busy('first', 'orders', [target]))
          expect(enqueue).toHaveBeenCalledTimes(reason === 'actor changed' ? 0 : 1)
          expect(stage.handoff.incomplete).toBe(true)
        }
        return 'committed'
      })
      if (reason === 'uncertain commit') await expect(result).rejects.toThrow('connection lost')
      else await expect(result).resolves.toBe('committed')
      await edits.scan()
      expect(query.mock.calls.map(([sql]) => sql).join(' ')).not.toMatch(/DELETE|renewing/)
      expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('private'))
    },
  )

  it('renews a pending HTTP calculation and keeps the successful response on an acknowledgement failure', async () => {
    const edits = createPatchEditRecovery(async () => true)
    const query = vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.startsWith('DELETE')) throw new Error('private')
      return { rows: [] }
    })
    useJournal(query)
    await expect(edits.track(req, editAccess, async stage => {
      await stage.record(writer, 'orders', changes, true)
      await edits.scan()
      expect(query).toHaveBeenCalledWith(expect.stringContaining('WITH renewing'), [['first-ticket'], expect.any(Number)])
      return 42
    })).resolves.toBe(42)
    expect(console.warn).toHaveBeenCalledWith('[multitable] Formula edit acknowledgement unavailable')
    expect(console.warn).toHaveBeenCalledOnce()
  })

  it('drains claimed work and only acknowledges completed rows even when another calculation fails', async () => {
    const gate = deferred()
    const started = vi.fn()
    const edits = createPatchEditRecovery(async edit => {
      started(edit.recordId)
      await gate.ready
      if (edit.recordId === 'a') throw new Error('private')
      return edit.recordId === 'c'
    })
    const query = vi.fn(async (sql: string, _args?: unknown[]) => ({
      rows: sql.includes('WITH due') ? ['a', 'b', 'c'].map(id => ({ ticket: id, record_id: id })) : [],
    }))
    useJournal(query)
    await edits.scan()
    await edits.scan()
    expect(query.mock.calls.filter(([sql]) => sql.includes('WITH due'))).toHaveLength(1)
    expect(started).toHaveBeenCalledOnce()
    const done = vi.fn()
    const draining = edits.drain().then(done)
    await vi.advanceTimersByTimeAsync(50)
    expect(done).not.toHaveBeenCalled()
    gate.resolve()
    await draining
    expect(started).toHaveBeenCalledTimes(3)
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('DELETE')).map(([, args]) => args)).toEqual([[['c']]])
    expect(console.warn).toHaveBeenCalledWith('[multitable] Interrupted formula edit recovery failed')
    expect(console.warn).toHaveBeenCalledOnce()
  })

  it('retries only the original receipt deletion on a transient lock error', async () => {
    const edits = createPatchEditRecovery(async () => true)
    const remove = vi.fn(async (sql: string, params?: unknown[]) => {
      expect(sql).toContain('DELETE FROM meta_patch_formula_edits')
      expect(params).toEqual([['first-ticket']])
      if (remove.mock.calls.length === 1) throw Object.assign(new Error('busy'), { code: '55P03' })
      return { rows: [] }
    })
    const transactions = useJournal(remove)
    const run = vi.fn(async (stage: PatchEditStage) => {
      await stage.record(writer, 'orders', changes, true)
      return 'committed'
    })
    await expect(edits.track(req, editAccess, run)).resolves.toBe('committed')
    expect(run).toHaveBeenCalledOnce()
    expect(transactions).toHaveBeenCalledTimes(2)
    expect(remove).toHaveBeenCalledTimes(2)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('does no per-field registration for a successful edit, an empty target list or a missing actor', async () => {
    const pool = vi.spyOn(poolManager, 'get')
    const enqueue = vi.fn()
    expect(await collectPatchRepairs({ enqueue }, req, { editAccess }, async () => 'committed')).toBe('committed')
    await collectPatchRepairs({ enqueue }, req, { editAccess }, async busy => busy('first', 'orders', []))
    await collectPatchRepairs({ enqueue }, {}, { editAccess }, async busy => busy('first', 'orders', [target]))
    await collectPatchRepairs({ enqueue }, { user: { id: 'other' } }, { editAccess }, async busy => busy('first', 'orders', [target]))
    expect(pool).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('retains the committed response during a rolling upgrade, but still checks the live actor', async () => {
    const enqueue = vi.fn()
    const write = useJournal(async () => { throw new Error('synthetic missing table') })
    const result = await collectPatchRepairs({ enqueue }, req, { editAccess }, async busy => {
      busy('first', 'orders', [target])
      busy('second', 'orders', [target])
      return 7
    })
    expect(result).toBe(7)
    expect(write).toHaveBeenCalledOnce()
    expect(enqueue).toHaveBeenCalledTimes(2)
    const [work] = enqueue.mock.calls[0] as [PatchFormulaRepair]
    expect(work.targets).toEqual([target])
    expect(work.limit?.mode).toBe('limited')
    const read = vi.fn(async () => ({ rows: [] }))
    expect(await checkPatchRepair(read, work)).toBeNull()
    expect(read).toHaveBeenCalledWith(expect.stringContaining('FROM users'), ['editor', null, null, 'orders'])
    expect(console.warn).toHaveBeenCalledOnce()
    expect(console.warn).toHaveBeenCalledWith('[multitable] Formula repair registration unavailable, queued in memory')
  })

  it('refuses a memory-only task without an editor instead of resolving anonymous access', async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    expect(await checkPatchRepair(query, { ...saved(), actor: {}, targets: [target] })).toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it('finishes registration before returning an error from a later field in the same edit', async () => {
    const registered = deferred()
    const enqueue = vi.fn()
    useJournal(async (_sql, params) => {
      await registered.ready
      const [row] = JSON.parse(String(params?.[0])) as Array<{ work_key: string }>
      return { rows: [{ work_key: row.work_key, ticket: 'persisted' }] }
    })
    const attempt = collectPatchRepairs({ enqueue }, req, { editAccess }, async busy => {
      busy('first', 'orders', [target])
      throw new Error('other field')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(enqueue).not.toHaveBeenCalled()
    registered.resolve()
    await expect(attempt).rejects.toThrow('other field')
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ targets: [{ ...target, ticket: 'persisted' }] }))
  })

  it.each([false, true])('keeps a durable parent if a child cannot be persisted (later failure=%s)', async laterError => {
    const sql: string[] = []
    useJournal(async statement => {
      sql.push(statement)
      if (statement.startsWith('INSERT')) throw new Error('registration failed')
      return { rows: [] }
    })
    const enqueue = vi.fn()
    const queue = createJournaledPatchRepairs(async parent => {
      await collectPatchRepairs({ enqueue }, parent.actor, { fromSheetId: parent.sheetId, parent, editAccess }, async busy => {
        busy('linked', 'summary', [target])
        if (laterError) throw new Error('later field failed')
      })
      return 'done'
    })
    queue.enqueue(saved())
    await vi.advanceTimersByTimeAsync(25)
    await queue.drain()
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      fromSheetId: 'orders', limit: saved().limit, targets: [target],
    }))
    expect(sql).toEqual([expect.stringContaining('INSERT INTO meta_patch_formula_repairs')])
    expect(queue.tickets()).toEqual([])
    expect(console.warn).toHaveBeenCalledTimes(2)
  })

  it.each([
    '08006', '57P01', '40001', '57014', '40P01', '55P03', '22012', '25P02',
    'timeout exceeded when trying to connect', 'Query read timeout',
  ])('only acknowledges terminal calculation errors (%s)', async code => {
    const query = vi.fn(async () => ({ rows: [] }))
    useJournal(query)
    const failure = code.includes(' ') ? new Error(code) : Object.assign(new Error('private'), { code })
    const queue = createJournaledPatchRepairs(async () => { throw failure })
    queue.enqueue(saved())
    await vi.advanceTimersByTimeAsync(25)
    await queue.drain()
    expect(queue.tickets()).toEqual([])
    if (code === '22012' || code === '25P02') {
      expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM meta_patch_formula_repairs'), [['original']])
    } else expect(query).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledOnce()
    expect(console.warn).toHaveBeenCalledWith('[multitable] Deferred formula calculation failed')
  })

  it.each([['55P03', 2], ['40P01', 2], ['42501', 1], ['08006', 1]] as const)(
    'bounds acknowledgement attempts without repeating the calculation (%s)', async (code, attempts) => {
      const query = vi.fn(async () => { throw Object.assign(new Error('private'), { code }) })
      const transaction = useJournal(query)
      const calculate = vi.fn(async () => 'done' as const)
      const queue = createJournaledPatchRepairs(calculate)
      queue.enqueue(saved())
      await vi.advanceTimersByTimeAsync(25)
      await queue.drain()
      expect(calculate).toHaveBeenCalledOnce()
      expect(transaction).toHaveBeenCalledTimes(attempts)
      for (let n = 1; n <= attempts; n++) {
        expect(query).toHaveBeenNthCalledWith(n, expect.stringContaining('DELETE FROM meta_patch_formula_repairs'), [['original']])
      }
      expect(queue.tickets()).toEqual([])
      expect(console.warn).toHaveBeenCalledOnce()
    },
  )

  it('renews only live generations and acknowledges just after successful completion', async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    useJournal(query)
    const gate = deferred()
    let runs = 0
    const queue = createJournaledPatchRepairs(async () => {
      if (++runs === 1) return 'busy'
      await gate.ready
      return 'done'
    })
    queue.enqueue(saved())
    await vi.advanceTimersByTimeAsync(25)
    expect(queue.tickets()).toEqual(['original'])
    await vi.advanceTimersByTimeAsync(50)
    expect(runs).toBe(2)
    expect(queue.tickets()).toEqual(['original'])
    expect(query).not.toHaveBeenCalled()
    gate.resolve()
    await queue.drain()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM meta_patch_formula_repairs'), [['original']])
    expect(queue.tickets()).toEqual([])
  })

  it('joins a final scan on stop, never overlaps scans and does not schedule another one', async () => {
    const gate = deferred()
    const transaction = useJournal(async () => { await gate.ready; return { rows: [] } })
    const queue = createJournaledPatchRepairs(async () => 'done')
    const stop = queue.start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(transaction).toHaveBeenCalledOnce()
    const joined = vi.fn()
    const stopping = stop().then(joined)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(joined).not.toHaveBeenCalled()
    gate.resolve()
    await stopping
    expect(joined).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(transaction).toHaveBeenCalledOnce()
  })

  it('emits one values-free warning per outage and resumes polling after a failed scan', async () => {
    let attempts = 0
    useJournal(async () => {
      if (++attempts !== 3) throw new Error('private')
      return { rows: [] }
    })
    const stop = createJournaledPatchRepairs(async () => 'done').start()
    await vi.advanceTimersByTimeAsync(8_000)
    await stop()
    expect(attempts).toBe(5)
    expect(console.warn).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenCalledWith('[multitable] Formula repair recovery unavailable')
  })
})
