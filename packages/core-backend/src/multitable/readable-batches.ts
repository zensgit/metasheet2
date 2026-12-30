/**
 * MO-H1: lists whose limit counts the rows the caller gets.
 *
 * Whether a row may be read is decided here and not in SQL, so a limit in the statement would count rows the caller
 * never sees, and without one the statement would bring in every row of the organization. The rows are read oldest first
 * in batches instead, until enough of them are readable or none are left. Strict mode only: in compatibility mode the
 * lists keep the one statement and the limit they have.
 *
 * A batch goes on from the last row looked at, and the index named at each statement (made by the migration of MO-H1)
 * has the rows in that order: no batch looks at the rows before it again. The batches grow, so that somebody who may read
 * next to nothing in a large organization does not wait for one round trip per two hundred rows.
 *
 * Outside a transaction each batch sees the database as it is then: a row that is added or removed meanwhile may or may
 * not be listed, as between two pages of any list.
 */
export const READABLE_BATCH_SIZE = 200
export const LARGEST_READABLE_BATCH = 3200
const following = (size: number): number => Math.min(2 * size, LARGEST_READABLE_BATCH)

/** The last row looked at. `listedAt` is the database's own text of its time: a JavaScript date would lose the microseconds. */
export interface ListPosition {
  readonly listedAt: string
  readonly id: string
}

export interface ListedRow {
  readonly id: string
  readonly listed_at: string
}

export interface ListStatement {
  readonly sql: string
  readonly params: unknown[]
}

/**
 * `meta_sheets.created_at` may be empty; such a row comes last, as it does in `ORDER BY created_at ASC`. The indexes are
 * on this very expression.
 */
const LISTED_AT = `COALESCE(created_at, 'infinity'::timestamptz)`

/** Adds what every batch has: the columns and conditions given, the rows after the position, in order, `size` of them. */
function batch(columns: string, from: string, params: unknown[], after: ListPosition | null, size: number): ListStatement {
  const at = params.length + 1
  return {
    sql: `SELECT ${columns}, ${LISTED_AT}::text AS listed_at
         FROM ${from}${after ? ` AND (${LISTED_AT}, id) > ($${at}::timestamptz, $${at + 1}::text)` : ''}
         ORDER BY ${LISTED_AT} ASC, id ASC
         LIMIT ${size}`,
    params: after ? [...params, after.listedAt, after.id] : params,
  }
}

const SYSTEM_KIND = `(to_jsonb(meta_sheets) ->> 'system_kind') AS system_kind`

/** GET /bases. Index: meta_bases_listed. `hiddenIds` is a pattern of ids that are nobody's to list. */
export const basesOfOrg = (orgId: string | null, hiddenIds: string, after: ListPosition | null, size: number): ListStatement => batch(
  `id, name, icon, color, owner_id, workspace_id, created_at,
             (SELECT name FROM users WHERE users.id = meta_bases.created_by) AS creator_name`,
  'meta_bases WHERE deleted_at IS NULL AND id !~ $1 AND org_id = $2', [hiddenIds, orgId], after, size)

/** GET /sheets. Index: meta_sheets_listed. */
export const sheetsOfOrg = (orgId: string | null, hiddenIds: string, after: ListPosition | null, size: number): ListStatement => batch(
  `id, base_id, name, description, ${SYSTEM_KIND},
             (to_jsonb(meta_sheets) ->> 'copied_from_kind') AS copied_from_kind,
             (to_jsonb(meta_sheets) ->> 'copied_at') AS copied_at`,
  'meta_sheets WHERE deleted_at IS NULL AND id !~ $1 AND base_id IN (SELECT id FROM meta_bases WHERE org_id = $2)',
  [hiddenIds, orgId], after, size)

