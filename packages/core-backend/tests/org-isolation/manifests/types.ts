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
  /** Rows that belong somewhere other than `parent` / `orgColumn` says: matched by exact column values, resolved by a
   *  named resolver in tests/org-isolation/ownership.ts to the row they belong to. */
  variants?: Array<{ name: string; when: Record<string, string>; target: string; resolve: string; owner: string; writer: string; note?: string }>
  note?: string
  /** AOI owns it but AOI's table classification does not list it yet; no MO rule of its own (coordination §7). */
  aoiPending?: true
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
  /** Every foreign key the column takes part in, both ends: `name: (columns) -> target(columns)` (compared with the
   *  migrated schema by org-reference-manifests.db.test.ts). */
  fks?: string[]
  /** The target is not a foreign-key target on purpose (a composite key that checks the organization, a membership or a
   *  parent row); the note says why. Never for a single-column key except the row's own organization column. */
  logicalTarget?: true
  /** A reference that neither the column's name (`_id` / `_ids`) nor a foreign key announces: the closed-world guard
   *  cannot find such a column by itself, so for this row it only checks that the column exists. */
  outsideNaming?: true
  /** Hard-rule scan item (MO-H0) that counts violations of this column: `x:` same organization as the row, `p-live:`
   *  a live person capability held by a member, `org:` the row's organization column. */
  scan?: string
  /** The MO-H0 case (a seeded violation) that proves the scan counts it. */
  case?: string
  /** Why the column needs no scan (not organization data, a historical signature, AOI). */
  exempt?: string
  note?: string
  seed?: true
}

export interface PayloadBinding { kind: 'type' | 'function' | 'method' | 'callers' | 'write'; file: string; symbol: string; arg?: number; write?: string; column?: string }

export interface PersistedReferenceEntry {
  /** `none` = holds no reference to organization data; a list = the JSON paths that do; `open` = untyped,
   *  caller-defined payload where any id may be a reference (its owner scans or types it); `AOI`; or `unclassified`. */
  refs: 'none' | 'open' | 'AOI' | 'unclassified' | string[]
  owner: string
  /** The column's writer (E11): the type it serializes, the function / `Class.method` that builds the payload, or —
   *  when the writer takes the payload as `unknown` — every call site that hands it one (`callers`: the argument
   *  expression at `arg` of each call to `symbol`). `writerDigest` pins those declarations and their in-repo closure,
   *  following type references and the functions they call. */
  writer?: PayloadBinding | PayloadBinding[]
  writerDigest?: string
  /** MO-H0 scan item over the JSON paths (`json:`), or over an open payload (`json-open:`), and its case. */
  scan?: string
  case?: string
  /** Why the column has no writer to bind: nothing in the repository writes it, or it stores an outside payload verbatim. */
  exempt?: string
  note?: string
  seed?: true
}
