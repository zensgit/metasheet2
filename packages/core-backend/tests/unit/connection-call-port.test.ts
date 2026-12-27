/** iPaaS S1-b — the host side of the ConnectionCallPort: registry and the closed result shapes. */
import { afterEach, describe, expect, it } from 'vitest'

import {
  clearConnectionCallPortForTest,
  getConnectionCallPort,
  registerConnectionCallPort,
  sanitizeConnectionCallDescription,
  sanitizeConnectionCallResult,
  unregisterConnectionCallPortOwnedBy,
  type ConnectionCallPort,
} from '../../src/core/connection-call-port'

const port = (): ConnectionCallPort => ({ describeRead: async () => ({}), callRead: async () => ({}) })

describe('ConnectionCallPort registry', () => {
  afterEach(() => { clearConnectionCallPortForTest() })

  it('is owner-tracked: a stale handle or another owner cannot unbind the current port', () => {
    const unbindFirst = registerConnectionCallPort('plugin-integration-core', port())
    const second = port()
    const unbindSecond = registerConnectionCallPort('plugin-integration-core', second)
    unbindFirst()
    expect(unregisterConnectionCallPortOwnedBy('plugin-other')).toBe(false)
    expect(getConnectionCallPort()).toBe(second)
    unbindSecond()
    expect(getConnectionCallPort()).toBeUndefined()
  })

  it('accepts exactly the two read methods', () => {
    expect(() => registerConnectionCallPort('', port())).toThrow(TypeError)
    expect(() => registerConnectionCallPort('p', { callRead: async () => ({}) } as unknown as ConnectionCallPort)).toThrow(TypeError)
    expect(() => registerConnectionCallPort('p', { ...port(), callWrite: async () => ({}) } as ConnectionCallPort)).toThrow(TypeError)
  })
})

describe('what the plugin returns is re-checked', () => {
  const described = {
    ok: true, systemId: 's', requiredKind: 'data-source:sql-readonly', workspaceId: null, contentKey: 'k',
    mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['a'],
  }
  const good = { reason: 'ok', capReached: false, complete: true, durationMs: 3.7, data: { columns: ['a'], rows: [{ a: 1 }] } }

  it('describeRead: drops unknown keys, refuses malformed shapes and unknown reasons', () => {
    expect(sanitizeConnectionCallDescription({ ...described, secret: 'x' })).toEqual({ ...described, share: null })
    expect(sanitizeConnectionCallDescription({ ok: false, reason: 'system_inactive', text: 'x' })).toEqual({ ok: false, reason: 'system_inactive' })
    for (const bad of [
      null, 'x', { ok: false, reason: 'free text' }, { ok: false, reason: 'ok' }, { ...described, mode: 'resolver_lookup' },
      { ...described, columns: ['a.b'] }, { ...described, columns: ['a', 'a'] }, { ...described, columns: ['constructor'] },
      { ...described, contentKey: '' }, { ...described, requiredNamedInputs: ['url'] },
    ]) expect(sanitizeConnectionCallDescription(bad)).toEqual({ ok: false, reason: 'source_error' })
  })

  const share = { grantId: 'grant_1', ownerId: 'u_source' }
  it('keeps a valid share for the membership and grant checks', () => {
    expect(sanitizeConnectionCallDescription({ ...described, share })).toEqual({ ...described, share })
    expect(sanitizeConnectionCallDescription({ ...described, share: null })).toEqual({ ...described, share: null })
  })

  it.each([
    false, [], {}, { grantId: 'g' }, { ownerId: 'u' },
    { ...share, grantId: 1 }, { ...share, grantId: ' g' }, { ...share, ownerId: '' },
    { ...share, ownerId: 'a\nb' }, { ...share, ownerId: 'a'.repeat(256) }, { ...share, extra: true },
  ].map((value) => [value]))('refuses malformed share #%#', (value) => {
    expect(sanitizeConnectionCallDescription({ ...described, share: value })).toEqual({ ok: false, reason: 'source_error' })
  })

  it('callRead: publishes only a complete scalar row set over the declared columns', () => {
    expect(sanitizeConnectionCallResult({ ...good, note: 'x' })).toEqual({
      outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs: 3, data: { columns: ['a'], rows: [{ a: 1 }] },
    })
    const reasonFor = (patch: Record<string, unknown>) => {
      const result = sanitizeConnectionCallResult({ ...good, ...patch })
      expect(result.data).toBeUndefined()
      return result.reason
    }
    expect(reasonFor({ complete: false })).toBe('source_incomplete')
    expect(reasonFor({ capReached: true })).toBe('row_cap_reached')
    expect(reasonFor({ reason: 'made_up' })).toBe('source_error')
    expect(reasonFor({ data: undefined })).toBe('source_error')
    for (const row of [{ a: {} }, { a: Number.NaN }, { a: undefined }, {}, { a: 1, b: 2 }, 'x']) {
      expect(reasonFor({ data: { columns: ['a'], rows: [row] } })).toBe('output_not_scalar')
    }
  })

  it('callRead: a whole number that lost its last digits fails the read and says why', () => {
    const read = (cell: unknown) => sanitizeConnectionCallResult({ ...good, data: { columns: ['a'], rows: [{ a: 1 }, { a: cell }] } })
    expect(read(123456789012345678)).toEqual({
      outcome: 'failed', reason: 'output_not_scalar', errorClass: 'CONNECTION_CALL_NUMBER_TOO_LONG', capReached: false, complete: false, durationMs: 3,
    })
    for (const cell of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, '123456789012345678', 1234567.891, null]) expect(read(cell).outcome).toBe('completed')
  })

  it('a refusal keeps a code-shaped error class and never free text or data', () => {
    const base = { ...good, reason: 'source_error' }
    expect(sanitizeConnectionCallResult({ ...base, errorClass: 'READ_SOURCE_PROBE_TIMEOUT' })).toEqual({
      outcome: 'failed', reason: 'source_error', errorClass: 'READ_SOURCE_PROBE_TIMEOUT', capReached: false, complete: false, durationMs: 3,
    })
    expect(sanitizeConnectionCallResult({ ...base, errorClass: 'connect failed at host' }).errorClass).toBeUndefined()
    expect(sanitizeConnectionCallResult({ reason: 'busy' }).outcome).toBe('skipped')
    expect(sanitizeConnectionCallResult(undefined).reason).toBe('source_error')
  })
})
