// The avatar next to the account name in the top bar: one character on a soft colour.
//
// Both values are derived from text the shell already shows (the display name, or the e-mail when
// no name is known). Nothing is fetched and no image is involved, so the avatar cannot fail to
// load and cannot show anything the name next to it does not.

/** How many tones the stylesheet defines (`.nav-avatar--tone-0` .. `-<count - 1>`). */
export const ACCOUNT_AVATAR_TONE_COUNT = 5

/**
 * The character the avatar shows: the first one of the identity, upper-cased. Empty when there is
 * no identity; the avatar then shows a neutral glyph instead.
 *
 * Taken by code point, not by UTF-16 unit, so a name that starts outside the basic plane is not
 * cut in half. `toUpperCase()` rather than the locale-aware variant: the result must not depend on
 * the browser's language (in a Turkish locale `i` would become a dotted capital).
 */
export function resolveAccountInitial(identity: unknown): string {
  if (typeof identity !== 'string') return ''
  const first = Array.from(identity.trim())[0]
  if (!first) return ''
  // Upper-casing can produce more than one character (`ß` becomes `SS`); keep the first.
  return Array.from(first.toUpperCase())[0] ?? first
}

/**
 * A stable tone for an identity, in `[0, ACCOUNT_AVATAR_TONE_COUNT)`: the same text always gets
 * the same colour, on every device and after every reload. It is a spread, not a secret: a plain
 * polynomial hash over the code points.
 */
export function resolveAccountAvatarTone(identity: unknown): number {
  if (typeof identity !== 'string') return 0
  const text = identity.trim().toLowerCase()
  let hash = 0
  for (const character of text) {
    hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0
  }
  return hash % ACCOUNT_AVATAR_TONE_COUNT
}
