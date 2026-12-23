/**
 * A probe in front of the record writes a realtime record document may catch up with.
 *
 * A record document that finds its record written by somebody else can take that write in when it
 * was an update by an automation, a lock or an unlock: it reads the revision or the version marker
 * the write left. That only holds when the write and what it left are ONE transaction. A handle
 * that merely looks like a transaction could commit the revision while the record write fails, or
 * commit the two apart; the document would then take in a value the record does not hold, or meet
 * a version nothing accounts for.
 *
 * So, while a catch-up is attached, those writes first ask the database itself whether their
 * handle is one ongoing transaction (two statements, see pg-transaction-guard.ts), and fail before
 * they write when it is not.
 *
 * DORMANT BY DEFAULT. Nothing is asked unless the probe was switched on. The start-up code
 * switches it on only where a catch-up is attached; everywhere else these writes send exactly the
 * statements they always sent.
 */
import { assertInTransaction } from './pg-transaction-guard'

let on = false

/** Switches the probe on or off for this process. On only where record documents catch up with their records. */
export function setMergeableWriteProbe(enabled: boolean): void {
  on = enabled
}

export function isMergeableWriteProbeOn(): boolean {
  return on
}

/**
 * Before a write a record document may catch up with: when the probe is on, throws unless `query`
 * runs inside one ongoing database transaction. When it is off, nothing is sent.
 */
export async function assertMergeableWriteInTransaction(
  query: (sql: string, params?: unknown[]) => Promise<unknown>,
  context: string,
): Promise<void> {
  if (!on) return
  await assertInTransaction({ query: (sql: string, params?: unknown[]) => query(sql, params) } as never, context)
}
