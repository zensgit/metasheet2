/**
 * MO-A2b strict mode and the latch read (src/org/multi-org-mode.ts).
 * - strict only when MULTI_ORG_ENABLED is exactly 'true' AND the build seal is true; the seal is false until MO-S3;
 * - the latch read is fail-closed: a registry without its latch row (or its switch table) counts as latched; a read
 *   that cannot reach the database is `unreachable`, which does not fence by itself;
 * - a process is fenced only when it is not strict and the latch is latched or unknown.
 */
import { describe, expect, it } from 'vitest'
import { MULTI_ORG_ISOLATION_BUILD_COMPLETE, isFencedByLatch, isMultiOrgStrict, readMultiOrgLatch, type MultiOrgLatch } from '../../src/org/multi-org-mode'

describe('MO-A2b strict mode', () => {
  it('is sealed off until MO-S3', () => {
    expect(MULTI_ORG_ISOLATION_BUILD_COMPLETE).toBe(false)
    expect(isMultiOrgStrict({ MULTI_ORG_ENABLED: 'true' })).toBe(false)
  })

  it('needs the switch exactly "true" and the seal', () => {
    for (const value of ['true', 'TRUE', 'True', '1', 'yes', ' true', 'true ', '', undefined]) {
      expect(isMultiOrgStrict({ MULTI_ORG_ENABLED: value }, { buildCompleteOverride: true }), String(value)).toBe(value === 'true')
      expect(isMultiOrgStrict({ MULTI_ORG_ENABLED: value }, { buildCompleteOverride: false }), String(value)).toBe(false)
    }
  })
})

describe('MO-A2b latch read', () => {
  const answering = (registry: boolean, rules: boolean, mode?: string | null) => async (sql: string) => {
    if (/to_regclass/.test(sql)) return { rows: [{ registry, rules }] }
    if (/FROM org_isolation_rules/.test(sql)) return { rows: mode === null ? [] : [{ mode }] }
    throw new Error(`unexpected ${sql}`)
  }
  it('reads the states', async () => {
    expect(await readMultiOrgLatch(answering(false, true))).toBe('not_installed')
    expect(await readMultiOrgLatch(answering(true, true, 'absent'))).toBe('absent')
    expect(await readMultiOrgLatch(answering(true, true, 'latched'))).toBe('latched')
    expect(await readMultiOrgLatch(answering(true, true, null))).toBe('unknown')
    expect(await readMultiOrgLatch(answering(true, true, 'something'))).toBe('unknown')
    expect(await readMultiOrgLatch(answering(true, false))).toBe('unknown')
    expect(await readMultiOrgLatch(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })).toBe('unreachable')
  })

  it('fences a process that is not strict when the latch is latched or unknown, never a strict one', () => {
    const states: MultiOrgLatch[] = ['not_installed', 'absent', 'latched', 'unknown', 'unreachable']
    expect(states.filter(latch => isFencedByLatch(latch, false))).toEqual(['latched', 'unknown'])
    expect(states.filter(latch => isFencedByLatch(latch, true))).toEqual([])
  })
})
