/**
 * iPaaS — a cell as somebody looking at the source itself would read it. The drivers answer programs: a day or a clock
 * time that names no zone becomes a moment, guessed from UTC or from the server's own zone, `char(10)` keeps its
 * padding, and a number can carry a stray last digit. A person or a rule would take those for the value.
 *
 * Only a read that asks for it (`QueryOptions.cellsAsShown`) gets this. The pipelines and the stock-preparation pulls
 * keep the driver's own values.
 */
type Cast = (cell: unknown) => unknown

export const withoutPadding: Cast = (cell) => (typeof cell === 'string' ? cell.replace(/ +$/, '') : cell)

const number = (cast: (cell: number) => number): Cast => (cell) => (typeof cell === 'number' && Number.isFinite(cell) ? cast(cell) : cell)

/** The shortest number that is the same single: 2.3, not the 2.299999952316284 a double makes of it. */
export const singleAsShown = number((cell) => {
  const digits = [6, 7, 8, 9].find((count) => Math.fround(Number(cell.toPrecision(count))) === cell)
  return digits ? Number(cell.toPrecision(digits)) : cell
})

/** SQL Server's driver divides by a power of ten and can miss the last bit: 476751016.37 arrives as 476751016.36999995. */
export const decimalAsShown = number((cell) => (
  [Math.round(cell), Number(cell.toPrecision(15))].find((short) => Math.abs(short - cell) <= Math.abs(cell) * 2 ** -51) ?? cell
))

/** SQL Server's driver keeps the wall clock in the UTC parts of the Date. */
const wallClock = (from: number, to?: number): Cast => (cell) => (
  cell instanceof Date && !Number.isNaN(cell.getTime())
    ? cell.toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '').slice(from, to)
    : cell
)

/** By the driver's name of the column type. `datetimeoffset` names its zone, so it stays a moment. */
const MSSQL_CASTS: ReadonlyMap<string | undefined, Cast> = new Map([
  ['date', wallClock(0, 10)],
  ['time', wallClock(11)],
  ['datetime', wallClock(0)],
  ['datetime2', wallClock(0)],
  ['smalldatetime', wallClock(0)],
  ['char', withoutPadding],
  ['nchar', withoutPadding],
  ['real', singleAsShown],
  ['decimal', decimalAsShown],
  ['numeric', decimalAsShown],
])

/** `rows` is the driver's own recordset: it carries the column types beside the rows. */
export function mssqlRowsAsShown<T>(rows: T[]): T[] {
  const { columns = {} } = rows as T[] & { columns?: Record<string, { type?: { declaration?: string } }> }
  return rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>)
    .map(([name, cell]) => [name, MSSQL_CASTS.get(columns[name]?.type?.declaration)?.(cell) ?? cell])) as T)
}

const DAY_OR_CLOCK_TEXT = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/

/** For one MySQL statement; whole numbers too long for a number come as text. */
export const mysqlOptionsAsShown = {
  supportBigNumbers: true,
  typeCast(field: { type: string; string(): string | null | undefined }, next: () => unknown): unknown {
    if (field.type === 'FLOAT') return singleAsShown(next())
    const day = field.type === 'DATE' || field.type === 'NEWDATE'
    if (!day && field.type !== 'DATETIME' && field.type !== 'TIMESTAMP') return next()
    const text = field.string()
    if (text === null) return null
    // An all-zero date is sent without its digits, and a TIMESTAMP at midnight without its clock.
    const shown = text && DAY_OR_CLOCK_TEXT.test(text) ? text : '0000-00-00'
    return day || shown.length > 10 ? shown : `${shown} 00:00:00`
  },
}
