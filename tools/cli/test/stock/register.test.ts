import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { registerStockCommands } from '../../src/commands/stock/register.js'
import {
  HANDOFF_PATH,
  QUEUE_PATH,
  READY_PATH,
  expectFailure,
  handoff,
  harness,
  pendingQueue,
  readiness,
} from './helpers.js'

describe('registerStockCommands', () => {
  it('parses a real stock status invocation and propagates its exit code', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: handoff(),
    })
    let exitCode = -1
    const program = new Command()
    program.option('--json').option('--quiet')
    registerStockCommands(program, { ...h.deps, setExitCode: (code) => { exitCode = code } })

    await program.parseAsync(['--json', 'stock', 'status', '--project-no', 'DEMO-01'], { from: 'user' })

    expect(exitCode).toBe(0)
    expect(h.json()).toMatchObject({ ok: true, command: 'stock status', data: { pending: 2, parked: 1 } })
    h.assertReadOnly()
  })

  it('returns a JSON usage failure for an invalid limit without I/O', async () => {
    const h = harness({})
    let exitCode = -1
    const program = new Command()
    program.option('--json')
    registerStockCommands(program, { ...h.deps, setExitCode: (code) => { exitCode = code } })

    await program.parseAsync([
      '--json', 'stock', 'queue', 'list', '--project-no', 'DEMO-01', '--limit', '0',
    ], { from: 'user' })

    expect(exitCode).toBe(2)
    expect(h.calls).toHaveLength(0)
    expectFailure(h, 'stock queue list', 'INVALID_ARGUMENT', 'input')
  })
})
