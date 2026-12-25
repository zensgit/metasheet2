/**
 * MO-S2a: what a write changed, read straight from the database. A status code says what the server answered, not what
 * it did: "it crossed", "it was refused" and "the owner can" are all judged by these rows.
 */
import type { MultiOrgFixture, OrgObjects } from '../../helpers/multi-org-fixture'

export type StateQuery = (objects: OrgObjects) => ReadonlyArray<readonly [sql: string, id: string | undefined]>

/** The rows of `table` whose `column` is the set's object of this kind. */
export const rowsOf = (table: string, column: string, kind: string): StateQuery => objects =>
  [[`SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.${column}::text = $1`, objects.ids[kind]]]

export const together = (...queries: StateQuery[]): StateQuery => objects => queries.flatMap(query => query(objects))

export async function snapshot(fx: MultiOrgFixture, state: StateQuery, objects: OrgObjects): Promise<string[]> {
  const rows: string[] = []
  for (const [sql, id] of state(objects)) {
    // An object the set does not have would read as "nothing changed" whatever happened.
    if (!id) throw new Error(`no object in this set for: ${sql}`)
    for (const found of (await fx.db.query(sql, [id])).rows) rows.push(JSON.stringify(found.row))
  }
  return rows.sort()
}

/** Every row is gone, or says it is deleted. */
export const gone = (rows: readonly string[]): boolean => rows.every(row => (JSON.parse(row) as { deleted_at?: unknown }).deleted_at != null)
