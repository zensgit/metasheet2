import { ASSIGNMENT_RESULTS_SYSTEM_KIND } from './elearning-assignment-results-identity'

/**
 * W0-1 (owner §6.1, hardened by v3.7 §3/§8 + the L5 P1-a correction) — the ONE `isSystemSheet` predicate.
 * System-regenerated read-models are excluded from the user-history contiguity model as a SINGLE predicate,
 * not scattered per-site exemptions.
 *
 * TRUST SIGNAL — `system_kind` ONLY (P1-a fix). The historically-trusted `description` sentinel and the
 * `base_id` disjunct were USER/REQUEST-influenceable: `POST /sheets` accepts a free-form `description`, so an
 * ordinary sheet could carry the People sentinel and be misclassified as a system sheet — excluding itself
 * from the strict/contiguity trust checks. The trust predicate now keys SOLELY off `meta_sheets.system_kind`,
 * a server-owned column set ONLY by internal provisioning (never by a client create/update request). The L5
 * migration performs NO backfill (owner P1, 2026-07-16: a sentinel backfill from user-writable description/
 * base_id would let a pre-migration forged sheet launder a trusted identity) — pre-existing sheets stay NULL
 * and are strict-checked like ordinary sheets, fail-closed. It is the NON-FORGEABLE signal.
 *
 * `SYSTEM_PEOPLE_SHEET_DESCRIPTION` + `isSystemPeopleSheetDescription` still live HERE (single source of
 * truth) and remain exported for the People-sheet LIST-FILTERING display concern in `routes/univer-meta.ts`
 * (`filterVisibleSheetRows`) — that is a cosmetic "hide the system People sheet from a user's sheet list"
 * filter, NOT a trust boundary, so it may key off the description (#5825: via `isHiddenSystemSheet`, which
 * also recognises `system_kind`, same rule as the delete guard). The description must NEVER re-enter the
 * TRUST predicate (`isSystemSheet`) — the golden `system-identity is not forgeable` in
 * `multitable-history-trust-checkpoint-realdb.test.ts` reds if it does.
 */

/** The sentinel `description` the system People directory sheet carries (system read-model). DISPLAY/list
 *  filtering ONLY — NOT a trust signal (see the module doc comment; P1-a). */
export const SYSTEM_PEOPLE_SHEET_DESCRIPTION = '__metasheet_system:people__'

/** True iff `description` marks the system People directory sheet — used ONLY by list-filtering display, never
 *  by the trust predicate (`isSystemSheet`). A `description` is user-writable via `POST /sheets` (P1-a). */
export function isSystemPeopleSheetDescription(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === SYSTEM_PEOPLE_SHEET_DESCRIPTION
}

/** Server-owned `meta_sheets.system_kind` stamped on the People directory sheet at provisioning (never from a
 *  client request). */
export const SYSTEM_PEOPLE_SHEET_KIND = 'people_directory'

/**
 * #5825 — the ONE "hide this system sheet from sheet lists / the selected-sheet slot" predicate, used by every
 * list-filtering site in `routes/univer-meta.ts` (`GET /bases`, `POST /templates`, `GET /context`,
 * `GET /sheets`). It recognises the People directory sheet the same way the delete guard
 * (`sheet-delete-guard.ts` `isSystemManagedSheet`) does: the server-owned `system_kind`, OR the description
 * sentinel (People sheets provisioned before `system_kind` existed carry only the sentinel — no backfill).
 *
 * VISIBILITY ONLY — NOT a trust signal. It grants nothing and is never consulted by `isSystemSheet`; a forged
 * sentinel can only make a sheet disappear from its creator's list (same as before #5825).
 *
 * Scope is the People kind and private learning results, narrower than `isSystemSheetKind`: the approval / e-learning
 * projection sheets (`approval_projection`, `elearning_projection`) are read-models that authorized users are
 * meant to SEE in listings (admin-only / org-scoped fences decide who), so they must not be hidden here.
 *
 * `system_kind` is optional on the row: callers read it column-tolerantly (`to_jsonb(<row>) ->> 'system_kind'`)
 * so a database without the column yields `undefined` and the sentinel rule alone applies.
 */
export function isHiddenSystemSheet(
  row: { system_kind?: unknown; description?: unknown } | null | undefined,
): boolean {
  if (!row) return false
  return row.system_kind === SYSTEM_PEOPLE_SHEET_KIND
    || row.system_kind === ASSIGNMENT_RESULTS_SYSTEM_KIND
    || isSystemPeopleSheetDescription(row.description)
}

/**
 * S3 (ADR adr-stock-prep-project-sheets-20261008 §5 「只读（Q5）」) — server-owned `meta_sheets.system_kind` of the
 * stock-preparation PROJECT OVERVIEW sheet (项目总览表). Stamped ONLY by host provisioning at INSERT, and only
 * when the plugin-scope gate admitted the exact (plugin-integration-core, this kind, the overview object id)
 * triple (see `stock-preparation-overview-contract.ts`). Unlike the People kind it is NOT hidden from sheet
 * lists — the overview is meant to be SEEN; the host clamps it to read/export for every person instead.
 */
export const STOCK_PREP_OVERVIEW_SHEET_KIND = 'stock_prep_overview'

/**
 * W0-1 v3.7 §3/§8 — the server-owned `meta_sheets.system_kind` values. This column is set ONLY by internal
 * provisioning (People preset plus approval/e-learning projection writers, plus the gated stock-preparation
 * overview stamp) — the L5 migration performs NO backfill — and NEVER by a client create/update request, so it
 * is the NON-FORGEABLE system-sheet signal. `isSystemSheet` treats a recognized `system_kind` as the ONLY
 * authoritative trust signal.
 */
export const SYSTEM_SHEET_KINDS = [
  'people_directory',
  'approval_projection',
  'elearning_projection',
  ASSIGNMENT_RESULTS_SYSTEM_KIND,
  STOCK_PREP_OVERVIEW_SHEET_KIND,
] as const

/** True iff `value` is a recognized server-owned system-sheet kind (non-forgeable). */
export function isSystemSheetKind(value: unknown): boolean {
  return typeof value === 'string' && (SYSTEM_SHEET_KINDS as readonly string[]).includes(value)
}

/**
 * True iff the sheet is a system-regenerated read-model excluded from the user-history contiguity model.
 * Pure — the caller supplies the sheet's `systemKind` (the server-owned, non-forgeable signal — v3.7 §3).
 *
 * P1-a: this is a TRUST boundary, so it keys SOLELY off `systemKind`. It intentionally does NOT read
 * `description` or `baseId` — both are reachable by a client create request and were the forgeable bypass. A
 * system sheet provisioned AFTER L5 always carries `system_kind` (provisioning stamps it at INSERT); a
 * PRE-EXISTING system sheet stays NULL (no backfill — unprovable identity is never granted) and is therefore
 * strict-checked like any user sheet: fail-closed, an exclusion is never minted from user-writable data.
 */
export function isSystemSheet(sheet: { systemKind?: unknown }): boolean {
  return isSystemSheetKind(sheet.systemKind)
}
