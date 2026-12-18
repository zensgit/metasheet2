/**
 * One process of a test that needs more than one: started by tests/helpers/yjs-process-harness.ts
 * with the TypeScript loader of the repository, and talked to over the channel between the two.
 *
 * In `server` mode it is the whole server of the product, listening on a port the system picks on
 * the loopback interface. In `plumbing` mode it is a bare listener, for the tests of the harness
 * itself, which need no database.
 *
 * What it promises its parent:
 *   - it says `ready` with its port once it listens, or `failed` with a short reason;
 *   - a stop signal, or the command `stop`, runs the stop of the server and then exits. The product
 *     registers this for itself only outside of a test run; this script does what that handler does:
 *     exit code 0 when the stop went through, 1 when it failed. When it failed, the reason is said
 *     to the parent first, as one line;
 *   - the command `block` keeps the process from doing anything at all for a given time, the way a
 *     process is stuck, and it goes on by itself afterwards;
 *   - it never outlives its parent: it exits when the channel to the parent closes, and after a
 *     fixed time in any case.
 *
 * It prints nothing, and it never sends its settings to anybody.
 */
import net from 'node:net'
import os from 'node:os'

type Command = { type: 'stop' } | { type: 'ping'; id: number } | { type: 'block'; ms: number } | { type: 'has'; id: number; names: string[] }

const mode = process.env.YJS_PROCESS_MODE === 'plumbing' ? 'plumbing' : 'server'
const lifetimeMs = Number(process.env.YJS_PROCESS_LIFETIME_MS ?? 300_000)

function tell(message: Record<string, unknown>): void {
  if (process.connected) process.send?.(message)
}

/** A reason that can be passed on: one line, no address of a database in it. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.replace(/\b[a-z]+:\/\/\S+/gi, '<address>').split('\n')[0].slice(0, 300)
}

if (typeof process.send !== 'function') process.exit(2)
// Never an orphan: the parent went away, or too much time has passed.
process.on('disconnect', () => process.exit(3))
setTimeout(() => process.exit(4), lifetimeMs)

async function listen(): Promise<{ port: number; stop: () => Promise<void> }> {
  if (mode === 'plumbing') {
    const listener = net.createServer()
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => resolve())
    })
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('the listener has no port')
    const slowStopMs = Number(process.env.YJS_PROCESS_PLUMBING_STOP_MS ?? 0)
    const stopFails = process.env.YJS_PROCESS_PLUMBING_STOP_FAILS
    return {
      port: address.port,
      stop: async () => {
        if (slowStopMs > 0) await new Promise((resolve) => setTimeout(resolve, slowStopMs))
        await new Promise<void>((resolve) => listener.close(() => resolve()))
        if (stopFails) throw new Error(stopFails)
      },
    }
  }
  const { MetaSheetServer } = await import('../../src/index')
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false })
  await server.start()
  const address = server.getAddress()
  if (!address || typeof address === 'string' || !address.port) throw new Error('the server did not listen')
  return { port: address.port, stop: () => server.stop('SIGTERM') }
}

async function main(): Promise<void> {
  const { port, stop } = await listen()
  let stopping: Promise<void> | null = null
  const stopOnce = (): void => {
    stopping ??= stop().then(
      () => process.exit(0),
      (error) => {
        // Said before the process ends, and the process ends whether or not it could be said.
        const end = (): never => process.exit(1)
        setTimeout(end, 2_000)
        if (process.connected && process.send) process.send({ type: 'stop-failed', reason: reasonOf(error) }, end)
        else end()
      },
    )
  }
  process.on('SIGTERM', stopOnce)
  process.on('message', (command: Command) => {
    if (command.type === 'stop') stopOnce()
    else if (command.type === 'ping') tell({ type: 'pong', id: command.id })
    // Which of the named settings this process has. Their values are never sent.
    else if (command.type === 'has') tell({ type: 'has', id: command.id, present: command.names.filter((name) => process.env[name] !== undefined) })
    else if (command.type === 'block') {
      // Nothing runs in this process until the time is over: no timer, no answer, no heartbeat.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(command.ms, lifetimeMs)))
      tell({ type: 'unblocked' })
    }
  })
  // Where this process keeps its temporary files: a directory of the run, never a setting.
  tell({ type: 'ready', port, temporaryDirectory: os.tmpdir() })
}

main().catch((error) => {
  tell({ type: 'failed', reason: reasonOf(error) })
  process.exit(1)
})
