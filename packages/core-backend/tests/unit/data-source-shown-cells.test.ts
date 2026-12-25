/** Cells as the source shows them, for the one kind of read that asks (iPaaS). Everybody else keeps the driver's values. */
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DataSourceConfig } from '../../src/data-adapters/BaseAdapter'
import { MSSQLAdapter } from '../../src/data-adapters/MSSQLAdapter'
import { MySQLAdapter } from '../../src/data-adapters/MySQLAdapter'
import { PostgresAdapter, externalPgTypes, pgTypesAsShown } from '../../src/data-adapters/PostgresAdapter'
import { decimalAsShown, mysqlOptionsAsShown, singleAsShown } from '../../src/data-adapters/shown-cells'

// The driver's own names of its column types.
const require = createRequire(import.meta.url)
const { TYPES } = require('mssql') as { TYPES: Record<string, unknown> }
const tedious = createRequire(require.resolve('mssql'))
const { TYPE: TDS_TYPE } = tedious('tedious/lib/data-type') as { TYPE: Record<number, unknown> }
const { readValue: readTdsValue } = tedious('tedious/lib/value-parser') as {
  readValue: (bytes: Buffer, offset: number, column: { type: unknown; precision: number; scale: number }, options: object) => { value: number }
}
const mysql2 = path.dirname(require.resolve('mysql2'))
const MYSQL_TYPES = require(path.join(mysql2, 'lib/constants/types.js')) as Record<string, number>
const mysqlRowParser = require(path.join(mysql2, 'lib/parsers/binary_parser.js')) as (fields: object[], options: object, config: object) => new (fields: object[]) => { next(packet: object, fields: object[], options: object): Record<string, unknown> }
const MySQLPacket = require(path.join(mysql2, 'lib/packets/packet.js')) as new (id: number, bytes: Buffer, start: number, end: number) => object
const uint32 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24]

/** One row as the driver reads it from the bytes MySQL sends, on a connection with the source's own options. */
function mysqlRow(cells: Array<[type: number, bytes: number[], shown: unknown, decimals?: number]>, connection: object): unknown[] {
  const fields = cells.map(([columnType, , , decimals = 0], index) => ({ name: `c${index}`, columnType, decimals, flags: 0, encoding: 'utf8', characterSet: 33 }))
  const bytes = Buffer.from([0, 0, 0, 0, 0, ...Array(Math.floor((cells.length + 9) / 8)).fill(0), ...cells.flatMap(([, cell]) => cell)])
  const Row = mysqlRowParser(fields, mysqlOptionsAsShown, connection)
  return Object.values(new Row(fields).next(new MySQLPacket(0, bytes, 0, bytes.length), fields, mysqlOptionsAsShown))
}
const originalTz = process.env.TZ
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})
const config = { id: 's', name: 's', connection: {}, options: { autoConnect: false } } as unknown as DataSourceConfig
const connected = <T extends object>(adapter: T, pool: object): T => Object.assign(adapter, { connected: true, pool })

