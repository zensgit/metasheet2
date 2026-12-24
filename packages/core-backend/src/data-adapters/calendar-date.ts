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
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  calendarDates.add(date)
  return date
}

const calendarDates = new WeakSet<object>()

/**
 * Parameters for a driver, with every date that calendarDateToUtc made turned back into its day. Both
 * drivers write a Date in the server's timezone, so west of UTC a date read here and then written or
 * filtered on would name the day before. Any other Date is a moment in time and stays as it is.
 */
export function bindCalendarDates<P>(params: P): P {
  if (Array.isArray(params)) return params.map(bindCalendarDates) as P
  // Still midnight UTC: somebody may have set a time on it since, and then it is a moment.
  return params instanceof Date && calendarDates.has(params) && params.getTime() % 86_400_000 === 0
    ? params.toISOString().slice(0, 10) as P
    : params
}
