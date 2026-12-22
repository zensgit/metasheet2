import type { StockPrepRefreshHold, StockPrepRefreshHoldPage } from './refreshQueue'

export interface DeferredHoldView {
  ids: string[]
  count: number
  next: string | null
}

// A keep is an audit fact, so the same BOM fingerprint can gain deferred items
// between requests. Check the accumulated set and the independent filter cursor.
export function mergeDeferredHolds(
  loaded: StockPrepRefreshHold[],
  fingerprint: string | null,
  current: DeferredHoldView | null,
  result: StockPrepRefreshHoldPage,
  pairId?: string,
): { holds: StockPrepRefreshHold[]; view: DeferredHoldView } | null {
  const { page, readReceipt, refresh } = result
  const count = page?.deferredCount
  if (!fingerprint || result.holdSetFingerprint !== fingerprint || refresh?.readable !== true
    || page?.deferredOnly !== true || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 5000
    || !Array.isArray(page.holds) || (current && current.count !== count)) return null
  const index = new Map(loaded.map(hold => [hold.id, hold]))
  const ids = new Set(current?.ids)
  if (pairId && (!ids.has(pairId) || page.holds.length !== 1 || page.holds[0].id !== pairId)) return null
  for (const hold of page.holds) {
    const known = index.get(hold.id)
    const coverage = readReceipt?.holds?.[hold.id]
    if (!hold.id || !hold.fingerprint || hold.status !== 'open' || hold.previouslyKept !== true
      || (known && known.fingerprint !== hold.fingerprint) || (!pairId && ids.has(hold.id))
      || !readReceipt?.id || !coverage?.pagesServed?.includes(hold.pairPage?.index ?? 0)) return null
    ids.add(hold.id)
    // Opening the filter must not rewind a comparison the user has already paged through.
    const preservePage = known && !pairId && coverage.pagesServed.includes(known.pairPage?.index ?? 0)
    index.set(hold.id, preservePage ? { ...known, previouslyKept: true } : hold)
  }
  const next = pairId && current ? current.next : page.next
  if (ids.size > count || (next === null) !== (ids.size === count)
    || (!pairId && next !== null && (!next || next !== page.holds[page.holds.length - 1]?.id))) return null
  const holds = [...index.values()]
  // A previously known keep cannot disappear while the same open set is still current.
  const kept = holds.filter(hold => hold.previouslyKept === true).length
  if (kept > count || (next === null && kept !== count)) return null
  return { holds, view: { ids: [...ids], count, next } }
}
