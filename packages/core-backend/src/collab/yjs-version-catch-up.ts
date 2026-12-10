/**
 * Whether a realtime record document can catch up with a record that somebody else has written,
 * or has to end.
 *
 * The document stands on a version of its record. When the record is found at another version,
 * the question is what advanced it in between. Every write that advances the version of a record
 * leaves a revision, or a version marker for a lock or an unlock. The judgment reads those and
 * the state of this process, and it reads nothing else: it sends no statement and waits for
 * nothing, so it can be made under the row lock of the record.
 *
 * In this order:
 *   1. Coverage. Every version of the range has exactly one revision or one marker. A version
 *      with neither, a version with more than one, and a record that is at an earlier version
 *      than the document stands on, cannot be caught up with.
 *   2. Every step is one the document may catch up with: an update by an automation, a lock, an
 *      unlock. Any other source and any other action cannot.
 *   3. Conflict. Of the fields the automation updates changed, those whose value in the record
 *      now equals the value in the document are left out. Any other is a conflict when it has a
 *      change of this process waiting to be written, being written or put back, when the
 *      document holds it as a collaborative text, or when the record does not hold it any more.
 *   4. Lock. When the range holds a lock, or the record is locked now, every contributor of what
 *      waits to be written must be allowed to edit the locked record by the rule the write
 *      service uses, on the locker and the creator the record names now.
 *
 * What it answers with on success is what has to be written into the document: the fields to take
 * from the record as it is now, and the lock the record has now.
 */
import { canEditWhileLocked } from '../multitable/record-lock'

export interface YjsCatchUpStep {
  version: number
}
export interface YjsCatchUpRevision extends YjsCatchUpStep {
  action: string
  source: string
  changedFieldIds: readonly string[]
}
export interface YjsCatchUpMarker extends YjsCatchUpStep {
  kind: string
}

/** The record as it is now and what advanced its version since the version the document stands on. */
export interface YjsCatchUpRange {
  /** The version the document stands on. */
  expectedVersion: number
  currentVersion: number
  currentData: Readonly<Record<string, unknown>>
  locked: boolean
  lockedBy: string | null
  createdBy: string | null
  revisions: readonly YjsCatchUpRevision[]
  markers: readonly YjsCatchUpMarker[]
}

/** What the document holds for one field. */
export type YjsDocumentFieldValue =
  | { kind: 'absent' }
  | { kind: 'text'; value: string }
  | { kind: 'value'; value: unknown }

/** The state of this process for the record, read at the moment of the judgment. */
export interface YjsCatchUpLocalState {
  /** The fields with a change that waits to be written, is being written, or was put back. */
  pendingFieldIds: ReadonlySet<string>
  /** Every actor that contributed to those changes. */
  contributorIds: readonly string[]
  documentField(fieldId: string): YjsDocumentFieldValue
}

export type YjsCatchUpRefusal = 'behind' | 'gap' | 'duplicate' | 'not-mergeable' | 'conflict' | 'locked-contributor'

export type YjsCatchUpVerdict =
  | {
      kind: 'merge'
      /** The fields to write into the document from the record as it is now, in the order of their names. */
      fieldIds: string[]
      /** The lock of the record now: the document follows it. */
      lock: { locked: boolean; lockedBy: string | null; createdBy: string | null }
    }
  | { kind: 'refuse'; reason: YjsCatchUpRefusal }

const MERGEABLE_MARKERS: ReadonlySet<string> = new Set(['lock', 'unlock'])

/** Whether the record holds for a field what the document holds for it: the encoding is the one a document is seeded with. */
export function sameAsDocument(recordValue: unknown, held: YjsDocumentFieldValue): boolean {
  // A record value of null or nothing is seeded as an absent key.
  if (recordValue === null || recordValue === undefined) return held.kind === 'absent'
  if (held.kind === 'absent') return false
  // A string is seeded as a collaborative text; a client may also have set it as a plain string.
  if (typeof recordValue === 'string') return held.value === recordValue
  if (held.kind === 'text') return false
  return JSON.stringify(recordValue) === JSON.stringify(held.value)
}

export function judgeVersionCatchUp(range: YjsCatchUpRange, local: YjsCatchUpLocalState): YjsCatchUpVerdict {
  const refuse = (reason: YjsCatchUpRefusal): YjsCatchUpVerdict => ({ kind: 'refuse', reason })
  const from = range.expectedVersion
  const upto = range.currentVersion
  if (!Number.isInteger(from) || !Number.isInteger(upto) || upto < from) return refuse('behind')

  // 1. Coverage: one revision or one marker for every version of the range, and nothing else.
  const steps = new Map<number, number>()
  for (const step of [...range.revisions, ...range.markers]) {
    if (!Number.isInteger(step.version) || step.version <= from || step.version > upto) return refuse('gap')
    steps.set(step.version, (steps.get(step.version) ?? 0) + 1)
  }
  for (let version = from + 1; version <= upto; version += 1) {
    const count = steps.get(version) ?? 0
    if (count === 0) return refuse('gap')
    if (count > 1) return refuse('duplicate')
  }

  // 2. Every step is one a document may catch up with.
  for (const revision of range.revisions) {
    if (revision.source !== 'automation' || revision.action !== 'update') return refuse('not-mergeable')
  }
  for (const marker of range.markers) {
    if (!MERGEABLE_MARKERS.has(marker.kind)) return refuse('not-mergeable')
  }

  // 3. Conflict, field by field, over what the automation updates changed.
  const changed = new Set<string>()
  for (const revision of range.revisions) for (const fieldId of revision.changedFieldIds) changed.add(fieldId)
  const fieldIds: string[] = []
  for (const fieldId of [...changed].sort()) {
    const held = local.documentField(fieldId)
    if (sameAsDocument(range.currentData[fieldId], held)) continue
    if (local.pendingFieldIds.has(fieldId)) return refuse('conflict')
    if (held.kind === 'text') return refuse('conflict')
    // A field the record does not hold any more, while the document holds a value: taking that in
    // would remove a key from the document, which leaves nothing a later change of the key can be
    // compared with. The document ends instead.
    if (range.currentData[fieldId] === null || range.currentData[fieldId] === undefined) return refuse('conflict')
    fieldIds.push(fieldId)
  }

  // 4. A lock in the range, or a record that is locked now: every contributor must be exempt.
  const lock = { locked: range.locked, lockedBy: range.lockedBy, createdBy: range.createdBy }
  if (range.locked || range.markers.some((marker) => marker.kind === 'lock')) {
    for (const actorId of local.contributorIds) {
      if (!canEditWhileLocked(actorId, { lockedBy: lock.lockedBy, createdBy: lock.createdBy })) return refuse('locked-contributor')
    }
  }
  return { kind: 'merge', fieldIds, lock }
}