/** The first rows of a list the caller may read, `limit` at most. */
export async function firstReadable<Row extends ListedRow, Kept>(
  limit: number,
  read: (after: ListPosition | null, size: number) => Promise<Row[]>,
  keep: (rows: Row[]) => Promise<Kept[]>,
): Promise<Kept[]> {
  const kept: Kept[] = []
  let after: ListPosition | null = null
  for (let size = READABLE_BATCH_SIZE; ; size = following(size)) {
    const rows = await read(after, size)
    if (rows.length > 0) for (const row of await keep(rows)) kept.push(row)
    if (rows.length >= limit || rows.length < size) return kept.slice(0, limit)
    const last = rows[rows.length - 1]!
    after = { listedAt: last.listed_at, id: last.id }
  }
}

/** Before every row: the smallest time, and an id shorter than any. */
const BEGINNING: ListPosition = { listedAt: '-infinity', id: '' }

/**
 * The next `each` sheets of every base given, after the position in it. Index: meta_sheets_base_listed.
 *
 * The limit is on the rows of the index after the position, whichever base they are of, and the rows of the next base
 * are dropped afterwards. With `base_id = c.base` inside, the planner reckons with a base of average size and reads and
 * sorts all of a large one for every batch; like this no statement looks at more than `each` rows for a base.
 */
export function sheetsOfBases(bases: ReadonlyArray<ListPosition & { readonly baseId: string }>, each: number): ListStatement {
  return {
    sql: `SELECT s.* FROM unnest($1::text[], $2::timestamptz[], $3::text[]) AS c(base, listed_at, id)
         CROSS JOIN LATERAL (
           SELECT id, base_id, name, description, ${SYSTEM_KIND},
             (to_jsonb(meta_sheets) ->> 'row_level_read_permissions_enabled')::boolean AS row_level_read_permissions_enabled,
             ${LISTED_AT} AS position, ${LISTED_AT}::text AS listed_at
           FROM meta_sheets
           WHERE deleted_at IS NULL AND (base_id, ${LISTED_AT}, id) > (c.base, c.listed_at, c.id)
           ORDER BY base_id ASC, ${LISTED_AT} ASC, id ASC
           LIMIT $4
         ) s
         WHERE s.base_id = c.base
         ORDER BY s.base_id, s.position, s.id`,
    params: [bases.map(base => base.baseId), bases.map(base => base.listedAt), bases.map(base => base.id), each],
  }
}

/** POST /templates: the sheets of one base, or of these ids the ones that are in it (found by the ids themselves). */
export const sheetsOfBase = (baseId: string, sheetIds: string[] | null, after: ListPosition | null, size: number): ListStatement => (
  sheetIds === null
    ? sheetsOfBases([{ baseId, ...(after ?? BEGINNING) }], size)
    : batch(`id, base_id, name, description, ${SYSTEM_KIND}`,
      'meta_sheets WHERE base_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])', [baseId, sheetIds], after, size))

export interface SheetOfBase extends ListedRow {
  readonly base_id: string
}

/**
 * Goes through the sheets of several bases at once, each base from where it was left, one batch at a time. The caller
 * says before every batch which bases it still wants to know about.
 */
export function walkSheetsOfBases<Row extends SheetOfBase>(run: (statement: ListStatement) => Promise<Row[]>) {
  /** Not there: not begun. Null: at its end. */
  const reached = new Map<string, ListPosition | null>()
  let size = READABLE_BATCH_SIZE
  /** Of these bases, the ones that have sheets nobody looked at, or were not asked about yet. */
  const unfinished = (baseIds: readonly string[]): string[] => baseIds.filter(id => reached.get(id) !== null)
  const next = async (baseIds: readonly string[]): Promise<Row[]> => {
    const asked = unfinished(baseIds).slice(0, size)
    if (asked.length === 0) return []
    const each = Math.floor(size / asked.length)
    const rows = await run(sheetsOfBases(asked.map(baseId => ({ baseId, ...(reached.get(baseId) ?? BEGINNING) })), each))
    const got = new Map<string, number>()
    for (const row of rows) {
      reached.set(row.base_id, { listedAt: row.listed_at, id: row.id })
      got.set(row.base_id, (got.get(row.base_id) ?? 0) + 1)
    }
    for (const id of asked) if ((got.get(id) ?? 0) < each) reached.set(id, null)
    size = following(size)
    return rows
  }
  return { unfinished, next }
}
