import type { StockPreparationOperatorDirectory } from './confirmationQueue'

export interface HomePendingWork {
  kind: 'pull' | 'review' | 'regular' | 'check'
  /** Project-wide directory counts. The selected sheet is read again on entry. */
  holds: number | null
  ledger: number | null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * The directory adds open holds to pendingDecisionCount. Both counts come from the same
 * project-wide map. refreshBlocked, in contrast, describes the current registered sheet.
 * The latter chooses the destination. Neither source identifies a particular change plan.
 */
export function homePendingWork(
  directory: StockPreparationOperatorDirectory | null,
  tenantId: string | undefined,
): Map<string, HomePendingWork> {
  const result = new Map<string, HomePendingWork>()
  if (!tenantId || directory?.tenantId !== tenantId || !Array.isArray(directory.projects)) return result
  const seen = new Set<string>()
  const check: HomePendingWork = { kind: 'check', holds: null, ledger: null }
  for (const row of directory.projects) {
    const no = typeof row?.projectNo === 'string' ? row.projectNo.trim() : ''
    if (!no) continue
    if (seen.has(no)) {
      // A shortcut must resolve to exactly one directory entry.
      result.set(no, check)
      continue
    }
    seen.add(no)
    if (row.archived === true) continue
    const status = row.refreshBlocked
    const holds = count(row.openRefreshHoldCount)
    const total = count(row.pendingDecisionCount)
    const tracked = status === 'pending_confirmation' || status === 'change_pending_review'
    if (!tracked && !holds && !total) continue
    // Older/partial directory reads may include pull holds in the total but omit the
    // breakdown entirely. Only an explicit zero can prove it is a regular-only queue.
    if (!tracked && holds === 0 && total && no === row.projectNo && no !== '.' && no !== '..' &&
        directory.ledgerReady === true) {
      result.set(no, { kind: 'regular', holds: 0, ledger: total })
      continue
    }
    if (row.archived !== false || no !== row.projectNo || no === '.' || no === '..' ||
        total === null || holds === null || holds > total ||
        !tracked || (status === 'change_pending_review' && holds !== 0)) {
      result.set(no, check)
      continue
    }
    // ledgerReady describes BOTH ledgers. A readable hold count can survive an unavailable
    // regular ledger, but the remainder must not be inferred then. A status with zero holds
    // can mean a relationship needs reconfirmation, with no rows in the pull queue.
    const ledger = directory.ledgerReady === true ? total - holds : null
    const kind = status === 'change_pending_review' ? 'review' : holds > 0 ? 'pull' : 'check'
    result.set(no, { kind, holds, ledger })
  }
  return result
}
