import { beforeEach, describe, expect, it, vi } from 'vitest'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ query }))
import { isUserSessionRevoked, passwordChangeSessionIssuedAt } from '../../src/auth/session-revocation'

describe('ordinary session timestamps and the revocation watermark', () => {
  const watermark = { timestampUs: '100750001', rowVersion: '42' }
  beforeEach(() => query.mockReset())

  it('waits outside the database until the next whole second for this password change', async () => {
    vi.useFakeTimers()
    try {
      query.mockResolvedValueOnce({ rows: [{ issued_at: '101', wait_ms: '250' }] })
      const completed = vi.fn()
      const result = passwordChangeSessionIssuedAt('fixture', watermark).then(completed)
      await vi.advanceTimersByTimeAsync(249)
      expect(completed).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2)
      await result
      expect(completed).toHaveBeenCalledWith(101)
      expect(query).toHaveBeenCalledTimes(1)
      expect(query.mock.calls[0][1]).toEqual(['fixture', watermark.timestampUs, watermark.rowVersion])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the original issue second once the database clock has passed it', async () => {
    query.mockResolvedValueOnce({ rows: [{ issued_at: '101', wait_ms: '-25' }] })
    await expect(passwordChangeSessionIssuedAt('fixture', watermark)).resolves.toBe(101)
  })

  it('refuses a superseded watermark or one ahead of database time', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    await expect(passwordChangeSessionIssuedAt('fixture', watermark)).resolves.toBeNull()
    query.mockResolvedValueOnce({ rows: [{ issued_at: '101', wait_ms: '1001' }] })
    await expect(passwordChangeSessionIssuedAt('fixture', watermark)).resolves.toBeNull()
  })

  it.each([undefined, NaN, Infinity])('requires a successful empty-watermark read for non-comparable issue times', async issuedAt => {
    query.mockResolvedValueOnce({ rows: [{ revoked: false }] })
    await expect(isUserSessionRevoked('fixture', issuedAt)).resolves.toBe(false)
    query.mockResolvedValueOnce({ rows: [{ revoked: true }] })
    await expect(isUserSessionRevoked('fixture', issuedAt)).resolves.toBe(true)
    expect(query.mock.calls[0][1]).toEqual(['fixture'])
  })

  it('fails closed on an incomplete result, unavailable schema or failed authority read', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    await expect(isUserSessionRevoked('fixture')).resolves.toBe(true)
    for (const code of ['42P01', '08006']) {
      const error = Object.assign(new Error('watermark unavailable'), { code })
      query.mockRejectedValueOnce(error)
      await expect(isUserSessionRevoked('fixture')).rejects.toBe(error)
    }
  })
})
