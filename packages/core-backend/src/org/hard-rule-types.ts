/**
 * MO-H0: the shape of the hard-rule scan (ADR v5 A.3, I-09). The specification in hard-rule-spec-generated.ts is
 * derived from the MO-S2b reference manifests (which live with the tests) by
 * tests/org-isolation/generate-hard-rule-spec.ts; hard-rule-scanner.ts turns it into count queries.
 */

/** Where the organization of a row of a table comes from. `addedBy` names the slice that adds a column that does not
 *  exist yet; until then every check that needs it reports itself as pending. A parent column of `null` is resolved
 *  against the schema (the key of the parent). */
export type ScanTableOrg =
  | { via: 'column'; column: string; addedBy?: string; orgless?: ScanOrgless; through?: ScanOrgThrough }
  | { via: 'parent'; parent: string; on: ReadonlyArray<readonly [child: string, parentColumn: string | null]>
      /** Sheetless notices with these messages identify a course version instead of an assignment. */
      learningVersionMessages?: readonly string[] }
  | { via: 'none' }

/** The rows of a table that have no organization by design, so that no slice will ever attribute them: `column` is one
 *  of `values` or starts with `prefix`. Such a row belongs to no organization, so it may take from a `sharedOnly`
 *  table only what belongs to none either: a company's row there is a crossing. */
export type ScanOrgless = { column: string; sharedOnly?: ReadonlyArray<string> } & ({ values: ReadonlyArray<string> } | { prefix: string })

/** A row whose organization column is empty because another row says whose it is: it is of the organization of the
 *  row of `parent` whose `key` its `column` names. `emptyWhere` says which rows are empty by design; without it, every
 *  row that fills `column`. */
export interface ScanOrgThrough {
  column: string
  parent: string
  key: string
  emptyWhere?: { column: string; values: ReadonlyArray<string> }
}

/** Rows of a polymorphic column that their kind does not describe: each column of `where` holds one of its values.
 *  `table`: the value names a row there, by design also from a row that has no organization.
 *  `encoded`: the value is a length-prefixed key: ids naming rows of these tables, then the row's own organization,
 *  then what the row's column `last` holds, and nothing more. */
export type ScanException = { where: Readonly<Record<string, ReadonlyArray<string>>> }
  & ({ table: string } | { encoded: ReadonlyArray<string>; last: string })

/** What a reference column points at. */
export type ScanTarget =
  /** Rows of one table, joined on every column of the foreign key (null: the table's key, resolved at run time). */
  | { kind: 'table'; table: string; on: ReadonlyArray<readonly [column: string, targetColumn: string | null]> }
  /** A sibling column says which; a value no case names counts as unresolved. */
  | { kind: 'polymorphic'; by: string; cases: Readonly<Record<string, ScanCase>>; except?: ReadonlyArray<ScanException> }
  /** Any organization-owned object (ids whose kind the row does not say). */
  | { kind: 'object' }
  /** A plugin project handle, `<organization>:<plugin>`. */
  | { kind: 'project-handle' }
  /** A plugin object handle inside a project, resolved through the object registry. The project is the row's
   *  `projectColumn`, or the `<tenant>:<plugin>` project of the row's `tenantColumn`. */
  | { kind: 'object-handle'; projectColumn: string }
  | { kind: 'object-handle'; tenantColumn: string; plugin: string }
  /** A string handle with no table: the rows of one table that share it must be of one organization. */
  | { kind: 'shared-handle' }

/** One value of a polymorphic column's sibling. `null` is a target without organization data (a role of the global
 *  catalog, a free-text job title). A person in a row `retired` ends is history, like a signature. */
export type ScanCase = ScanTarget | { kind: 'person'; retired?: ReadonlyArray<ScanRetired> } | null

/**
 * A row that no longer grants anything and that nothing turns back on: a completed seat, a revoked, used or expired
 * row. Its person is listed like a historical signature, never a violation. `set`: the column is filled; `true` /
 * `false`: the boolean says so; `past` / `past-ms`: the timestamp (or epoch milliseconds) has passed; `superseded`:
 * the column names a revision that its head row has moved past. `unless` keeps a row live whose JSON column says it is
 * still waiting for its turn.
 */
export interface ScanRetired {
  column: string
  is: 'set' | 'true' | 'false' | 'past' | 'past-ms' | 'superseded'
  unless?: { column: string; path: readonly [string, string]; equals: string }
  /** For `superseded`: the revision table, its column naming the head row, and the head's column naming the current revision. */
  revision?: { table: string; parent: string; head: string; current: string }
}

/** How a person column names the person: the user id itself, or a row that belongs to one. */
export type ScanPerson = { kind: 'user' } | { kind: 'row'; table: string; key: string; userColumn: string }

export type ScanCheck =
  /** The row's own organization column names a registered organization. `optional`: the column is a reference the row
   *  may simply not have, so an empty one is no gap. */
  | { id: string; kind: 'org'; table: string; column: string; owner: string; optional?: true }
  /** The referenced object is of the row's organization. `history`: the row records what was done then, and nothing is
   *  done or shown by this reference now, so whatever became of the object is listed and holds nothing up. */
  | { id: string; kind: 'x'; table: string; column: string; owner: string; target: ScanTarget; history?: true }
  /** The person holding a live capability is a member of the row's organization. */
  | { id: string; kind: 'p-live'; table: string; column: string; owner: string; person: ScanPerson; when?: { column: string; value: string }; group?: { value: string }
    /** Any one of these retires the row. */
    retired?: ReadonlyArray<ScanRetired> }
  /** The ids inside a JSON column. `paths` are PostgreSQL jsonpaths with the kind of the value found there. */
  | { id: string; kind: 'json'; table: string; column: string; owner: string; paths: ReadonlyArray<readonly [string, string]> }
  /** A hand-written count over `needs` (`table.column`), returning violations, dangling, unresolved and listed. */
  | { id: string; kind: 'sql'; owner: string; needs: ReadonlyArray<string>; sql: string }

export interface ScanSpec {
  tables: Readonly<Record<string, ScanTableOrg>>
  /** Person column standing for the organization of a row of a deployment-global table (the person's home). */
  anchors: Readonly<Record<string, string>>
  checks: ReadonlyArray<ScanCheck>
  /** Scan items of the manifests that cannot find anything by construction (scan id -> why). */
  nothingToCompare: Readonly<Record<string, string>>
}
