import { resolveMultitableBusinessTimezone } from './business-timezone'
import { loadDeniedRecordIds, loadRowLevelReadDenyEnabledStrict } from './permission-service'
import type { QueryFn } from './record-write-service'
import { isManualSupplementRow } from './stock-preparation-manual-rows'
import type { ManualRowsDerivedFieldIds } from './stock-preparation-manual-rows-gate'
import { computeEffectiveDemandDates, resolveDemandDateParents } from './stock-preparation-effective-demand-dates'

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

// Calculate over the committed project tree, including ancestors outside the displayed page.
// A missing or unreadable ancestor cannot donate a date. Keeping calculations out of the
// manual date column preserves the distinction between clearing an override and setting it.
export async function readStockPreparationDateProjection(
  q: QueryFn,
  scope: DateSheet,
  fields: ReadonlySet<string>,
  recordIds: readonly string[],
) {
  const { sheet, project, ids } = scope
  const { demandDate, leadTimeDays, path } = ids.byLogical
  if (![demandDate, leadTimeDays].every(id => fields.has(id))) return unavailable
  const mayReadPath = fields.has(path)
  const mayReadLabels = [ids.componentCode, ids.componentName, ids.parent.code, ids.parent.name].every(id => fields.has(id))
  const denied = !scope.auth.access.isAdminRole && await loadRowLevelReadDenyEnabledStrict(q, sheet)
    ? await loadDeniedRecordIds(q, sheet, scope.actor) : new Set<string>()
  const source = (await q(
    `SELECT r.id, r.created_by, r.data -> $2::text AS identity,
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
  const byLabel = new Map<string, string | null>()
  if (mayReadLabels) {
    for (const row of source) {
      const pair = componentPair(row.code, row.name)
      if (row.active && pair) byLabel.set(pair, byLabel.has(pair) ? null : row.id)
    }
  }
  const inputs = source.map(row => {
    const manualRow = isManualSupplementRow({ recordId: row.id, createdBy: row.created_by, key: row.identity, objectId: scope.objectId })
    const parentLabel = manualRow && !row.linked && mayReadLabels ? componentPair(row.parent_code, row.parent_name) : null
    const resolved = row.linked ? row.parent_id : parentLabel ? byLabel.get(parentLabel) : null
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
  const selected = new Set(recordIds)
  const dates = computeEffectiveDemandDates(resolveDemandDateParents(inputs, resolveMultitableBusinessTimezone()))
    .filter(row => selected.has(row.recordId) && !denied.has(row.recordId))
    .map(({ recordId, effectiveDemandDate, status, valid }) => ({ recordId, effectiveDemandDate, status, valid }))
  return { available: true, manualDateFieldId: demandDate, dates }
}