// CI runs in UTC, where a wrong zone does not show.
describe.each(['UTC', 'Asia/Shanghai', 'America/Los_Angeles'])('on a server in %s', (tz) => {
  beforeEach(() => { process.env.TZ = tz })

  it('SQL Server: days and clock times without a zone, no padding, no stray digits', async () => {
    const at = new Date('2026-12-25T16:30:05.000Z')
    const row = {
      day: new Date('2026-12-25T00:00:00.000Z'), at, at2: new Date('2026-12-25T16:30:05.120Z'), small: at, clock: new Date('1970-01-01T08:05:00.000Z'), moment: at,
      code: 'A-1   ', ncode: '物料 ', text: 'kept  ', single: Math.fround(2.3), amount: 476751016.36999995, ratio: 1 / 3, long: '9007199254740993', none: null,
    }
    const types = {
      day: 'Date', at: 'DateTime', at2: 'DateTime2', small: 'SmallDateTime', clock: 'Time', moment: 'DateTimeOffset',
      code: 'Char', ncode: 'NChar', text: 'VarChar', single: 'Real', amount: 'Decimal', ratio: 'Float', long: 'BigInt', none: 'DateTime',
    }
    const recordset = Object.defineProperty([row], 'columns', { value: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { type: TYPES[type], scale: type === 'Decimal' ? 10 : undefined }])) })
    const adapter = connected(new MSSQLAdapter({ ...config, type: 'sqlserver' }), { request: () => ({ input: () => undefined, query: async () => ({ recordset }) }) })
    expect((await adapter.select('t', { cellsAsShown: true })).data).toEqual([{
      day: '2026-12-25', at: '2026-12-25 16:30:05', at2: '2026-12-25 16:30:05.120', small: '2026-12-25 16:30:05', clock: '08:05:00', moment: at,
      code: 'A-1', ncode: '物料', text: 'kept  ', single: 2.3, amount: 476751016.37, ratio: 1 / 3, long: '9007199254740993', none: null,
    }])
    expect((await adapter.select('t')).data).toBe(recordset)
  })

  it('PostgreSQL: the same, for that one statement', async () => {
    const shown = (oid: number, text: string) => (pgTypesAsShown.getTypeParser(oid, 'text') as (value: string) => unknown)(text)
    expect([[1082, '2026-12-25'], [1114, '2026-12-25 16:30:05.12'], [1082, 'infinity'], [1042, 'A-1   '], [25, 'kept  '], [700, '2.3'], [20, '9007199254740993']].map(([oid, text]) => shown(oid as number, text as string)))
      .toEqual(['2026-12-25', '2026-12-25 16:30:05.12', 'infinity', 'A-1', 'kept  ', 2.3, '9007199254740993'])
    expect(shown(1184, '2026-12-25 16:30:05+08')).toEqual(new Date('2026-12-25T08:30:05.000Z'))
    for (const text of ['25.12.2026 16:30:05 CET', 'infinity']) expect(shown(1184, text)).toBe(text)
    for (const oid of [1042, 1082, 1114]) expect(pgTypesAsShown.getTypeParser(oid, 'binary')).toBe(externalPgTypes.getTypeParser(oid, 'binary'))

    const query = vi.fn(async () => ({ rows: [] }))
    const adapter = connected(new PostgresAdapter({ ...config, type: 'postgres' }), { query })
    await adapter.select('t', { where: { a: 1 }, limit: 5, cellsAsShown: true })
    await adapter.select('t', { where: { a: 1 }, limit: 5 })
    const sql = 'SELECT * FROM t WHERE a = $1 LIMIT 5'
    expect(query.mock.calls).toEqual([[{ text: sql, values: [1], types: pgTypesAsShown }], [sql, [1]]])
  })

  it('MySQL: the same, for that one statement', async () => {
    const day = [0xea, 0x07, 12, 25]
    const cells: Array<[type: number, bytes: number[], shown: unknown, decimals?: number]> = [
      [MYSQL_TYPES.DATE, [4, ...day], '2026-12-25'],
      [MYSQL_TYPES.DATETIME, [7, ...day, 16, 30, 5], '2026-12-25 16:30:05'],
      [MYSQL_TYPES.DATETIME, [11, ...day, 16, 30, 5, ...uint32(120_000)], '2026-12-25 16:30:05.120', 3],
      [MYSQL_TYPES.DATETIME, [4, ...day], '2026-12-25 00:00:00'],
      // An all-zero date is sent without its digits.
      [MYSQL_TYPES.DATE, [0], '0000-00-00'], [MYSQL_TYPES.DATETIME, [0], '0000-00-00 00:00:00'], [MYSQL_TYPES.TIMESTAMP, [0], '0000-00-00 00:00:00'],
      // A TIMESTAMP is a moment, also where the connection asks for it as text, which would not name the zone.
      [MYSQL_TYPES.TIMESTAMP, [7, ...day, 16, 30, 5], new Date('2026-12-25T16:30:05.000Z')],
      [MYSQL_TYPES.TIME, [0], '00:00:00'], [MYSQL_TYPES.TIME, [8, 0, ...uint32(1), 2, 3, 4], '26:03:04'],
      [MYSQL_TYPES.TIME, [12, 0, ...uint32(0), 12, 0, 0, ...uint32(50_000)], '12:00:00.05', 3], [MYSQL_TYPES.TIME, [12, 1, ...uint32(0), 0, 0, 0, ...uint32(1)], '-00:00:00.000001', 6],
      [MYSQL_TYPES.FLOAT, [0x33, 0x33, 0x13, 0x40], 2.3],
      [MYSQL_TYPES.LONGLONG, [42, 0, 0, 0, 0, 0, 0, 0], 42], [MYSQL_TYPES.LONGLONG, [1, 0, 0, 0, 0, 0, 0x20, 0], '9007199254740993'],
      [MYSQL_TYPES.VAR_STRING, [3, 0x61, 0x20, 0x20], 'a  '],
    ]
    expect(mysqlRow(cells, { dateStrings: ['TIMESTAMP'], timezone: 'Z' })).toEqual(cells.map(([, , shown]) => shown))

    const execute = vi.fn(async () => [[], []])
    const adapter = connected(new MySQLAdapter({ ...config, type: 'mysql' }), { execute })
    await adapter.select('t', { limit: 5, cellsAsShown: true })
    await adapter.select('t', { limit: 5 })
    const sql = 'SELECT * FROM `t` LIMIT 5'
    expect(execute.mock.calls).toEqual([[{ sql, ...mysqlOptionsAsShown }, []], [sql, []]])
  })
})

