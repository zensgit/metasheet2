/**
 * The orderly stop of the realtime record documents, when the process is told to stop.
 *
 * The aim is that nothing a client typed is dropped without the client knowing: what was taken in
 * is written to the record and its document is given up as it is, under the generation it has; and
 * from the moment nothing more is taken in, every page has been told, so that it edits the
 * ordinary way with what it holds.
 *
 * In this order:
 *  1. No new subscription is taken, from the first statement on. The connections that are
 *     subscribed go on: their changes are checked, applied, stored and written.
 *  2. The record writes that wait are taken out, and those that run are waited for, round after
 *     round, while changes still come in. This has a bound of its own: somebody who keeps typing
 *     does not keep the stop from going on.
 *  3. The cut: every subscriber of every record is told that its copy is no longer taken, and no
 *     change is applied any more. A change that still arrives is answered as not subscribed.
 *  4. The record writes are taken out once more. No change comes in now, so no new record write
 *     appears. What was applied is written by then, with three exceptions: a write that was put
 *     back because its re-check was not answered and is not due yet (its record is not given up),
 *     a write that is refused or fails in this last round, and the time of the stop running out.
 *  5. The store writes on their way are waited for, and every document that is quiet is given up.
 *     A document that cannot be given up stays recorded as held by this instance and is rebuilt by
 *     whoever takes it over. The heartbeat of this instance is removed, last.
 *  6. The record writes that are still waiting are dropped: nothing of this process is written
 *     after its documents are gone.
 *
 * All of it has one time limit. When it runs out, the cut is made if it was not made yet, and the
 * rest is left as it is: what was not given up stays held, the heartbeat stays and goes stale, and
 * the next process takes over the way it does after a process that was killed.
 *
 * What it cannot do: a change that a page sends and confirms within one network round trip around
 * the cut, before the page has the notice, is not taken and not saved the ordinary way either. That
 * is what happens to it when a process is killed, too.
 */

/** How long the orderly stop of the realtime documents may take. It runs inside the stop of the process, whose own limit is longer. */
export const YJS_SHUTDOWN_LIMIT_MS = 8_000

/** How long, inside that limit, changes are still taken in while the record writes are let finish. */
export const YJS_SHUTDOWN_INBOUND_LIMIT_MS = 2_000

export interface YjsShutdownParts {
  adapter: { beginShutdown(): void; endInbound(): void }
  bridge: { drain(): Promise<void>; destroy(): void }
  sync: { stop(): Promise<void> }
  transports?: { clients: Record<string, { close(): unknown }>; close(): unknown }
}

export type YjsShutdownOutcome = 'done' | 'out-of-time' | 'failed'

/**
 * Runs the orderly stop once. The first step is taken synchronously, before this function returns
 * its promise. Never rejects.
 */
export function shutdownYjs(
  parts: YjsShutdownParts,
  limitMs: number = YJS_SHUTDOWN_LIMIT_MS,
  inboundLimitMs: number = YJS_SHUTDOWN_INBOUND_LIMIT_MS,
): Promise<YjsShutdownOutcome> {
  parts.adapter.beginShutdown()
  // The cut is made exactly once, whichever way the stop goes: in its place in the order, when a
  // part fails, or when the time runs out. No path leaves changes being taken in for nothing.
  let cut = false
  const makeTheCut = (): void => {
    if (cut) return
    cut = true
    parts.adapter.endInbound()
  }
  const work = (async (): Promise<YjsShutdownOutcome> => {
    await new Promise<void>((resolve, reject) => {
      const bound = setTimeout(resolve, Math.max(0, inboundLimitMs))
      parts.bridge.drain().then(resolve, reject).finally(() => clearTimeout(bound))
    })
    makeTheCut()
    await parts.bridge.drain()
    await parts.sync.stop()
    parts.bridge.destroy()
    return 'done'
  })().catch((): YjsShutdownOutcome => {
    makeTheCut()
    return 'failed'
  })
  const stopped = new Promise<YjsShutdownOutcome>((resolve) => {
    const timer = setTimeout(() => {
      makeTheCut()
      resolve('out-of-time')
    }, limitMs)
    void work.then((outcome) => {
      clearTimeout(timer)
      resolve(outcome)
    })
  })
  if (!parts.transports) return stopped
  const engine = parts.transports
  return stopped.finally(async () => {
    // Let the invalidation already queued on each transport flush. The final close also
    // covers clients which connected during that grace period.
    for (const client of Object.values(engine.clients)) client.close()
    if (Object.keys(engine.clients).length) await new Promise<void>(resolve => setTimeout(resolve, 1_000))
    engine.close()
  })
}
