type Translate = (en: string, zh: string) => string

// [] means no scheduled days; null means malformed. Discard separators before
// converting any token to a number, as 0 is the valid value for Sunday.
export function parseAttendanceWorkingDays(value: string): number[] | null {
  const tokens = value.split(/[\s,，]+/).filter(Boolean)
  if (tokens.some(token => !/^[0-6]$/.test(token))) return null
  return [...new Set(tokens.map(Number))].sort((a, b) => a - b)
}

export function workingDaysFormatError(tr: Translate): string {
  return tr('Use day numbers 0–6 (Sunday–Saturday), separated by commas.', '工作日请输入 0 至 6（周日至周六），用逗号分隔。')
}

export function readAttendanceWorkingDays(value: string, tr: Translate): number[] {
  const days = parseAttendanceWorkingDays(value)
  if (!days) throw new Error(workingDaysFormatError(tr))
  return days
}
