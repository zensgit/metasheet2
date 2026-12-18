/**
 * The notice that a record is locked, for realtime record editing.
 *
 * The record document refuses a change to a locked record from anybody but its locker and its
 * creator. The page then shows that record without letting it be edited; the user is told why,
 * once for every refusal.
 *
 * Whoever shows notices subscribes here. A report that comes while nobody listens is kept for the
 * first listener.
 */
type Listener = () => void

let undelivered = false
const listeners = new Set<Listener>()

/** Called when the server refused a change of this page because the record is locked. */
export function reportYjsRecordLocked(): void {
  if (listeners.size === 0) {
    undelivered = true
    return
  }
  for (const listener of [...listeners]) listener()
}

/** Subscribes to the notice and returns the function that ends the subscription. */
export function onYjsRecordLocked(listener: Listener): () => void {
  listeners.add(listener)
  if (undelivered) {
    undelivered = false
    listener()
  }
  return () => {
    listeners.delete(listener)
  }
}

/** For tests: forgets a report nobody has heard. */
export function resetYjsRecordLockedNoticeForTests(): void {
  undelivered = false
  listeners.clear()
}
