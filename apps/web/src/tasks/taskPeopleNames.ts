/**
 * Names for people who appear without a name in task details, list activity or the list members
 * roster. Each page or dialog holds its own instance. Task details also use the answered task-access
 * status, independently of these names.
 *
 * Names come only from the people lookup (`resolvePeople`, `GET /api/tasks/people?ids=`). An id the
 * lookup gives no name stays as it is, and nothing is read into the missing name. Access status is
 * kept only for answered ids; an unanswered id has no known status.
 *
 * `request(ids)` asks only for ids not asked yet under the identity held (until `clear()`) that are
 * printable ASCII, 1 to 255 characters long, not `.` or `..`, and hold no comma. They go out in parts
 * of at most 50 ids and at most 4096 characters joined by commas, one part after the other. An `ok`
 * answer adds the names it gives for that part's ids. A failure stops the parts still to go.
 * Network failures, thrown calls, statuses of 500 or higher and rate limits queue the failed and
 * unsent ids for retry on one timer. The delays are 5, 15 and 45 seconds, with at most three timers per
 * failure streak. A call that sends at least one part and gets only successful answers removes
 * its ids from the queue and resets the budget when no queued or in-flight retries remain.
 * Clearing or changing the identity also resets the budget. Those actions, disposal and a 403
 * answer cancel the timer and empty the queue. A 403 stops every lookup until another identity
 * is seen. Other failures remove the answered ids from the queue and leave the failed and unsent
 * ids available for a later explicit request.
 *
 * Identity: the instance holds the identity a request would carry (`readDispatchIdentity`, the user
 * and org, read as the people picker and the task detail page read it) and compares it with `===`.
 * It is checked on a session switch in this tab, on a storage change from another tab, right before
 * each part is sent and when each answer lands. When another one is seen, the names, the asked ids
 * and the 403 stop are dropped. Old answers are discarded and the lookup holds the new identity. A request that is the first to see another
 * identity takes it and asks nothing. A token refresh for the same user and org is not a change.
 * The identity is derived on the client and only compared for equality.
 *
 * `clear()` drops the names, access status and asked ids, and an answer still out; it keeps the 403 stop.
 * `dispose()` stops listening; nothing is sent after it and no answer is kept.
 */
import { shallowRef, type ShallowRef } from 'vue'
import { onAuthSessionSwitch } from '../composables/authPrincipal'
import { readDispatchIdentity } from './recordTaskDispatchIdentity'
import { resolvePeople, type SearchPeopleResult } from './tasksApi'

/** Most ids in one part of a lookup. */
const PART_MAX_IDS = 50
/** Most characters in one part of a lookup, its ids joined by commas. */
const PART_MAX_CHARS = 4096
const RETRY_DELAYS_MS = [5000, 15000, 45000]
const RETRY_MAX_TIMERS = RETRY_DELAYS_MS.length
const ID_MAX_LENGTH = 255
const PRINTABLE_ID = /^[!-~]+$/

export interface TaskPeopleNames {
  /** Id to name for the ids the lookups named under the identity held; a new map on each change. */
  readonly names: Readonly<ShallowRef<ReadonlyMap<string, string>>>
  /** Task access for the ids answered by the lookup; an absent id has no known status. */
  readonly taskAccess: Readonly<ShallowRef<ReadonlyMap<string, boolean>>>
  /** The name of `id`, or `''` when there is none. */
  nameOf(id: string): string
  /** Looks up the ids that may still be asked (see the header); resolves once its parts are done. */
  request(ids: readonly string[]): Promise<void>
  /** Check the current account before a list action. */
  identityHolds(): boolean
  /** Distinguish an observed switch away and back during a list action. */
  identitySwitches(): number
  /** Drops the names, access status and asked ids; an answer still out is dropped. */
  clear(): void
  /** Stops listening; nothing is sent after it and no answer is kept. */
  dispose(): void
}

/** An id the lookup may be asked for. */
function isAskable(id: string): boolean {
  return id.length > 0
    && id.length <= ID_MAX_LENGTH
    && PRINTABLE_ID.test(id)
    && id !== '.'
    && id !== '..'
    && !id.includes(',')
}

/** `ids` in parts of at most PART_MAX_IDS ids and PART_MAX_CHARS characters joined by commas. */
function lookupParts(ids: readonly string[]): string[][] {
  const parts: string[][] = []
  let part: string[] = []
  let chars = 0
  for (const id of ids) {
    if (part.length > 0 && (part.length === PART_MAX_IDS || chars + 1 + id.length > PART_MAX_CHARS)) {
      parts.push(part)
      part = []
      chars = 0
    }
    chars += (part.length > 0 ? 1 : 0) + id.length
    part.push(id)
  }
  if (part.length > 0) parts.push(part)
  return parts
}

