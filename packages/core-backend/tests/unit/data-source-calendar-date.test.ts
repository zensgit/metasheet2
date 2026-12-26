import { createRequire } from 'node:module'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DataSourceConfig } from '../../src/data-adapters/BaseAdapter'
import { bindCalendarDates, calendarDateToUtc } from '../../src/data-adapters/calendar-date'
import { MySQLAdapter, castMySQLCalendarDate } from '../../src/data-adapters/MySQLAdapter'
import { PostgresAdapter, externalPgTypes } from '../../src/data-adapters/PostgresAdapter'

const nodeRequire = createRequire(import.meta.url)
const pg = nodeRequire('pg') as typeof import('pg')
const mysql = nodeRequire('mysql2/promise') as { createPool: (config: Record<string, unknown>) => unknown }

const originalTz = process.env.TZ
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

const parse = (oid: number, value: string): unknown =>
  (externalPgTypes.getTypeParser(oid, 'text') as (value: string) => unknown)(value)
const iso = (value: unknown): string => (value as Date).toISOString()

// CI runs in UTC, where the defect does not show: every case runs east and west of it as well.
describe.each(['UTC', 'Asia/Shanghai', 'America/Los_Angeles'])('calendar dates on a server in %s', (tz) => {
  beforeEach(() => { process.env.TZ = tz })

  it('really runs in that timezone', () => {
    expect(new Date(2026, 0, 15).getTimezoneOffset()).toBe({ UTC: 0, 'Asia/Shanghai': -480, 'America/Los_Angeles': 480 }[tz])
  })

  it('names the stored day in a PostgreSQL date', () => {
    expect(iso(parse(1082, '2026-12-23'))).toBe('2026-12-23T00:00:00.000Z')
    expect(iso(parse(1082, '2024-02-29'))).toBe('2024-02-29T00:00:00.000Z')
    expect(iso(parse(1082, '0050-01-01'))).toBe('0050-01-01T00:00:00.000Z')
  })

  it('names the stored days in a PostgreSQL date[]', () => {
    const value = parse(1182, '{2026-12-23,NULL,2026-01-01}') as Array<Date | null>
    expect(value.map(entry => entry && iso(entry))).toEqual(['2026-12-23T00:00:00.000Z', null, '2026-01-01T00:00:00.000Z'])
    expect((parse(1182, '{{2026-12-23},{2026-12-24}}') as Date[][])[1][0].toISOString()).toBe('2026-12-24T00:00:00.000Z')
  })

  it('leaves what is not a plain calendar date, and every other type, to pg', () => {
    const driver = pg.types.getTypeParser as unknown as (oid: number, format: string) => (value: string) => unknown
    for (const value of ['infinity', '-infinity', '0044-03-15 BC']) {
      expect(parse(1082, value)).toEqual(driver(1082, 'text')(value))
    }
    expect(parse(1114, '2026-12-23 08:00:00')).toEqual(driver(1114, 'text')('2026-12-23 08:00:00'))
    expect(externalPgTypes.getTypeParser(1184, 'text')).toBe(driver(1184, 'text'))
    expect(externalPgTypes.getTypeParser(1082, 'binary')).toBe(driver(1082, 'binary'))
  })

  it('names the stored day in a MySQL DATE and leaves other types to the driver', () => {
    const next = vi.fn(() => 'driver')
    const field = (type: string, text: string | null | undefined) => ({ type, string: () => text })
    expect(iso(castMySQLCalendarDate(field('DATE', '2026-12-23'), next))).toBe('2026-12-23T00:00:00.000Z')
    expect(castMySQLCalendarDate(field('DATE', null), next)).toBeNull()
    expect((castMySQLCalendarDate(field('DATE', undefined), next) as Date).getTime()).toBeNaN()
    expect((castMySQLCalendarDate(field('DATE', '0000-00-00'), next) as Date).getTime()).toBeNaN()
    expect(next).not.toHaveBeenCalled()
    expect(castMySQLCalendarDate(field('DATETIME', 'unread'), next)).toBe('driver')
  })

  it('writes or filters on a date it read as the same day, through every statement of both adapters', async () => {
    const day = parse(1082, '2026-12-23') as Date
    const moment = new Date('2026-12-23T00:00:00.000Z')
    const params = [day, [day], moment, 'text', null] as never
    const bound = ['2026-12-23', ['2026-12-23'], moment, 'text', null]
    const seen: unknown[] = []
    const run = async (_sql: string, values: unknown) => { seen.push(values); return { rows: [] } }

    const postgres = new PostgresAdapter({ connection: {}, options: {} } as never)
    Object.assign(postgres, { connected: true, pool: { query: run, connect: async () => ({ query: run, release: () => undefined }) } })
    await postgres.query('SELECT 1', params)
    for await (const _row of postgres.stream('SELECT 1', params)) { /* no rows */ }

    // Only what is bound: mysql2/promise itself has no .stream() on execute(), so stream() fails before and after.
    const execute = (_sql: string, values: unknown) => {
      seen.push(values)
      return Object.assign(Promise.resolve([[], []]), { stream: async function * () { /* no rows */ } })
    }
    const mysqlAdapter = new MySQLAdapter({ connection: {}, options: {} } as never)
    Object.assign(mysqlAdapter, { connected: true, pool: { execute, getConnection: async () => ({ execute, release: () => undefined }) } })
    await mysqlAdapter.query('SELECT 1', params as unknown[])
    for await (const _row of mysqlAdapter.stream('SELECT 1', params as unknown[])) { /* no rows */ }

    expect(seen).toEqual([bound, bound, bound, bound])
    expect(bindCalendarDates(undefined)).toBeUndefined()

    day.setUTCHours(14, 30)
    expect(bindCalendarDates([day])[0]).toBe(day)
  })
})

