import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cellInputError } from '../../src/multitable/cell-input'
import { assertLinkValueReferences, preflightPartialCellWrites } from '../../src/multitable/link-value-references'
import type { ObjectOrgQuery } from '../../src/org/object-org'
import { assertSheetReferences, CrossOrgReferenceError } from '../../src/org/reference-wall'

vi.mock('../../src/org/multi-org-mode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/org/multi-org-mode')>()),
  isMultiOrgStrict: () => true,
}))
vi.mock('../../src/org/reference-wall', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/org/reference-wall')>()),
  assertSheetReferences: vi.fn(),
}))

type Check = (cells: unknown[]) => Promise<unknown>

const recordSheets: Record<string, string> = { rec_a: 'target', rec_b: 'target', rec_elsewhere: 'elsewhere' }
let lookups: string[][] = []

// Refuses NUL in any parameter, as PostgreSQL does.
const query = (async (sql: string, params: unknown[]) => {
  if (params.flat().some(param => String(param).includes('\0'))) {
    throw new Error('invalid byte sequence for encoding "UTF8": 0x00')
  }
  if (sql.includes('FROM meta_fields')) {
    return { rows: [{ id: 'link', type: 'link', property: { foreignSheetId: 'target' } }] }
  }
  if (sql.includes('SELECT id, data')) return { rows: [] }
  const ids = params[0] as string[]
  lookups.push(ids)
  return { rows: ids.filter(id => recordSheets[id]).map(id => ({ id, sheet_id: recordSheets[id] })) }
}) as unknown as ObjectOrgQuery

const preflight = (source: 'rest' | 'restore'): Check => cells => preflightPartialCellWrites(
  query,
  'sheet',
  new Map(cells.map((value, row) => [`row_${row}`, [{ fieldId: 'link', value }]])),
  source,
)
const toRecords = (cells: unknown[]) => cells.map(link => ({ link }))

beforeEach(() => {
  lookups = []
  vi.mocked(assertSheetReferences).mockReset()
})

describe.each<[string, Check]>([
  ['REST partialSuccess', preflight('rest')],
  ['XLSX import', cells => assertLinkValueReferences(query, 'sheet', toRecords(cells), [], undefined, [], true)],
])('%s preflight', (_path, check) => {
  it.each<[string, unknown, string[]]>([
    ['mixed', ['rec_a', 'rec_bad\0'], ['rec_a', 'rec_b']],
    ['JSON-escaped', JSON.stringify(['rec_a', 'rec_bad\0']), ['rec_a', 'rec_b']],
    ['NUL-only', ['rec_bad\0'], ['rec_b']],
  ])('leaves the NUL id of a %s cell to its row and checks every other id', async (_cell, bad, checked) => {
    const good = ['rec_b']
    await check([bad, good])

    expect(lookups).toEqual([checked])
    expect(assertSheetReferences).toHaveBeenCalledWith(query, { sheetId: 'sheet' }, ['target'], [])
    expect(cellInputError('link', bad)).toBe('Value contains a null character')
    expect(cellInputError('link', good)).toBeNull()
  })

  it.each(['rec_missing', 'rec_elsewhere'])('refuses the whole batch for %s beside a NUL id', async id => {
    const ids = ['rec_a', 'rec_bad\0', id]
    for (const cell of [ids, JSON.stringify(ids)]) {
      await expect(check([cell, ['rec_b']])).rejects.toBeInstanceOf(CrossOrgReferenceError)
    }
  })

  it('refuses the whole batch when the linked sheet is in another organization', async () => {
    vi.mocked(assertSheetReferences).mockRejectedValueOnce(new CrossOrgReferenceError())
    await expect(check([['rec_a', 'rec_bad\0'], ['rec_b']])).rejects.toBeInstanceOf(CrossOrgReferenceError)
  })
})

it.each<[string, Check]>([
  ['restore preflight', preflight('restore')],
  ['ordinary write', cells => assertLinkValueReferences(query, 'sheet', toRecords(cells))],
])('%s still queries every id', async (_path, check) => {
  await expect(check([['rec_a', 'rec_bad\0'], ['rec_b']])).rejects.toThrow('invalid byte sequence')
})
