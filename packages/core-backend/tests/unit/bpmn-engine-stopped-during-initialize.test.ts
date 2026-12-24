/**
 * MO-A2b (X.8 E1): the BPMN engine stops for good when it is shut down. `shutdown()` sets `stopped`, so an `initialize()`
 * still in flight resumes no instance and starts no timer poller and no health check, and the health check of an engine
 * that did start is cleared (final review of 1d6223dd4: after shutdown its minute health check kept reading process
 * instances). The control (no shutdown) proves the recording sees all three.
 * Mutation testing of round 6: removing either `if (this.stopped) return` left every test green before this file.
 * (Since the final review the engine is initialized only by startOnce after the latch check — routes/workflow.ts
 * startWorkflowEngine — so a fenced process never starts it; this file pins the engine's own stop.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const recorded = vi.hoisted(() => ({ tables: [] as string[], release: null as null | (() => void), holdInstances: false, releaseInstances: null as null | (() => void) }))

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
        if (table === 'bpmn_process_instances' && recorded.holdInstances) {
          // The instances read is held open in its own case, with one active instance to resume.
          const chain = rows()
          chain.execute = () => new Promise(resolve => { recorded.releaseInstances = () => resolve([{ id: 'pi-1', process_definition_id: 'pd-1', state: 'ACTIVE', variables: {}, start_time: '2026-12-24T00:00:00Z' }]) })
          return chain
        }
        return rows()
      },
    },
  }
})

import { BPMNWorkflowEngine } from '../../src/workflow/BPMNWorkflowEngine'
import { Logger } from '../../src/core/logger'

const POLLER_KEY = '__timer_processor_poller__'
type Internals = { timerJobs: Map<string, unknown>; healthCheckTimer: unknown; runningInstances: Map<string, unknown> }
const internals = (engine: BPMNWorkflowEngine) => engine as unknown as Internals

/** What the engine said it did: the final review's log showed "Resumed …" and "initialized successfully" after shutdown. */
function engineInfo(): () => string[] {
  const info = vi.spyOn(Logger.prototype, 'info')
  return () => info.mock.calls.map(call => String(call[0]))
}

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
    recorded.holdInstances = false
    recorded.releaseInstances = null
    vi.restoreAllMocks()
    if (env === undefined) delete process.env.ENABLE_BPMN_TIMER_POLLER
    else process.env.ENABLE_BPMN_TIMER_POLLER = env
  })

  it('control: without shutdown, initialize() resumes instances and starts the timer poller and the health check; shutdown clears the health check', async () => {
    process.env.ENABLE_BPMN_TIMER_POLLER = 'true'
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const engine = new BPMNWorkflowEngine()
    const { done } = await initializing(engine)
    const said = engineInfo()
    recorded.release!()
    await done
    expect(said().filter(line => /^Resumed |initialized successfully/.test(line))).toEqual(['Resumed 0 active process instances', 'BPMN Workflow Engine initialized successfully'])
    expect(recorded.tables).toContain('bpmn_process_instances')
    expect(internals(engine).timerJobs.has(POLLER_KEY)).toBe(true)
    const healthCheck = internals(engine).healthCheckTimer
    expect(healthCheck).not.toBeNull()
    expect(setIntervalSpy.mock.calls.filter(call => call[1] === 60000)).toHaveLength(1)
    await engine.shutdown()
    expect(clearIntervalSpy).toHaveBeenCalledWith(healthCheck)
    expect(internals(engine).healthCheckTimer).toBeNull()
  })

  it('after shutdown, the initialize() in flight resumes no instance and starts no poller and no health check', async () => {
    process.env.ENABLE_BPMN_TIMER_POLLER = 'true'
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const said = engineInfo()
    const engine = new BPMNWorkflowEngine()
    const { done } = await initializing(engine)
    await engine.shutdown()
    recorded.release!()
    await done
    expect(said().filter(line => /^Resumed |initialized successfully/.test(line))).toEqual([])
    expect(recorded.tables).not.toContain('bpmn_process_instances')
    expect(internals(engine).timerJobs.has(POLLER_KEY)).toBe(false)
    expect(internals(engine).healthCheckTimer).toBeNull()
    expect(setIntervalSpy.mock.calls.filter(call => call[1] === 60000)).toEqual([])
    // A stopped engine starts neither, whoever asks (each starter checks on its own).
    const starters = engine as unknown as { startTimerProcessor(): void; startHealthCheck(): void }
    starters.startTimerProcessor()
    starters.startHealthCheck()
    expect(internals(engine).timerJobs.has(POLLER_KEY)).toBe(false)
    expect(internals(engine).healthCheckTimer).toBeNull()
    expect(setIntervalSpy.mock.calls.filter(call => call[1] === 60000)).toEqual([])
  })

  it('shut down while the instances read is in flight: nothing is resumed, and no poller or health check starts', async () => {
    process.env.ENABLE_BPMN_TIMER_POLLER = 'true'
    recorded.holdInstances = true
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const said = engineInfo()
    const engine = new BPMNWorkflowEngine()
    const { done } = await initializing(engine)
    recorded.release!()
    for (let i = 0; i < 50 && !recorded.releaseInstances; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(recorded.releaseInstances, 'initialize() did not reach the instances read').not.toBeNull()
    await engine.shutdown()
    recorded.releaseInstances!()
    await done
    expect(said().filter(line => /^Resumed |initialized successfully/.test(line))).toEqual([])
    expect(internals(engine).runningInstances.size).toBe(0)
    expect(internals(engine).timerJobs.has(POLLER_KEY)).toBe(false)
    expect(internals(engine).healthCheckTimer).toBeNull()
    expect(setIntervalSpy.mock.calls.filter(call => call[1] === 60000)).toEqual([])
  })
})
