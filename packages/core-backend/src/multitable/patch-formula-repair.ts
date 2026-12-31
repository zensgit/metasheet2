import { AsyncResource } from 'node:async_hooks'
import type { Request } from 'express'
import { normalizePermissionCodes } from './access'
import type { PatchFormulaTarget } from './derived-write-fence'

type PatchActor = Pick<Request, 'user' | 'authenticatedTenantId' | 'apiTokenId'>

// Only retain the inputs to resolveRequestAccess. In particular, never retain
// the HTTP request, headers, edited values, or the rest of a pasted batch.
export function patchFormulaActor(req: PatchActor): PatchActor | null {
  const user = req.user
  const id = String(user?.id ?? user?.sub ?? user?.userId ?? '')
  if (!id) return null
  return {
    user: {
      id,
      role: typeof user?.role === 'string' ? user.role.trim() : undefined,
      roles: normalizePermissionCodes(user?.roles),
      perms: normalizePermissionCodes(user?.perms),
      permissions: normalizePermissionCodes(user?.permissions),
    },
    authenticatedTenantId: typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : undefined,
    ...(req.apiTokenId ? { apiTokenId: req.apiTokenId } : {}),
  }
}

// 'database' is an administrator resolved through RBAC only. All other
// non-admin access is limited, including an empty original permission set.
export type PatchRepairLimit = { mode: 'database' | 'limited' | 'admin'; digests: string[] }

export type PatchFormulaRepair = {
  actor: PatchActor
  // A claimed item has no original request to reconstruct this from.
  limit: PatchRepairLimit
  sheetId: string
  recordId: string
  // Set for a one-hop dependent. Even a self-link must stop at that hop.
  fromSheetId?: string
  targets: Array<PatchFormulaTarget & { ticket?: string }>
}

export type PatchRepairResult = 'done' | 'busy' | { busyFieldId: string }

type Entry = {
  key: string
  work: PatchFormulaRepair
  runningTargets?: PatchFormulaRepair['targets']
  delay: number
}

type FieldWait = {
  key: string
  entries: Entry[]
  delay: number
}

/** Only confirmed lock contention enters this process-local queue. No idle
 * polling, lock waits or pool clients between attempts. One entry per actor,
 * record and propagation direction. New edits during a run need a fresh pass. */
export function createPatchFormulaRepairQueue(
  run: (work: PatchFormulaRepair) => Promise<PatchRepairResult>,
) {
  const scope = new AsyncResource('MultitableFormulaRepair')
  const pending = new Map<string, Entry>()
  const ready: Entry[] = []
  const fieldWaits = new Map<string, FieldWait>()
  const idleWaiters = new Set<() => void>()
  let running = 0

  // Both kinds of wait wake the same queue outside the request context.
  // Clear a field wait before dispatch so the first probe can run again.
  function schedule(item: Entry | FieldWait) {
    scope.runInAsyncScope(() => {
      setTimeout(() => {
        if ('entries' in item) {
          fieldWaits.delete(item.key)
          for (const entry of item.entries) ready.push(entry)
        } else {
          ready.push(item)
        }
        startReady()
      }, item.delay).unref()
    })
  }

  // A schema lock can affect thousands of records. Share the backoff timer
  // only, never a calculation, authority, ticket or acknowledgement. Entries
  // remain pending during the wait so they still renew and accept newer edits.
  function waitForField(sheetId: string, fieldId: string, delay: number) {
    const key = JSON.stringify([sheetId, fieldId])
    if (fieldWaits.has(key)) return
    const wait: FieldWait = { key, delay, entries: [] }
    fieldWaits.set(key, wait)
    schedule(wait)
  }

  function joinFieldWait(entry: Entry) {
    if (!fieldWaits.size) return false
    for (const target of entry.work.targets) {
      for (const id of target.inputIds) {
        const wait = fieldWaits.get(JSON.stringify([entry.work.sheetId, id]))
        if (!wait) continue
        entry.delay = Math.max(entry.delay, wait.delay)
        wait.entries.push(entry)
        return true
      }
    }
    return false
  }

  function merge(older: PatchFormulaRepair['targets'], newer: PatchFormulaRepair['targets']) {
    const byId = new Map(older.map(target => [target.field.id, target]))
    for (const target of newer) byId.set(target.field.id, target)
    return [...byId.values()]
  }

  async function processEntry(entry: Entry) {
    const work = entry.work
    const targets = work.targets
    entry.runningTargets = targets
    work.targets = []
    try {
      const result = await run({ ...work, targets })
      if (result !== 'done') {
        work.targets = merge(targets, work.targets)
        entry.delay = Math.min(entry.delay * 2, 2_000)
        if (result !== 'busy') {
          if (work.targets.some(target => target.inputIds.includes(result.busyFieldId))) {
            waitForField(work.sheetId, result.busyFieldId, entry.delay)
          } else {
            // A newer edit replaced the definition while the probe ran.
            entry.delay = 25
          }
        }
      } else {
        entry.delay = 25
      }
    } catch {
      console.warn('[multitable] Deferred formula calculation failed')
    } finally {
      entry.runningTargets = undefined
      if (!work.targets.length) pending.delete(entry.key)
      else if (!joinFieldWait(entry)) schedule(entry)
      running--
      startReady()
      if (pending.size === 0) {
        for (const resolve of idleWaiters) resolve()
        idleWaiters.clear()
      }
    }
  }

  function startReady() {
    // Leave pool capacity for edits even if an entire paste hit a busy field.
    while (running < 2 && ready.length) {
      const entry = ready.shift()!
      if (joinFieldWait(entry)) continue
      running++
      void processEntry(entry)
    }
  }

  function enqueue(work: PatchFormulaRepair) {
    if (!work.targets.length) return
    const key = JSON.stringify([work.actor, work.limit, work.sheetId, work.recordId, work.fromSheetId])
    const previous = pending.get(key)
    if (previous) {
      previous.work.targets = merge(previous.work.targets, work.targets)
      return
    }
    const entry = { key, work: { ...work }, delay: 25 }
    pending.set(key, entry)
    schedule(entry)
  }

  // An entry stays pending through backoff and the entire attempt, including
  // any downstream repairs it enqueues. Shutdown supplies the time limit.
  function drain(): Promise<void> {
    if (!pending.size) return Promise.resolve()
    return new Promise(resolve => idleWaiters.add(resolve))
  }

  // Only renew attempts that still exist here. A failed acknowledgement or a
  // superseded generation must eventually become claimable by another server.
  function tickets() {
    const live: string[] = []
    for (const { work, runningTargets } of pending.values()) {
      for (const target of work.targets) if (target.ticket) live.push(target.ticket)
      for (const target of runningTargets ?? []) if (target.ticket) live.push(target.ticket)
    }
    return live
  }

  return { enqueue, drain, tickets }
}
