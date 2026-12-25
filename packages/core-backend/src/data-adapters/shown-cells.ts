/**
 * iPaaS — a cell as somebody looking at the source itself would read it. The drivers answer programs: a day or a clock
 * time that names no zone becomes a moment, guessed from UTC or from the server's own zone, `char(10)` keeps its
 * padding, and a number can carry a stray last digit. A person or a rule would take those for the value.
 *
 * Only a read that asks for it (`QueryOptions.cellsAsShown`) gets this. The pipelines and the stock-preparation pulls
 * keep the driver's own values.
 */
type Cast = (cell: unknown, scale?: number) => unknown

export const withoutPadding: Cast = (cell) => (typeof cell === 'string' ? cell.replace(/ +$/, '') : cell)

/** The shortest number that is the same single: 2.3, not the 2.299999952316284 a double makes of it. A whole number is exact as it is. */
export const singleAsShown: Cast = (cell) => {
  if (typeof cell !== 'number' || !Number.isFinite(cell) || Number.isInteger(cell)) return cell
  const digits = [6, 7, 8, 9].find((count) => Math.fround(Number(cell.toPrecision(count))) === cell)
  return digits ? Number(cell.toPrecision(digits)) : cell
}

/** What SQL Server's driver makes of a stored decimal: it adds up 32-bit words, then divides by the power of ten. */
function asDriverReads(units: bigint, scale: number): number {
  const word = (index: number) => Number((units >> BigInt(32 * index)) & 0xffffffffn)
  return (word(0) + 2 ** 32 * word(1) + 2 ** 64 * word(2) + 2 ** 96 * word(3)) / 10 ** scale
}

/**
 * Past 2^53 units that arithmetic can miss a bit: 476751016.37 in a decimal(28,10) arrives as 476751016.36999995. The
 * shortest decimal that the driver reads as this very number is the one shown; without one, the number stays as it came.
 */
export const decimalAsShown: Cast = (cell, scale) => {
  if (typeof cell !== 'number' || !Number.isFinite(cell) || scale === undefined) return cell
  for (const digits of [15, 16]) {
    const [mantissa, exponent] = Math.abs(cell).toExponential(digits - 1).split('e')
    const written = BigInt(mantissa.replace('.', ''))
    const zeros = scale + Number(exponent) - digits + 1
    const power = 10n ** BigInt(Math.abs(zeros))
    if (zeros < 0 && written % power !== 0n) continue
    if (asDriverReads(zeros < 0 ? written / power : written * power, scale) === Math.abs(cell)) return Number(`${cell < 0 ? '-' : ''}${mantissa}e${exponent}`)
  }
  return cell
}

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
  const { columns = {} } = rows as T[] & { columns?: Record<string, { type?: { declaration?: string }; scale?: number }> }
  return rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>)
    .map(([name, cell]) => [name, MSSQL_CASTS.get(columns[name]?.type?.declaration)?.(cell, columns[name].scale) ?? cell])) as T)
}

const DAY_OR_CLOCK_TEXT = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/

/** For one MySQL statement; whole numbers too long for a number come as text. */
export const mysqlOptionsAsShown = {
  supportBigNumbers: true,
  typeCast(field: { type: string; string(): string | null | undefined }, next: () => unknown): unknown {
    if (field.type === 'FLOAT') return singleAsShown(next())
    // A TIMESTAMP is a moment, shown in the session's zone, which its text does not name: the driver's Date stays.
    if (field.type === 'TIMESTAMP') {
      const moment = next()
      return moment instanceof Date && Number.isNaN(moment.getTime()) ? '0000-00-00 00:00:00' : moment
    }
    const day = field.type === 'DATE' || field.type === 'NEWDATE'
    if (!day && field.type !== 'DATETIME') return next()
    const text = field.string()
    if (text === null) return null
    // An all-zero date is sent without its digits.
    const shown = text && DAY_OR_CLOCK_TEXT.test(text) ? text : '0000-00-00'
    return day || shown.length > 10 ? shown : `${shown} 00:00:00`
  },
}
