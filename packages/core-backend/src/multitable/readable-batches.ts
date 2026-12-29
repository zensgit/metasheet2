/**
 * MO-H1: a list whose limit counts the rows the caller gets.
 *
 * Whether a row may be read is decided here and not in SQL, so a limit in the statement would count rows the caller
 * never sees, and without one the statement would bring in every row of the organization. The rows are read oldest first
 * in batches instead, until enough of them are readable or none are left. Strict mode only: in compatibility mode the
 * lists keep the one statement and the limit they have.
 */
export const READABLE_BATCH_SIZE = 200

/** The last row looked at. `listedAt` is the database's own text of its time: a JavaScript date would lose the microseconds. */
export interface ListPosition {
  readonly listedAt: string
  readonly id: string
}

export interface ListedRow {
  readonly id: string
  readonly listed_at: string
}

/** `meta_sheets.created_at` may be empty; such a row comes last, as it does in `ORDER BY created_at ASC`. */
const LISTED_AT = `COALESCE(created_at, 'infinity'::timestamptz)`

/** For the statement of a batch, with the two parameters `positionParams` gives. */
export const LISTED_AT_COLUMN = `${LISTED_AT}::text AS listed_at`
export const LISTED_AFTER = (listedAt: string, id: string): string =>
  `(${listedAt}::timestamptz IS NULL OR (${LISTED_AT}, id) > (${listedAt}::timestamptz, ${id}::text))`
export const LISTED_ORDER = `ORDER BY ${LISTED_AT} ASC, id ASC LIMIT ${READABLE_BATCH_SIZE}`
export const positionParams = (after: ListPosition | null): [string | null, string | null] => [after?.listedAt ?? null, after?.id ?? null]

export async function firstReadable<Row extends ListedRow, Kept>(
  limit: number,
  read: (after: ListPosition | null) => Promise<Row[]>,
  keep: (rows: Row[]) => Promise<Kept[]>,
): Promise<Kept[]> {
  const kept: Kept[] = []
  let after: ListPosition | null = null
  for (;;) {
    const rows = await read(after)
    if (rows.length > 0) kept.push(...await keep(rows))
    if (kept.length >= limit || rows.length < READABLE_BATCH_SIZE) return kept.slice(0, limit)
    const last = rows[rows.length - 1]!
    after = { listedAt: last.listed_at, id: last.id }
  }
}
