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
 * Past 2^53 units that arithmetic can miss a bit: 476751016.37 in a decimal(28,10) arrives as 476751016.36999995. Shown
 * is the decimal of up to 15 digits that the driver reads as this very number. Without one the number stays as it came,
 * and so it does when that is itself exactly a decimal of the column: 3906493865835550.5 in a decimal(17,1).
 */
export const decimalAsShown: Cast = (cell, scale) => {
  if (typeof cell !== 'number' || !Number.isFinite(cell) || scale === undefined) return cell
  const decimals = String(cell).split('.')[1]?.length ?? 0
  if (decimals <= scale && Number.isInteger(cell * 2 ** decimals)) return cell
  const [mantissa, exponent] = Math.abs(cell).toExponential(14).split('e')
  const digits = BigInt(mantissa.replace('.', ''))
  const zeros = scale + Number(exponent) - 14
  const power = 10n ** BigInt(Math.abs(zeros))
  if (zeros < 0 && digits % power !== 0n) return cell
  const units = zeros < 0 ? digits / power : digits * power
  return asDriverReads(units, scale) === Math.abs(cell) ? Number(`${cell < 0 ? '-' : ''}${mantissa}e${exponent}`) : cell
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

/** A TIME from the bytes of the protocol: the driver's text turns 50 milliseconds into half a second. */
function mysqlTime(bytes: Buffer): string {
  if (bytes.length === 0) return '00:00:00'
  const clock = [bytes.readUInt32LE(1) * 24 + bytes[5], bytes[6], bytes[7]].map((part) => String(part).padStart(2, '0')).join(':')
  const fraction = bytes.length > 8 ? `.${String(bytes.readUInt32LE(8)).padStart(6, '0')}`.replace(/\.?0+$/, '') : ''
  return `${bytes[0] ? '-' : ''}${clock}${fraction}`
}

/** For one MySQL statement; whole numbers too long for a number come as text, whatever the connection's own options say. */
export const mysqlOptionsAsShown = {
  supportBigNumbers: true,
  // An empty list, not false: false would leave it to the connection, and a TIMESTAMP as text names no zone.
  dateStrings: [],
  typeCast(field: { type: string; string(): string | null | undefined; buffer(): Buffer }, next: () => unknown): unknown {
    if (field.type === 'FLOAT') return singleAsShown(next())
    if (field.type === 'TIME') return mysqlTime(field.buffer())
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
