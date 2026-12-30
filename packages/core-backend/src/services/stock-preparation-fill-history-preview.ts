import type { QueryResultRow } from 'pg'
import { readDeadline, remainingReadMs, SqlReadTimeout, waitForRead } from '../data-adapters/sql-read-deadline'
import { HandoffRefusal } from '../multitable/stock-preparation-row-handoff'

// An interactive preview gets eight seconds in total, including checkout,
// permissions and both searches. Neither a new page nor a fallback resets it.
const previewBudgetMs = 8_000
const maxPreviews = 2
const activeUsers = new Set<string>()

type PreviewQuery = typeof import('../db/pg').query
type Transaction = <T>(work: (tx: { query: PreviewQuery }) => Promise<T>) => Promise<T>

function isTimeout(error: unknown) {
  const code = (error as { code?: string } | null)?.code
  return error instanceof SqlReadTimeout || code === '57014' || code === 'ETIMEDOUT'
    || (error instanceof Error && ['Query read timeout', 'timeout exceeded when trying to connect',
      'Connection terminated due to connection timeout'].includes(error.message))
}

export async function runFillHistoryPreview<T>(
  actor: string, transaction: Transaction, read: (query: PreviewQuery) => Promise<T>,
): Promise<T> {
  if (!actor) throw new HandoffRefusal(401, 'UNAUTHORIZED', '请先登录')
  if (activeUsers.has(actor) || activeUsers.size >= maxPreviews) {
    throw new HandoffRefusal(429, 'HISTORY_BUSY', '正在读取历史填写，请稍后重试')
  }
  const deadline = readDeadline(previewBudgetMs)
  let expired = false
  function remaining() {
    if (expired) throw new SqlReadTimeout()
    return remainingReadMs(deadline)
  }

  activeUsers.add(actor)
  let held: Promise<unknown> | undefined
  try {
    // Bound checkout as well as the response. A late checkout immediately
    // unwinds via the pool's rollback/release path. Only PostgreSQL cancels
    // the in-flight SQL, and the transaction always waits for it to settle.
    const running = transaction(async ({ query }) => {
      remaining()
      await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      // Some shared loaders issue concurrent reads. Keep each SET paired with
      // its statement on this connection, and recompute the budget at dispatch.
      let pending = Promise.resolve()
      let closed = false
      const limited: PreviewQuery = <R extends QueryResultRow>(sql: string, params?: unknown[]) => {
        const next = pending.then(async () => {
          if (closed) throw new Error('HISTORY_UNAVAILABLE')
          await query(`SET LOCAL statement_timeout = ${remaining()}`)
          remaining()
          const result = await query<R>(sql, params)
          remaining()
          return result
        })
        pending = next.then(() => undefined, error => {
          // Membership and other fail-closed loaders may absorb a query error.
          if (isTimeout(error)) expired = true
        })
        return next
      }
      try {
        return await read(limited)
      } finally {
        closed = true
        await pending
        remaining()
      }
    })
    held = running
    return await waitForRead(running, deadline)
  } catch (error) {
    if (expired || isTimeout(error) || performance.now() >= deadline) {
      expired = true
      throw new HandoffRefusal(503, 'HISTORY_TIMEOUT', '历史数据较多，暂时无法读取，请减少所选行数后重试')
    }
    throw error
  } finally {
    // The caller may be answered before a stuck connection comes back. Keep the
    // slot until it does, or retries could borrow past the limit.
    const release = () => { activeUsers.delete(actor) }
    if (expired && held) void held.then(release, release)
    else release()
  }
}
