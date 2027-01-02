import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, type ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals, keepPrincipals } from '../org/principal-wall'
import { assertBaseReferences, assertSheetReferences, CrossOrgReferenceError, ORG_OF_SHEET } from '../org/reference-wall'
import { JS_TRIM_WHITESPACE } from '../utils/js-trim-whitespace'
import { VIEW_CONFIG_FIELD_ID_KEYED_OBJECT_KEYS, VIEW_CONFIG_FIELD_ID_LIST_KEYS } from './copy-sheet-remap'
import { isPlainObject, mapFieldType, normalizeJson } from './field-codecs'
import { namedFieldIds, resolveFormulaReferences, type FormulaReference } from './formula-references'
import {
  assertRelationFieldReferences, referencedSheetIds, referenceIds, relationReferences, type PendingField,
} from './relation-field-references'

function addedIds(values: unknown[], previous: unknown[]): string[] {
  const existing = new Set(referenceIds(previous))
  return referenceIds(values).filter(id => !existing.has(id))
}

function recipients(config: Record<string, unknown>): unknown[] {
  return [config.actionConfig].flat().flatMap(action => normalizeJson(action).userIds)
}

function personDefaults(config: Record<string, unknown>): unknown[] {
  return [config.defaultValue, config.defaultUserIds].flat().map(id => typeof id === 'number' ? String(id) : id)
}

/**
 * Validate the property that will be stored. Formula writers reuse the resolved edges in the same transaction.
 *
 * `stored` is the property whose ids may be gone: that of the field before this write, or of the field that is copied or
 * comes back. `previous` is the field before an edit: only people it does not name are checked. In a copy or a replay
 * people who have left may stay.
 */
export async function assertFieldReferences(
  query: ObjectOrgQuery, sheetId: string, type: string, property: unknown,
  { pending, previous, requested, stored = previous?.property }: {
    pending?: readonly PendingField[]
    previous?: Pick<PendingField, 'type' | 'property'>
    requested?: unknown
    stored?: unknown
  } = {},
): Promise<readonly FormulaReference[] | undefined> {
  if (!isMultiOrgStrict()) return
  const kind = mapFieldType(type)
  const config = normalizeJson(property)
  await assertRelationFieldReferences(query, sheetId, kind, config, pending, stored)
  const before = previous && mapFieldType(previous.type) === kind ? normalizeJson(previous.property) : {}
  const userIds = addedIds(recipients(config), recipients(before))
  const groupIds = addedIds([config.restrictToMemberGroupIds].flat(), [before.restrictToMemberGroupIds].flat())
  if (kind === 'person') {
    // The HTTP and plugin patch codecs discard defaults. Provisioning and history can store them verbatim.
    const defaults = [...personDefaults(config), ...personDefaults(normalizeJson(requested))]
    userIds.push(...addedIds(defaults, personDefaults(before)))
  }
  const kept = previous ? before : normalizeJson(stored)
  await assertPrincipals(query, { sheetId }, { userIds, groupIds }, {
    userIds: referenceIds([...recipients(kept), ...personDefaults(kept)]),
    groupIds: referenceIds([kept.restrictToMemberGroupIds].flat()),
  })
  // A field of another type can keep its expression and become a formula again.
  const references = config.expression
    ? await resolveFormulaReferences(query, sheetId, String(config.expression), pending, String(normalizeJson(stored).expression ?? ''))
    : []
  if (kind === 'formula') return references
}

type RelationRefs = ReturnType<typeof relationReferences>

/**
 * The fields a reader without a session may be given: those that assertFieldReferences accepts as they are stored. The
 * same rules, judged after a few reads of everything the fields name together, so the statements do not grow with the
 * number of fields. A change to a rule above or in formula-references.ts belongs here too; a form case compares the two.
 */
