/**
 * For the test of the process harness only: a process that starts a child the way the harness
 * does, says which process that child is, and then waits to be killed. The test kills it and
 * looks whether the child went with it.
 */
import { startProcess } from './yjs-process-harness'

async function main(): Promise<void> {
  const child = await startProcess({ mode: 'plumbing' })
  process.send?.({ type: 'started', childPid: child.pid })
  setInterval(() => undefined, 1_000)
}

setTimeout(() => process.exit(4), 60_000)
main().catch(() => process.exit(1))
