import { expect, vi } from 'vitest'
import type { QueryResult } from '../../src/data-adapters/BaseAdapter'

// The observer must see the query on the server before it can prove that cancellation worked.
export async function expectReadStopped(
  read: (deadlineMs: number) => Promise<QueryResult<unknown>>,
  isRunning: () => Promise<boolean>,
) {
  const started = Date.now()
  const observed = (active: boolean) => vi.waitFor(async () => {
    expect(await isRunning()).toBe(active)
  }, { interval: 25, timeout: 2_000 })
  const [result] = await Promise.all([read(1_500), observed(true)])
  expect(result.error?.name).toBe('TimeoutError')
  expect(result.data).toEqual([])
  await observed(false)
  // Well before either sleep ends. SQL Server may need up to 5 s to acknowledge cancellation.
  expect(Date.now() - started).toBeLessThan(10_000)
}
