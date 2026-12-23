/**
 * The text rule of the enterprise profile (src/org-profile/org-profile-text.ts), tested on its own.
 *
 * Synthetic values only. Each rejected class is checked at both ends of every one of its ranges and
 * at the code points just outside them, through the classifier and through the full rule, so that a
 * range that is narrowed, widened or moved to another class turns a named case red. Every character
 * that does not show, and every combining mark, is written as an escape.
 */
import { describe, expect, it } from 'vitest'
import {
  ORG_PROFILE_BIDI_CONTROL_RANGES,
  ORG_PROFILE_BLANK_RANGES,
  ORG_PROFILE_CONTROL_RANGES,
  ORG_PROFILE_MAX_STACKED_MARKS,
  ORG_PROFILE_NAME_MAX_LENGTH,
  ORG_PROFILE_NEWLINE_RANGES,
  ORG_PROFILE_SHORT_NAME_MAX_LENGTH,
  ORG_PROFILE_TEXT_MAX_INPUT_UNITS,
  ORG_PROFILE_ZERO_WIDTH_RANGES,
  normalizeOrgProfileName,
  normalizeOrgProfileShortName,
  normalizeOrgProfileText,
  orgProfileForbiddenClassOf,
  type OrgProfileTextProblem,
} from '../../src/org-profile/org-profile-text'