export async function keepLocalFields<F extends PendingField>(
  query: ObjectOrgQuery, sheetId: string, fields: readonly F[],
): Promise<F[]> {
  if (!isMultiOrgStrict() || fields.length === 0) return [...fields]
  const named = fields.map((field) => {
    const kind = mapFieldType(field.type)
    const config = normalizeJson(field.property)
    return {
      field,
      kind,
      relation: relationReferences(config),
      userIds: referenceIds([...recipients(config), ...(kind === 'person' ? personDefaults(config) : [])]),
      groupIds: referenceIds([config.restrictToMemberGroupIds].flat()),
      inputs: config.expression ? [...namedFieldIds(String(config.expression))] : [],
    }
  })

  type FieldRow = PendingField & { sheet_id: string }
  const rows = new Map<string, FieldRow>()
  const readFields = async (ids: readonly string[]): Promise<void> => {
    const wanted = [...new Set(ids)].filter(id => !rows.has(id))
    if (!wanted.length) return
    const result = await query('SELECT id, sheet_id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [wanted])
    for (const row of result.rows as FieldRow[]) rows.set(row.id, row)
  }
  await readFields(named.flatMap(entry => [...entry.relation.fields, ...entry.inputs]))
  // A link or lookup that a formula names brings the settings it is judged by, and the fields those name.
  const inputSettings = new Map<string, RelationRefs>()
  for (const id of named.flatMap(entry => entry.inputs)) {
    const input = rows.get(id)
    const type = input && mapFieldType(input.type)
    if (type === 'link' || type === 'lookup' || type === 'rollup') inputSettings.set(id, relationReferences(input!.property))
  }
  await readFields([...inputSettings.values()].flatMap(refs => refs.fields))

  const settings = [...named.map(entry => entry.relation), ...inputSettings.values()]
  const views = new Map<string, string>()
  const viewIds = settings.flatMap(refs => typeof refs.viewId === 'string' && refs.viewId ? [refs.viewId] : [])
  if (viewIds.length) {
    const result = await query('SELECT id, sheet_id FROM meta_views WHERE id = ANY($1::text[])', [[...new Set(viewIds)]])
    for (const row of result.rows as Array<{ id: string; sheet_id: string }>) views.set(row.id, row.sheet_id)
  }
  // Every sheet and base that one of the rules may ask about: true in the organization of the sheet, false elsewhere,
  // absent when nothing has the id.
  const everySetting = [...settings, ...[...rows.values()].map(row => relationReferences(row.property))]
  const readSide = async (statement: string, ids: readonly string[]): Promise<Map<string, boolean>> => {
    if (!ids.length) return new Map()
    const result = await query(statement, [[...new Set(ids)], sheetId])
    return new Map((result.rows as Array<{ id: string; local: boolean | null }>).map(row => [row.id, row.local === true]))
  }
  const sheets = await readSide(
    `SELECT s.id, b.org_id = ${ORG_OF_SHEET} AS local FROM meta_sheets s LEFT JOIN meta_bases b ON b.id = s.base_id WHERE s.id = ANY($1::text[])`,
    [...everySetting.flatMap(refs => refs.sheets), ...[...rows.values()].map(row => row.sheet_id), ...views.values()],
  )
  const bases = await readSide(
    `SELECT b.id, b.org_id = ${ORG_OF_SHEET} AS local FROM meta_bases b WHERE b.id = ANY($1::text[])`,
    everySetting.flatMap(refs => refs.bases),
  )
  const here = await keepPrincipals(query, { sheetId }, {
    userIds: [...new Set(named.flatMap(entry => entry.userIds))],
    groupIds: [...new Set(named.flatMap(entry => entry.groupIds))],
  })
  const users = new Set(here.userIds)
  const groups = new Set(here.groupIds)

  const beside = (side: ReadonlyMap<string, boolean>, gone: ReadonlySet<string>) =>
    (id: string): boolean => side.get(id) ?? gone.has(id)
  /** assertRelationFieldReferences; `kept` when the settings are the stored ones, so what they name may be gone. */
  const relationLocal = (owner: string, kind: string, refs: RelationRefs, kept: boolean): boolean => {
    const namedSheets = [...refs.sheets]
    const namedBases = [...refs.bases]
    const goneSheets = new Set(kept ? refs.sheets : [])
    const goneBases = new Set(kept ? refs.bases : [])
    for (const id of refs.fields) {
      const row = rows.get(id)
      if (!row) {
        if (kept) continue
        return false
      }
      namedSheets.push(row.sheet_id)
      if ((kind !== 'lookup' && kind !== 'rollup') || !refs.links.includes(id)) continue
      const link = relationReferences(row.property)
      if (row.sheet_id === owner && mapFieldType(row.type) === 'link' && link.sheets.length) {
        for (const sheet of link.sheets) { namedSheets.push(sheet); goneSheets.add(sheet) }
        for (const base of link.bases) { namedBases.push(base); goneBases.add(base) }
      } else if (!kept) return false
    }
    if (typeof refs.viewId === 'string' && refs.viewId) {
      const viewSheet = views.get(refs.viewId)
      if (viewSheet !== undefined) namedSheets.push(viewSheet)
      else if (!kept) return false
    }
    return namedSheets.every(beside(sheets, goneSheets)) && namedBases.every(beside(bases, goneBases))
  }

  return named.filter(({ kind, relation, userIds, groupIds, inputs }) =>
    relationLocal(sheetId, kind, relation, false)
    && userIds.every(id => users.has(id)) && groupIds.every(id => groups.has(id))
    && inputs.every((id) => {
      const input = rows.get(id)
      if (!input || sheets.get(input.sheet_id) !== true) return false
      const refs = inputSettings.get(id)
      return !refs || relationLocal(input.sheet_id, mapFieldType(input.type), refs, true)
    })).map(entry => entry.field)
}

/** Filter values are literals. The people and groups of a form's sharing list have their own check
 *  (assertFormSharePrincipals). */
function configReferences(settings: unknown) {
  const fields: unknown[] = []
  const sheets: unknown[] = []
  const bases: unknown[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!isPlainObject(node)) return
    for (const [key, value] of Object.entries(node)) {
      if (key === 'value' || key === 'publicForm') continue
      if (key === 'fieldId' || key.endsWith('FieldId')) fields.push(value)
      else if (key === 'fieldIds' || key.endsWith('FieldIds') || key === 'fieldOrder' || VIEW_CONFIG_FIELD_ID_LIST_KEYS.has(key)) {
        if (Array.isArray(value)) for (const id of value) fields.push(id)
      } else if (VIEW_CONFIG_FIELD_ID_KEYED_OBJECT_KEYS.has(key) && isPlainObject(value)) {
        for (const id of Object.keys(value)) fields.push(id)
      } else if (key === 'foreignSheetId' || key === 'foreignDatasheetId' || key === 'datasheetId') sheets.push(value)
      else if (key === 'foreignBaseId') bases.push(value)
      else visit(value)
    }
  }
  const view = normalizeJson(settings)
  visit({ ...view, config: normalizeJson(view.config) })
  return { fields: referenceIds(fields), sheets: referenceIds(sheets), bases: referenceIds(bases) }
}

