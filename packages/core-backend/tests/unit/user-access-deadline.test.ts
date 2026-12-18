import { describe, expect, it } from 'vitest'
import { requestWriteDeadlineAt } from '../../src/auth/user-access-deadline'
import { USER_ACCESS_WRITE_DEADLINE_MS } from '../../src/auth/user-access-lock'
import { getRequestReceivedAt, runWithRequestContext } from '../../src/context/request-context'

describe('write budget of a request', () => {
  it('counts from the arrival of the request, whatever ran before the handler', () => {
    const receivedAt = Date.now() - 1234
    runWithRequestContext({ correlationId: 'r1', receivedAt }, () => {
      expect(getRequestReceivedAt()).toBe(receivedAt)
      expect(requestWriteDeadlineAt()).toBe(receivedAt + USER_ACCESS_WRITE_DEADLINE_MS)
      // The clock of the caller plays no part while the request has an arrival time.
      expect(requestWriteDeadlineAt(receivedAt + 999_999)).toBe(receivedAt + USER_ACCESS_WRITE_DEADLINE_MS)
    })
  })

  it('counts from now outside a request, and when the request has no usable arrival time', () => {
    expect(getRequestReceivedAt()).toBeUndefined()
    expect(requestWriteDeadlineAt(1_000_000)).toBe(1_000_000 + USER_ACCESS_WRITE_DEADLINE_MS)
    for (const receivedAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      runWithRequestContext({ correlationId: 'r2', receivedAt }, () => {
        expect(getRequestReceivedAt()).toBeUndefined()
        expect(requestWriteDeadlineAt(2_000_000)).toBe(2_000_000 + USER_ACCESS_WRITE_DEADLINE_MS)
      })
    }
  })
})
