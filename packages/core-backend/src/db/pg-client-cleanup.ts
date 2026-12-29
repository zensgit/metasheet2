// As in ConnectionPool.transaction, only a confirmed rollback permits normal reuse.
export function pgClientCleanup(client: {
  query(sql: string): Promise<unknown>
  release(destroy?: boolean): void
}) {
  let state: 'borrowed' | 'rolledBack' | 'discard' | 'released' = 'borrowed'

  async function rollback() {
    if (state !== 'borrowed') return
    // A timed-out ROLLBACK may never have left pg's queue. Never retry it in the outer catch.
    state = 'discard'
    await client.query('ROLLBACK')
    state = 'rolledBack'
  }

  return {
    rollback,
    // Keep the original error when rollback itself fails.
    rollbackAfterError: () => rollback().catch(() => undefined),
    release() {
      if (state === 'released') return
      const discard = state === 'discard'
      state = 'released'
      if (discard) client.release(true)
      else client.release()
    },
  }
}
