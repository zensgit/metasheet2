/**
 * How many user keys one transaction of a batch writer may declare.
 *
 * A batch writer declares every user it may write as the first lock of its transaction, one key
 * per user. The keys of all transactions share one lock table, so the number a single transaction
 * may take has a limit. The limit is not chosen here: it is given once, explicitly, where the
 * process is assembled. A batch writer that finds no limit configured does not run, and says so
 * with a code of its own. There is no value this module falls back to.
 *
 * The module imports nothing: the test setup configures it before any other module is loaded. A
 * refusal is reported by the batch writer, with the line `describeUserAccessBatchRefusal` gives.
 */

export const USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE = 'USER_ACCESS_BATCH_CAPACITY_EXCEEDED'
export const USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE = 'USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED'

/** The batch names more users than one transaction may declare. Nothing was locked or written. */
export class UserAccessBatchCapacityExceededError extends Error {
  readonly code = USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE
  readonly retryable = false
  readonly batch: string
  readonly requested: number
  readonly limit: number
  constructor(batch: string, requested: number, limit: number) {
    super('The batch covers more accounts than one run may change.')
    this.name = 'UserAccessBatchCapacityExceededError'
    this.batch = batch
    this.requested = requested
    this.limit = limit
  }
}

/** No limit was configured for this process. Nothing was locked or written. */
export class UserAccessBatchCapacityNotConfiguredError extends Error {
  readonly code = USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE
  readonly retryable = false
  readonly batch: string
  constructor(batch: string) {
    super('The capacity limit of batch runs is not configured.')
    this.name = 'UserAccessBatchCapacityNotConfiguredError'
    this.batch = batch
  }
}

let configured: number | undefined

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/**
 * Sets the limit of this process. Called once where the process is assembled, with a number that
 * is written there; a value that is not a positive integer is refused.
 */
export function configureUserAccessBatchCapacity(limit: number): void {
  if (!isLimit(limit)) throw new TypeError('the capacity limit of batch runs must be a positive integer')
  configured = limit
}

/** Removes the configured limit. For tests of the unconfigured state. */
export function resetUserAccessBatchCapacityForTests(): void {
  configured = undefined
}

/**
 * The configured limit. Without one the batch does not run: the failure is reported as a missing
 * configuration, apart from a batch that is over the limit.
 */
export function requireUserAccessBatchCapacity(batch: string): number {
  if (configured === undefined) throw new UserAccessBatchCapacityNotConfiguredError(batch)
  return configured
}

/**
 * Refuses a batch that would declare more users than `limit`. The limit is always given by the
 * caller; this function has no default.
 */
export function assertWithinUserAccessBatchCapacity(batch: string, requested: number, limit: number): void {
  if (!isLimit(limit)) throw new TypeError('the capacity limit of batch runs must be a positive integer')
  if (!Number.isSafeInteger(requested) || requested < 0) throw new TypeError('the number of accounts of a batch must be a non-negative integer')
  if (requested <= limit) return
  throw new UserAccessBatchCapacityExceededError(batch, requested, limit)
}

/**
 * The line a batch writer logs, as an error, when it is refused here; undefined for any other
 * failure. The two refusals read differently on purpose.
 */
export function describeUserAccessBatchRefusal(error: unknown): string | undefined {
  if (error instanceof UserAccessBatchCapacityNotConfiguredError) {
    return `batch run refused: capacity limit not configured batch=${error.batch}`
  }
  if (error instanceof UserAccessBatchCapacityExceededError) {
    return `batch run refused: over the capacity limit batch=${error.batch} requested=${error.requested} limit=${error.limit}`
  }
  return undefined
}
