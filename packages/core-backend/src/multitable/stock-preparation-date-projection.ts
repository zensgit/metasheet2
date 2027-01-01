import { resolveMultitableBusinessTimezone } from './business-timezone'
import { loadDeniedRecordIds, loadRowLevelReadDenyEnabledStrict } from './permission-service'
import type { QueryFn } from './record-write-service'
import { isManualPrefixKey, isManualSupplementRow } from './stock-preparation-manual-rows'
import type { ManualRowsDerivedFieldIds } from './stock-preparation-manual-rows-gate'
import { computeEffectiveDemandDates, resolveDemandDateParents, type DemandDateRow } from './stock-preparation-effective-demand-dates'

type DateSheet = {
  sheet: string
  project: string
  objectId: string
  ids: ManualRowsDerivedFieldIds
  actor: string
  auth: { access: { isAdminRole: boolean } }
}

const unavailable = { available: false, manualDateFieldId: null, dates: [] }

interface Source {
  id: string
  version: number
  created_by: string | null
  identity: unknown
  active: boolean
  path: unknown
  manual_date: unknown
  lead: unknown
  code: string | null
  name: string | null
  parent_code: string | null
  parent_name: string | null
  linked: boolean
  parent_id: string | null
}

function componentPair(code: string | null, name: string | null) {
  return code?.trim() && name?.trim() ? JSON.stringify([code.trim(), name.trim()]) : null
}

/**
 * The component each (图号, 名称) text names, for a manual row whose parent is text only; null = more than one.
 * A component answers to its own pair, and to the pair its PLM children carry: a pull keeps only the first segment of a
 * name on the component's own row (「MOTOR」) but writes the unsplit text on its children (「MOTOR Y2-90」), and a copied
 * child or 「在此组件下新增子件」 brings that text. The child's PLM path, not its text, says which row is the parent.
 * 图号 alone never matches: different parts can share one. `plm` = neither a manual row nor another row of the reserved
 * `manual:` key namespace: only such rows are a child that carries a pair, or the parent such a child names.
 */
function componentsByLabel(source: readonly Source[], plm: readonly boolean[], located: readonly DemandDateRow[], denied: ReadonlySet<string>) {
  const byLabel = new Map<string, string | null>()
  const ownPair = new Map<string, string>()
  const plmIds = new Set<string>()
  source.forEach((row, index) => {
    if (plm[index]) plmIds.add(row.id)
    const pair = componentPair(row.code, row.name)
    if (!row.active || !pair) return
    ownPair.set(row.id, pair)
    byLabel.set(pair, byLabel.has(pair) ? null : row.id)
  })
  const carried = new Map<string, { parentId: string | null; readable: boolean }>()
  source.forEach((row, index) => {
    const pair = componentPair(row.parent_code, row.parent_name)
    if (!pair || !row.active || !plm[index] || row.linked) return
    // Several active rows on the parent's path: the pair names more than one of them, so it names none.
    const parentId = located[index].parentPathShared ? null : located[index].parentRecordId
    if (parentId ? !plmIds.has(parentId) : !located[index].parentPathShared) return
    const known = carried.get(pair)
    // Components with the same own pair stay ambiguous under the longer text too. They are one part used in several
    // places, or parts that differ only after the first space.
    const shared = !parentId || byLabel.get(ownPair.get(parentId) ?? '') === null
    carried.set(pair, {
      parentId: shared || (known && known.parentId !== parentId) ? null : parentId,
      readable: !denied.has(row.id) || Boolean(known?.readable),
    })
  })
  // A denied child can make a pair ambiguous, never supply one. Nor does the children's text alone name a parent the
  // actor may not read: such a row stays as it is without this text (no parent found), with or without its own date.
  for (const [pair, { parentId, readable }] of carried) {
    if (byLabel.has(pair)) {
      if (byLabel.get(pair) !== parentId) byLabel.set(pair, null)
    } else if (readable && parentId && !denied.has(parentId)) byLabel.set(pair, parentId)
  }
  return byLabel
}

/**
 * The project's committed rows with their direct parents, for this actor: `rows[i].parentRecordId` is a PLM row's
 * parent by path or a manual row's linked parent; `byLabel` says what a text pair names, and is null when the actor may
 * not read the four label columns. Both readers below take it from here, so they cannot disagree.
 */
