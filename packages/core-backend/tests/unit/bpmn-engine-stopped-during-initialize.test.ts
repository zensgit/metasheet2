/**
 * MO-A2b (X.8 E1): a fenced server stops the one consumer that starts outside startOnce — the BPMN engine routes/workflow.ts
 * initializes when its module loads. `shutdown()` sets `stopped`, so an `initialize()` still in flight resumes no instance
 * and starts no timer poller. The control (no shutdown) proves the recording sees both.
 * Mutation testing of round 6: removing either `if (this.stopped) return` left every test green before this file.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const recorded = vi.hoisted(() => ({ tables: [] as string[], release: null as null | (() => void) }))

vi.mock('../../src/db/db', () => {
  const rows = () => {
    const chain = {
      selectAll: () => chain,
      where: () => chain,
      execute: async () => [] as unknown[],
    }
    return chain
  }
  return {
    db: {
      selectFrom: (table: string) => {
        recorded.tables.push(table)
        if (table === 'bpmn_process_definitions') {
          // The definitions load is held open, so shutdown() can run while initialize() is in flight.
          const chain = rows()
          chain.execute = () => new Promise(resolve => { recorded.release = () => resolve([]) })
          return chain
        }
        return rows()
      },
    },
  }
})

import { BPMNWorkflowEngine } from '../../src/workflow/BPMNWorkflowEngine'

const POLLER_KEY = '__timer_processor_poller__'

/** Starts initialize() and waits until it holds the definitions load open; the promise is wrapped so it is not awaited. */
async function initializing(engine: BPMNWorkflowEngine): Promise<{ done: Promise<void> }> {
  const done = engine.initialize()
  for (let i = 0; i < 50 && !recorded.release; i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(recorded.release, 'initialize() did not reach the definitions load').not.toBeNull()
  return { done }
}

describe('BPMN engine stopped while initialize() is in flight', () => {
  const env = process.env.ENABLE_BPMN_TIMER_POLLER
  afterEach(() => {
    recorded.tables.length = 0
    recorded.release = null
    if (env === undefined) delete process.env.ENABLE_BPMN_TIMER_POLLER
    else process.env.ENABLE_BPMN_TIMER_POLLER = env
  })

  it('control: without shutdown, initialize() resumes instances and starts the timer poller', async () => {
    process.env.ENABLE_BPMN_TIMER_POLLER = 'true'
    const engine = new BPMNWorkflowEngine()
    const { done } = await initializing(engine)
    recorded.release!()
    await done
    expect(recorded.tables).toContain('bpmn_process_instances')
    expect((engine as unknown as { timerJobs: Map<string, unknown> }).timerJobs.has(POLLER_KEY)).toBe(true)
    await engine.shutdown()
  })

  it('after shutdown, the initialize() in flight resumes no instance and starts no poller', async () => {
    process.env.ENABLE_BPMN_TIMER_POLLER = 'true'
    const engine = new BPMNWorkflowEngine()
    const { done } = await initializing(engine)
    await engine.shutdown()
    recorded.release!()
    await done
    expect(recorded.tables).not.toContain('bpmn_process_instances')
    expect((engine as unknown as { timerJobs: Map<string, unknown> }).timerJobs.has(POLLER_KEY)).toBe(false)
  })
})
