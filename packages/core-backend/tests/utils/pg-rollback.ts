import { expect, vi } from 'vitest'

/** Fail the first statement after BEGIN, independently of the rollback outcome. */
export function failingPgTransaction(rollbackFails: boolean, original = new Error('statement failed')) {
  const query = vi.fn().mockImplementation(async (sql: string) => {
    if (sql.startsWith('BEGIN')) return { rows: [] }
    if (sql !== 'ROLLBACK') throw original
    if (rollbackFails) throw new Error('Query read timeout')
    return { rows: [] }
  })
  const release = vi.fn()
  return {
    client: { query, release },
    original,
    expectCleanup() {
      expect(query.mock.calls.map(([sql]) => sql)).toEqual([
        expect.stringMatching(/^BEGIN/), expect.any(String), 'ROLLBACK',
      ])
      expect(release.mock.calls).toStrictEqual(rollbackFails ? [[true]] : [[]])
      expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(query.mock.invocationCallOrder[2])
    },
  }
}