async function readProjectTree(q: QueryFn, scope: DateSheet, fields: ReadonlySet<string>) {
  const { sheet, project, ids } = scope
  const { demandDate, leadTimeDays, path } = ids.byLogical
  const mayReadPath = fields.has(path)
  const mayReadLabels = [ids.componentCode, ids.componentName, ids.parent.code, ids.parent.name].every(id => fields.has(id))
  const denied = !scope.auth.access.isAdminRole && await loadRowLevelReadDenyEnabledStrict(q, sheet)
    ? await loadDeniedRecordIds(q, sheet, scope.actor) : new Set<string>()
  const source = (await q(
    `SELECT r.id, r.version, r.created_by, r.data -> $2::text AS identity,
            (r.data -> $3::text IS DISTINCT FROM 'false'::jsonb) AS active,
            r.data -> $4::text AS path, r.data -> $5::text AS manual_date, r.data -> $6::text AS lead,
            r.data ->> $7::text AS code, r.data ->> $8::text AS name,
            r.data ->> $9::text AS parent_code, r.data ->> $10::text AS parent_name,
            l.parent_id IS NOT NULL AS linked, p.component_record_id AS parent_id
       FROM meta_records r
       LEFT JOIN stock_prep_manual_parent_links l ON l.sheet_id=r.sheet_id AND l.record_id=r.id
       LEFT JOIN stock_prep_manual_parents p ON p.sheet_id=l.sheet_id AND p.id=l.parent_id
      WHERE r.sheet_id=$1 AND r.data ->> $11::text=$12`,
    [sheet, ids.key, ids.active, path, demandDate, leadTimeDays, ids.componentCode, ids.componentName,
      ids.parent.code, ids.parent.name, ids.projectNo, project],
  )).rows as Source[]
  const inputs = source.map(row => {
    const manualRow = isManualSupplementRow({ recordId: row.id, createdBy: row.created_by, key: row.identity, objectId: scope.objectId })
    const resolved = row.linked ? row.parent_id : null
    const readable = !denied.has(row.id)
    return {
      recordId: row.id, active: row.active, manualRow,
      path: mayReadPath ? row.path : null,
      parentRecordId: readable && resolved && !denied.has(resolved) ? resolved : null,
      virtualParent: row.linked && !row.parent_id,
      // Retain denied records as opaque positions when resolving duplicate BOM paths. Neither
      // their dates nor a date calculated through them may supply a readable descendant.
      parentAmbiguous: !readable || Boolean(resolved && denied.has(resolved)),
      demandDate: readable ? row.manual_date : null,
      leadTimeDays: readable ? row.lead : null,
    }
  })
  const rows = resolveDemandDateParents(inputs, resolveMultitableBusinessTimezone())
  const manual = inputs.map(row => row.manualRow)
  const plm = source.map((row, index) => !manual[index] && !isManualPrefixKey(row.identity))
  const byLabel = mayReadLabels ? componentsByLabel(source, plm, rows, denied) : null
  return { source, manual, plm, rows, byLabel, denied }
}

/**
 * The 父组件名称 a new manual child of the PLM component `componentId` carries (「在此组件下新增子件」): the unsplit name its
 * PLM children store, said by the code that later dates the row. Null unless the component is an active PLM row the
 * actor may read, its active readable PLM children (by PLM path) carry ONE name under its 图号, byte for byte, and the
 * label map reads that pair back as this component. The caller then keeps the component's own name. Null too when the
 * actor may not read 有效: the answer depends on it and would tell it. The 图号 is returned with the name, since the name
 * is only true for it: a caller that still shows an older 图号 must not combine the two.
 */
export async function readStockPreparationChildParent(
  q: QueryFn,
  scope: DateSheet,
  fields: ReadonlySet<string>,
  componentId: string,
): Promise<{ code: string; name: string } | null> {
  if (!fields.has(scope.ids.active)) return null
  const { source, plm, rows, byLabel, denied } = await readProjectTree(q, scope, fields)
  const at = source.findIndex(row => row.id === componentId)
  const code = source[at]?.code?.trim()
  if (!byLabel || !code || !source[at].active || !plm[at] || denied.has(componentId)) return null
  const names = new Set<string>()
  source.forEach((row, index) => {
    if (rows[index].parentRecordId !== componentId || !row.active || !plm[index] || row.linked || denied.has(row.id)) return
    if (row.parent_code?.trim() === code && row.parent_name?.trim()) names.add(row.parent_name)
  })
  const [name] = names
  return names.size === 1 && byLabel.get(componentPair(code, name) ?? '') === componentId ? { code, name } : null
}

// Calculate over the committed project tree, including ancestors outside the displayed page.
// A missing or unreadable ancestor cannot donate a date. Keeping calculations out of the
// manual date column preserves the distinction between clearing an override and setting it.
export async function readStockPreparationDateProjection(
  q: QueryFn,
  scope: DateSheet,
  fields: ReadonlySet<string>,
  recordIds: readonly string[],
  expectedVersions?: readonly [string, number][],
) {
  const { demandDate, leadTimeDays } = scope.ids.byLogical
  if (![demandDate, leadTimeDays].every(id => fields.has(id))) return unavailable
  const { source, manual, rows, byLabel, denied } = await readProjectTree(q, scope, fields)
  if (expectedVersions) {
    // Ancestors and duplicate paths can affect the result even when they do not print.
    const versions = new Map(expectedVersions)
    if (versions.size !== expectedVersions.length || versions.size !== source.length ||
      source.some(row => !Number.isSafeInteger(versions.get(row.id)) || versions.get(row.id) !== Number(row.version))) {
      return { ...unavailable, rowsChanged: true }
    }
  }
  if (byLabel) {
    // Before the text pass, `rows` holds only parents by path or link: the map above is read from those.
    source.forEach((row, index) => {
      if (!manual[index] || row.linked) return
      const parentId = byLabel.get(componentPair(row.parent_code, row.parent_name) ?? '')
      if (!parentId) return
      if (denied.has(parentId)) rows[index].parentAmbiguous = true
      else rows[index].parentRecordId = parentId
    })
  }
  const selected = new Set(recordIds)
  const dates = computeEffectiveDemandDates(rows)
    .filter(row => selected.has(row.recordId) && !denied.has(row.recordId))
    .map(({ recordId, effectiveDemandDate, status, valid }) => ({ recordId, effectiveDemandDate, status, valid }))
  return { available: true, manualDateFieldId: demandDate, dates }
}
