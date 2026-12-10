/**
 * Invalidation of record documents on the realtime (Yjs) side.
 *
 * Two pieces, both wired in src/index.ts and both importable so the tests run the code production runs:
 *
 *  1. `createYjsInvalidator` — the invalidation every authoritative write outside the bridge already performs
 *     (REST writes, recovery, a field type conversion): cancel the bridge's pending flushes for the records, drop
 *     their in-memory documents and persisted Yjs state, tell the editors in each record's room with the existing
 *     `yjs:invalidated` message. The order is the contract (see `YjsRecordBridge.cancelPending`).
 *
 *  2. `createFieldSchemaRefusalHandler` — field retype slice 3b (design lock
 *     docs/development/multitable-field-retype-first-batch-adr-20260926.md, 增补 C). A realtime edit can be refused
 *     with `FieldSchemaChangedError`: its flush validated the value against the column as it was, waited on the
 *     sheet fence while a conversion rewrote the column, and was stopped by the post-fence re-check. The bridge has
 *     no response to answer on; before this handler the refusal was counted and logged, and the edit stayed visible
 *     in the shared document without ever reaching `meta_records`. The handler invalidates that record's document
 *     through (1): the editors receive the message their client already handles — it leaves the document and
 *     falls back to the ordinary editor, which shows the committed value — and a reopened document is seeded from
 *     the committed row. No new message, no new payload field.
 *
 * INERT UNLESS BOTH FLAGS ARE ON. `FieldSchemaChangedError` is only ever thrown behind
 * `isFieldSchemaFenceRecheckEnabled()` (the conversion flag AND the writer fence); the handler checks the same
 * predicate itself, so with either flag off it returns before doing anything, whatever it is handed. Every other
 * refusal on the bridge (validation, permission, record lock, a sheet that is no longer live, a recovery in
 * progress) is left exactly as it was.
 */
import {
  FieldSchemaChangedError,
  isFieldSchemaFenceRecheckEnabled,
} from '../multitable/field-schema-fence-recheck'
import { FieldWritePermissionDeniedError } from '../multitable/permission-derivation'
import { YjsContributionRefusedError, type YjsBridgeRefusalHandler } from './yjs-record-bridge'
import type { YjsRecordIncarnation } from './yjs-record-incarnation'

export type YjsInvalidate = (recordIds: string[], committedOwners?: YjsRecordIncarnation[]) => Promise<void>

export interface YjsInvalidatorParts {
  bridge: { cancelPending(recordIds: string[], owners?: YjsRecordIncarnation[]): void }
  syncService: { invalidateDocs: YjsInvalidate }
  adapter: { notifyInvalidated(recordIds: string[], owners?: YjsRecordIncarnation[]): void }
}

/**
 * Pending bridge flushes are cancelled FIRST — without that a debounced bridge write would re-materialise the
 * stale document value on top of the write that has just committed. The editors are told even when dropping the
 * persisted state failed: their in-memory documents are gone either way.
 */
export function createYjsInvalidator(parts: YjsInvalidatorParts): YjsInvalidate {
  return async (recordIds, committedOwners) => {
    if (recordIds.length === 0) return
    if (committedOwners?.some(target => target.epoch === undefined && target.committedVersion === undefined && target.retired !== true)) {
      console.warn('[yjs] invalidation target lacks a generation, committed version or retirement marker')
    }
    parts.bridge.cancelPending(recordIds, committedOwners)
    try {
      await parts.syncService.invalidateDocs(recordIds, committedOwners)
    } finally {
      parts.adapter.notifyInvalidated(recordIds, committedOwners)
    }
  }
}

export function createFieldSchemaRefusalHandler(invalidate: YjsInvalidate): YjsBridgeRefusalHandler {
  return async (recordId, error, owner) => {
    if (!isFieldSchemaFenceRecheckEnabled()) return
    if (!(error instanceof FieldSchemaChangedError)) return
    await invalidate([recordId], owner && [owner])
  }
}

/**
 * A realtime write that was refused for an authorization reason leaves its change in the shared
 * document and in the persisted document state although it never reached the record. The handler
 * invalidates that generation of the document through the invalidator above: pending writes are
 * cancelled, the in-memory document and its persisted state are dropped, the editors are told with
 * the message they already handle, and a reopened document is built from the committed record.
 *
 * Authorization reasons are: a contribution that is no longer authorized or cannot be attributed,
 * and a field the writer may not write. Always active while realtime editing is served; it does not
 * depend on any switch.
 */
export function createAuthorizationRefusalHandler(invalidate: YjsInvalidate): YjsBridgeRefusalHandler {
  return async (recordId, error, owner) => {
    if (!(error instanceof YjsContributionRefusedError) && !(error instanceof FieldWritePermissionDeniedError)) return
    await invalidate([recordId], owner && [owner])
  }
}

/**
 * Every record write of the bridge that did not end in a written record ends the document it came
 * from: the write threw (validation, record lock, a recovery in progress, a sheet that is not live, a
 * changed column, an authorization reason), its input could not be built, the record is gone, or the
 * write service returned without the record. The content of such a write is in the shared document
 * and in its stored state, and not in the record; left in place it would be confirmed with the next
 * write that succeeds. The document is invalidated through the invalidator above, so the editors
 * are told and a reopened document is built from the committed record.
 *
 * A write whose builder answered that there is nothing to write is not unsuccessful and does not
 * come here.
 */
export function createUnsuccessfulWriteHandler(invalidate: YjsInvalidate): YjsBridgeRefusalHandler {
  return async (recordId, _error, owner) => {
    if (owner) await invalidate([recordId], [owner])
    else await invalidate([recordId])
  }
}

/** Runs each handler in turn; one that fails does not stop the others. */
export function composeRefusalHandlers(...handlers: YjsBridgeRefusalHandler[]): YjsBridgeRefusalHandler {
  return async (recordId, error, owner) => {
    for (const handler of handlers) {
      try {
        await handler(recordId, error, owner)
      } catch (handlerError) {
        console.error(`[yjs] refusal handler failed for record ${recordId}:`, handlerError)
      }
    }
  }
}
