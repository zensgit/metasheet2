/**
 * The wall between organizations in stored multitable data (ADR v5 C.1 MO-H2, rule X).
 *
 * The fence (object-org.ts) answers who reaches an object. The wall answers what may be written: in strict mode nothing
 * that belongs to a sheet names a sheet or a base of another organization, whoever writes it and on which path. A
 * reference to something that does not exist or belongs to no organization is refused in the same words, so the refusal
 * does not tell the two apart. Settings outlive what they name: an id that the same object named before (`stored`) may
 * stay when nothing has it any more.
 *
 * In compatibility mode nothing here issues a statement and nothing is refused.
 */
import { isMultiOrgStrict } from './multi-org-mode'
import type { ObjectOrgQuery } from './object-org'

export const CROSS_ORG_REFERENCE = 'CROSS_ORG_REFERENCE'

export class CrossOrgReferenceError extends Error {
  readonly code = CROSS_ORG_REFERENCE
  readonly statusCode = 422
  readonly status = this.statusCode
  constructor() {
    super('The referenced object is not available in this organization')
    this.name = 'CrossOrgReferenceError'
  }
}

/** The organization of a base, of a sheet: expressions over `$2`. */
export const ORG_OF_BASE = '(SELECT own.org_id FROM meta_bases own WHERE own.id = $2)'
export const ORG_OF_SHEET = '(SELECT own.org_id FROM meta_sheets os JOIN meta_bases own ON own.id = os.base_id WHERE os.id = $2)'
const SHEETS_BESIDE = 'SELECT s.id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = ANY($1::text[]) AND b.org_id = '
const BASES_BESIDE = 'SELECT b.id FROM meta_bases b WHERE b.id = ANY($1::text[]) AND b.org_id = '
const GROUP_DESTINATIONS_BESIDE = 'SELECT d.id FROM dingtalk_group_destinations d WHERE d.id = ANY($1::text[]) AND d.owner_org_id = '

/** The object that carries the references: a sheet, or the base of a sheet that is not stored yet. */
export type ReferenceOwner = { readonly sheetId: string } | { readonly baseId: string }

async function assertBeside(
  query: ObjectOrgQuery, statement: string, table: string, owner: ReferenceOwner | { readonly orgId: string },
  ids: readonly string[], stored: readonly string[],
): Promise<void> {
  const wanted = [...new Set(ids)]
  if (!isMultiOrgStrict() || wanted.length === 0) return
  const [org, id] = 'orgId' in owner ? ['$2::text', owner.orgId]
    : 'sheetId' in owner ? [ORG_OF_SHEET, owner.sheetId] : [ORG_OF_BASE, owner.baseId]
  const { rows } = await query(statement + org, [wanted, id])
  if (rows.length === wanted.length) return
  const beside = new Set((rows as Array<{ id: string }>).map(row => row.id))
  const rest = wanted.filter(wantedId => !beside.has(wantedId))
  if (rest.some(restId => !stored.includes(restId))) throw new CrossOrgReferenceError()
  const existing = await query(`SELECT 1 FROM ${table} WHERE id = ANY($1::text[]) LIMIT 1`, [rest])
  if (existing.rows.length) throw new CrossOrgReferenceError()
}

/** Refuses unless every sheet (deleted ones included) belongs to the organization of the owner, or is gone and was in `stored`. */
export function assertSheetReferences(
  query: ObjectOrgQuery, owner: ReferenceOwner | { readonly orgId: string }, sheetIds: readonly string[], stored: readonly string[] = [],
): Promise<void> {
  return assertBeside(query, SHEETS_BESIDE, 'meta_sheets', owner, sheetIds, stored)
}

/** Refuses unless every base (deleted ones included) belongs to the organization of the owner, or is gone and was in `stored`. */
export function assertBaseReferences(
  query: ObjectOrgQuery, owner: ReferenceOwner, baseIds: readonly string[], stored: readonly string[] = [],
): Promise<void> {
  return assertBeside(query, BASES_BESIDE, 'meta_bases', owner, baseIds, stored)
}

/** Refuses unless every DingTalk group destination belongs to the organization of the owner, or is gone and was in `stored`. */
export function assertGroupDestinationReferences(
  query: ObjectOrgQuery, owner: ReferenceOwner, destinationIds: readonly string[], stored: readonly string[] = [],
): Promise<void> {
  return assertBeside(query, GROUP_DESTINATIONS_BESIDE, 'dingtalk_group_destinations', owner, destinationIds, stored)
}
