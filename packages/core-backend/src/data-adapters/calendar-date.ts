/**
 * A calendar date ('YYYY-MM-DD') as midnight UTC — how the SQL Server adapter already answers a `date`
 * column, and what every adapter answers on a server running in UTC. Its ISO text names the same day
 * whatever timezone the server is in. Returns null for anything that is not exactly a real date.
 */
export function calendarDateToUtc(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(0)
  // Not Date.UTC(year, …): it reads years 0-99 as 1900-1999.
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null
}