/** Shared and personal views, and the fields named by conditional read rules. What `stored` names may be gone. */
export async function assertConfigReferences(
  query: ObjectOrgQuery, sheetId: string, settings: unknown, stored?: unknown,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { fields, sheets, bases } = configReferences(settings)
  const before = configReferences(stored)
  if (fields.length) {
    const { rows } = await query('SELECT id, sheet_id FROM meta_fields WHERE id = ANY($1::text[])', [fields])
    const owners = new Map((rows as Array<{ id: string; sheet_id: string }>).map(field => [field.id, field.sheet_id]))
    if (fields.some(id => !owners.has(id) && !before.fields.includes(id))) throw new CrossOrgReferenceError()
    sheets.push(...owners.values())
  }
  await assertSheetReferences(query, { sheetId }, sheets, before.sheets)
  await assertBaseReferences(query, { sheetId }, bases, before.bases)
}

/** A record, or columns, that a setting names together with the sheet they are of; without a sheet it is that of the setting. */
export interface TargetReference {
  sheetId?: string
  baseId?: string
  recordId?: string
  fieldIds: readonly string[]
}

/**
 * What is named together has to belong together: the sheet to its base, the record and the columns to the sheet, all of
 * it to the organization. What `stored` names in the same words may be gone, but what of it is there has to fit as well.
 */
