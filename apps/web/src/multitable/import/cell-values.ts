/**
 * The number a cell's text stands for: plain, with thousands separators, with a currency sign, or in brackets (an
 * accounting negative). null for anything else, a percentage included: whether 12.5% is 12.5 or 0.125 is not ours to guess.
 */
export function numberFromCellText(value: string): number | null {
  let text = value.normalize('NFKC').trim()
  const bracketed = /^\((.*)\)$/.exec(text)
  if (bracketed) text = bracketed[1].trim()
  const parts = /^([+-]?)\s*[¥$€£]?\s*([+-]?)(.*)$/.exec(text)!
  const digits = parts[3]
  if ((parts[1] && parts[2]) || (bracketed && (parts[1] || parts[2]))) return null
  if (!/^(?:\d{1,3}(?:,\d{3})+(?:\.\d*)?|\d+\.?\d*(?:e[+-]?\d+)?|\.\d+)$/i.test(digits)) return null
  const parsed = Number(digits.replace(/,/g, ''))
  if (!Number.isFinite(parsed)) return null
  return parsed !== 0 && (bracketed || parts[1] === '-' || parts[2] === '-') ? -parsed : parsed
}

const CHECKED = new Set(['true', '1', '是', 'yes', 'y', 'on', '√', '✓', '✔', '☑'])
const UNCHECKED = new Set(['', 'false', '0', '否', 'no', 'n', 'off', '×', '✗', '✘', '☐'])

/** null: the text says neither. */
export function checkboxFromCellText(value: string): boolean | null {
  const text = value.trim().toLowerCase()
  if (CHECKED.has(text)) return true
  return UNCHECKED.has(text) ? false : null
}