export function createTaskPeopleNames(options: { onSwitch?: () => void } = {}): TaskPeopleNames {
  const names = shallowRef<ReadonlyMap<string, string>>(new Map())
  const taskAccess = shallowRef<ReadonlyMap<string, boolean>>(new Map())
  let identity = readDispatchIdentity()
  let switches = 0
  let generation = 0
  let asked = new Set<string>()
  let forbidden = false
  let disposed = false
  const pending = new Set<string>()
  const activeRetries = new Set<readonly string[]>()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryStep = 0

  function cancelRetryTimer(): void {
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
  }

  function cancelRetries(): void {
    cancelRetryTimer()
    pending.clear()
    activeRetries.clear()
  }

  function scheduleRetry(ids: readonly string[]): void {
    if (forbidden || (retryTimer === undefined && retryStep >= RETRY_MAX_TIMERS)) return
    for (const id of ids) pending.add(id)
    if (retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      const idsToRetry = [...pending]
      pending.clear()
      void request(idsToRetry, true)
    }, RETRY_DELAYS_MS[retryStep])
    retryStep += 1
  }

  function identityHolds(): boolean {
    const current = readDispatchIdentity()
    if (current === identity) return true
    identity = current
    switches += 1
    generation += 1
    asked = new Set()
    forbidden = false
    cancelRetries()
    retryStep = 0
    names.value = new Map()
    taskAccess.value = new Map()
    options.onSwitch?.()
    return false
  }

  async function request(ids: readonly string[], fromRetryTimer = false): Promise<void> {
    if (disposed || !identityHolds() || forbidden) return
    const fresh: string[] = []
    for (const id of ids) {
      if (!isAskable(id) || asked.has(id)) continue
      asked.add(id)
      fresh.push(id)
    }
    if (fresh.length === 0) return
    if (fromRetryTimer || fresh.some((id) => pending.has(id))) activeRetries.add(fresh)

    let completed = 0
    const mine = generation
    try {
      for (const part of lookupParts(fresh)) {
        if (mine !== generation || !identityHolds() || forbidden) return
        let result: SearchPeopleResult | undefined
        try {
          result = await resolvePeople(part)
        } catch {
          result = undefined
        }
        // An answer that lands after a clear, a dispose or another identity is dropped.
        if (mine !== generation || !identityHolds()) return
        if (!result || result.kind !== 'ok') {
          if (result?.kind === 'forbidden') {
            forbidden = true
            cancelRetries()
          } else {
            const remaining = fresh.slice(completed)
            for (const id of remaining) asked.delete(id)
            if (
              !result || result.kind === 'rate_limited'
              || (result.kind === 'error' && (result.status === 0 || result.status >= 500))
            ) {
              scheduleRetry(remaining)
            } else {
              for (const id of part) pending.delete(id)
              if (pending.size === 0) cancelRetryTimer()
            }
          }
          return
        }
        completed += part.length
        const inPart = new Set(part)
        const next = new Map(names.value)
        const nextAccess = new Map(taskAccess.value)
        for (const person of result.items) {
          if (person.name && inPart.has(person.id)) next.set(person.id, person.name)
          if (inPart.has(person.id)) nextAccess.set(person.id, person.canUseTasks)
        }
        names.value = next
        taskAccess.value = nextAccess
      }
    } finally {
      activeRetries.delete(fresh)
    }
    for (const id of fresh) pending.delete(id)
    if (pending.size === 0 && activeRetries.size === 0) {
      cancelRetryTimer()
      retryStep = 0
    }
  }

  function clear(): void {
    generation += 1
    asked = new Set()
    cancelRetries()
    retryStep = 0
    names.value = new Map()
    taskAccess.value = new Map()
  }

  const stopSessionSwitch = onAuthSessionSwitch(() => { identityHolds() })
  const onStorage = () => { identityHolds() }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

  function dispose(): void {
    if (disposed) return
    disposed = true
    generation += 1
    cancelRetries()
    stopSessionSwitch()
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }

  return {
    names,
    taskAccess,
    nameOf: (id) => names.value.get(id) ?? '',
    request,
    identityHolds,
    identitySwitches: () => switches,
    clear,
    dispose,
  }
}
