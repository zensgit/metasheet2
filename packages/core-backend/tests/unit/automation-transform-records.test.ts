/**
 * iPaaS S4-a — `transform_records`: the closed config, the eight functions through the pipelines' real engine, all or
 * nothing, and the engine file staying a pure function (ADR adr-ipaas-steps-s1-s4-20261116 §6.1, §6.2). Synthetic.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadTransformRecord } from '../../src/integration/transform-engine-loader'
import {
  parsePersistedTransformRecordsConfig,
  parseTransformRecordsConfig,
  TRANSFORM_FUNCTION_ARGS,
  transformRows,
  transformSourceColumns,
  transformTooLarge,
  type TransformRecordFn,
  type TransformRecordsConfig,
} from '../../src/multitable/automation-transform-records'

type Json = Record<string, unknown>
const raw = (fieldMappings: unknown, extra: Json = {}): Json => ({
  stepKey: 'shaped', source: { fromStep: 'list' }, mapping: { dialect: 'field_mappings_v1', fieldMappings }, ...extra,
})
const parse = (fieldMappings: unknown, extra: Json = {}): TransformRecordsConfig => {
  const parsed = parseTransformRecordsConfig(raw(fieldMappings, extra), 'config')
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.config
}
const errorOf = (config: unknown): string | null => {
  const parsed = parseTransformRecordsConfig(config, 'config')
  return 'error' in parsed ? parsed.error : null
}

let engine: TransformRecordFn
beforeAll(async () => { engine = await loadTransformRecord() })

describe('the functions, through the real engine', () => {
  const one = (value: unknown, fn: string, args?: Json, row: Json = {}) => transformRows(
    [{ a: value, ...row }], parse([{ sourceField: 'a', targetField: 'out', transform: [{ fn, ...(args ? { args } : {}) }] }]), engine,
  )
  it.each([
    ['trim', ' x ', undefined, 'x'],
    ['upper', 'ab', undefined, 'AB'],
    ['lower', 'AB', undefined, 'ab'],
    ['toNumber', '1,200.5', undefined, 1200.5],
    ['toDate', '2026-12-23T01:02:03Z', { format: 'date' }, '2026-12-23'],
    ['defaultValue', '', { value: 'none' }, 'none'],
    ['concat', 'x', { fields: ['b'], values: [7], separator: '-' }, 'x-y-7'],
    ['dictMap', 'k', { map: { k: 'mapped' } }, 'mapped'],
  ])('%s', (fn, value, args, out) => {
    expect(one(value, fn, args, { b: 'y' })).toEqual({ ok: true, rows: [{ out }] })
  })

  it('covers every function the config accepts, and the engine supports each', async () => {
    const { SUPPORTED_TRANSFORMS } = await import('../../../../plugins/plugin-integration-core/lib/transform-engine.cjs') as unknown as { SUPPORTED_TRANSFORMS: Set<string> }
    expect(Object.keys(TRANSFORM_FUNCTION_ARGS).sort()).toEqual([...SUPPORTED_TRANSFORMS].sort())
  })

  it('a constant, a default, and a missing value as null', () => {
    const config = parse([{ targetField: 'fixed', defaultValue: 5 }, { sourceField: 'a', targetField: 'b', defaultValue: 'd' }, { sourceField: 'a', targetField: 'c' }, { targetField: 'e', transform: [{ fn: 'trim' }] }])
    expect(transformRows([{ a: null }], config, engine)).toStrictEqual({ ok: true, rows: [{ fixed: 5, b: 'd', c: null, e: null }] })
  })

  it('one bad row fails them all, naming rows and targets but no value', () => {
    const config = parse([{ sourceField: 'a', targetField: 'n', transform: [{ fn: 'toNumber' }] }, { sourceField: 'a', targetField: 'kept' }])
    const result = transformRows([{ a: '1' }, { a: 'SENTINEL' }, { a: '3' }, { a: 'SENTINEL' }], config, engine)
    expect(result).toEqual({ ok: false, failedRows: [2, 4], failedFields: ['n'] })
  })

  it.each<[string, Json[]]>([
    ['alone', []], ['before it becomes text again', [{ fn: 'trim' }]], ['before it is looked up', [{ fn: 'dictMap', args: { map: { '9007199254740992': 'another' }, defaultValue: '-' } }]],
  ])('fails a whole number too long to keep every digit, %s', (_name, after) => {
    const config = parse([{ sourceField: 'a', targetField: 'n', transform: [{ fn: 'toNumber' }, ...after] }, { sourceField: 'a', targetField: 'kept' }])
    expect(transformRows([{ a: '9007199254740991' }, { a: '9007199254740993' }], config, engine)).toEqual({ ok: false, failedRows: [2], failedFields: ['n'] })
  })

  it('fails a default that is too long to keep every digit', () => {
    const config = parse([{ sourceField: 'a', targetField: 'n', defaultValue: 2 ** 53 }, { sourceField: 'a', targetField: 'kept' }])
    expect(transformRows([{ a: '1' }, { a: null }], config, engine)).toEqual({ ok: false, failedRows: [2], failedFields: ['n'] })
  })

  it('turns a negative zero into zero, which a later step can use', () => {
    expect(transformRows([{ a: '-0.00' }], parse([{ sourceField: 'a', targetField: 'b', transform: [{ fn: 'toNumber' }] }]), engine)).toStrictEqual({ ok: true, rows: [{ b: 0 }] })
  })

  it.each<[string, unknown[], Json, boolean]>([
    ['one long cell repeated in one concat', [{ targetField: 'b', transform: [{ fn: 'concat', args: { fields: Array(200).fill('a') } }] }], { a: 'x'.repeat(100_000) }, true],
    ['a concat that grows on itself', [{ sourceField: 'a', targetField: 'b', transform: Array(8).fill({ fn: 'concat', args: { fields: Array(5).fill('a') } }) }], { a: 'x'.repeat(100_000) }, true],
    ['long constants', Array.from({ length: 64 }, (_, i) => ({ targetField: `b${i}`, transform: Array(8).fill({ fn: 'concat', args: { values: Array(200).fill('x'.repeat(1000)) } }) })), {}, true],
    ['a long separator', Array.from({ length: 64 }, (_, i) => ({ targetField: `b${i}`, transform: Array(8).fill({ fn: 'concat', args: { separator: 'x'.repeat(1000), fields: Array(200).fill('a') } }) })), { a: '1' }, true],
    ['many copies of a long cell', Array.from({ length: 64 }, (_, i) => ({ sourceField: 'a', targetField: `b${i}` })), { a: 'x'.repeat(1_000_000) }, true],
    ['a full-size cell through all eight functions', [{ sourceField: 'a', targetField: 'b', transform: Array(8).fill({ fn: 'trim' }) }], { a: 'x'.repeat(1024 * 1024) }, false],
    ['a long separator between blanks', Array.from({ length: 64 }, (_, i) => ({ targetField: `b${i}`, transform: Array(8).fill({ fn: 'concat', args: { separator: 'x'.repeat(1000), fields: Array(200).fill('a') } }) })), { a: ' ' }, false],
    ['one long blank cell read again and again', Array.from({ length: 64 }, (_, i) => ({ targetField: `b${i}`, transform: [{ fn: 'concat', args: { fields: Array(200).fill('a') } }] })), { a: ' '.repeat(100_000) }, true],
    ['ordinary rows', [{ sourceField: 'a', targetField: 'b', transform: [{ fn: 'concat', args: { fields: ['c'], separator: ' / ' } }] }], { a: 'x', c: 'y' }, false],
  ])('knows from the lengths alone whether the work is too large: %s', (_name, mappings, row, expected) => {
    expect(transformTooLarge([row], parse(mappings))).toBe(expected)
  })

  it('counts a date for more than its few characters', () => {
    const dates = (times: number) => parse(Array.from({ length: 64 }, (_, i) => ({ sourceField: 'a', targetField: `b${i}`, transform: Array(times).fill({ fn: 'toDate' }) })))
    const rows = Array(99).fill({ a: '2026-12-25 16:30:05' }) as Json[]
    expect([transformTooLarge(rows, dates(1)), transformTooLarge(rows, dates(8))]).toEqual([false, true])
  })

  it('hands the engine rows without a prototype', () => {
    const seen: unknown[] = []
    transformRows([{ a: 1 }], parse([{ sourceField: 'a', targetField: 'b' }]), (row) => { seen.push(Object.getPrototypeOf(row)); return { ok: true, value: {}, errors: [] } })
    expect(seen).toEqual([null])
  })
})

// The engine alone would read text without a zone in the server's own, and CI runs in UTC, where that does not show.
describe.each(['UTC', 'Asia/Shanghai', 'America/Los_Angeles'])('a date, on a server in %s', (tz) => {
  const original = process.env.TZ
  beforeEach(() => { process.env.TZ = tz })
  afterAll(() => {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
    vi.unstubAllEnvs()
  })
  const date = (value: unknown, format?: string) => {
    const result = transformRows([{ a: value }], parse([{ sourceField: 'a', targetField: 'b', transform: [{ fn: 'toDate', ...(format ? { args: { format } } : {}) }] }]), engine)
    return result.ok ? result.rows[0].b : 'refused'
  }

  it.each<[unknown, unknown, unknown]>([
    ['2026-12-25', '2026-12-25', '2026-12-25 00:00:00'],
    ['2026/12/5', '2026-12-05', '2026-12-05 00:00:00'],
    ['2026.12.25', '2026-12-25', '2026-12-25 00:00:00'],
    ['2026年12月25日 9:30', '2026-12-25', '2026-12-25 09:30:00'],
    ['2026-12-25 23:30:05', '2026-12-25', '2026-12-25 23:30:05'],
    ['2026-12-25T23:30:05.123', '2026-12-25', '2026-12-25 23:30:05.123'],
    [' 20261225 ', '2026-12-25', '2026-12-25 00:00:00'],
    [20261225, '2026-12-25', '2026-12-25 00:00:00'],
    ['20261225 16:30:05', '2026-12-25', '2026-12-25 16:30:05'],
    ['20261225163005', '2026-12-25', '2026-12-25 16:30:05'],
    [20261225163005, '2026-12-25', '2026-12-25 16:30:05'],
    ['202612251630', '2026-12-25', '2026-12-25 16:30:00'],
    // What many an ERP keeps for "no date". Shanghai was 8:05:43 ahead then, which no offset can say.
    ['1900-01-01 00:00:00', '1900-01-01', '1900-01-01 00:00:00'],
    ['1899-12-31T16:00:00Z', '1900-01-01', '1899-12-31T16:00:00.000Z'],
    // A moment is the day it is in the business timezone, wherever the server stands, and stays that moment.
    ['2026-12-25T16:30:05.000Z', '2026-12-26', '2026-12-26 00:30:05+08:00'],
    ['2026-12-25 23:30:05+08:00', '2026-12-25', '2026-12-25 23:30:05+08:00'],
    ['2026-12-25 16:30:05.25+00', '2026-12-26', '2026-12-26 00:30:05.250+08:00'],
    [1766620800000, '2025-12-25', '2025-12-25 08:00:00+08:00'],
    // A BIGINT comes as text.
    ['1766620800000', '2025-12-25', '2025-12-25 08:00:00+08:00'],
    [123456789012, '1973-11-30', '1973-11-30 05:33:09.012+08:00'],
    // Finer than a millisecond is cut; rounded, both would be the next day.
    ['2026-12-25 23:59:59.9999999', '2026-12-25', '2026-12-25 23:59:59.999'],
    ['2026-12-25T15:59:59.999999Z', '2026-12-25', '2026-12-25 23:59:59.999+08:00'],
    [null, null, null], ['', '', ''], ['  ', '', ''],
  ])('%j', (value, day, moment) => {
    expect([date(value, 'date'), date(value, 'datetime'), date(value)]).toEqual([day, moment, moment])
  })

  it.each([
    ['产品 12'], ['2026-02-30'], ['20261301'], [20260230], [1766620800000.5],
    // Days since 1900, seconds since 1970, and no clock time.
    [46016], [1766620800], [0], ['20261301163005'], [99999999999999],
    // A clock time that is none is not taken for a day of 1976 either.
    ['202602301630'], [202612252530],
    ['12/25/2026'], ['2026'], ['0000-00-00'], [true],
    ['2026-12-25 25:00'], ['2026-12-25 10:00:00+25:00'], ['9999-12-31T23:59:59.999Z'], [9e15],
  ])('%j is no date', (value) => {
    expect([date(value, 'date'), date(value, 'datetime')]).toEqual(['refused', 'refused'])
  })

  it('follows the deployment\'s own business timezone', () => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'America/New_York')
    expect([date('2026-12-25T01:00:00.000Z', 'date'), date('2026-12-25 23:30', 'date')]).toEqual(['2026-12-24', '2026-12-25'])
    // The clock is set back that night: twice half past one, an hour apart.
    expect([date('2026-11-01T05:30:00Z'), date('2026-11-01T06:30:00Z')]).toEqual(['2026-11-01 01:30:00-04:00', '2026-11-01 01:30:00-05:00'])
    // There it is still the year before the first one.
    expect([date('0001-01-01T00:00:00Z', 'date'), date('0001-01-01T00:00:00Z'), date('0001-01-02T00:00:00Z', 'date')]).toEqual(['refused', 'refused', '0001-01-01'])
    vi.unstubAllEnvs()
  })
})

describe('the closed config', () => {
  const mapped = (extra: Json) => raw([{ sourceField: 'a', targetField: 'b', ...extra }])
  it.each([
    ['not an object', 'text', 'must be an object'],
    ['an unknown key', raw([{ sourceField: 'a', targetField: 'b' }], { url: 'x' }), '.url is not an accepted key'],
    ['no name', raw([{ sourceField: 'a', targetField: 'b' }], { stepKey: undefined }), '.stepKey'],
    ['no source', raw([{ sourceField: 'a', targetField: 'b' }], { source: {} }), '.source must be'],
    ['a source with more', raw([{ sourceField: 'a', targetField: 'b' }], { source: { fromStep: 'list', withRow: 1 } }), '.source must be'],
    ['another dialect', { ...raw([]), mapping: { dialect: 'js', fieldMappings: [{ sourceField: 'a', targetField: 'b' }] } }, '.mapping must be'],
    ['no mapping', raw([]), '1 to 64'],
    ['65 mappings', raw(Array.from({ length: 65 }, (_, i) => ({ sourceField: 'a', targetField: `c${i}` }))), '1 to 64'],
    ['a nested target', mapped({ targetField: 'b.c' }), '.targetField'],
    ['a list target', mapped({ targetField: 'b[]' }), '.targetField'],
    ['a reserved target', mapped({ targetField: '__proto__' }), '.targetField'],
    ['a nested source', mapped({ sourceField: 'a.b' }), '.sourceField'],
    ['a reserved source', mapped({ sourceField: 'constructor' }), '.sourceField'],
    ['an unknown mapping key', mapped({ script: 'x' }), '.script is not an accepted key'],
    ['an object default', mapped({ defaultValue: {} }), '.defaultValue'],
    ['a long default', mapped({ defaultValue: 'x'.repeat(1001) }), '.defaultValue'],
    ['nothing to put there', raw([{ targetField: 'b' }]), 'needs a sourceField'],
    ['nine functions', mapped({ transform: Array.from({ length: 9 }, () => ({ fn: 'trim' })) }), 'at most 8'],
    ['a function by name only', mapped({ transform: 'trim' }), '.transform must be a list'],
    ['an unknown function', mapped({ transform: [{ fn: 'eval' }] }), '.fn must be one of'],
    ['an inherited function name', mapped({ transform: [{ fn: 'toString' }] }), '.fn must be one of'],
    ['a stray function key', mapped({ transform: [{ fn: 'trim', type: 'upper' }] }), '.type is not an accepted key'],
    ['a stray argument', mapped({ transform: [{ fn: 'trim', args: { x: 1 } }] }), '.args.x is not valid for trim'],
    ['an inherited argument name', mapped({ transform: [{ fn: 'trim', args: { valueOf: 1 } }] }), '.args.valueOf is not valid'],
    ['a nested concat field', mapped({ transform: [{ fn: 'concat', args: { fields: ['a.b'] } }] }), '.args.fields is not valid'],
    ['201 map entries', mapped({ transform: [{ fn: 'dictMap', args: { map: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, 1])) } }] }), '.args.map is not valid'],
    ['an object in a map', mapped({ transform: [{ fn: 'dictMap', args: { map: { k: {} } } }] }), '.args.map is not valid'],
    ['dictMap without a map', mapped({ transform: [{ fn: 'dictMap' }] }), '.args.map is required'],
    ['a target used twice', raw([{ sourceField: 'a', targetField: 'b' }, { sourceField: 'c', targetField: 'b' }]), 'used twice'],
  ])('refuses %s', (_name, config, needle) => {
    expect(errorOf(config)).toContain(needle)
  })

  it('writes the output columns itself, and a stored config must still carry them', () => {
    const config = parse([{ sourceField: 'a', targetField: 'b' }], { output: { columns: ['forged'] } })
    expect(config.output).toEqual({ columns: ['b'] })
    expect(parsePersistedTransformRecordsConfig(config)).toEqual(config)
    expect(parsePersistedTransformRecordsConfig({ ...config, output: { columns: ['forged'] } })).toBeNull()
    expect(parsePersistedTransformRecordsConfig({ ...config, output: undefined })).toBeNull()
  })

  it('names every column it reads, those inside concat included', () => {
    const config = parse([{ sourceField: 'a', targetField: 'b', transform: [{ fn: 'trim' }, { fn: 'concat', args: { fields: ['c', 'd'] } }] }])
    expect(transformSourceColumns(config).map(({ column }) => column)).toEqual(['a', 'c', 'd'])
  })
})

it('the engine file has no imports and touches nothing outside its arguments', () => {
  const source = readFileSync(path.join(__dirname, '../../../../plugins/plugin-integration-core/lib/transform-engine.cjs'), 'utf8')
  const IMPURE = /\brequire\s*\(|\bimport\b|\bprocess\b|\bglobalThis\b|\bfetch\b|\beval\b|\bFunction\s*\(/
  expect(source).not.toMatch(IMPURE)
  expect("const fs = require('fs')").toMatch(IMPURE)
})
