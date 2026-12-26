import { randomUUID } from 'node:crypto'
import { isManualSupplementRow } from './stock-preparation-manual-rows'
import type { ManualRowsQueryFn, ManualRowsSheet } from './stock-preparation-manual-rows-gate'

export type ManualParentRef = { kind: 'new' } | { kind: 'parent'; id: string } | { kind: 'record'; id: string }
export type ManualParentBinding = {
  ref: ManualParentRef
  actorId: string
  sourceChildId?: string
  readScope: (query: ManualRowsQueryFn) => Promise<{ deniedRecords: string[]; canReadComponent: boolean; activeFieldId: string | null }>
}

export class ManualParentIdentityError extends Error {
  constructor(readonly status: 403 | 409 | 422, message: string) { super(message) }
}

type ParentIdentity = { created_by: string; id: string; name: string; code: string | null; component_record_id: string | null }

const unavailable = () => new ManualParentIdentityError(409, '父组件已变更或当前不可选，请刷新后重新选择。')

/** Read only a material the actor can see, or a virtual parent represented by at least one readable child. */
const MANUAL_PARENT_VISIBILITY_SQL = `(
  (p.component_record_id IS NOT NULL AND NOT (p.component_record_id = ANY($3::text[])) AND EXISTS (
    SELECT 1 FROM meta_records anchor WHERE anchor.id=p.component_record_id AND anchor.sheet_id=p.sheet_id
      AND ($4::text IS NULL OR anchor.data->>$4::text='true')
  ))
  OR (p.component_record_id IS NULL AND EXISTS (
    SELECT 1 FROM stock_prep_manual_parent_links visible JOIN meta_records child ON child.id=visible.record_id
    WHERE visible.sheet_id=p.sheet_id AND visible.parent_id=p.id AND NOT (visible.record_id=ANY($3::text[]))
      AND ($4::text IS NULL OR child.data->>$4::text='true')
  ))
)`

/** Called inside the record write transaction after the sheet fence. */
export async function resolveManualParentBinding(
  query: ManualRowsQueryFn, sheet: ManualRowsSheet, childId: string, data: Record<string, unknown>, binding: ManualParentBinding,
): Promise<ParentIdentity> {
  const { ref } = binding
  const { code, name } = sheet.derived.parent
  const expectedName = data[name]
  const expectedCode = data[code] === '' ? null : data[code]
  if (typeof expectedName !== 'string' || !expectedName.trim() || !(expectedCode === null || typeof expectedCode === 'string')) {
    throw new ManualParentIdentityError(422, '请填写父组件名称并确认归属。')
  }
  let parent: ParentIdentity | undefined
  if (ref.kind === 'new') {
    if (!sheet.allowUnnumberedParents || expectedCode !== null) throw new ManualParentIdentityError(422, '本表新建父组件须填写图号。')
    const created = await query(
      'INSERT INTO stock_prep_manual_parents(sheet_id,id,name,created_by) VALUES($1,$2,$3,$4) RETURNING *',
      [sheet.sheetId, randomUUID(), expectedName, binding.actorId],
    )
    parent = created.rows[0] as ParentIdentity | undefined
  } else {
    const { deniedRecords: denied, canReadComponent, activeFieldId } = await binding.readScope(query)
    if (ref.kind === 'parent') {
      if (binding.sourceChildId) {
        if (denied.includes(binding.sourceChildId)) throw unavailable()
        const sourceLink = await query('SELECT parent_id FROM stock_prep_manual_parent_links WHERE sheet_id=$1 AND record_id=$2 FOR UPDATE', [sheet.sheetId, binding.sourceChildId])
        if ((sourceLink.rows[0] as { parent_id?: string } | undefined)?.parent_id !== ref.id) throw unavailable()
      }
      const found = await query(`SELECT p.* FROM stock_prep_manual_parents p WHERE p.sheet_id=$1 AND p.id=$2::uuid
        AND ${MANUAL_PARENT_VISIBILITY_SQL} FOR UPDATE OF p`, [sheet.sheetId, ref.id, denied, activeFieldId])
      parent = found.rows[0] as ParentIdentity | undefined
      if (parent?.component_record_id && !canReadComponent) throw unavailable()
    } else {
      if (!canReadComponent || denied.includes(ref.id) || ref.id === childId) throw unavailable()
      const rows = await query('SELECT id,data,created_by FROM meta_records WHERE sheet_id=$1 AND id=$2 FOR UPDATE', [sheet.sheetId, ref.id])
      const record = rows.rows[0] as { id: string; created_by: unknown; data: Record<string, unknown> } | undefined
      if (!record || !isManualSupplementRow({ recordId: record.id, objectId: sheet.hostObjectId, createdBy: record.created_by, key: record.data[sheet.derived.key] })) throw unavailable()
      const recordName = record.data[sheet.derived.componentName]
      if (typeof recordName !== 'string' || !recordName.trim() || activeFieldId && record.data[activeFieldId] !== true) throw unavailable()
      const existing = await query('SELECT * FROM stock_prep_manual_parents WHERE sheet_id=$1 AND component_record_id=$2 FOR UPDATE', [sheet.sheetId, ref.id])
      parent = existing.rows[0] as ParentIdentity | undefined
      if (!parent) {
        const rawCode = record.data[sheet.derived.componentCode]
        const recordCode = typeof rawCode === 'string' && rawCode.trim() ? rawCode : null
        if ((!recordCode && !sheet.allowUnnumberedParents) || !sheet.stableParentOptions || (rawCode != null && typeof rawCode !== 'string')) throw unavailable()
        const created = await query(
          'INSERT INTO stock_prep_manual_parents(sheet_id,id,name,component_record_id,created_by,code) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
          [sheet.sheetId, randomUUID(), recordName, ref.id, record.created_by, recordCode],
        )
        parent = created.rows[0] as ParentIdentity | undefined
      }
    }
  }
  if (!parent || parent.component_record_id === childId || parent.name !== expectedName || parent.code !== expectedCode) throw unavailable()
  if (parent.component_record_id && await wouldCycleManualParent(query, sheet.sheetId, parent.component_record_id, childId)) {
    throw new ManualParentIdentityError(422, '父组件不能是当前物料的子件。')
  }
  return parent
}

