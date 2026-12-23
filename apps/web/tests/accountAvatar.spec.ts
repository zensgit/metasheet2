import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_AVATAR_TONE_COUNT,
  resolveAccountAvatarTone,
  resolveAccountInitial,
} from '../src/utils/accountAvatar'

/**
 * The avatar next to the account name in the top bar (2026-12-05): one character of the identity
 * on one of five soft tones. Both are derived from text the bar already shows; nothing is fetched.
 * Synthetic identities only.
 */
describe('resolveAccountInitial', () => {
  it.each([
    ['示例管理员', '示'],
    ['admin.user@example.test', 'A'],
    ['  sample person  ', 'S'],
    ['Ölund Example', 'Ö'],
  ])('takes the first character of %j, upper-cased', (identity, expected) => {
    expect(resolveAccountInitial(identity)).toBe(expected)
  })

  it('takes a character outside the basic plane whole, not half of it', () => {
    const initial = resolveAccountInitial('𠮷野 示例')
    expect(initial).toBe('𠮷')
    expect(Array.from(initial)).toHaveLength(1)
  })

  it('keeps one character when upper-casing would produce two', () => {
    expect(resolveAccountInitial('ßample')).toBe('S')
  })

  it('upper-cases without the browser locale (no dotted capital I)', () => {
    expect(resolveAccountInitial('iris example')).toBe('I')
  })

  it.each([[''], ['   '], [null], [undefined], [42], [{}]])('is empty for %j, so the avatar shows its neutral glyph', (identity) => {
    expect(resolveAccountInitial(identity)).toBe('')
  })
})

describe('resolveAccountAvatarTone', () => {
  it('is one of the tones the stylesheet defines', () => {
    expect(ACCOUNT_AVATAR_TONE_COUNT).toBe(5)
    for (let index = 0; index < 200; index += 1) {
      const tone = resolveAccountAvatarTone(`person${index}@example.test`)
      expect(Number.isInteger(tone)).toBe(true)
      expect(tone).toBeGreaterThanOrEqual(0)
      expect(tone).toBeLessThan(ACCOUNT_AVATAR_TONE_COUNT)
    }
  })

  // Pinned values: the same identity keeps its colour across releases. Changing the hash changes
  // everyone's colour, which should be a decision, not a side effect.
  it.each([
    ['admin.user@example.test', 1],
    ['user@example.test', 4],
    ['示例用户', 2],
    ['ops.lead@example.test', 2],
  ])('gives %j the same tone every time (%i)', (identity, expected) => {
    expect(resolveAccountAvatarTone(identity)).toBe(expected)
    expect(resolveAccountAvatarTone(identity)).toBe(expected)
  })

  it('ignores case and surrounding spaces, as an e-mail address does', () => {
    expect(resolveAccountAvatarTone('  ADMIN.User@Example.TEST ')).toBe(resolveAccountAvatarTone('admin.user@example.test'))
  })

  it('spreads identities over every tone', () => {
    const tones = new Set(Array.from({ length: 40 }, (_, index) => resolveAccountAvatarTone(`user${index}@example.test`)))
    expect(Array.from(tones).sort()).toEqual([0, 1, 2, 3, 4])
  })

  it.each([[''], [null], [undefined], [7]])('falls back to the first tone for %j', (identity) => {
    expect(resolveAccountAvatarTone(identity)).toBe(0)
  })
})
