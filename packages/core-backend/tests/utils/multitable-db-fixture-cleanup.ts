import { expect } from 'vitest'

type FixtureQuery = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>

export async function seedFixturePermissionCodes(query: FixtureQuery, codes: string[], description: string) {
  const inserted = await query(
    `INSERT INTO permissions (code, name, description)
     SELECT code, code, $2 FROM unnest($1::text[]) AS code
     ON CONFLICT (code) DO NOTHING RETURNING code`,
    [codes, description],
  )
  return (inserted.rows as Array<{ code: string }>).map(({ code }) => code)
}

export async function deleteFixturePermissionCodes(query: FixtureQuery, insertedCodes: string[], description: string) {
  // The caller's transaction holds these locks through deletion so a concurrent FK reference
  // cannot slip between checking for external grants and deleting a permission.
  await query('SELECT code FROM permissions WHERE code = ANY($1::text[]) AND description = $2 ORDER BY code FOR UPDATE', [
    insertedCodes, description,
  ])
  const unreferenced = await query(
    `SELECT p.code FROM permissions p
      WHERE p.code = ANY($1::text[]) AND p.description = $2
        AND NOT EXISTS (SELECT 1 FROM user_permissions u WHERE u.permission_code = p.code)
        AND NOT EXISTS (SELECT 1 FROM role_permissions r WHERE r.permission_code = p.code)`,
    [insertedCodes, description],
  )
  const codes = (unreferenced.rows as Array<{ code: string }>).map(({ code }) => code)
  await query('DELETE FROM permissions WHERE code = ANY($1::text[]) AND description = $2', [codes, description])
  expect((await query('SELECT code FROM permissions WHERE code = ANY($1::text[])', [codes])).rows).toEqual([])
}

export async function deleteFixtureAuthorizationVersions(query: FixtureQuery, sheetIds: string[], subjectIds: string[] = []) {
  // Deleting sheets, users and grants bumps these counters. Remove them after fixture teardown.
  await query('DELETE FROM sheet_permission_versions WHERE sheet_id = ANY($1::text[])', [sheetIds])
  await query('DELETE FROM subject_authorization_versions WHERE subject_id = ANY($1::text[])', [subjectIds])
  expect((await query('SELECT sheet_id FROM sheet_permission_versions WHERE sheet_id = ANY($1::text[])', [sheetIds])).rows).toEqual([])
  expect((await query('SELECT subject_id FROM subject_authorization_versions WHERE subject_id = ANY($1::text[])', [subjectIds])).rows).toEqual([])
}