// During restore the child's own family can still have a NULL anchor until the child is inserted.
// Include that prospective edge. UNION also terminates on a previously stored loop.
export async function wouldCycleManualParent(
  query: ManualRowsQueryFn, sheetId: string, componentId: string, childId: string, restoringFamilyId: string | null = null,
): Promise<boolean> {
  const cycle = await query(`WITH RECURSIVE ancestors(record_id) AS (
    SELECT $2::text UNION SELECT COALESCE(p.component_record_id, $3::text)
    FROM ancestors a JOIN stock_prep_manual_parent_links l ON l.record_id=a.record_id AND l.sheet_id=$1
    JOIN stock_prep_manual_parents p ON p.id=l.parent_id AND p.sheet_id=l.sheet_id
    WHERE p.component_record_id IS NOT NULL OR p.id=$4::uuid)
    SELECT 1 FROM ancestors WHERE record_id=$3`, [sheetId, componentId, childId, restoringFamilyId])
  return cycle.rows.length > 0
}

export async function linkManualParent(query: ManualRowsQueryFn, sheetId: string, recordId: string, parentId: string): Promise<void> {
  await query(`INSERT INTO stock_prep_manual_parent_links(sheet_id,record_id,parent_id) VALUES($1,$2,$3)
    ON CONFLICT (record_id) DO UPDATE SET parent_id=EXCLUDED.parent_id WHERE stock_prep_manual_parent_links.sheet_id=EXCLUDED.sheet_id`,
  [sheetId, recordId, parentId])
}

export async function unlinkManualParent(query: ManualRowsQueryFn, sheetId: string, recordId: string): Promise<void> {
  await query('DELETE FROM stock_prep_manual_parent_links WHERE sheet_id=$1 AND record_id=$2', [sheetId, recordId])
}

export type ManualParentFamily = ParentIdentity & { children: string[] }

/** The membership snapshot is checked again under the sheet fence before editing the family. */
export async function readManualParentFamily(
  query: ManualRowsQueryFn, sheetId: string, selector: { componentId: string } | { parentId: string; childId: string },
): Promise<ManualParentFamily | null> {
  const byComponent = 'componentId' in selector
  const condition = byComponent ? 'p.component_record_id=$2' : `p.id=$2::uuid AND EXISTS (
    SELECT 1 FROM stock_prep_manual_parent_links member WHERE member.sheet_id=p.sheet_id AND member.parent_id=p.id AND member.record_id=$3)`
  const result = await query(`SELECT p.*, ARRAY(SELECT l.record_id FROM stock_prep_manual_parent_links l
    WHERE l.sheet_id=p.sheet_id AND l.parent_id=p.id ORDER BY l.record_id COLLATE "C") AS children
    FROM stock_prep_manual_parents p WHERE p.sheet_id=$1 AND ${condition}`,
  byComponent ? [sheetId, selector.componentId] : [sheetId, selector.parentId, selector.childId])
  return (result.rows[0] as ManualParentFamily | undefined) ?? null
}

export function assertSameManualParentFamily(previous: ManualParentFamily | null, current: ManualParentFamily | null): void {
  if (previous?.id !== current?.id || previous?.code !== current?.code || previous?.name !== current?.name
    || previous?.component_record_id !== current?.component_record_id
    || previous?.children.length !== current?.children.length
    || previous?.children.some((id, index) => current?.children[index] !== id)) throw unavailable()
}
