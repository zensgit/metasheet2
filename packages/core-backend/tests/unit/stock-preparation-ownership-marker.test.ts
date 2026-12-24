/**
 * The plugin's column stanza survives a field-settings save and a field config revert
 * (src/multitable/stock-preparation-ownership-marker.ts). Every value is synthetic.
 */
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { applyConfigRevert, computeRevertPreview, fieldRevertPropertyKeepingLock } from '../../src/multitable/config-restore'
import {
  STOCK_PREP_OWNERSHIP_MARKER_KEYS,
  carryStockPrepOwnershipMarkers,
  hasStockPrepOwnershipMarker,
} from '../../src/multitable/stock-preparation-ownership-marker'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../src', rel), 'utf8').replace(/\r\n/g, '\n')
const human = { ownership: 'human_preserved', preserveOnRefresh: true, optionSource: { type: 'config_info', key: 'k' } }
const packPlm = { ownership: 'plm_system', extension: true, packId: 'syn-pack' }

describe('carry: a stored stanza wins over whatever the body says', () => {
  it.each(STOCK_PREP_OWNERSHIP_MARKER_KEYS)('%s: omitted, cleared or changed', (key) => {
    const stored = { [key]: human, options: [] }
    const options = [{ value: 'a' }]
    expect(carryStockPrepOwnershipMarkers(stored, { options })).toEqual({ options, [key]: human })
    expect(carryStockPrepOwnershipMarkers(stored, { options, [key]: null })).toEqual({ options, [key]: human })
    expect(carryStockPrepOwnershipMarkers(stored, { [key]: packPlm })).toEqual({ [key]: human })
    expect(carryStockPrepOwnershipMarkers(JSON.stringify(stored), {})).toEqual({ [key]: human })
  })
  it('keeps a customer pack stanza whole, on a copy', () => {
    const stored = { stockPreparation: packPlm }
    const out = carryStockPrepOwnershipMarkers(stored, {})
    expect(out).toEqual(stored)
    expect(out.stockPreparation).not.toBe(packPlm)
  })
  it('no stored stanza: the caller\'s object comes back untouched', () => {
    const next = { a: 1, stockPreparation: human }
    for (const stored of [{}, { b: 2 }, null, undefined, 'not json', [], { stockPreparation: undefined }]) {
      expect(carryStockPrepOwnershipMarkers(stored, next)).toBe(next)
      expect(hasStockPrepOwnershipMarker(stored)).toBe(false)
    }
  })
})

describe('config revert', () => {
  const rev = (before: Record<string, unknown>) => ({
    id: 'rev_syn', sheet_id: 'sheet_x', entity_type: 'field' as const, entity_id: 'fld_x', action: 'update' as const,
    before, after: {}, changed_keys: ['property'],
  })
  it('a revision without the stanza cannot drop it; a lost stanza can come back from a revision', () => {
    expect(fieldRevertPropertyKeepingLock({ stockPreparation: human }, { a: 1 })).toEqual({ a: 1, stockPreparation: human })
    expect(fieldRevertPropertyKeepingLock({ stockPreparation: human }, null)).toEqual({ stockPreparation: human })
    const recorded = { stockPreparation: human }
    expect(fieldRevertPropertyKeepingLock({ options: [] }, recorded)).toBe(recorded)
  })
  it('the preview and the write agree', async () => {
    const stored = { options: [{ value: 'b' }], stockPreparation: human }
    const expected = { options: [{ value: 'a' }], stockPreparation: human }
    const before = { property: { options: [{ value: 'a' }] } }
    expect(computeRevertPreview(rev(before), { property: stored }).target.property).toEqual(expected)
    const writes: unknown[][] = []
    await applyConfigRevert(async (sql, params) => {
      if (sql.startsWith('SELECT property FROM meta_fields')) return { rows: [{ property: stored }] }
      if (sql.startsWith('UPDATE meta_fields')) writes.push(params)
      return { rows: [] }
    }, rev(before))
    const written = writes[0].find((p) => typeof p === 'string' && p.startsWith('{'))
    expect(JSON.parse(String(written))).toEqual(expected)
  })
})

it('PATCH /fields carries the stored stanza before the lock, switch and band rules', () => {
  expect(read('routes/univer-meta.ts')).toContain('const normalizedNextProperty = carryStockPrepOwnershipMarkers(row.property, sanitizedNextProperty)')
})
