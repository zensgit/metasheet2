/**
 * The harness that starts and ends the processes of a test with more than one server process.
 *
 * No database: the processes here are bare listeners. What is tested is the plumbing every such
 * test stands on: a process is started with the loader of the repository and says where it
 * listens; it answers; it can be kept from running for a while; a stop signal lets it finish and a
 * kill does not; and no process is ever left behind, whether the case forgot it, its parent died,
 * or nothing was done at all.
 */
import { fork } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { endProcesses, processExists, removeScratch, scratchSettings, startProcess } from '../helpers/yjs-process-harness'

const ROOT = path.resolve(__dirname, '../..')
const gone = async (pid: number, withinMs: number): Promise<boolean> => {
  const deadline = performance.now() + withinMs
  while (performance.now() < deadline) {
    if (!processExists(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !processExists(pid)
}
const connects = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })

afterEach(async () => {
  await endProcesses()
})
afterAll(() => {
  removeScratch()
})

describe('a process started by the harness', () => {
  it('listens on a port of the loopback interface that the system picked, and answers', async () => {
    const one = await startProcess({ mode: 'plumbing' })
    const two = await startProcess({ mode: 'plumbing' })
    expect(one.port).toBeGreaterThan(0)
    expect(two.port).toBeGreaterThan(0)
    expect(two.port).not.toBe(one.port)
    expect(one.url).toBe(`http://127.0.0.1:${one.port}`)
    expect(await connects(one.port)).toBe(true)
    await one.ping()
    await two.ping()
    expect(one.pid).not.toBe(two.pid)
    expect(one.pid).not.toBe(process.pid)
    await one.stop()
    await two.stop()
  }, 60_000)

  it('it has the settings of the test and those it was given, and not the ones it was told to do without', async () => {
    const before = { kept: process.env.YJS_PROCESS_TEST_KEPT, dropped: process.env.YJS_PROCESS_TEST_DROPPED }
    process.env.YJS_PROCESS_TEST_KEPT = 'kept'
    process.env.YJS_PROCESS_TEST_DROPPED = 'dropped'
    try {
      const child = await startProcess({ mode: 'plumbing', env: { YJS_PROCESS_TEST_GIVEN: 'given' }, unset: ['YJS_PROCESS_TEST_DROPPED'] })
      expect(await child.settingsPresent(['YJS_PROCESS_TEST_KEPT', 'YJS_PROCESS_TEST_GIVEN', 'YJS_PROCESS_TEST_DROPPED', 'YJS_PROCESS_TEST_NEVER_SET'])).toEqual(['YJS_PROCESS_TEST_KEPT', 'YJS_PROCESS_TEST_GIVEN'])
      await child.stop()
    } finally {
      if (before.kept === undefined) delete process.env.YJS_PROCESS_TEST_KEPT
      else process.env.YJS_PROCESS_TEST_KEPT = before.kept
      if (before.dropped === undefined) delete process.env.YJS_PROCESS_TEST_DROPPED
      else process.env.YJS_PROCESS_TEST_DROPPED = before.dropped
    }
  }, 60_000)

  it('a stop signal lets it finish what it does when it stops, and it then ends by itself', async () => {
    const child = await startProcess({ mode: 'plumbing', env: { YJS_PROCESS_PLUMBING_STOP_MS: '300' } })
    const before = performance.now()
    const exit = await child.stop()
    expect(exit).toEqual({ code: 0, signal: null })
    expect(performance.now() - before).toBeGreaterThanOrEqual(280)
    expect(await connects(child.port)).toBe(false)
    expect(child.hasExited()).toBe(true)
  }, 60_000)

  it('a stop that fails ends the process with another exit code, and the reason reaches the test as one line without any address in it', async () => {
    const child = await startProcess({ mode: 'plumbing', env: { YJS_PROCESS_PLUMBING_STOP_FAILS: 'DRAIN_FAILED at postgres://user:secret@db.internal:5432/app\nsecond line' } })
    expect(child.stopFailure()).toBeNull()
    const exit = await child.stop()
    expect(exit).toEqual({ code: 1, signal: null })
    expect(child.stopFailure()).toBe('Error: DRAIN_FAILED at <address>')
    // A stop that goes through says nothing.
    const clean = await startProcess({ mode: 'plumbing' })
    expect(await clean.stop()).toEqual({ code: 0, signal: null })
    expect(clean.stopFailure()).toBeNull()
  }, 60_000)

  it('a kill ends it at once, without the stop', async () => {
    const child = await startProcess({ mode: 'plumbing', env: { YJS_PROCESS_PLUMBING_STOP_MS: '5000' } })
    const before = performance.now()
    const exit = await child.kill()
    expect(exit).toEqual({ code: null, signal: 'SIGKILL' })
    expect(performance.now() - before).toBeLessThan(3_000)
    expect(await gone(child.pid, 2_000)).toBe(true)
  }, 60_000)

  it('kept from running, it answers nothing for that long, and goes on by itself afterwards', async () => {
    const child = await startProcess({ mode: 'plumbing' })
    await child.ping()
    const before = performance.now()
    const blocked = child.block(1_200)
    // Asked while it is kept from running: no answer within a time in which it answers otherwise.
    await expect(child.ping(500)).rejects.toThrow(/timed out/)
    await blocked
    expect(performance.now() - before).toBeGreaterThanOrEqual(1_150)
    await child.ping()
    await child.stop()
  }, 60_000)
})

describe('no process is left behind', () => {
  it('a case that forgot a process: it is ended at the end of the case, and that is counted', async () => {
    const forgotten = await startProcess({ mode: 'plumbing' })
    const ended = await startProcess({ mode: 'plumbing' })
    await ended.stop()
    expect(await endProcesses()).toEqual({ leftRunning: 1 })
    expect(await gone(forgotten.pid, 2_000)).toBe(true)
    // Nothing is counted twice.
    expect(await endProcesses()).toEqual({ leftRunning: 0 })
  }, 60_000)

  it('its parent is killed: the process ends by itself', async () => {
    const middle = fork(path.join(__dirname, '../helpers/yjs-process-middle.ts'), [], {
      cwd: ROOT,
      env: { ...process.env, ...scratchSettings() },
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    try {
      const childPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the process in the middle did not start its child')), 60_000)
        middle.on('message', (message: { type?: string; childPid?: number }) => {
          if (message.type === 'started' && typeof message.childPid === 'number') {
            clearTimeout(timer)
            resolve(message.childPid)
          }
        })
        middle.once('exit', () => { clearTimeout(timer); reject(new Error('the process in the middle ended early')) })
      })
      expect(processExists(childPid)).toBe(true)
      middle.kill('SIGKILL')
      expect(await gone(childPid, 5_000)).toBe(true)
    } finally {
      if (middle.exitCode === null && middle.signalCode === null) middle.kill('SIGKILL')
    }
  }, 90_000)

  it('nobody does anything: it ends itself when its time is over', async () => {
    const child = await startProcess({ mode: 'plumbing', lifetimeMs: 800 })
    const exit = await child.exited
    expect(exit).toEqual({ code: 4, signal: null })
  }, 60_000)

  it('a process that cannot start says why in one line, is gone, and leaves nothing running', async () => {
    await expect(startProcess({ script: path.join(__dirname, '../helpers/yjs-process-does-not-exist.ts'), readyTimeoutMs: 30_000 })).rejects.toThrow(/ended before it listened|did not start/)
    expect(await endProcesses()).toEqual({ leftRunning: 0 })
  }, 60_000)
})

describe('what it leaves on disk', () => {
  it('what the loader caches goes into one directory of this run inside the working tree, which git ignores; it is removed at the end, and with it the directory above it when nobody else uses that', async () => {
    const child = await startProcess({ mode: 'plumbing' })
    await child.stop()
    const parent = path.join(ROOT, 'tmp')
    const ofThisRun = readdirSync(parent).filter((name) => name.startsWith('yjs-processes-'))
    expect(ofThisRun).toHaveLength(1)
    expect(scratchSettings().TMPDIR).toBe(path.join(parent, ofThisRun[0]))
    // The process itself keeps its temporary files there, and not in the directory of the system.
    expect(realpathSync(child.temporaryDirectory)).toBe(realpathSync(path.join(parent, ofThisRun[0])))
    // The loader of the process that just ran wrote there.
    expect(readdirSync(path.join(parent, ofThisRun[0])).length).toBeGreaterThan(0)
    removeScratch()
    expect(existsSync(path.join(parent, ofThisRun[0]))).toBe(false)
  }, 60_000)
})
