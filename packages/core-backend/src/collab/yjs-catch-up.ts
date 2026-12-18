/**
 * A realtime record document catches up with a record that somebody else has written.
 *
 * Two places find the record at another version than the document stands on: the record write of
 * the bridge, under the row lock of the record; and the checks the holder of the document makes on
 * its own. Both come here. The judgment (yjs-version-catch-up.ts) says whether the document can
 * take in what advanced the record. When it can, the values are written into the document, stored,
 * and sent to the subscribers, and the document stands on the new version. When it cannot, the
 * caller ends the document.
 *
 * ONE SWITCH. Nothing asks this while `YJS_CATCH_UP_ENABLED` is false: every record that moved on
 * ends its document. Both places read this one constant.
 */
import type * as Y from 'yjs'
import type { YjsRecordLock } from './yjs-document-store'
import { documentFieldOf } from './yjs-sync-service'
import { judgeVersionCatchUp, type YjsCatchUpRange, type YjsCatchUpVerdict } from './yjs-version-catch-up'

/** Whether a document may catch up with its record at all. Off: a record that moved on ends its document. */
export const YJS_CATCH_UP_ENABLED = true

export interface YjsCatchUpParts {
  sync: {
    getDoc(recordId: string): Y.Doc | undefined
    applyRecordValues(recordId: string, doc: Y.Doc, input: { values: Readonly<Record<string, unknown>>; version?: number; lock: YjsRecordLock }): { update: Uint8Array | null } | null
  }
  bridge: { catchUpStateOf(recordId: string): { pendingFieldIds: Set<string>; contributorIds: string[] } }
  adapter: { relayServerUpdate(recordId: string, update: Uint8Array): void }
}

export type YjsCatchUpOutcome = 'merged' | 'refused' | 'gone'

export interface YjsCatchUp {
  /**
   * The judgment on the state of this process as it is now, for the document `doc`. It reads memory
   * only. A document that is not the held one any more cannot catch up.
   */
  judge(recordId: string, doc: Y.Doc, range: YjsCatchUpRange): YjsCatchUpVerdict
  /**
   * Judges again on the state as it is now, and when the document can still catch up, writes the
   * values into it, sends them to the subscribers, and lets the document stand on `version` (left
   * out by the record write of the bridge, which sets the version it wrote itself). The judgment and
   * the write are one stretch with no wait in between: a change that arrived since an earlier
   * judgment is seen here.
   */
  apply(recordId: string, doc: Y.Doc, range: YjsCatchUpRange, version?: number): YjsCatchUpOutcome
}

export function createYjsCatchUp(parts: YjsCatchUpParts): YjsCatchUp {
  const judge = (recordId: string, doc: Y.Doc, range: YjsCatchUpRange): YjsCatchUpVerdict => {
    if (parts.sync.getDoc(recordId) !== doc) return { kind: 'refuse', reason: 'conflict' }
    const local = parts.bridge.catchUpStateOf(recordId)
    return judgeVersionCatchUp(range, {
      pendingFieldIds: local.pendingFieldIds,
      contributorIds: local.contributorIds,
      documentField: (fieldId) => documentFieldOf(doc, fieldId),
    })
  }
  return {
    judge,
    apply(recordId, doc, range, version) {
      if (parts.sync.getDoc(recordId) !== doc) return 'gone'
      const verdict = judge(recordId, doc, range)
      if (verdict.kind !== 'merge') return 'refused'
      const values: Record<string, unknown> = {}
      for (const fieldId of verdict.fieldIds) values[fieldId] = range.currentData[fieldId]
      const applied = parts.sync.applyRecordValues(recordId, doc, { values, version, lock: verdict.lock })
      if (!applied) return 'gone'
      if (applied.update) parts.adapter.relayServerUpdate(recordId, applied.update)
      return 'merged'
    },
  }
}
