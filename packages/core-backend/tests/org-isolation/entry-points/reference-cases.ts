/**
 * MO-H2: the requests that follow a reference from one sheet to another, or are given one: the records a link field
 * offers, a mirror written across two bases, a formula tried out and a grouping of a sheet. Asked as sealed-writes.ts
 * says; as in multitable-writes.ts, no refusal is named.
 */
import { randomUUID } from 'node:crypto'
import { idOf, type SealedWrite } from './sealed-writes'
import { once, type MultitableRead } from './multitable-objects'
import { M, ownBase, ownSheet, sheetIn, withAliases, write, type Own } from './multitable-writes'
import { rowsOf } from './state'

const MIRROR_SWITCH = 'MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE'

const insertLink = (id: string, sheet: string, property: unknown): [string, unknown[]] =>
  [`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $1, 'link', $3, 50)`, [id, sheet, property]]

/** A sheet with a link field into another sheet of its base. */
const linkedSheet: Own = async (fx, set) => {
  const [near, far] = [await ownSheet(fx, set), await ownSheet(fx, set)]
  const field = randomUUID()
  await fx.db.query(...insertLink(field, near.sheet!, { foreignSheetId: far.sheet, foreignBaseId: idOf(fx, set, 'base') }))
  return { ...near, field }
}

/** The same across two bases of one owner, with the mirror in `sheet` and the edge kept by the field `forward`. */
const mirroredSheets: Own = async (fx, set) => {
  const near = await ownSheet(fx, set)
  const { base: targetBase } = await ownBase(fx, set)
  const far = await sheetIn(fx, set, targetBase!)
  const [forward, mirror] = [randomUUID(), randomUUID()]
  await fx.db.query(...insertLink(forward, far.sheet!, {
    foreignSheetId: near.sheet, foreignBaseId: idOf(fx, set, 'base'), twoWay: true, mirrorFieldId: mirror,
  }))
  await fx.db.query(...insertLink(mirror, near.sheet!, {
    foreignSheetId: far.sheet, foreignBaseId: targetBase, twoWay: true, mirrorFieldId: forward, mirrorOf: forward,
  }))
  return { sheet: near.sheet!, record: near.record!, field: mirror, forward, targetBase: targetBase!, foreignRecord: far.record! }
}

export const REFERENCE_READS: Readonly<Record<string, MultitableRead>> = {
  [`GET ${M}/fields/:fieldId/link-options`]: { objects: once('linkedSheet', linkedSheet) },
}

export const REFERENCE_WRITES: Readonly<Record<string, SealedWrite>> = withAliases({
  [`POST ${M}/crossbase/mirror-link`]: write({
    objects: mirroredSheets,
    state: rowsOf('meta_links', 'field_id', 'forward'),
    prepare: async () => { process.env[MIRROR_SWITCH] = 'true' },
    restore: async () => { delete process.env[MIRROR_SWITCH] },
    body: (_fx, _set, { ids }) => ({
      sheetId: ids.sheet, recordId: ids.record, fieldId: ids.field, action: 'add', foreignRecordId: ids.foreignRecord, targetBaseId: ids.targetBase,
    }),
    shows: (rows, sent) => rows.some(row => row.foreign_record_id === sent.recordId && row.record_id === sent.foreignRecordId),
  }),
  [`POST ${M}/dashboard/query`]: write({
    objects: ownSheet,
    state: rowsOf('meta_records', 'id', 'record'),
    body: (_fx, _set, { ids }) =>
      ({ sheetId: ids.sheet, widgets: [{ title: 'grouped', chartType: 'bar', groupByFieldId: ids.field, metric: 'count' }] }),
    // What the one record of the sheet says is a group of the answer.
    answers: () => '"spare"',
  }),
  [`POST ${M}/sheets/:sheetId/formula/dry-run`]: write({
    state: rowsOf('meta_sheets', 'id', 'sheet'),
    body: () => ({ expression: '6 * 7' }),
    answers: () => '42',
  }),
})
