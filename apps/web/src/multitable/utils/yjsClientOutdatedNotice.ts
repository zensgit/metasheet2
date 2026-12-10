/**
 * One notice per page load that this page is older than the server it talks to, for realtime
 * record editing.
 *
 * The record document refuses a subscription from an outdated page. Editing goes on through the
 * ordinary save, so nothing is lost; the user is told once that a refresh brings realtime editing
 * back. However many records are opened afterwards, and however many of them are refused, nothing
 * more is said until the page is loaded again.
 *
 * Whoever shows notices subscribes here. A report that comes while nobody listens is kept for the
 * first listener.
 */
type Listener = () => void

let reported = false
let undelivered = false
const listeners = new Set<Listener>()

/** Called when the server refused a subscription because the page is outdated. Only the first call of a page load does anything. */
export function reportYjsClientOutdated(): void {
  if (reported) return
  reported = true
  if (listeners.size === 0) {
    undelivered = true
    return
  }
  for (const listener of [...listeners]) listener()
}

/** Subscribes to the notice and returns the function that ends the subscription. */
export function onYjsClientOutdated(listener: Listener): () => void {
  listeners.add(listener)
  if (undelivered) {
    undelivered = false
    listener()
  }
  return () => {
    listeners.delete(listener)
  }
}

/** For tests: a new page load. */
export function resetYjsClientOutdatedNoticeForTests(): void {
  reported = false
  undelivered = false
  listeners.clear()
}
