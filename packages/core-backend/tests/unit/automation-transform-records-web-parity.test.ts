/**
 * iPaaS S4-c — server ⟷ web parity for transform_records.
 *
 * BOTH parsers are imported live. Every function and every argument has one accept and one reject,
 * and the two sides must answer with the same bytes. The column check is not exported on the server;
 * the six lines at the end of gateCallConnectionSave are repeated here (same pattern as serverGap in
 * automation-call-connection-web-parity.test.ts) and compared to the web helper.
 */
import { describe, expect, it } from 'vitest'

import { ROW_INPUT_PREVIEW_ONLY } from '../../src/multitable/automation-call-connection-save'
import {
  parseTransformRecordsConfig as parseServer,
  transformSourceColumns as columnsServer,
  type TransformRecordsConfig,
} from '../../src/multitable/automation-transform-records'
import { YIDA_SHEET_SOURCE_FIELD_TYPES } from '../../src/integration/yida-sheet-source'
// LIVE import of the web module across the package boundary (apps/web is not a dependency).
// eslint-disable-next-line import/no-relative-packages
import {
  PICKED_ROW_FIELD_TYPES,
  ROW_INPUT_PREVIEW_ONLY_MESSAGE,
} from '../../../../apps/web/src/multitable/callConnectionAuthoring'
// eslint-disable-next-line import/no-relative-packages
import {
  checkTransformColumns,
  parseTransformRecordsConfig as parseWeb,
  transformSourceColumns as columnsWeb,
} from '../../../../apps/web/src/multitable/transformRecordsAuthoring'

const PATH = 'actions[1].config'

function answer(parsed: { config: TransformRecordsConfig } | { error: string }): string {
  return 'error' in parsed ? parsed.error : JSON.stringify(parsed.config)
}

function expectSame(config: unknown): { config: TransformRecordsConfig } | { error: string } {
  const web = parseWeb(config, PATH)
  const server = parseServer(config, PATH)
  expect(answer(web)).toBe(answer(server))
  if ('config' in server && 'config' in web) {
    expect(columnsWeb(web.config)).toEqual(columnsServer(server.config))
  }
  return server
}

function expectAccept(config: unknown): TransformRecordsConfig {
  const parsed = expectSame(config)
  expect(parsed, JSON.stringify(parsed)).not.toHaveProperty('error')
  return (parsed as { config: TransformRecordsConfig }).config
}

function expectReject(config: unknown, snippet: string): void {
  const parsed = expectSame(config)
  expect(parsed).toHaveProperty('error')
  expect((parsed as { error: string }).error).toContain(snippet)
}

function mapping(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stepKey: 'tidy',
    source: { fromStep: 'orders' },
    mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ sourceField: 'qty', targetField: 'qty', ...extra }] },
  }
}

function fn(name: string, args?: Record<string, unknown>): Record<string, unknown> {
  return mapping({ transform: [args === undefined ? { fn: name } : { fn: name, args }] })
}

/** The column half of gateCallConnectionSave, using the server's own column walk. */
function serverColumnMessage(
  path: string,
  config: TransformRecordsConfig,
  sourceColumns: readonly string[] | undefined,
  rowColumns: readonly string[],
): string | null {
  const twice = rowColumns.find((column) => sourceColumns?.includes(column))
  if (twice !== undefined) return `${path}.source.withRow: the picked row and the source step both have a column ${twice}`
  const unknown = columnsServer(config).find(({ column }) => !sourceColumns?.includes(column) && !rowColumns.includes(column))
  if (!unknown) return null
  return `${path}${unknown.at} names a column the source step does not have`
}

function expectColumns(
  config: unknown,
  sourceColumns: readonly string[] | undefined,
  rowColumns: readonly string[],
  snippet: string | null,
): void {
  const parsed = expectAccept(config)
  const expected = serverColumnMessage(PATH, parsed, sourceColumns, rowColumns)
  const got = checkTransformColumns(PATH, parsed, sourceColumns, rowColumns)
  expect(got?.message ?? null).toBe(expected)
  if (snippet === null) expect(expected).toBeNull()
  else expect(expected).toContain(snippet)
}