describe('calendarDateToUtc', () => {
  it('refuses what is not a real date', () => {
    for (const text of ['', '2026-02-29', '2026-13-01', '2026-12-00', '2026-12-23 00:00:00', '12026-12-23']) {
      expect(calendarDateToUtc(text)).toBeNull()
    }
  })
})

describe('adapter wiring', () => {
  const cfg = (type: string, options: Record<string, unknown> = {}): DataSourceConfig => ({
    id: 's', name: 's', type, connection: { host: 'db', database: 'ERP' }, credentials: { username: 'u', password: 'p' }, options,
  } as DataSourceConfig)

  it('gives the parser to the external pool and leaves the process-wide one alone', async () => {
    const before = pg.types.getTypeParser(1082, 'text')
    const seen: Array<Record<string, unknown>> = []
    const spy = vi.spyOn(pg, 'Pool').mockImplementation(((config: Record<string, unknown>) => {
      seen.push(config)
      return { query: async () => ({ rows: [] }), end: async () => undefined, on: () => undefined }
    }) as never)
    await new PostgresAdapter(cfg('postgres')).connect()
    spy.mockRestore()
    expect(seen[0].types).toBe(externalPgTypes)
    expect(pg.types.getTypeParser(1082, 'text')).toBe(before)
  })

  const ownCast = () => null
  it.each([
    [{}, true], [{ dateStrings: false }, true], [{ dateStrings: ['DATETIME'] }, true], [{ typeCast: true }, true],
    [{ dateStrings: true }, false], [{ dateStrings: ['DATE'] }, false], [{ typeCast: false }, false], [{ typeCast: ownCast }, false],
  ] as Array<[Record<string, unknown>, boolean]>)('with options %o the MySQL cast is installed: %s', async (options, installed) => {
    const seen: Array<Record<string, unknown>> = []
    const spy = vi.spyOn(mysql, 'createPool').mockImplementation((config) => {
      seen.push(config)
      return { getConnection: async () => ({ ping: async () => undefined, release: () => undefined }), end: async () => undefined }
    })
    await new MySQLAdapter(cfg('mysql', options)).connect()
    spy.mockRestore()
    expect(seen[0].typeCast).toBe(installed ? castMySQLCalendarDate : options.typeCast)
  })
})
