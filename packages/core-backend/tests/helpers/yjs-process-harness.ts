/**
 * Starts and ends the processes of a test that needs more than one process of the server.
 *
 * Every process is a child of the test, started with the TypeScript loader of the repository
 * (nothing is installed), listening on a port the system picks on the loopback interface. It is
 * ended through its own handle only: a stop signal, or a kill. Nothing here looks for processes by
 * name, and nothing prints how a process was started or what its settings are.
 *
 * What a child writes to its output is thrown away: it could carry settings. Why a child failed
 * to start comes over the channel, as one short line.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const ROOT = path.resolve(__dirname, '../..')
const CHILD = path.join(__dirname, 'yjs-process-child.ts')

export interface ProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface StartedProcess {
  readonly pid: number
  readonly port: number
  readonly url: string
  /** Where the process keeps its temporary files, as it says itself. */
  readonly temporaryDirectory: string
  /** Settles when the process has exited, however it ended. */
  readonly exited: Promise<ProcessExit>
  hasExited(): boolean
  /** A stop signal, as a deployment sends it; resolves when the process has exited. */
  stop(): Promise<ProcessExit>
  /** Why the stop of the process failed, as it said itself in one line; null when it said nothing. */
  stopFailure(): string | null
  /** Killed at once, as a crash; resolves when the process has exited. */
  kill(): Promise<ProcessExit>
  /** Keeps the process from doing anything for this long; resolves when it runs again. */
  block(ms: number): Promise<void>
  /** Resolves when the process answers; rejects when it does not within the time given. */
  ping(timeoutMs?: number): Promise<void>
  /** Which of the named settings the process has. Only the names come back, never a value. */
  settingsPresent(names: string[]): Promise<string[]>
}

export interface StartOptions {
  mode?: 'server' | 'plumbing'
  /** Settings for this process, on top of those of the test. Never logged. */
  env?: Record<string, string>
  /** Settings of the test that this process must not have at all. */
  unset?: string[]
  readyTimeoutMs?: number
  /** The process ends itself after this long, whatever happens. */
  lifetimeMs?: number
  /** The script the process runs; the default is the server process. */
  script?: string
}

const started: Array<{ child: ChildProcess; handle: StartedProcess }> = []
let scratch: string | null = null

/** A directory of this run for what the loader caches: inside the working tree, ignored by git. */
function scratchDirectory(): string {
  if (scratch) return scratch
  // A process that was itself started by this harness uses the directory of the run it belongs to.
  const given = process.env.YJS_PROCESS_SCRATCH
  if (given) return given
  const parent = path.join(ROOT, 'tmp')
  mkdirSync(parent, { recursive: true })
  scratch = mkdtempSync(path.join(parent, 'yjs-processes-'))
  return scratch
}

