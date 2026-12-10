import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Which user keys the transactions of the current asynchronous chain have declared.
 *
 * A transaction that declares a user holds the key of that user until it ends. Code that runs inside
 * its handler and opens a second transaction is on another connection: when that one declares the
 * same user in a conflicting mode it waits for a key its own caller holds, and the database cannot
 * see that the two belong together. The scope makes the second declaration fail before it issues
 * any statement.
 */
export type UserAccessMode = 'shared' | 'exclusive'

export type UserAccessScope = {
  readonly parent: UserAccessScope | undefined
  active: boolean
  readonly keys: Map<number, UserAccessMode>
  /** Set by the transaction that owns the scope: ends the transaction when the deadline passes. */
  readonly arm?: (deadlineAt: number, connection: unknown) => void
  /**
   * True once the transaction declared its users as a complete set: from then on it may lock or
   * write only users it declared exclusive, or users it created itself.
   */
  complete: boolean
  /** Keys of the users this transaction created. */
  readonly born: Set<number>
  /** The first refusal of a user outside the complete set. It ends the transaction, whoever caught it. */
  refusal: Error | undefined
}

type UserAccessScopeView = Omit<Readonly<UserAccessScope>, 'parent' | 'keys' | 'born'> & {
  readonly parent: UserAccessScopeView | undefined
  readonly keys: ReadonlyMap<number, UserAccessMode>
  readonly born: ReadonlySet<number>
}

const scopes = new AsyncLocalStorage<UserAccessScope>()

type UserAccessBatchGateScope = {
  client?: object
  mode?: UserAccessMode
  exclusivePrologue?: boolean
  omitKeys?: true
  witness?: Promise<void>
}

const batchGates = new WeakMap<UserAccessScope, UserAccessBatchGateScope>()

export const USER_ACCESS_SELF_WAIT_CODE = 'USER_ACCESS_SELF_WAIT'

/** A transaction asked for a user key that a transaction around it, on another connection, already holds. */
export class UserAccessSelfWaitError extends Error {
  readonly code = USER_ACCESS_SELF_WAIT_CODE
  readonly retryable = false
  constructor() {
    super('A transaction opened inside another one declared a user that the outer transaction holds.')
    this.name = 'UserAccessSelfWaitError'
  }
}

/** Runs `work` as one transaction of the chain: what it declares is remembered until it ends. */
export async function runInUserAccessScope<T>(work: () => Promise<T>, arm?: UserAccessScope['arm']): Promise<T> {
  const scope: UserAccessScope = { parent: scopes.getStore(), active: true, keys: new Map(), arm, complete: false, born: new Set(), refusal: undefined }
  batchGates.set(scope, {})
  try {
    return await scopes.run(scope, work)
  } finally {
    scope.active = false
    batchGates.delete(scope)
  }
}

export function currentUserAccessBatchGate(): UserAccessBatchGateScope | undefined {
  const scope = scopes.getStore()
  return scope?.active ? batchGates.get(scope) : undefined
}

export function bindUserAccessScopeClient(client: object, exclusivePrologue: boolean) {
  const gate = currentUserAccessBatchGate()
  if (!gate || gate.client) throw new Error('User access transaction client binding is invalid')
  gate.client = client
  gate.exclusivePrologue = exclusivePrologue
  return {
    enterWork: () => { gate.exclusivePrologue = false },
    clear: () => {
      gate.client = undefined
      gate.exclusivePrologue = false
      gate.omitKeys = undefined
      gate.witness = undefined
    },
  }
}

export function reserveUserAccessBatchGate(client: object, mode: UserAccessMode): void {
  const scope = scopes.getStore()
  const gate = currentUserAccessBatchGate()
  if (mode === 'exclusive' && (!gate?.exclusivePrologue || gate.client !== client || gate.mode || scope?.keys.size)) {
    const refusal = new Error('Exclusive user batch gate must be first on its own transaction client')
    recordUserAccessRefusal(refusal)
    throw refusal
  }
  if (!scope?.active || !gate) return
  for (let outer = scope.parent; outer; outer = outer.parent) {
    const held = outer.active ? batchGates.get(outer)?.mode : undefined
    if (held && (held === 'exclusive' || mode === 'exclusive')) throw new UserAccessSelfWaitError()
  }
  if (gate.mode === 'exclusive') {
    const refusal = new Error('Shared user batch gate cannot follow the exclusive gate')
    recordUserAccessRefusal(refusal)
    throw refusal
  }
  gate.mode = mode
}

/** A read-only view of the current transaction scope, if any. */
export function currentUserAccessScope(): UserAccessScopeView | undefined {
  return scopes.getStore()
}

/**
 * Called by a declaration before its first statement. A key that a still open transaction around
 * this one holds, where either side is exclusive, is refused; otherwise the keys are remembered on
 * the transaction that declares them. Outside a scope nothing is known and nothing is refused.
 */
export function noteUserAccessDeclaration(modes: ReadonlyMap<number, UserAccessMode>): void {
  const current = scopes.getStore()
  if (!current) return
  for (let outer = current.parent; outer; outer = outer.parent) {
    if (!outer.active) continue
    for (const [key, mode] of modes) {
      const held = outer.keys.get(key)
      if (held !== undefined && (held === 'exclusive' || mode === 'exclusive')) throw new UserAccessSelfWaitError()
    }
  }
  for (const [key, mode] of modes) {
    if (current.keys.get(key) !== 'exclusive') current.keys.set(key, mode)
  }
}

/**
 * Called by a declaration that was given a deadline: the transaction it runs in, when it was opened
 * with a scope, ends by that time. An ended scope cannot arm a deadline. `connection` is the
 * connection of that transaction.
 */
export function armUserAccessDeadline(deadlineAt: number | undefined, connection: unknown): void {
  if (deadlineAt === undefined || connection === undefined || connection === null) return
  const scope = scopes.getStore()
  if (scope?.active) scope.arm?.(deadlineAt, connection)
}

/**
 * Called by a declaration that names every user its transaction will lock or write. Returns false
 * outside a scope: such a declaration has nothing to hold it to its set.
 */
export function completeUserAccessScope(): boolean {
  const current = scopes.getStore()
  if (!current) return false
  current.complete = true
  return true
}

/** Remembers that the current transaction created the user with this key. */
export function noteUserAccessBirth(key: number): void {
  scopes.getStore()?.born.add(key)
}

/**
 * The keys among `keys` that the current transaction may not lock or write: empty unless the
 * transaction declared a complete set. A key declared shared does not allow a write.
 */
export function keysOutsideCompleteScope(keys: readonly number[]): number[] {
  const current = scopes.getStore()
  if (!current || !current.complete) return []
  return keys.filter((key) => current.keys.get(key) !== 'exclusive' && !current.born.has(key))
}

/** Records the refusal on the current transaction; the first one is kept. */
export function recordUserAccessRefusal(error: Error): void {
  const current = scopes.getStore()
  if (current && current.refusal === undefined) current.refusal = error
}

/** The refusal recorded on the current transaction, if any. */
export function userAccessRefusal(): Error | undefined {
  return scopes.getStore()?.refusal
}
