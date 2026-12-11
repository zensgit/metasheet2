/**
 * MO-S2b manifest row types. Classes follow the plan's table classification (B.3); `AOI` marks a table owned by the
 * attendance isolation plan (aligned with scripts/attendance/w4c0-dml-inventory/table-classification.cjs, no rules of
 * its own here); `unclassified` is a row nobody has decided yet and is refused by the manifest tests.
 */
export type TableClass =
  | 'O-direct' | 'O-parent' | 'O-system' | 'U-global' | 'R-relation' | 'P-catalog' | 'P-infra' | 'RBAC-global'
  | 'legacy-off' | 'AOI' | 'unclassified'

export interface TableClassEntry {
  class: TableClass
  /** The slice that owns the write guard for this table (`MO-…`), `AOI`, `none` for infrastructure, `existing` when
   *  today's code already isolates it (pinned by MO-S2a / MO-H0 cases), or `TBD`. */
  owner: string
  /** O-direct: the organization column (`org_id`, or `tenant_id` where that is the table's word). */
  orgColumn?: string
  /** O-parent: the chain to the root, `column -> parent table`. */
  parent?: string
  note?: string
  /** Generated and not yet reviewed; refused by the manifest tests. */
  seed?: true
}

/** P = people rule, X = same organization as the row, org-column = the row's own organization, none = target is not organization data. */
export type ReferenceRule = 'P' | 'X' | 'org-column' | 'none' | 'AOI' | 'unclassified'

export interface ReferenceColumnEntry {
  /** What the column points to: a table, `organization`, `external` (an outside system's id), `none` (not a reference:
   *  own key, opaque token, constant), `handle:<kind>` (a string handle with no table), `polymorphic:<tables or kinds>`,
   *  `AOI`, or `unclassified`. */
  target: string
  rule: ReferenceRule
  /** Who refuses a cross-organization value (slice), as for tables. */
  owner: string
  /** The foreign key that already enforces existence, when there is one. */
  fk?: string
  /** Hard-rule scan item (MO-H0) that counts violations of this column, when one exists. */
  scan?: string
  note?: string
  seed?: true
}

export interface PersistedReferenceEntry {
  /** `none` = holds no reference to organization data; a list = the JSON paths that do; `open` = untyped,
   *  caller-defined payload where any id may be a reference (its owner scans or types it); `AOI`; or `unclassified`. */
  refs: 'none' | 'open' | 'AOI' | 'unclassified' | string[]
  owner: string
  /** The type the column's writer builds (repo-relative file + type name); its declaration is pinned by `writerDigest` (E11). */
  writer?: { file: string; type: string }
  writerDigest?: string
  note?: string
  seed?: true
}