const hex = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`
const inside = (codePoint: number) => `a${String.fromCodePoint(codePoint)}b`

type ForbiddenClass = 'newline' | 'control_character' | 'bidi_control' | 'zero_width' | 'blank_character'

/** The design's five classes, with every range written out here independently of the module. */
const EXPECTED: ReadonlyArray<readonly [ForbiddenClass, ReadonlyArray<readonly [number, number]>]> = [
  ['newline', [[0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]]],
  ['control_character', [[0x00, 0x09], [0x0e, 0x1f], [0x7f, 0x84], [0x86, 0x9f]]],
  ['bidi_control', [[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]]],
  ['zero_width', [
    [0x00ad, 0x00ad], [0x034f, 0x034f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f],
    [0x200b, 0x200d], [0x2060, 0x2065], [0x206a, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f],
    [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
    [0xe0000, 0xe0fff],
  ]],
  ['blank_character', [[0x2800, 0x2800], [0x1d159, 0x1d159]]],
]

/**
 * Assigned characters right next to a rejected range; they are allowed (white space among them is
 * allowed inside a name). Unassigned code points and noncharacters next to a range are left out on
 * purpose: this list pins what must stay accepted, not what happens to be accepted today.
 */
const ALLOWED_NEIGHBOURS: readonly number[] = [
  0x20, 0x7e, 0xa0, 0xac, 0xae, 0x034e, 0x0350, 0x061b, 0x061d, 0x115e, 0x1161, 0x17b3, 0x17b6,
  0x180a, 0x1810, 0x200a, 0x2010, 0x2027, 0x202f, 0x205f, 0x2070, 0x27ff, 0x2801, 0x3163, 0x3165,
  0xfdff, 0xfe10, 0xfefc, 0xff9f, 0xffa1, 0x1bc9f, 0x1d158, 0x1d15a, 0x1d172, 0x1d17b,
]

function problemOf(raw: unknown): OrgProfileTextProblem | 'ok' {
  const result = normalizeOrgProfileName(raw)
  return result.ok === false ? result.problem : 'ok'
}

describe('org profile text: rejected code points', () => {
  it('the exported ranges are exactly the design classes (newline ranges are reported before control)', () => {
    expect(ORG_PROFILE_NEWLINE_RANGES).toEqual([[0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]])
    expect(ORG_PROFILE_CONTROL_RANGES).toEqual([[0x00, 0x1f], [0x7f, 0x9f]])
    expect(ORG_PROFILE_BIDI_CONTROL_RANGES).toEqual([[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]])
    expect(ORG_PROFILE_ZERO_WIDTH_RANGES).toEqual(EXPECTED[3][1])
    expect(ORG_PROFILE_BLANK_RANGES).toEqual(EXPECTED[4][1])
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
    expect(normalizeOrgProfileName('a\u200bb\u202ec\nd')).toEqual({ ok: false, problem: 'zero_width' })
    expect(normalizeOrgProfileName('a\u202ec\u200bd')).toEqual({ ok: false, problem: 'bidi_control' })
    expect(normalizeOrgProfileName('a\u2800c\u200bd')).toEqual({ ok: false, problem: 'blank_character' })
  })

  it('a rejected code point is refused, never stripped: the accepted value is not a cleaned-up copy', () => {
    expect(normalizeOrgProfileName('Org\u200dAlpha').ok).toBe(false)
    expect(normalizeOrgProfileName('Org\u202eahplA').ok).toBe(false)
    expect(normalizeOrgProfileName('Org\u0000Alpha').ok).toBe(false)
    expect(normalizeOrgProfileName('Org\u2800Alpha').ok).toBe(false)
  })
})

describe('org profile text: names that would show as blank', () => {
  /** Visually blank code points: each is refused alone, repeated, padded with spaces and inside a name. */
  const BLANK: ReadonlyArray<readonly [number, ForbiddenClass]> = [
    [0x2800, 'blank_character'], // BRAILLE PATTERN BLANK: not trimmed, not default-ignorable
    [0x1d159, 'blank_character'], // MUSICAL SYMBOL NULL NOTEHEAD
    [0x3164, 'zero_width'], // HANGUL FILLER (a letter, Lo)
    [0x115f, 'zero_width'], // HANGUL CHOSEONG FILLER (Lo)
    [0x1160, 'zero_width'], // HANGUL JUNGSEONG FILLER (Lo)
    [0xffa0, 'zero_width'], // HALFWIDTH HANGUL FILLER (Lo)
    [0x180e, 'zero_width'], // MONGOLIAN VOWEL SEPARATOR
  ]

  it('each visually blank code point is refused alone, repeated, padded with spaces and inside a name, in both fields', () => {
    const wrong: string[] = []
    for (const [codePoint, problem] of BLANK) {
      const character = String.fromCodePoint(codePoint)
      for (const text of [character, character.repeat(5), ` ${character} `, `Org${character}Alpha`]) {
        const name = normalizeOrgProfileName(text)
        if (name.ok !== false || name.problem !== problem) wrong.push(`${hex(codePoint)} name ${JSON.stringify(name)}`)
        const short = normalizeOrgProfileShortName(text)
        if (short.ok !== false || short.problem !== problem) wrong.push(`${hex(codePoint)} shortName ${JSON.stringify(short)}`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('a name needs at least one letter or number: punctuation, symbols, emoji and spaces alone are refused', () => {
    for (const text of ['.', '...', '---', '()', '\u2605\u2605', '\u{1F600}', '\u{1F600}\u{1F3FB}', '- -', '\u00b7\u3000\u00b7', '\u00a9']) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: false, problem: 'no_letter_or_number' })
      expect(normalizeOrgProfileShortName(text), JSON.stringify(text)).toEqual({ ok: false, problem: 'no_letter_or_number' })
    }
  })

  it('one letter or one number of any script is enough', () => {
    for (const text of ['A', '7', '\u682a', '\u30a2', '\uac00', '\u0416', '\u03a9', '\u05d0', '\u0627', '\u2160', '\u2460', 'A\u{1F600}', '\u{1F600} 1']) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: true, value: text })
    }
  })
})

describe('org profile text: stacked combining marks', () => {
  const STRIKE = '\u0336' // COMBINING LONG STROKE OVERLAY, a nonspacing mark (Mn)

  it(`no more than ${ORG_PROFILE_MAX_STACKED_MARKS} nonspacing or enclosing marks in a row`, () => {
    expect(ORG_PROFILE_MAX_STACKED_MARKS).toBe(2)
    expect(normalizeOrgProfileName(`A${STRIKE.repeat(2)}`)).toEqual({ ok: true, value: `A${STRIKE.repeat(2)}` })
    expect(normalizeOrgProfileName(`A${STRIKE.repeat(3)}`)).toEqual({ ok: false, problem: 'combining_marks' })
    expect(normalizeOrgProfileName(`A${STRIKE.repeat(59)}`)).toEqual({ ok: false, problem: 'combining_marks' })
    expect(normalizeOrgProfileShortName(`A${STRIKE.repeat(3)}`)).toEqual({ ok: false, problem: 'combining_marks' })
    // Different marks count together; enclosing marks (Me) count too.
    expect(normalizeOrgProfileName('q\u0303\u0301\u0308')).toEqual({ ok: false, problem: 'combining_marks' })
    expect(normalizeOrgProfileName('A\u20dd\u20dd\u20dd')).toEqual({ ok: false, problem: 'combining_marks' })
    // Two runs of two are two runs, not one of four.
    expect(normalizeOrgProfileName(`A${STRIKE.repeat(2)}B${STRIKE.repeat(2)}`).ok).toBe(true)
  })

  it('a text may not begin with a combining mark, which would attach to whatever is shown before it', () => {
    for (const text of ['\u0301Org', ' \u0301Org', '\u20ddA', '\u0903A']) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: false, problem: 'combining_marks' })
    }
  })

  it('decomposed accents are composed before they are counted (NFC), so Latin with accents is accepted', () => {
    expect(normalizeOrgProfileName('E\u0301cole Mu\u0308ller A\u030a')).toEqual({ ok: true, value: '\u00c9cole M\u00fcller \u00c5' })
    // Vietnamese: two marks on one letter compose into one precomposed letter.
    expect(normalizeOrgProfileName('Vie\u0302\u0323t Nam')).toEqual({ ok: true, value: 'Vi\u1ec7t Nam' })
  })

  it('scripts with vowel signs are accepted: Thai, Arabic, Devanagari with a nukta, Myanmar', () => {
    for (const text of [
      '\u0e17\u0e35\u0e48\u0e1b\u0e39\u0e48', // Thai: vowel and tone mark on one consonant (two Mn)
      '\u0645\u064f\u062d\u064e\u0645\u0651\u064e\u062f', // Arabic: shadda and fatha (two Mn)
      '\u091c\u093c\u093f\u0902\u0926\u0917\u0940', // Devanagari: nukta, vowel sign (Mc), anusvara
      '\u1000\u103c\u103d\u1031', // Myanmar: medials and a vowel sign, spacing and nonspacing
    ]) {
      const result = normalizeOrgProfileName(text)
      expect(result, JSON.stringify(text)).toEqual({ ok: true, value: text.normalize('NFC') })
    }
  })

  it('a recorded limit: three nonspacing marks in a row are refused even where a script writes them', () => {
    // Pointed Hebrew (dagesh, shin dot and a vowel point on one letter) and a Tibetan stack.
    expect(normalizeOrgProfileName('\u05e9\u05bc\u05c1\u05b8\u05dc\u05d5\u05b9\u05dd')).toEqual({ ok: false, problem: 'combining_marks' })
    expect(normalizeOrgProfileName('\u0f66\u0f92\u0fb2\u0f74\u0f56')).toEqual({ ok: false, problem: 'combining_marks' })
  })
})

describe('org profile text: Latin, Greek and Cyrillic letters are not mixed', () => {
  it('a Cyrillic or Greek lookalike in a Latin name is refused, and so is Greek with Cyrillic', () => {
    for (const text of [
      '\u0410pple', // CYRILLIC CAPITAL LETTER A
      'Appl\u0435', // CYRILLIC SMALL LETTER IE
      '\u0391lpha Ltd', // GREEK CAPITAL LETTER ALPHA
      'Org \u03bf', // GREEK SMALL LETTER OMICRON
      '\u0391\u0410', // Greek with Cyrillic
      'ABC\u79d1\u6280 \u0410', // Han does not make Latin and Cyrillic compatible
      '100\u2126 Electronics', // OHM SIGN: NFC makes it GREEK CAPITAL LETTER OMEGA
    ]) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: false, problem: 'mixed_script' })
      expect(normalizeOrgProfileShortName(text.slice(0, 12)).ok, JSON.stringify(text)).toBe(false)
    }
  })

  it('one of the three with any other script is accepted: Han, Kana and Hangul with Latin, Han with Cyrillic', () => {
    for (const text of [
      'ABC\u79d1\u6280\u6709\u9650\u516c\u53f8', // ABC + a Chinese company name
      '\u682a\u5f0f\u4f1a\u793eABC', // Japanese company form + Latin
      'ABC\u30b5\u30f3\u30d7\u30eb', // Latin + Katakana
      'ABC\u304b\u3093', // Latin + Hiragana
      'ABC\ud55c\uad6d', // Latin + Hangul
      '\u041e\u041e\u041e \u0420\u043e\u043c\u0430\u0448\u043a\u0430', // all Cyrillic
      '\u0395\u03bb\u03bb\u03ac\u03c2', // all Greek
      '\u4e2d\u4fc4 \u0420\u043e\u043c\u0430\u0448\u043a\u0430', // Han + Cyrillic
      'D\u02bcAccord', // MODIFIER LETTER APOSTROPHE: Latin and Cyrillic, goes with either
      '360\u79d1\u6280', // digits + Han
      '\uff21\uff22\uff23\u79d1\u6280', // fullwidth Latin + Han
    ]) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: true, value: text })
    }
  })
})

describe('org profile text: legitimate names and the display-side residual', () => {
  it('Chinese, Japanese, Korean and Latin company names are accepted as written', () => {
    for (const text of [
      '\u4e2d\u56fd\u793a\u4f8b\u6280\u672f\u6709\u9650\u516c\u53f8',
      '\u793a\u4f8b\uff08\u4e0a\u6d77\uff09\u79d1\u6280\u6709\u9650\u516c\u53f8',
      '\u682a\u5f0f\u4f1a\u793e\u30b5\u30f3\u30d7\u30eb',
      '\u30b5\u30f3\u30d7\u30eb\u5546\u4e8b\u682a\u5f0f\u4f1a\u793e',
      '\ud55c\uad6d\uc0d8\ud50c \uc8fc\uc2dd\ud68c\uc0ac',
      'Soci\u00e9t\u00e9 Exemple',
      'Org Alpha Ltd.',
      'A&B Co., Ltd.',
    ]) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: true, value: text })
    }
  })

  it('right-to-left letters are accepted: no direction control is needed for them to reorder, so the client must isolate the name', () => {
    for (const text of ['\u05e9\u05dc\u05d5\u05dd', '\u0645\u0631\u062d\u0628\u0627', 'ABC \u05e9\u05dc\u05d5\u05dd 1']) {
      expect(normalizeOrgProfileName(text), JSON.stringify(text)).toEqual({ ok: true, value: text })
    }
  })
})

describe('org profile text: trimming, normalization and length', () => {
  it('surrounding white space is trimmed; white space inside is kept', () => {
    expect(normalizeOrgProfileName('  Org Alpha  ')).toEqual({ ok: true, value: 'Org Alpha' })
    expect(normalizeOrgProfileName('\u3000Org\u00a0Alpha\u3000')).toEqual({ ok: true, value: 'Org\u00a0Alpha' })
    // A trailing line break is surrounding white space: trimmed first, so it never reaches the check.
    expect(normalizeOrgProfileName('Org Alpha\n')).toEqual({ ok: true, value: 'Org Alpha' })
  })

  it('the stored value is NFC, and the length is counted after normalization', () => {
    const decomposed = 'e\u0301'
    const accepted = normalizeOrgProfileName(decomposed.repeat(ORG_PROFILE_NAME_MAX_LENGTH))
    expect(accepted).toEqual({ ok: true, value: '\u00e9'.repeat(ORG_PROFILE_NAME_MAX_LENGTH) })
    expect(normalizeOrgProfileName(decomposed.repeat(ORG_PROFILE_NAME_MAX_LENGTH + 1))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileShortName('A\u030a')).toEqual({ ok: true, value: '\u00c5' })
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
    const astral = '\u{20000}'
    const emoji = '\u{1F600}'
    expect(normalizeOrgProfileShortName(null)).toEqual({ ok: true, value: null })
    expect(normalizeOrgProfileShortName('b')).toEqual({ ok: true, value: 'b' })
    expect(normalizeOrgProfileShortName('b'.repeat(ORG_PROFILE_SHORT_NAME_MAX_LENGTH))).toEqual({ ok: true, value: 'b'.repeat(12) })
    expect(normalizeOrgProfileShortName('b'.repeat(13))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileShortName(astral.repeat(12))).toEqual({ ok: true, value: astral.repeat(12) })
    expect(normalizeOrgProfileShortName(astral.repeat(13))).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileShortName(`b${emoji.repeat(11)}`)).toEqual({ ok: true, value: `b${emoji.repeat(11)}` })
    expect(normalizeOrgProfileShortName(`b${emoji.repeat(12)}`)).toEqual({ ok: false, problem: 'too_long' })
  })

  it('empty, white-space-only and non-string inputs are refused; null is a short name only', () => {
    for (const raw of ['', '   ', '\u3000', '\n\t ']) {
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
    expect(normalizeOrgProfileName('a\u{1f600}')).toEqual({ ok: true, value: 'a\u{1F600}' })
  })

  it('an input longer than the input cap is too long without being inspected, white space included', () => {
    const cap = ORG_PROFILE_TEXT_MAX_INPUT_UNITS
    expect(normalizeOrgProfileText(`${' '.repeat(cap - 1)}a`, 60)).toEqual({ ok: true, value: 'a' })
    expect(normalizeOrgProfileText(`${' '.repeat(cap)}a`, 60)).toEqual({ ok: false, problem: 'too_long' })
    expect(normalizeOrgProfileText('\ud800'.repeat(cap + 1), 60)).toEqual({ ok: false, problem: 'too_long' })
  })

  it('the steps are judged in their order: characters, then length, then marks, then letters, then scripts', () => {
    expect(problemOf(`${'\u2800'}${'a'.repeat(70)}`)).toBe('blank_character')
    expect(problemOf(`\u0301${'a'.repeat(70)}`)).toBe('too_long')
    expect(problemOf('\u0301\u0410a')).toBe('combining_marks')
    expect(problemOf('\u0301')).toBe('combining_marks')
    expect(problemOf('.\u0410a')).toBe('mixed_script')
    expect(problemOf('.\u0410')).toBe('ok')
    expect(problemOf('...')).toBe('no_letter_or_number')
  })

  it('applying the rule to an accepted value gives the same value back', () => {
    for (const raw of ['  Org Alpha ', 'e\u0301cole', '\u{20000}x', 'A\u00a0B', 'ABC\u79d1\u6280', 'Vie\u0302\u0323t', `A${'\u0336'.repeat(2)}`]) {
      const first = normalizeOrgProfileName(raw)
      expect(first.ok, JSON.stringify(raw)).toBe(true)
      if (!first.ok) continue
      expect(normalizeOrgProfileName(first.value)).toEqual(first)
    }
  })
})