describe('transform_records web parity', () => {
  it('accepts and rejects every function and every argument', () => {
    for (const name of ['trim', 'upper', 'lower', 'toNumber'] as const) {
      expectAccept(fn(name))
      expectAccept(fn(name, {}))
      expectReject(fn(name, { format: 'date' }), `.args.format is not valid for ${name}`)
    }

    expectAccept(fn('toDate', { format: 'date' }))
    expectAccept(fn('toDate', { format: 'datetime' }))
    expectReject(fn('toDate', { format: 'time' }), '.args.format is not valid for toDate')

    for (const value of ['1', 1, true, false, null]) {
      const parsed = expectAccept(fn('defaultValue', { value }))
      expect(parsed.mapping.fieldMappings[0].transform?.[0].args?.value).toBe(value)
    }
    expectReject(fn('defaultValue', {}), '.args.value is required for defaultValue')
    expectReject(fn('defaultValue', { value: { nested: 1 } }), '.args.value is not valid for defaultValue')
    expectReject(fn('defaultValue', { value: 'x'.repeat(1001) }), '.args.value is not valid for defaultValue')
    expectAccept(fn('defaultValue', { value: 'x'.repeat(1000) }))

    expectAccept(fn('concat', { fields: ['qty', 'orderNo'] }))
    expectReject(fn('concat', { fields: ['bad-name'] }), '.args.fields is not valid for concat')
    expectReject(fn('concat', { fields: ['constructor'] }), '.args.fields is not valid for concat')
    expectReject(fn('concat', { fields: Array.from({ length: 201 }, (_, index) => `c${index}`) }), '.args.fields is not valid for concat')

    const mixed = expectAccept(fn('concat', { values: ['1', 1, true, false, null] }))
    expect(mixed.mapping.fieldMappings[0].transform?.[0].args?.values).toEqual(['1', 1, true, false, null])
    expectReject(fn('concat', { values: [{ nested: 1 }] }), '.args.values is not valid for concat')
    expectReject(fn('concat', { values: ['x'.repeat(1001)] }), '.args.values is not valid for concat')

    expectAccept(fn('concat', { separator: '-' }))
    expectAccept(fn('concat', { separator: '' }))
    expectReject(fn('concat', { separator: 1 }), '.args.separator is not valid for concat')
    expectReject(fn('concat', { separator: 'x'.repeat(1001) }), '.args.separator is not valid for concat')

    expectAccept(fn('concat', { includeCurrent: false }))
    expectAccept(fn('concat', { includeCurrent: true }))
    expectReject(fn('concat', { includeCurrent: 'false' }), '.args.includeCurrent is not valid for concat')

    const lookedUp = expectAccept(fn('dictMap', { map: { a: '1', b: 1, c: true, d: null } }))
    expect(lookedUp.mapping.fieldMappings[0].transform?.[0].args?.map).toEqual({ a: '1', b: 1, c: true, d: null })
    expectReject(fn('dictMap', {}), '.args.map is required for dictMap')
    expectReject(fn('dictMap', { map: ['a'] }), '.args.map is not valid for dictMap')
    expectReject(fn('dictMap', { map: { ['x'.repeat(1001)]: 'a' } }), '.args.map is not valid for dictMap')
    expectReject(fn('dictMap', { map: { a: { nested: 1 } } }), '.args.map is not valid for dictMap')
    expectAccept(fn('dictMap', { map: { a: 'keep' }, defaultValue: null }))
    expectReject(fn('dictMap', { map: { a: 'keep' }, defaultValue: { nested: 1 } }), '.args.defaultValue is not valid for dictMap')

    const walked = expectAccept(fn('concat', { fields: ['orderNo'] }))
    expect(columnsServer(walked)).toEqual([
      { column: 'qty', at: '.mapping.fieldMappings[0].sourceField' },
      { column: 'orderNo', at: '.mapping.fieldMappings[0].transform[0].args.fields' },
    ])
  })

  it('refuses a config the server refuses, and writes output without echoing it back', () => {
    expectReject(null, ' must be an object')
    expectReject({ ...mapping(), payload: 1 }, '.payload is not an accepted key')
    expectReject({ ...mapping(), stepKey: '1bad' }, '.stepKey must start with a letter')
    expectAccept({ ...mapping(), stepKey: 'constructor' })
    expectReject({ ...mapping(), source: { fromStep: 'orders', withRow: false } }, '.source must be')
    expectAccept({ ...mapping(), source: { fromStep: 'orders', withRow: true } })
    expectAccept({ ...mapping(), onError: 'continue' })
    expectReject({ ...mapping(), onError: 'ignore' }, '.onError must be')
    expectReject({ ...mapping(), mapping: { dialect: 'other', fieldMappings: [{ targetField: 'qty', defaultValue: null }] } }, '.mapping must be')
    expectReject({ ...mapping(), mapping: { dialect: 'field_mappings_v1', fieldMappings: [] } }, 'fieldMappings must have')
    expectReject(
      {
        stepKey: 'tidy',
        source: { fromStep: 'orders' },
        mapping: {
          dialect: 'field_mappings_v1',
          fieldMappings: Array.from({ length: 65 }, (_, index) => ({ targetField: `c${index}`, defaultValue: null })),
        },
      },
      'fieldMappings must have',
    )
    expectReject(
      {
        stepKey: 'tidy',
        source: { fromStep: 'orders' },
        mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ targetField: 'qty', defaultValue: null }, { targetField: 'qty', defaultValue: 1 }] },
      },
      '.mapping.fieldMappings[1].targetField is used twice',
    )
    expectReject(mapping({ targetField: 'bad-name', sourceField: undefined }), '.targetField must start')
    expectReject({ ...mapping(), mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ targetField: 'qty', sourceField: 'bad-name' }] } }, '.sourceField must be a column')
    expectReject(mapping({ note: true }), '.note is not an accepted key')
    expectReject(mapping({ defaultValue: { nested: 1 } }), '.defaultValue must be')
    expectReject(mapping({ transform: Array.from({ length: 9 }, () => ({ fn: 'trim' })) }), '.transform must be a list')
    expectReject(mapping({ transform: [{ fn: 'reverse' }] }), '.fn must be one of')
    expectReject(mapping({ transform: [{ fn: 'trim', args: [] }] }), '.args must be an object')
    expectReject(
      { stepKey: 'tidy', source: { fromStep: 'orders' }, mapping: { dialect: 'field_mappings_v1', fieldMappings: [{ targetField: 'qty' }] } },
      'needs a sourceField, a defaultValue or a transform',
    )

    const stamped = expectAccept({ ...mapping(), output: { columns: ['nope'] } })
    expect(stamped.output.columns).toEqual(['qty'])
    expect(JSON.stringify(stamped)).not.toContain('nope')
  })

  it('names a missing column and a picked-row clash the same way the save gate does', () => {
    const used = mapping()
    expectColumns(used, ['qty', 'orderNo'], [], null)
    expectColumns(used, ['orderNo'], [], 'fieldMappings[0].sourceField names a column the source step does not have')
    expectColumns(used, undefined, [], 'names a column the source step does not have')
    expectColumns(
      { ...mapping(), source: { fromStep: 'orders', withRow: true } },
      ['qty', 'orderNo'],
      ['orderNo'],
      '.source.withRow: the picked row and the source step both have a column orderNo',
    )
    expectColumns(
      { ...mapping({ sourceField: 'bonus' }), source: { fromStep: 'orders', withRow: true } },
      ['qty'],
      ['bonus'],
      null,
    )
    expectColumns(mapping({ sourceField: 'bonus' }), ['qty'], [], 'names a column the source step does not have')
    const viaConcat = fn('concat', { fields: ['bonus'] })
    expectColumns(viaConcat, ['qty'], [], '.transform[0].args.fields names a column the source step does not have')
    expectColumns({ ...viaConcat, source: { fromStep: 'orders', withRow: true } }, ['qty'], ['bonus'], null)
  })

  it('uses the sheet field types a picked row may name, and the preview-only sentence', () => {
    expect([...PICKED_ROW_FIELD_TYPES].sort()).toEqual([...YIDA_SHEET_SOURCE_FIELD_TYPES].sort())
    expect(PICKED_ROW_FIELD_TYPES.has('boolean')).toBe(true)
    expect(PICKED_ROW_FIELD_TYPES.has('user')).toBe(false)
    expect(ROW_INPUT_PREVIEW_ONLY_MESSAGE).toBe(ROW_INPUT_PREVIEW_ONLY.message)
    expect(ROW_INPUT_PREVIEW_ONLY_MESSAGE).toBe('a rule that reads from a picked row can only be previewed; save it switched off')
  })
})
