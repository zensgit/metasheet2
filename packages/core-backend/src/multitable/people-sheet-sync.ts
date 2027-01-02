import { randomUUID } from 'node:crypto'
import { ACTIVE_ORG_MEMBERS } from '../org/org-membership'
import type { ObjectOrgQuery } from '../org/object-org'
import type { YjsRecordIncarnation } from '../collab/yjs-record-incarnation'
import { normalizeJson } from './field-codecs'

/** Members mirrored, and old rows decoded, at a time. */
const PEOPLE_PER_BATCH = 500

interface MirrorRow {
  readonly id: string
  readonly data: Record<string, unknown>
}

/**
 * Old data can be a JSON string that holds the object. No statement finds the member in it, so it is decoded here, as every
 * reader does: once in a sync, a part after the other in the order of the ids. Answers the rows by the member they name.
 */
async function oldRowsByMember(query: ObjectOrgQuery, sheetId: string, userIdFieldId: string): Promise<Map<string, MirrorRow[]>> {
  const byMember = new Map<string, MirrorRow[]>()
  for (let after = ''; ;) {
    const rows = (await query(
      `SELECT id, data FROM meta_records
        WHERE sheet_id = $1 AND jsonb_typeof(data) <> 'object' AND id > $2 ORDER BY id LIMIT ${PEOPLE_PER_BATCH}`,
      [sheetId, after],
    )).rows as Array<{ id: string; data: unknown }>
    for (const { id, data: stored } of rows) {
      const data = normalizeJson(stored)
      const userId = String(data[userIdFieldId] ?? '')
      if (userId) byMember.set(userId, [...byMember.get(userId) ?? [], { id, data }])
    }
    if (rows.length < PEOPLE_PER_BATCH) return byMember
    after = rows[rows.length - 1]!.id
  }
}

/**
 * Mirrors the active members of one organization into its People sheet (strict mode), a batch of members after the other
 * in the order of their ids, all in the transaction of the caller. A member can own more than one row (two concurrent
 * first syncs, a duplicated row): each that is stale is rewritten. Rows of anybody else stay as they are.
 *
 * A rewrite sets the two cells of the sync and removes the retired ones; other keys of the row are kept. Data that is no
 * JSON object cannot lose a key and is replaced. Answers the rewritten rows.
 */
export async function syncOrganizationPeople(query: ObjectOrgQuery, people: {
  orgId: string
  sheetId: string
  userIdFieldId: string
  nameFieldId: string
  retiredFieldIds: readonly string[]
}): Promise<YjsRecordIncarnation[]> {
  const { orgId, sheetId, userIdFieldId, nameFieldId, retiredFieldIds } = people
  const rewritten: YjsRecordIncarnation[] = []
  const old = await oldRowsByMember(query, sheetId, userIdFieldId)
  for (let after = ''; ;) {
    const members = (await query(
      `SELECT u.id, u.name ${ACTIVE_ORG_MEMBERS} AND uo.org_id = $1 AND u.id > $2 ORDER BY u.id LIMIT ${PEOPLE_PER_BATCH}`,
      [orgId, after],
    )).rows as Array<{ id: string; name: string | null }>
    if (members.length === 0) return rewritten
    // A member without a name shows as their id, which `User ID` already says; never as their email (#5807).
    const cells = new Map(members.map(({ id, name }) => [id, { [userIdFieldId]: id, [nameFieldId]: name?.trim() || id }]))

    const { rows } = await query(
      'SELECT id, data FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = ANY($3::text[])',
      [sheetId, userIdFieldId, [...cells.keys()]],
    )
    const mirrored = new Set<string>()
    const stale: Array<{ id: string; data: Record<string, string> }> = []
    for (const { id, data } of [...rows as MirrorRow[], ...[...cells.keys()].flatMap(id => old.get(id) ?? [])]) {
      const userId = String(data[userIdFieldId])
      const next = cells.get(userId)!
      mirrored.add(userId)
      if (data[nameFieldId] !== next[nameFieldId] || retiredFieldIds.some(retired => Object.hasOwn(data, retired))) stale.push({ id, data: next })
    }

    const missing = [...cells].filter(([id]) => !mirrored.has(id)).map(([, data]) => data)
    if (missing.length > 0) {
      // revision-exempt: internal people-directory sync (INSERT) — system sheet, mirror of `users`, regenerable.
      await query(
        `INSERT INTO meta_records (id, sheet_id, data, version)
         SELECT person.id, $1, person.data::jsonb, 1 FROM unnest($2::text[], $3::text[]) AS person (id, data)`,
        [sheetId, missing.map(() => `rec_${randomUUID()}`), missing.map(data => JSON.stringify(data))],
      )
    }
    if (stale.length > 0) {
      // lock-exempt: internal people-directory sync — system sheet, not a user-facing record edit path.
      // revision-exempt: internal people-directory sync (UPDATE) — system sheet, not a user-content edit.
      const updated = await query(
        `UPDATE meta_records AS r
         SET data = (CASE WHEN jsonb_typeof(r.data) = 'object' THEN r.data - $3::text[] ELSE '{}'::jsonb END) || person.data::jsonb,
             version = r.version + 1, updated_at = now()
         FROM unnest($1::text[], $2::text[]) AS person (id, data)
         WHERE r.id = person.id RETURNING r.id, r.yjs_incarnation, r.version`,
        [stale.map(row => row.id), stale.map(row => JSON.stringify(row.data)), [...retiredFieldIds]],
      )
      // A persisted Y.Doc of these rows would still hold the old values; the route purges it after COMMIT.
      for (const row of updated.rows as Array<{ id: string; yjs_incarnation: string | null; version: number }>) {
        rewritten.push({ recordId: row.id, incarnation: row.yjs_incarnation, committedVersion: Number(row.version) })
      }
    }
    after = members[members.length - 1]!.id
  }
}
