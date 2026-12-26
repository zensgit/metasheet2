export interface CivilDate {
  year: number
  month: number
  day: number
}

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

export type CivilTextState = 'empty' | 'incomplete' | 'invalid' | 'ok'

export function isLeapYear(year: number): boolean {
  if (year % 400 === 0) return true
  if (year % 100 === 0) return false
  return year % 4 === 0
}

export function daysInCivilMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29
  if (month < 1 || month > 12) return 0
  return MONTH_LENGTHS[month - 1]
}

export function isValidCivilDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (year < 1 || year > 9999) return false
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInCivilMonth(year, month)
}

export function formatCivilDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function readShape(text: string): CivilDate | null {
  const dash = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  const slash = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(text)
  const digits = /^(\d{4})(\d{2})(\d{2})$/.exec(text)
  const match = dash || slash || digits
  if (!match) return null
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

export function classifyCivilText(text: string): CivilTextState {
  const trimmed = text.trim()
  if (text === '') return 'empty'
  const shape = readShape(trimmed)
  if (!shape) return 'incomplete'
  return isValidCivilDate(shape.year, shape.month, shape.day) ? 'ok' : 'invalid'
}

export function parseCivilDate(text: string): CivilDate | null {
  const trimmed = text.trim()
  const shape = readShape(trimmed)
  if (!shape || !isValidCivilDate(shape.year, shape.month, shape.day)) return null
  return shape
}

export function civilIso(text: string): string | null {
  const parsed = parseCivilDate(text)
  return parsed ? formatCivilDate(parsed.year, parsed.month, parsed.day) : null
}

export function isWithinCivilRange(iso: string, min?: string, max?: string): boolean {
  const value = civilIso(iso)
  if (!value) return false
  const minIso = min && min.trim() ? civilIso(min) : null
  const maxIso = max && max.trim() ? civilIso(max) : null
  if (minIso && value < minIso) return false
  if (maxIso && value > maxIso) return false
  return true
}

function civilToJulian(year: number, month: number, day: number): number {
  const a = Math.floor((14 - month) / 12)
  const y = year + 4800 - a
  const m = month + 12 * a - 3
  return day + Math.floor((153 * m + 2) / 5) + 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045
}

function julianToCivil(julian: number): CivilDate {
  const a = julian + 32044
  const b = Math.floor((4 * a + 3) / 146097)
  const c = a - Math.floor((146097 * b) / 4)
  const d = Math.floor((4 * c + 3) / 1461)
  const e = c - Math.floor((1461 * d) / 4)
  const m = Math.floor((5 * e + 2) / 153)
  const day = e - Math.floor((153 * m + 2) / 5) + 1
  const month = m + 3 - 12 * Math.floor(m / 10)
  const year = b * 100 + d - 4800 + Math.floor(m / 10)
  return { year, month, day }
}

export function addCivilDays(iso: string, days: number): string | null {
  const parsed = parseCivilDate(iso)
  if (!parsed || !Number.isInteger(days)) return null
  const shifted = julianToCivil(civilToJulian(parsed.year, parsed.month, parsed.day) + days)
  if (!isValidCivilDate(shifted.year, shifted.month, shifted.day)) return null
  return formatCivilDate(shifted.year, shifted.month, shifted.day)
}

export function civilWeekday(iso: string): number | null {
  const parsed = parseCivilDate(iso)
  if (!parsed) return null
  const delta = civilToJulian(parsed.year, parsed.month, parsed.day) - civilToJulian(1970, 1, 1)
  return ((4 + delta) % 7 + 7) % 7
}

export function nextMonday(iso: string): string | null {
  const weekday = civilWeekday(iso)
  if (weekday === null) return null
  const delta = (8 - weekday) % 7 || 7
  return addCivilDays(iso, delta)
}

export function shiftCivilMonth(year: number, month: number, delta: number): { year: number, month: number } | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(delta)) return null
  const total = (year - 1) * 12 + (month - 1) + delta
  const nextYear = Math.floor(total / 12) + 1
  const nextMonth = ((total % 12) + 12) % 12 + 1
  if (nextYear < 1 || nextYear > 9999) return null
  return { year: nextYear, month: nextMonth }
}

export function monthGrid(year: number, month: number, weekStartsOn: 0 | 1): Array<string | null> {
  if (!isValidCivilDate(year, month, 1)) return Array.from({ length: 42 }, () => null)
  const first = formatCivilDate(year, month, 1)
  const weekday = civilWeekday(first)
  if (weekday === null) return Array.from({ length: 42 }, () => null)
  const offset = (weekday - weekStartsOn + 7) % 7
  return Array.from({ length: 42 }, (_, index) => addCivilDays(first, index - offset))
}

export function localTodayIso(now: Date = new Date()): string {
  return formatCivilDate(now.getFullYear(), now.getMonth() + 1, now.getDate())
}
