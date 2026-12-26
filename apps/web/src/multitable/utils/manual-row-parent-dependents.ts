// A manual parent's linked children follow its code changes. Matching text alone never creates a link.
//
// A HINT, NOT A GATE: a count that cannot be read (an older host, a refusal, the network) does not stop the change or
// the deletion — the write routes keep their own checks. Only an explicit 「取消」 aborts.

import { manualRowParentDependentsConfirmText } from './manual-row-labels'

export type ManualRowParentDependentsCheck = {
  /** The manual rows about to change 图号 or be deleted. */
  recordIds: readonly string[]
  action: 'edit' | 'delete'
  stableParentOptions?: boolean
  count: (recordId: string) => Promise<{ count?: unknown; boundCount?: unknown; textOnlyCount?: unknown } | null | undefined>
  confirm: (message: string) => boolean
  isZh: boolean
}

/** true = go ahead (no dependents, the count could not be read, or the person confirmed); false = the person cancelled. */
export async function confirmManualRowParentDependents(check: ManualRowParentDependentsCheck): Promise<boolean> {
  if (check.recordIds.length === 0) return true
  const answers = await Promise.allSettled(check.recordIds.map((recordId) => check.count(recordId)))
  const counts = { bound: 0, textOnly: 0, unclassified: 0 }
  for (const answer of answers) {
    if (answer.status !== 'fulfilled' || !answer.value) continue
    const { count, boundCount, textOnlyCount } = answer.value
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) continue
    if (typeof boundCount === 'number' && Number.isSafeInteger(boundCount) && boundCount >= 0
      && typeof textOnlyCount === 'number' && Number.isSafeInteger(textOnlyCount) && textOnlyCount >= 0
      && boundCount + textOnlyCount === count) {
      counts.bound += boundCount
      counts.textOnly += textOnlyCount
    } else if (check.stableParentOptions) {
      // An older host counted code matches without reporting which of them were linked.
      counts.unclassified += count
    } else {
      counts.textOnly += count
    }
  }
  if (counts.bound + counts.textOnly + counts.unclassified === 0) return true
  return check.confirm(manualRowParentDependentsConfirmText(counts, check.action, check.isZh))
}