function waitFor<T>(what: string, timeoutMs: number, arm: (resolve: (value: T) => void, reject: (error: Error) => void) => () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let disarm: () => void = () => undefined
    const timer = setTimeout(() => {
      disarm()
      reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`))
    }, timeoutMs)
    disarm = arm(
      (value) => { clearTimeout(timer); disarm(); resolve(value) },
      (error) => { clearTimeout(timer); disarm(); reject(error) },
    )
  })
}

export async function startProcess(options: StartOptions = {}): Promise<StartedProcess> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.env ?? {}),
    NODE_ENV: 'test',
    YJS_PROCESS_MODE: options.mode ?? 'server',
    YJS_PROCESS_LIFETIME_MS: String(options.lifetimeMs ?? 300_000),
    ...scratchSettings(),
  }
  for (const name of options.unset ?? []) delete env[name]
  const child = fork(options.script ?? CHILD, [], {
    cwd: ROOT,
    env,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let exit: ProcessExit | null = null
  const exited = new Promise<ProcessExit>((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal }
      resolve(exit)
    })
  })
  let pings = 0
  let stopFailure: string | null = null
  child.on('message', (message: { type?: string; reason?: string }) => {
    if (message.type === 'stop-failed') stopFailure = String(message.reason ?? 'no reason given')
  })
  const ready = await waitFor<{ port: number; temporaryDirectory: string }>('the process to listen', options.readyTimeoutMs ?? 120_000, (resolve, reject) => {
    const onMessage = (message: { type?: string; port?: number; temporaryDirectory?: string; reason?: string }): void => {
      if (message.type === 'ready' && typeof message.port === 'number') resolve({ port: message.port, temporaryDirectory: String(message.temporaryDirectory ?? '') })
      else if (message.type === 'failed') reject(new Error(`the process did not start: ${message.reason ?? 'no reason given'}`))
    }
    const onExit = (): void => reject(new Error('the process ended before it listened'))
    child.on('message', onMessage)
    child.once('exit', onExit)
    return () => {
      child.off('message', onMessage)
      child.off('exit', onExit)
    }
  }).catch(async (error) => {
    if (!exit) child.kill('SIGKILL')
    await exited
    throw error
  })
  const handle: StartedProcess = {
    pid: child.pid ?? -1,
    port: ready.port,
    url: `http://127.0.0.1:${ready.port}`,
    temporaryDirectory: ready.temporaryDirectory,
    exited,
    hasExited: () => exit !== null,
    stopFailure: () => stopFailure,
    stop: () => {
      if (!exit) child.kill('SIGTERM')
      return exited
    },
    kill: () => {
      if (!exit) child.kill('SIGKILL')
      return exited
    },
    block: (ms) => waitFor<void>('the process to run again', ms + 30_000, (resolve, reject) => {
      const onMessage = (message: { type?: string }): void => { if (message.type === 'unblocked') resolve() }
      const onExit = (): void => reject(new Error('the process ended while it was kept from running'))
      child.on('message', onMessage)
      child.once('exit', onExit)
      child.send({ type: 'block', ms })
      return () => {
        child.off('message', onMessage)
        child.off('exit', onExit)
      }
    }),
    settingsPresent: (names) => {
      const id = (pings += 1)
      return waitFor<string[]>('the settings of the process', 5_000, (resolve, reject) => {
        const onMessage = (message: { type?: string; id?: number; present?: string[] }): void => { if (message.type === 'has' && message.id === id) resolve(message.present ?? []) }
        const onExit = (): void => reject(new Error('the process has ended'))
        child.on('message', onMessage)
        child.once('exit', onExit)
        if (exit) onExit()
        else child.send({ type: 'has', id, names })
        return () => {
          child.off('message', onMessage)
          child.off('exit', onExit)
        }
      })
    },
    ping: (timeoutMs = 5_000) => {
      const id = (pings += 1)
      return waitFor<void>('an answer of the process', timeoutMs, (resolve, reject) => {
        const onMessage = (message: { type?: string; id?: number }): void => { if (message.type === 'pong' && message.id === id) resolve() }
        const onExit = (): void => reject(new Error('the process has ended'))
        child.on('message', onMessage)
        child.once('exit', onExit)
        if (exit) onExit()
        else child.send({ type: 'ping', id })
        return () => {
          child.off('message', onMessage)
          child.off('exit', onExit)
        }
      })
    },
  }
  started.push({ child, handle })
  return handle
}

/**
 * For the end of every case: every process the case started has to be gone. One that is still
 * running is killed through its handle, and the number of those is the answer: a case that leaves
 * a process behind has not ended cleanly, whatever else it showed.
 */
export async function endProcesses(graceMs = 0): Promise<{ leftRunning: number }> {
  const all = started.splice(0)
  const deadline = performance.now() + graceMs
  let leftRunning = 0
  for (const { child, handle } of all) {
    while (!handle.hasExited() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    if (handle.hasExited()) continue
    leftRunning += 1
    child.kill('SIGKILL')
    await handle.exited
  }
  return { leftRunning }
}

/** The settings that make a process started by hand use the directory of this run, as the harness does. */
export function scratchSettings(): Record<string, string> {
  return { TMPDIR: scratchDirectory(), YJS_PROCESS_SCRATCH: scratchDirectory() }
}

/** For the end of a file: what the loader cached for the processes of this run is removed. */
export function removeScratch(): void {
  if (!scratch) return
  rmSync(scratch, { recursive: true, force: true })
  scratch = null
  // The directory above it goes too when this run was the only one using it.
  try {
    rmdirSync(path.join(ROOT, 'tmp'))
  } catch {
    // Not empty, or not there: somebody else uses it.
  }
}

/** Whether a process with this number exists. It is not signalled: this only asks. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
