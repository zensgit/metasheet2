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
 *      names the problem: a line break, another control character, a direction control, or an
 *      invisible (zero-width) character.
 *   6. It is not empty, and it is at most `maxLength` characters long. A character is one code point.
 *
 * The accepted value is the text after step 4, and that is what is stored. Applying the rule to an
 * accepted value gives the same value back.
 *
 * The rejected code points are written out as ranges instead of being asked of the runtime, so that
 * two runtimes with different Unicode data give the same answer. The web client keeps a copy of
 * these tables; the answer of the server is the one that counts.
 *
 * This module has no dependency and reads nothing but its arguments.
 */

export const ORG_PROFILE_NAME_MAX_LENGTH = 60
export const ORG_PROFILE_SHORT_NAME_MAX_LENGTH = 12
export const ORG_PROFILE_TEXT_MAX_INPUT_UNITS = 1024

export type OrgProfileTextProblem =
  | 'not_string'
  | 'invalid_unicode'
  | 'newline'
  | 'control_character'
  | 'bidi_control'
  | 'zero_width'
  | 'empty'
  | 'too_long'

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
 * order mark, the soft hyphen, the invisible operators, the filler letters, the variation selectors
 * and the tag characters, and the code points Unicode reserves for further characters of this kind.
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

type ForbiddenClass = Extract<OrgProfileTextProblem, 'newline' | 'control_character' | 'bidi_control' | 'zero_width'>

/** Read in this order: a line break that is also a control character is a line break. */
const FORBIDDEN_CLASSES: ReadonlyArray<readonly [ForbiddenClass, readonly CodePointRange[]]> = [
  ['newline', ORG_PROFILE_NEWLINE_RANGES],
  ['control_character', ORG_PROFILE_CONTROL_RANGES],
  ['bidi_control', ORG_PROFILE_BIDI_CONTROL_RANGES],
  ['zero_width', ORG_PROFILE_ZERO_WIDTH_RANGES],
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