export async function assertTargetReferences(
  query: ObjectOrgQuery, sheetId: string, targets: readonly TargetReference[], stored: readonly TargetReference[] = [],
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const said = ({ sheetId: sheet = null, baseId: base = null, recordId: record = null, fieldIds }: TargetReference): string =>
    JSON.stringify([sheet, base, record, [...fieldIds].sort()])
  const before = new Set(stored.map(said))
  const [kept, named] = [true, false].map(known => targets.filter(target => before.has(said(target)) === known))
  if (!targets.length) return
  const { actingOrgId } = await actingForSheet(query, sheetId)
  if (kept.length) {
    const { rows } = await query(
      `SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS t("sheetId" text, "baseId" text, "recordId" text, "fieldIds" jsonb)
        WHERE EXISTS (SELECT 1 FROM meta_sheets s LEFT JOIN meta_bases b ON b.id = s.base_id
                       WHERE s.id = coalesce(t."sheetId", $2) AND (b.org_id IS DISTINCT FROM $3
                          OR (s.base_id IS DISTINCT FROM t."baseId" AND EXISTS (SELECT 1 FROM meta_bases named WHERE named.id = t."baseId"))))
           OR EXISTS (SELECT 1 FROM meta_records r WHERE r.id = t."recordId" AND r.sheet_id IS DISTINCT FROM coalesce(t."sheetId", $2))
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(t."fieldIds") named JOIN meta_fields f ON f.id = named
                       WHERE f.sheet_id IS DISTINCT FROM coalesce(t."sheetId", $2)) LIMIT 1`,
      [JSON.stringify(kept), sheetId, actingOrgId ?? null],
    )
    if (rows.length) throw new CrossOrgReferenceError()
  }
  if (!named.length) return
  const { rows } = await query(
    `SELECT count(*)::int AS found FROM jsonb_to_recordset($1::jsonb) AS t("sheetId" text, "baseId" text, "recordId" text, "fieldIds" jsonb)
      JOIN meta_sheets s ON s.id = coalesce(t."sheetId", $2) AND s.deleted_at IS NULL
      JOIN meta_bases b ON b.id = s.base_id AND b.deleted_at IS NULL AND b.org_id = $3
     WHERE (t."baseId" IS NULL OR t."baseId" = b.id)
       AND (t."recordId" IS NULL OR EXISTS (SELECT 1 FROM meta_records r WHERE r.id = t."recordId" AND r.sheet_id = s.id))
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(t."fieldIds") named
                        WHERE NOT EXISTS (SELECT 1 FROM meta_fields f WHERE f.id = named AND f.sheet_id = s.id))`,
    [JSON.stringify(named), sheetId, actingOrgId ?? null],
  )
  if ((rows[0] as { found: number }).found !== named.length) throw new CrossOrgReferenceError()
}

/** Old settings are decoded here, not in the database: this many at a time, in the order of their primary key. */
const CANDIDATES_PER_READ = 500

/** A sheet can materialize a previously unresolved target, including one with an explicit base claim. */
export async function assertIncomingFieldReferences(
  query: ObjectOrgQuery, sheetId: string, baseId: string | null,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const sources = new Set<string>()
  for (let after = ''; ;) {
    const { rows } = await query(
      `SELECT id, sheet_id, property FROM meta_fields
      WHERE id > $3 AND NOT EXISTS (SELECT 1 FROM meta_sheets WHERE id = $1)
        AND (jsonb_typeof(property) IN ('string', 'array')
             OR $1 IN (property ->> 'foreignSheetId', property ->> 'foreignDatasheetId', property ->> 'datasheetId',
                       btrim(property ->> 'foreignSheetId', $2), btrim(property ->> 'foreignDatasheetId', $2),
                       btrim(property ->> 'datasheetId', $2)))
      ORDER BY id LIMIT ${CANDIDATES_PER_READ}`,
      [sheetId, JS_TRIM_WHITESPACE, after],
    )
    const candidates = rows as { id: string; sheet_id: string; property: unknown }[]
    // Legacy rows can hold a JSON string. Decode them just as the reader does, including invalid JSON.
    for (const row of candidates) {
      if ([row.property].flat().some(value => referencedSheetIds(normalizeJson(value)).includes(sheetId))) sources.add(row.sheet_id)
    }
    if (candidates.length < CANDIDATES_PER_READ) break
    after = candidates[candidates.length - 1]!.id
  }
  if (!sources.size) return
  if (!baseId) throw new CrossOrgReferenceError()
  await assertSheetReferences(query, { baseId }, [...sources])
}
