/**
 * B3-11 — read-only ruleName/sheetName resolution for the automation-execution
 * monitoring views (`GET /api/multitable/automation-executions`).
 *
 * Purely additive: it only ADDS a display label alongside the existing bare
 * `ruleId`/`sheetId`; it never mutates an execution row or gates a read on the
 * lookup succeeding. Two batched queries (never N+1 per row) resolve the CURRENT
 * `automation_rules.name` / `meta_sheets.name` for the set of ids referenced by
 * a page of executions. A rule/sheet that was DELETED (or an automation_rules
 * row with a null `name`) is simply ABSENT from the returned map — callers
 * degrade to the raw id, never throw.
 *
 * NOTE: automation's `sheetId` is a `meta_sheets` id, NOT the legacy `sheets`
 * table (Univer-grid spreadsheets) — mirrors the existing canonical resolver
 * `loadSheetRow` in `./loaders.ts` (`SELECT ... FROM meta_sheets WHERE id = $1
 * AND deleted_at IS NULL`) and `automation-executor.ts`'s own
 * `SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL`
 * cross-base lookup. A soft-deleted (`deleted_at IS NOT NULL`) sheet is
 * excluded — same "gone" treatment as a hard-deleted row (raw-id fallback).
 */
import { sql, type Kysely } from 'kysely'
import type { Database } from '../db/types'
import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'

export interface ExecutionNameMaps {
  ruleNames: Map<string, string>
  sheetNames: Map<string, string>
}

function uniqueNonEmpty(ids: readonly (string | null | undefined)[]): string[] {
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)))
}

/** A run's original sheet and its rule's current sheet can differ. Scope each lookup independently. */
export function executionSheetIdsInFence(access: OrgBoundAccess) {
  const org = fenceOrgOf(access)
  return org === undefined ? undefined
    : sql<string>`(SELECT s.id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE b.org_id = ${org})`
}

/**
 * Batched, read-only lookup of current rule/sheet display names.
 * Runs at most two SELECT ... WHERE id IN (...) queries regardless of how many
 * executions are being enriched (empty id sets skip their query entirely).
 */
export async function resolveExecutionNameMaps(
  db: Kysely<Database>,
  ruleIds: readonly (string | null | undefined)[],
  sheetIds: readonly (string | null | undefined)[],
  access: OrgBoundAccess = {},
): Promise<ExecutionNameMaps> {
  const uniqueRuleIds = uniqueNonEmpty(ruleIds)
  const uniqueSheetIds = uniqueNonEmpty(sheetIds)
  let rules = uniqueRuleIds.length
    ? db.selectFrom('automation_rules').select(['id', 'name']).where('id', 'in', uniqueRuleIds)
    : undefined
  let sheets = uniqueSheetIds.length
    ? db.selectFrom('meta_sheets').select(['id', 'name']).where('id', 'in', uniqueSheetIds).where('deleted_at', 'is', null)
    : undefined
  const visible = executionSheetIdsInFence(access)
  if (visible) {
    rules = rules?.where('sheet_id', 'in', visible)
    sheets = sheets?.where('id', 'in', visible)
  }
  const [ruleRows, sheetRows] = await Promise.all([rules?.execute() ?? [], sheets?.execute() ?? []])

  const ruleNames = new Map<string, string>()
  for (const row of ruleRows) {
    if (typeof row.name === 'string' && row.name.length > 0) ruleNames.set(row.id, row.name)
  }
  const sheetNames = new Map<string, string>()
  for (const row of sheetRows) {
    if (typeof row.name === 'string' && row.name.length > 0) sheetNames.set(row.id, row.name)
  }
  return { ruleNames, sheetNames }
}

/**
 * Resolve one execution's display names from the batched maps — degrades to the
 * raw id (never `undefined`/throws) when the rule/sheet is missing or unnamed.
 * `sheetName` is `null` (not the id) when the execution never had a sheetId to
 * begin with — there is nothing to name.
 */
export function executionDisplayNames(
  ruleId: string,
  sheetId: string | null | undefined,
  maps: ExecutionNameMaps,
): { ruleName: string; sheetName: string | null } {
  return {
    ruleName: maps.ruleNames.get(ruleId) ?? ruleId,
    sheetName: sheetId ? (maps.sheetNames.get(sheetId) ?? sheetId) : null,
  }
}
