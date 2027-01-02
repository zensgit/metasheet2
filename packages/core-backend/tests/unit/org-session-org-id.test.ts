import { describe, expect, it } from 'vitest'
import { activationOrgId, isSessionOrgId, namedOrgId, storedOrgId } from '../../src/org/org-membership-at-home'

/**
 * MO-A3a: which organization ids a session may carry. In multi-organization mode an id with white space around it, in
 * JavaScript's reading, is given none, so no later `trim` can name another organization. Compatibility mode is unchanged.
 */
const MULTI = { MULTI_ORG_ENABLED: 'true' }
const COMPAT = {}
const PADDED = [' corp', 'corp ', '\tcorp', 'corp\n', '\u00a0corp', 'corp\u3000', '\ufeffcorp', '\u2003corp']

describe('the organization id of a session', () => {
  it.each(PADDED)('is refused in multi-organization mode when padded: %j', (id) => {
    expect(isSessionOrgId(id, MULTI)).toBe(false)
  })

  it.each(PADDED)('is issued as before in compatibility mode: %j', (id) => {
    expect(isSessionOrgId(id, COMPAT)).toBe(true)
  })

  it('is any plain id in both modes, inner spaces included, and never a blank one', () => {
    for (const env of [MULTI, COMPAT]) {
      for (const id of ['default', 'corp', 'north corp', 'org\u00a0two']) expect(isSessionOrgId(id, env)).toBe(true)
      for (const id of ['', '   ', '\u00a0', undefined, null, 1]) expect(isSessionOrgId(id, env)).toBe(false)
    }
  })

  it.each(PADDED)('is read as written in multi-organization mode, so it never turns into the id without the padding: %j', (id) => {
    expect(namedOrgId(id, MULTI)).toBe(id)
    for (const blank of ['', ' \n', '\u00a0', null, 1]) expect(namedOrgId(blank, MULTI)).toBeUndefined()
  })

  // Sign-in reads the id of a request before it checks the password: a long run of spaces must not cost more than reading
  // it once.
  it('reads an id with a long run of spaces inside quickly and unchanged', () => {
    const inner = `a${' '.repeat(100_000)}b`
    const started = performance.now()
    expect(namedOrgId(inner, MULTI)).toBe(inner)
    expect(namedOrgId(`  ${inner}\n`, MULTI)).toBe(`  ${inner}\n`)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it.each(PADDED)('activation reads a named one as written in multi-organization mode, with `trim` otherwise, and never trims a stored one: %j', (id) => {
    expect([activationOrgId(id, MULTI), activationOrgId(id, COMPAT), storedOrgId(id)]).toEqual([id, id.trim(), id])
    for (const blank of [' ', '\u00a0', null]) expect(storedOrgId(blank)).toBe('')
    for (const env of [MULTI, COMPAT]) expect([activationOrgId('  ', env), activationOrgId(null, env)]).toEqual(['', ''])
  })

  it.each(PADDED)('in compatibility mode reads exactly what `trim` reads: %j', (id) => {
    expect(namedOrgId(id, COMPAT)).toBe(id.trim())
    expect(namedOrgId('\u00a0', COMPAT)).toBeUndefined()
  })
})
