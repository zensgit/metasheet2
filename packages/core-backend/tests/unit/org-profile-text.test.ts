/**
 * The text rule of the enterprise profile (src/org-profile/org-profile-text.ts), tested on its own.
 *
 * Synthetic values only. Each rejected class is checked at both ends of every one of its ranges and
 * at the code points just outside them, through the classifier and through the full rule, so that a
 * range that is narrowed, widened or moved to another class turns a named case red.
 */
import { describe, expect, it } from 'vitest'
import {
  ORG_PROFILE_BIDI_CONTROL_RANGES,
  ORG_PROFILE_CONTROL_RANGES,
  ORG_PROFILE_NAME_MAX_LENGTH,
  ORG_PROFILE_NEWLINE_RANGES,
  ORG_PROFILE_SHORT_NAME_MAX_LENGTH,
  ORG_PROFILE_TEXT_MAX_INPUT_UNITS,
  ORG_PROFILE_ZERO_WIDTH_RANGES,
  normalizeOrgProfileName,
  normalizeOrgProfileShortName,
  normalizeOrgProfileText,
  orgProfileForbiddenClassOf,
} from '../../src/org-profile/org-profile-text'

const hex = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`
const inside = (codePoint: number) => `a${String.fromCodePoint(codePoint)}b`

/** The design's four classes, with every range written out here independently of the module. */
const EXPECTED: ReadonlyArray<readonly ['newline' | 'control_character' | 'bidi_control' | 'zero_width', ReadonlyArray<readonly [number, number]>]> = [
  ['newline', [[0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]]],
  ['control_character', [[0x00, 0x09], [0x0e, 0x1f], [0x7f, 0x84], [0x86, 0x9f]]],
  ['bidi_control', [[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]]],
  ['zero_width', [
    [0x00ad, 0x00ad], [0x034f, 0x034f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f],
    [0x200b, 0x200d], [0x2060, 0x2065], [0x206a, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f],
    [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
    [0xe0000, 0xe0fff],
  ]],
]

/**
 * Assigned characters right next to a rejected range; they are allowed (white space among them is
 * allowed inside a name). Unassigned code points and noncharacters next to a range are left out on
 * purpose: this list pins what must stay accepted, not what happens to be accepted today.
 */
const ALLOWED_NEIGHBOURS: readonly number[] = [
  0x20, 0x7e, 0xa0, 0xac, 0xae, 0x034e, 0x0350, 0x061b, 0x061d, 0x115e, 0x1161, 0x17b3, 0x17b6,
  0x180a, 0x1810, 0x200a, 0x2010, 0x2027, 0x202f, 0x205f, 0x2070, 0x3163, 0x3165, 0xfdff, 0xfe10,
  0xfefc, 0xff9f, 0xffa1, 0x1bc9f, 0x1d172, 0x1d17b,
]

describe('org profile text: rejected code points', () => {
  it('the exported ranges are exactly the design classes (newline ranges are reported before control)', () => {
    expect(ORG_PROFILE_NEWLINE_RANGES).toEqual([[0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]])
    expect(ORG_PROFILE_CONTROL_RANGES).toEqual([[0x00, 0x1f], [0x7f, 0x9f]])
    expect(ORG_PROFILE_BIDI_CONTROL_RANGES).toEqual([[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]])
    expect(ORG_PROFILE_ZERO_WIDTH_RANGES).toEqual(EXPECTED[3][1])
  })

  for (const [problem, ranges] of EXPECTED) {
    it(`${problem}: both ends of every range are rejected, by the classifier and by the full rule`, () => {
      const wrong: string[] = []
      for (const [first, last] of ranges) {
        for (const codePoint of new Set([first, last, Math.floor((first + last) / 2)])) {
          if (orgProfileForbiddenClassOf(codePoint) !== problem) wrong.push(`${hex(codePoint)} classifier`)
          const name = normalizeOrgProfileName(inside(codePoint))
          if (name.ok !== false || name.problem !== problem) wrong.push(`${hex(codePoint)} name`)
          const short = normalizeOrgProfileShortName(inside(codePoint))
          if (short.ok !== false || short.problem !== problem) wrong.push(`${hex(codePoint)} shortName`)
        }
      }
      expect(wrong).toEqual([])
    })
  }

  it('the code points just outside the rejected ranges are allowed inside a name', () => {
    const refused = ALLOWED_NEIGHBOURS.filter((codePoint) => {
      if (orgProfileForbiddenClassOf(codePoint) !== null) return true
      return !normalizeOrgProfileName(inside(codePoint)).ok
    })
    expect(refused.map(hex)).toEqual([])
  })

  it('a line break that is also a control character is reported as a line break', () => {
    for (const text of ['a\nb', 'a\rb', 'a\u000bb', 'a\u000cb', 'a\u0085b']) {
      expect(normalizeOrgProfileName(text)).toEqual({ ok: false, problem: 'newline' })
    }
    expect(normalizeOrgProfileName('a\tb')).toEqual({ ok: false, problem: 'control_character' })
  })

  it('the first rejected code point decides the problem', () => {
    expect(normalizeOrgProfileName('a​b‮c\nd')).toEqual({ ok: false, problem: 'zero_width' })
    expect(normalizeOrgProfileName('a‮c​d')).toEqual({ ok: false, problem: 'bidi_control' })
  })

  it('a rejected code point is refused, never stripped: the accepted value is not a cleaned-up copy', () => {
    expect(normalizeOrgProfileName('Org‍Alpha').ok).toBe(false)
    expect(normalizeOrgProfileName('Org‮ahplA').ok).toBe(false)
    expect(normalizeOrgProfileName('Org\u0000Alpha').ok).toBe(false)
  })
})

describe('org profile text: trimming, normalization and length', () => {
  it('surrounding white space is trimmed; white space inside is kept', () => {
    expect(normalizeOrgProfileName('  Org Alpha  ')).toEqual({ ok: true, value: 'Org Alpha' })
    expect(normalizeOrgProfileName('　Org Alpha　')).toEqual({ ok: true, value: 'Org Alpha' })
    // A trailing line break is surrounding white space: trimmed first, so it never reaches the check.
    expect(normalizeOrgProfileName('Org Alpha\n')).toEqual({ ok: true, value: 'Org Alpha' })
  })

  it('the stored value is NFC, and the length is counted after normalization', () => {
    const decomposed = 'é'
    const accepted = normalizeOrgProfileName(decomposed.repeat(ORG_PROFILE_NAME_MAX_LENGTH))
    expect(accepted).toEqual({ ok: true, value: 'é'.repeat(ORG_PROFILE_NAME_MAX_LENGTH) })
    expect(normalizeOrgProfileName(decomposed.repeat(ORG_PROFILE_NAME_MAX_LENGTH + 1))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileShortName('Å')).toEqual({ ok: true, value: 'Å' })
  })

  it('name: 1 to 60 characters; a character is one code point, astral ones included', () => {
    const astral = '\u{20000}'
    expect(normalizeOrgProfileName('a')).toEqual({ ok: true, value: 'a' })
    expect(normalizeOrgProfileName('a'.repeat(60))).toEqual({ ok: true, value: 'a'.repeat(60) })
    expect(normalizeOrgProfileName('a'.repeat(61))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileName(astral.repeat(60))).toEqual({ ok: true, value: astral.repeat(60) })
    expect(astral.repeat(60).length).toBe(120)
    expect(normalizeOrgProfileName(astral.repeat(61))).toEqual({ ok: false, problem: 'too_long' })
  })

  it('short name: null, or 1 to 12 characters', () => {
    const astral = '\u{1F600}'
    expect(normalizeOrgProfileShortName(null)).toEqual({ ok: true, value: null })
    expect(normalizeOrgProfileShortName('b')).toEqual({ ok: true, value: 'b' })
    expect(normalizeOrgProfileShortName('b'.repeat(ORG_PROFILE_SHORT_NAME_MAX_LENGTH))).toEqual({ ok: true, value: 'b'.repeat(12) })
    expect(normalizeOrgProfileShortName('b'.repeat(13))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileShortName(astral.repeat(12))).toEqual({ ok: true, value: astral.repeat(12) })
    expect(normalizeOrgProfileShortName(astral.repeat(13))).toEqual({ ok: false, problem: 'too_long' })
  })

  it('empty, white-space-only and non-string inputs are refused; null is a short name only', () => {
    for (const raw of ['', '   ', '　', '\n\t ']) {
      expect(normalizeOrgProfileName(raw)).toEqual({ ok: false, problem: 'empty' })
      expect(normalizeOrgProfileShortName(raw)).toEqual({ ok: false, problem: 'empty' })
    }
    for (const raw of [undefined, 1, true, {}, ['a'], Symbol.iterator]) {
      expect(normalizeOrgProfileName(raw)).toEqual({ ok: false, problem: 'not_string' })
      expect(normalizeOrgProfileShortName(raw)).toEqual({ ok: false, problem: 'not_string' })
    }
    expect(normalizeOrgProfileName(null)).toEqual({ ok: false, problem: 'not_string' })
  })

  it('an unpaired surrogate is refused before anything else is judged', () => {
    for (const raw of ['\ud800', 'a\udc00', 'a\ud83db', '\udfff\ud800']) {
      expect(normalizeOrgProfileName(raw)).toEqual({ ok: false, problem: 'invalid_unicode' })
    }
    expect(normalizeOrgProfileName('😀')).toEqual({ ok: true, value: '\u{1F600}' })
  })

  it('an input longer than the input cap is too long without being inspected, white space included', () => {
    const cap = ORG_PROFILE_TEXT_MAX_INPUT_UNITS
    expect(normalizeOrgProfileText(`${' '.repeat(cap - 1)}a`, 60)).toEqual({ ok: true, value: 'a' })
    expect(normalizeOrgProfileText(`${' '.repeat(cap)}a`, 60)).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileText('\ud800'.repeat(cap + 1), 60)).toEqual({ ok: false, problem: 'too_long' })
  })

  it('applying the rule to an accepted value gives the same value back', () => {
    for (const raw of ['  Org Alpha ', 'école', '\u{20000}x', 'A B']) {
      const first = normalizeOrgProfileName(raw)
      expect(first.ok).toBe(true)
      if (!first.ok) continue
      expect(normalizeOrgProfileName(first.value)).toEqual(first)
    }
  })
})
