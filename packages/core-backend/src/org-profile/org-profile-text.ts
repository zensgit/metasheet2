/**
 * The text rule of the enterprise profile fields: the full name and the short name.
 *
 * One rule, applied in this order. The first step that fails decides the answer.
 *   1. The input is a string.
 *   2. It is at most ORG_PROFILE_TEXT_MAX_INPUT_UNITS UTF-16 code units long, surrounding white space
 *      included. A longer input is `too_long` without being inspected.
 *   3. It holds no unpaired surrogate. Such a string cannot be stored as written.
 *   4. It is trimmed (`String.prototype.trim`), then put into Unicode normalization form C.
 *   5. It holds none of the code points listed below. They are read in order and the first one found
 *      names the problem: a line break, another control character, a direction control, an invisible
 *      (default-ignorable) character, or another character that shows as nothing.
 *   6. It is not empty, and it is at most `maxLength` characters long. A character is one code point.
 *   7. It does not begin with a combining mark, and no more than ORG_PROFILE_MAX_STACKED_MARKS
 *      nonspacing or enclosing marks follow each other (`combining_marks`).
 *   8. It holds at least one letter or number (`no_letter_or_number`).
 *   9. Its letters do not mix two of the Latin, Greek and Cyrillic scripts (`mixed_script`).
 *
 * The accepted value is the text after step 4, and that is what is stored. Applying the rule to an
 * accepted value gives the same value back.
 *
 * Steps 5 and 6 use code point ranges written out here instead of being asked of the runtime, so that
 * two runtimes with different Unicode data give the same answer. Steps 7 to 9 ask the runtime's Unicode
 * data (general category and Script_Extensions): for a code point assigned in a Unicode version newer
 * than the one a runtime knows, two runtimes can answer differently. A web client that keeps a copy of
 * this rule may answer first; the answer of the server is the one that counts.
 *
 * Step 7 counts nonspacing and enclosing marks (general categories Mn and Me), the marks that pile up on
 * one base character; a spacing mark (Mc) takes its own room on the line and ends a run. With two,
 * Chinese, Japanese and Korean text, Latin text with accents (composed by step 4), Vietnamese, Thai and
 * Arabic with vowel marks are accepted. Text that needs three nonspacing marks in a row is refused; the
 * list of refused names below gives examples.
 *
 * Step 9 is the mixed-script restriction of Unicode Technical Standard #39 narrowed to the three
 * scripts whose letters look most alike. A letter counts for each of the three scripts its
 * Script_Extensions name, so a letter shared by two of them goes with either. Letters of every other
 * script are free to appear with any of them: Han, Hiragana, Katakana and Hangul with Latin
 * ("ABC" followed by a Chinese company name) are accepted.
 *
 * LEGITIMATE NAMES THE RULE REFUSES. Real organization names in these classes are refused, with the
 * reason named first. The examples are written as JavaScript escapes, and each one is refused with
 * that reason; the list gives classes, not every refused name.
 *   - `zero_width` (step 5):
 *     - scripts whose spelling needs ZERO WIDTH NON-JOINER U+200C or ZERO WIDTH JOINER U+200D: Persian
 *       ('\u0628\u0647\u200C\u0646\u0627\u0645'), Sinhala ('\u0DC1\u0DCA\u200D\u0DBB\u0DD3')
 *       and Bengali ('\u09B0\u200D\u09CD\u09AF\u09BE\u09AC');
 *     - kanji written with an ideographic variation selector ('\u845B\u{E0100}');
 *     - a trade mark or registered sign followed by VARIATION SELECTOR-16 U+FE0F
 *       ('Acme\u2122\uFE0F', 'Acme\u00AE\uFE0F').
 *   - `combining_marks` (step 7): more than ORG_PROFILE_MAX_STACKED_MARKS nonspacing marks in a row:
 *     - Burmese ('\u1019\u103C\u102D\u102F\u1037');
 *     - Hindi ('\u092A\u0922\u093C\u0947\u0902': NFC keeps the nukta form decomposed);
 *     - Tibetan stacks ('\u0F56\u0F66\u0F92\u0FB2\u0F74\u0F56\u0F66');
 *     - pointed Hebrew ('\u05E9\u05BC\u05C1\u05B8': dagesh, shin dot and a vowel point on one letter).
 *   - `mixed_script` (step 9): Latin letters beside Greek or Cyrillic ones:
 *     - a Cyrillic legal form before a Latin brand ('\u0410\u041E \u00ABNorth Bank\u00BB');
 *     - a Latin brand joined to a Greek word ('Acme-\u0395\u03BB\u03BB\u03AC\u03C2');
 *     - a Greek omega used as the ohm sign ('10\u03A9 Audio'). OHM SIGN U+2126 becomes U+03A9 under NFC
 *       (step 4), so '10\u2126 Audio' is refused too.
 *   - `too_long` (step 6): a name over ORG_PROFILE_NAME_MAX_LENGTH (60) code points, such as an English
 *     legal name of 61 to 64 characters. The 60-code-point cap is a constant of the design.
 *
 * WHAT THE RULE DOES NOT DO. These are left to the client that shows a name:
 *   - Right-to-left letters. A name in Hebrew or Arabic letters is laid out right to left by the
 *     Unicode bidirectional algorithm without any direction control, and can move neutral characters
 *     beside it. Such names are accepted. A client must show a name in an isolated direction context
 *     (`<bdi>`, or `dir="auto"` on an element that holds the name and nothing else), so that it cannot
 *     reorder the text around it.
 *   - Lookalikes that step 9 does not see: a name written entirely in Cyrillic letters that look Latin,
 *     a digit that looks like a letter, letters of other scripts that look Latin, and the compatibility
 *     forms that NFC keeps (fullwidth and mathematical letters).
 *   - Private-use and unassigned code points inside a name that also has a letter or number. They show
 *     as an empty box, or as whatever a font puts there.
 *
 * This module has no dependency and reads nothing but its arguments.
 */

