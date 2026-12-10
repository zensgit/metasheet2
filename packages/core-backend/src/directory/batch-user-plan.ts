import { assertWithinUserAccessBatchCapacity } from '../auth/user-access-capacity'
import { UserAccessUndeclaredError } from '../auth/user-access-lock'

/**
 * How a batch writer that finds its users by reading takes part in the user access protocol.
 *
 * The users are read before the transaction (`plan`). Their number is held against the capacity
 * limit before anything is locked. The transaction declares them, as a complete set, as its first
 * lock, and reads them again while it works: when it meets a user it did not declare it is stopped
 * and rolled back. The users are then read once more and the work is done in a new transaction. A
 * second transaction that is stopped the same way is not followed by a third: the run fails with
 * what `unstable` gives, and may be made again.
 */
export type BatchUserPlan = Readonly<{
  /** Names the batch in the refusal of a run that is over the capacity limit. */
  batch: string
  /** The most users one transaction of this batch may declare. Always given by the caller. */
  capacity: number
  /** Reads, outside any transaction, every user the transaction may lock or write. */
  plan: () => Promise<readonly string[]>
  /**
   * True for a failure that means the users changed between the read and the work, apart from the
   * refusal of an undeclared user, which always means it.
   */
  changed?: (error: unknown) => boolean
  /** What a run fails with when its second transaction met changed users too. */
  unstable: (error: unknown) => Error
}>

export const BATCH_USER_PLAN_ATTEMPTS = 2

function normalize(userIds: readonly string[]): string[] {
  return Array.from(new Set(userIds.map((userId) => String(userId || '').trim()).filter(Boolean))).sort()
}

export async function applyWithDeclaredUsers<T>(
  options: BatchUserPlan,
  apply: (declaredUserIds: readonly string[]) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const declared = normalize(await options.plan())
    assertWithinUserAccessBatchCapacity(options.batch, declared.length, options.capacity)
    try {
      return await apply(declared)
    } catch (error) {
      const changed = error instanceof UserAccessUndeclaredError || options.changed?.(error) === true
      if (!changed) throw error
      if (attempt >= BATCH_USER_PLAN_ATTEMPTS) throw options.unstable(error)
    }
  }
}
