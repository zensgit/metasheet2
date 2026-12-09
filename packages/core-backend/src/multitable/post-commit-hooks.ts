import type { YjsRecordIncarnation } from '../collab/yjs-record-incarnation'

// 'restore' is a record-level version restore (Layer 1). It is NOT bridge-origin,
// so the invalidator below (skips only 'yjs-bridge') correctly fires for it — a
// restore writes meta_records.data and any live Y.Doc must re-seed from the DB.
export type RecordWriteSource = 'rest' | 'yjs-bridge' | 'restore' | 'crossbase-mirror-write' | 'ai-shortcut'

export type YjsInvalidator = (recordIds: string[], committedOwners?: YjsRecordIncarnation[]) => Promise<void> | void

export interface RecordPostCommitContext {
  recordIds: string[]
  /** Document owners targeted by the mutation, including owners retired by that transaction. */
  committedOwners?: YjsRecordIncarnation[]
  sheetId: string
  actorId: string | null
  source?: RecordWriteSource
}

export type RecordPostCommitHook = (context: RecordPostCommitContext) => Promise<void> | void

export function createYjsInvalidationPostCommitHook(
  invalidator: YjsInvalidator,
): RecordPostCommitHook {
  return async ({ recordIds, committedOwners, source }) => {
    if (source === 'yjs-bridge' || recordIds.length === 0) {
      return
    }
    if (committedOwners) {
      // Related formula and lookup materializations have no document target.
      const targets = new Set(committedOwners.map(owner => owner.recordId))
      const affected = recordIds.filter(id => targets.has(id))
      if (affected.length) await invalidator(affected, committedOwners)
    } else await invalidator(recordIds)
  }
}
