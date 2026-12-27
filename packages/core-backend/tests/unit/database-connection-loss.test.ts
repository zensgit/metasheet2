import { describe, expect, it } from 'vitest'
import { isDatabaseConnectionLossError } from '../../src/utils/database-errors'

describe('isDatabaseConnectionLossError', () => {
  it.each([
    '08006', '08P01', '53300', '57P01', '57P02', '57P03',
    'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  ])('recognizes %s without message text', (code) => {
    expect(isDatabaseConnectionLossError({ code })).toBe(true)
  })

  it.each([
    'Connection terminated',
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'timeout expired',
    'Client has encountered a connection error and is not queryable',
    'Client was closed and is not queryable',
  ])('recognizes the uncoded driver error "%s"', (message) => {
    expect(isDatabaseConnectionLossError(new Error(message))).toBe(true)
  })

  it.each(['42P01', '42703', '57014', '55P03', '28P01', '40001', '08', 57014])('trusts %j over matching text', (code) => {
    expect(isDatabaseConnectionLossError({ code, message: 'Connection terminated unexpectedly' })).toBe(false)
  })

  it.each(['Query read timeout', 'timeout exceeded when trying to connect', 'unavailable', 'Connection terminated by a rule'])('ignores "%s"', (message) => {
    expect(isDatabaseConnectionLossError(new Error(message))).toBe(false)
  })

  it('follows causes and aggregate members', () => {
    const nested = new AggregateError([{ code: '42P01' }, { code: 'EPIPE' }])
    expect(isDatabaseConnectionLossError(new Error('wrapped', { cause: nested }))).toBe(true)
  })

  it('bounds cycles and wide aggregates', () => {
    const cycle = new Error()
    cycle.cause = cycle
    expect(isDatabaseConnectionLossError(cycle)).toBe(false)
    expect(isDatabaseConnectionLossError(new AggregateError([...Array(100).fill(null), { code: 'EPIPE' }]))).toBe(false)
  })
})