describe('numbers', () => {
  it('a single keeps every digit it needs and no more, and a whole number stays as it is', () => {
    for (const value of [0.1, 2.3, -7.75, 1234567.9, 1e-7, 8388609.5]) {
      const single = Math.fround(value)
      const shown = singleAsShown(single) as number
      expect(Math.fround(shown)).toBe(single)
      expect(String(shown).length).toBeLessThanOrEqual(String(single).length)
    }
    for (const whole of [0, 100000008, 2 ** 53, -(2 ** 24), Math.fround(3.4e38)]) expect(singleAsShown(whole)).toBe(whole)
  })

  // The driver's real decoder, on the bytes SQL Server sends for a decimal.
  const read = (text: string, precision: number, scale: number): number => {
    const [whole, fraction = ''] = text.replace('-', '').split('.')
    const units = BigInt(whole + fraction.padEnd(scale, '0'))
    const words = precision <= 9 ? 1 : precision <= 19 ? 2 : precision <= 28 ? 3 : 4
    const bytes = Buffer.alloc(2 + 4 * words)
    bytes.writeUInt8(1 + 4 * words, 0)
    bytes.writeUInt8(text.startsWith('-') ? 0 : 1, 1)
    for (let index = 0; index < words; index += 1) bytes.writeUInt32LE(Number((units >> BigInt(32 * index)) & 0xffffffffn), 2 + 4 * index)
    return readTdsValue(bytes, 0, { type: TDS_TYPE[0x6a], precision, scale }, {}).value
  }

  it('a decimal loses only what the driver added', () => {
    expect(read('476751016.37', 28, 10)).toBe(476751016.36999995)
    const cases: Array<[string, number, number]> = [
      ['476751016.37', 28, 10], ['-476751016.37', 28, 10], ['5177341444.73', 28, 10], ['48363312284.62', 38, 10], ['8156500989909.24', 28, 10], ['12.0000000001', 28, 10],
      ['0.00', 9, 2], ['12.50', 9, 2], ['1000000.00', 19, 2], ['4000000000000000.00000000', 24, 8], ['3906493865835550.0', 17, 1],
      // More digits than 15, as the source really holds them: these are not tidied away.
      ['1234567890123456.5', 17, 1], ['3906493865835561.5', 17, 1], ['1.0000000000000002', 17, 16], ['9007199254740991', 16, 0], ['12345678.12345678', 19, 8],
    ]
    for (const [text, precision, scale] of cases) expect(decimalAsShown(read(text, precision, scale), scale), text).toBe(Number(text))
    for (const kept of [1 / 3, NaN, Infinity]) expect(decimalAsShown(kept, 4)).toBe(kept)
    expect(decimalAsShown(476751016.36999995)).toBe(476751016.36999995)
  })

  it('never turns a decimal into one the driver would have read as another number', () => {
    let seed = 7
    const random = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below }
    for (let round = 0; round < 4000; round += 1) {
      const precision = 10 + random(29)
      const scale = random(Math.min(precision, 13))
      const length = 1 + random(precision)
      // Every other one ends in zeros, as whole amounts do.
      const kept = round % 2 === 0 ? length : 1 + random(15)
      const digits = String(1 + random(9)) + Array.from({ length: length - 1 }, (_, index) => (index + 1 < kept ? random(10) : 0)).join('')
      const padded = digits.padStart(scale + 1, '0')
      const text = scale === 0 ? padded : `${padded.slice(0, -scale)}.${padded.slice(-scale)}`
      const cell = read(text, precision, scale)
      const shown = decimalAsShown(cell, scale) as number
      // Fifteen digits always survive, and what is shown reads back as the cell that came.
      if (digits.replace(/0+$/, '').length <= 15) expect(shown, text).toBe(Number(text))
      else expect(Math.abs(shown - cell), text).toBeLessThanOrEqual(Math.abs(cell) * 2 ** -50)
    }
  })
})