export const ORG_PROFILE_NAME_MAX_LENGTH = 60
export const ORG_PROFILE_SHORT_NAME_MAX_LENGTH = 12
export const ORG_PROFILE_TEXT_MAX_INPUT_UNITS = 1024
/** At most this many nonspacing or enclosing marks in a row (step 7). */
export const ORG_PROFILE_MAX_STACKED_MARKS = 2

export type OrgProfileTextProblem =
  | 'not_string'
  | 'invalid_unicode'
  | 'newline'
  | 'control_character'
  | 'bidi_control'
  | 'zero_width'
  | 'blank_character'
  | 'empty'
  | 'too_long'
  | 'combining_marks'
  | 'no_letter_or_number'
  | 'mixed_script'

/** Inclusive code point range. */
export type CodePointRange = readonly [first: number, last: number]

/**
 * Line breaks: LF, VT, FF, CR, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR. The first five are control
 * characters too; they are reported as line breaks.
 */
export const ORG_PROFILE_NEWLINE_RANGES: readonly CodePointRange[] = [
  [0x000a, 0x000d],
  [0x0085, 0x0085],
  [0x2028, 0x2029],
]

/** Control characters: Unicode general category Cc (C0 controls, DELETE, C1 controls). */
export const ORG_PROFILE_CONTROL_RANGES: readonly CodePointRange[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
]

/** Direction controls: the Unicode Bidi_Control property (marks, embeddings, overrides, isolates). */
export const ORG_PROFILE_BIDI_CONTROL_RANGES: readonly CodePointRange[] = [
  [0x061c, 0x061c],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
]

/**
 * Invisible characters: the Unicode Default_Ignorable_Code_Point property (Unicode 17.0) without the
 * direction controls above. It holds the zero-width space and joiners, the word joiner, the byte
 * order mark, the soft hyphen, the invisible operators, the filler letters (HANGUL FILLER U+3164,
 * HANGUL CHOSEONG and JUNGSEONG FILLER U+115F and U+1160, HALFWIDTH HANGUL FILLER U+FFA0), the
 * MONGOLIAN VOWEL SEPARATOR U+180E, the variation selectors and the tag characters, and the code points
 * Unicode reserves for further characters of this kind.
 */
export const ORG_PROFILE_ZERO_WIDTH_RANGES: readonly CodePointRange[] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200d],
  [0x2060, 0x2065],
  [0x206a, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfff8],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
]

/**
 * Characters that are neither white space nor default-ignorable but show as nothing: BRAILLE PATTERN
 * BLANK U+2800 and MUSICAL SYMBOL NULL NOTEHEAD U+1D159. White space is not listed: it is trimmed at
 * both ends, and inside a name it shows as the gap it is.
 */
export const ORG_PROFILE_BLANK_RANGES: readonly CodePointRange[] = [
  [0x2800, 0x2800],
  [0x1d159, 0x1d159],
]

type ForbiddenClass = Extract<OrgProfileTextProblem, 'newline' | 'control_character' | 'bidi_control' | 'zero_width' | 'blank_character'>

