/**
 * The wall between organizations in stored multitable data (ADR v5 C.1 MO-H2, rule X).
 *
 * The fence (object-org.ts) answers who reaches an object. The wall answers what may be written: in strict mode nothing
 * that belongs to a sheet names a sheet or a base of another organization, whoever writes it and on which path. A
 * reference to something that does not exist or belongs to no organization is refused in the same words, so the refusal
 * does not tell the two apart.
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

/** The object that carries the references: a sheet, or the base of a sheet that is not stored yet. */
export type ReferenceOwner = { readonly sheetId: string } | { readonly baseId: string }

async function assertBeside(query: ObjectOrgQuery, statement: string, owner: ReferenceOwner, ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids)]
  if (!isMultiOrgStrict() || wanted.length === 0) return
  const [org, id] = 'sheetId' in owner ? [ORG_OF_SHEET, owner.sheetId] : [ORG_OF_BASE, owner.baseId]
  const { rows } = await query(statement + org, [wanted, id])
  if (rows.length !== wanted.length) throw new CrossOrgReferenceError()
}

/** Refuses unless every sheet (deleted ones included) belongs to the organization of the owner. */
export function assertSheetReferences(query: ObjectOrgQuery, owner: ReferenceOwner, sheetIds: readonly string[]): Promise<void> {
  return assertBeside(query, SHEETS_BESIDE, owner, sheetIds)
}

/** Refuses unless every base (deleted ones included) belongs to the organization of the owner. */
export function assertBaseReferences(query: ObjectOrgQuery, owner: ReferenceOwner, baseIds: readonly string[]): Promise<void> {
  return assertBeside(query, BASES_BESIDE, owner, baseIds)
}
