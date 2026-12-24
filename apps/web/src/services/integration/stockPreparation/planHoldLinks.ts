import { proposalPageGuard } from './proposalDisposition'
import type { StockPrepChangePlanProposal, StockPrepChangePlanRecordPage } from './refreshChangePlan'
import type { StockPrepRefreshHold } from './refreshQueue'

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function singlePage(page: StockPrepChangePlanRecordPage | null, count: number): boolean {
  return page?.index === 0 && page.count === 1 && page.next === null
    && Number.isSafeInteger(page.size) && page.size >= count
}

function dictionary(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function sameEntries(left: unknown, right: unknown, matches: (a: unknown, b: unknown) => boolean): boolean {
  if (!dictionary(left) || !dictionary(right)) return false
  const keys = Object.keys(left)
  return keys.length > 0 && keys.length === Object.keys(right).length
    && keys.every(key => nonBlank(key) && Object.prototype.hasOwnProperty.call(right, key) && matches(left[key], right[key]))
}

function sameCell(left: unknown, right: unknown): boolean {
  if (!dictionary(left) || !dictionary(right) || Object.keys(left).length !== 2 || Object.keys(right).length !== 2) return false
  // The two pages are independent JSON reads. Never equate formatted text,
  // missing values or opaque objects, even if their display labels coincide.
  return ['before', 'after'].every(key => {
    const value = left[key]
    return Object.prototype.hasOwnProperty.call(left, key) && Object.prototype.hasOwnProperty.call(right, key)
      && (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))
      && value === right[key]
  })
}

function ordinaryHold(hold: StockPrepRefreshHold): boolean {
  return hold?.kind === 'content_change' && hold.status === 'open' && hold.runbookOnly === false
    && nonBlank(hold.id) && nonBlank(hold.fingerprint) && typeof hold.previouslyKept === 'boolean'
    && hold.confirmable === false && hold.notConfirmableReason === 'needs_step5'
    && hold.continuationId === null && hold.verification === null && hold.shapeToken === null && hold.detail === null
    && hold.pairingFingerprint === null && hold.comparisonFingerprint === null && hold.evidenceFingerprint === null
    && Array.isArray(hold.candidates) && !hold.candidates.length && singlePage(hold.pairPage, 1)
    && Array.isArray(hold.contentChanges) && hold.contentChanges.length === 1
}

/** A display shortcut only. Keep the original hold for the queue's existing action and audit path. */
export function linkedPlanHolds(
  plan: StockPrepChangePlanProposal | null,
  holds: readonly StockPrepRefreshHold[],
  holdsPageFingerprint: string | null | undefined,
  hasMoreHolds: boolean,
): Map<string, StockPrepRefreshHold> {
  const empty = new Map<string, StockPrepRefreshHold>()
  if (!plan || hasMoreHolds !== false || !Array.isArray(holds) || !holds.length
    || !Array.isArray(plan.candidates) || proposalPageGuard(plan, plan.holdSetFingerprint !== holdsPageFingerprint)
    || !singlePage(plan.recordPage, holds.length) || plan.recordCount !== holds.length
    || !Array.isArray(plan.records) || plan.records.length !== holds.length
    || !Array.isArray(plan.holdIds) || plan.holdIds.length !== holds.length) return empty

  // The server sorts proposal records and hold IDs independently. Consume both
  // sets exactly once and discard the entire result on any ambiguous match.
  const remaining = new Set(plan.holdIds)
  const links = new Map<string, StockPrepRefreshHold>()
  for (const hold of holds) {
    if (!ordinaryHold(hold) || !remaining.delete(hold.id)) return empty
    const change = hold.contentChanges[0]
    if (!nonBlank(change?.recordId) || links.has(change.recordId) || change.inContinuation !== null
      || (change.reason !== 'plm_system_refresh' && change.reason !== 'component_identity_conflict')) return empty
    links.set(change.recordId, hold)
  }

  const keys = new Set<string>()
  for (const record of plan.records) {
    if (!nonBlank(record?.recordId) || !nonBlank(record.key) || keys.has(record.key)
      || record.present !== true || record.root !== false || record.inContinuation !== null) return empty
    const change = links.get(record.recordId)?.contentChanges[0]
    if (!change || record.key !== change.key || !sameEntries(record.fields, change.fields, sameCell)
      || !sameEntries(record.humanColumnsPresent, change.humanColumnsPresent, (a, b) => typeof a === 'boolean' && a === b)) return empty
    keys.add(record.key)
  }
  return links
}