/** Read in this order: a line break that is also a control character is a line break. */
const FORBIDDEN_CLASSES: ReadonlyArray<readonly [ForbiddenClass, readonly CodePointRange[]]> = [
  ['newline', ORG_PROFILE_NEWLINE_RANGES],
  ['control_character', ORG_PROFILE_CONTROL_RANGES],
  ['bidi_control', ORG_PROFILE_BIDI_CONTROL_RANGES],
  ['zero_width', ORG_PROFILE_ZERO_WIDTH_RANGES],
  ['blank_character', ORG_PROFILE_BLANK_RANGES],
]

/** The class that rejects `codePoint`, or null when the code point is allowed. */
export function orgProfileForbiddenClassOf(codePoint: number): ForbiddenClass | null {
  for (const [problem, ranges] of FORBIDDEN_CLASSES) {
    for (const [first, last] of ranges) {
      if (codePoint >= first && codePoint <= last) return problem
    }
  }
  return null
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true
    }
  }
  return false
}

const COMBINING_MARK = /\p{M}/u
const STACKING_MARK = /[\p{Mn}\p{Me}]/u
const LETTER = /\p{L}/u
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u

/** The scripts of step 9, one bit each. */
const CONFUSABLE_SCRIPTS: ReadonlyArray<readonly [bit: number, script: RegExp]> = [
  [1, /\p{Script_Extensions=Latin}/u],
  [2, /\p{Script_Extensions=Greek}/u],
  [4, /\p{Script_Extensions=Cyrillic}/u],
]

/** Step 7: a combining mark first, or more nonspacing / enclosing marks in a row than allowed. */
function stacksCombiningMarks(value: string): boolean {
  let run = 0
  let first = true
  for (const character of value) {
    if (first && COMBINING_MARK.test(character)) return true
    first = false
    run = STACKING_MARK.test(character) ? run + 1 : 0
    if (run > ORG_PROFILE_MAX_STACKED_MARKS) return true
  }
  return false
}

/** Step 9: the letters name no one script of Latin, Greek and Cyrillic that all of them belong to. */
function mixesConfusableScripts(value: string): boolean {
  let shared = 0b111
  for (const character of value) {
    if (!LETTER.test(character)) continue
    let scripts = 0
    for (const [bit, script] of CONFUSABLE_SCRIPTS) {
      if (script.test(character)) scripts |= bit
    }
    if (scripts === 0) continue
    shared &= scripts
    if (shared === 0) return true
  }
  return false
}

export type OrgProfileTextResult =
  | { ok: true; value: string }
  | { ok: false; problem: OrgProfileTextProblem }

/** The rule above for one text and one length limit. */
export function normalizeOrgProfileText(raw: unknown, maxLength: number): OrgProfileTextResult {
  if (typeof raw !== 'string') return { ok: false, problem: 'not_string' }
  if (raw.length > ORG_PROFILE_TEXT_MAX_INPUT_UNITS) return { ok: false, problem: 'too_long' }
  if (hasUnpairedSurrogate(raw)) return { ok: false, problem: 'invalid_unicode' }

  const value = raw.trim().normalize('NFC')
  let length = 0
  for (const character of value) {
    const problem = orgProfileForbiddenClassOf(character.codePointAt(0) as number)
    if (problem) return { ok: false, problem }
    length += 1
  }
  if (length === 0) return { ok: false, problem: 'empty' }
  if (length > maxLength) return { ok: false, problem: 'too_long' }
  if (stacksCombiningMarks(value)) return { ok: false, problem: 'combining_marks' }
  if (!LETTER_OR_NUMBER.test(value)) return { ok: false, problem: 'no_letter_or_number' }
  if (mixesConfusableScripts(value)) return { ok: false, problem: 'mixed_script' }
  return { ok: true, value }
}

/** The full name: required, 1 to 60 characters. */
export function normalizeOrgProfileName(raw: unknown): OrgProfileTextResult {
  return normalizeOrgProfileText(raw, ORG_PROFILE_NAME_MAX_LENGTH)
}

export type OrgProfileShortNameResult =
  | { ok: true; value: string | null }
  | { ok: false; problem: OrgProfileTextProblem }

/**
 * The short name: null, or 1 to 12 characters. Only null means "no short name": an empty text, or one
 * that is empty once trimmed, is refused, so the absence of a short name has one spelling.
 */
export function normalizeOrgProfileShortName(raw: unknown): OrgProfileShortNameResult {
  if (raw === null) return { ok: true, value: null }
  return normalizeOrgProfileText(raw, ORG_PROFILE_SHORT_NAME_MAX_LENGTH)
}
