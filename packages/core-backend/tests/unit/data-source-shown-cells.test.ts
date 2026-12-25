/** Cells as the source shows them, for the one kind of read that asks (iPaaS). Everybody else keeps the driver's values. */
import { createRequire } from 'node:module'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DataSourceConfig } from '../../src/data-adapters/BaseAdapter'
import { MSSQLAdapter } from '../../src/data-adapters/MSSQLAdapter'
import { MySQLAdapter } from '../../src/data-adapters/MySQLAdapter'
import { PostgresAdapter, externalPgTypes, pgTypesAsShown } from '../../src/data-adapters/PostgresAdapter'
import { decimalAsShown, mysqlOptionsAsShown, singleAsShown } from '../../src/data-adapters/shown-cells'

// The driver's own names of its column types.
const { TYPES } = createRequire(import.meta.url)('mssql') as { TYPES: Record<string, unknown> }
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
    const recordset = Object.defineProperty([row], 'columns', { value: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { type: TYPES[type] }])) })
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
    for (const oid of [1042, 1082, 1114]) expect(pgTypesAsShown.getTypeParser(oid, 'binary')).toBe(externalPgTypes.getTypeParser(oid, 'binary'))

    const query = vi.fn(async () => ({ rows: [] }))
    const adapter = connected(new PostgresAdapter({ ...config, type: 'postgres' }), { query })
    await adapter.select('t', { where: { a: 1 }, limit: 5, cellsAsShown: true })
    await adapter.select('t', { where: { a: 1 }, limit: 5 })
    const sql = 'SELECT * FROM t WHERE a = $1 LIMIT 5'
    expect(query.mock.calls).toEqual([[{ text: sql, values: [1], types: pgTypesAsShown }], [sql, [1]]])
  })

  it('MySQL: the same, for that one statement', async () => {
    const cast = (type: string, text: string | null | undefined) => mysqlOptionsAsShown.typeCast({ type, string: () => text }, () => 'driver')
    expect([
      ['DATE', '2026-12-25'], ['DATETIME', '2026-12-25 16:30:05.12'], ['TIMESTAMP', '2026-12-25'], ['DATETIME', null],
      // What the driver makes of an all-zero date.
      ['DATE', undefined], ['DATETIME', 'undefined 00:00:00'], ['VAR_STRING', 'unread'],
    ].map(([type, text]) => cast(type as string, text))).toEqual([
      '2026-12-25', '2026-12-25 16:30:05.12', '2026-12-25 00:00:00', null, '0000-00-00', '0000-00-00 00:00:00', 'driver',
    ])
    expect(mysqlOptionsAsShown.typeCast({ type: 'FLOAT', string: () => 'unread' }, () => Math.fround(2.3))).toBe(2.3)

    const execute = vi.fn(async () => [[], []])
    const adapter = connected(new MySQLAdapter({ ...config, type: 'mysql' }), { execute })
    await adapter.select('t', { limit: 5, cellsAsShown: true })
    await adapter.select('t', { limit: 5 })
    const sql = 'SELECT * FROM `t` LIMIT 5'
    expect(execute.mock.calls).toEqual([[{ sql, supportBigNumbers: true, typeCast: mysqlOptionsAsShown.typeCast }, []], [sql, []]])
  })
})

describe('numbers', () => {
  it('a single keeps every digit it needs and no more', () => {
    for (const value of [0, 0.1, 2.3, -7.75, 16777217, 1234567.9, 1e-7, 3.4e38, 8388609.5]) {
      const single = Math.fround(value)
      const shown = singleAsShown(single) as number
      expect(Math.fround(shown)).toBe(single)
      expect(String(shown).length).toBeLessThanOrEqual(String(single).length)
    }
  })

  it('a decimal loses only what the driver added', () => {
    // The driver's own arithmetic for a decimal(28,10): three 32-bit words, then one division.
    const read = (text: string) => {
      const [whole, cents] = text.split('.')
      const digits = BigInt(whole + cents.padEnd(10, '0'))
      const word = (shift: bigint) => Number((digits >> shift) & 0xffffffffn)
      return (word(0n) + 0x100000000 * word(32n) + 0x100000000 * 0x100000000 * word(64n)) / 10 ** 10
    }
    expect(read('476751016.37')).toBe(476751016.36999995)
    for (const text of ['476751016.37', '5177341444.73', '48363312284.62', '8156500989909.24', '12.0000000001', '1234567890123456.0', '1234567890123457.0']) expect(decimalAsShown(read(text)), text).toBe(Number(text))
    expect(decimalAsShown(-read('476751016.37'))).toBe(-476751016.37)
    for (const kept of [1 / 3, 12345678.12345678, 9007199254740991, 0, -0, NaN]) expect(decimalAsShown(kept)).toBe(kept)
  })
})
