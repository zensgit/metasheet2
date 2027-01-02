import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { MultiOrgFixture } from './multi-org-fixture'

const REFUSED = { ok: false, error: { code: 'CROSS_ORG_REFERENCE', message: 'The referenced object is not available in this organization' } }

/**
 * A new sheet has an id nobody knows, so nobody names it on purpose. An old setting still can: one that names a sheet which is
 * gone and comes again. Here a field of another organization gets to name the new sheet right before the wall looks, or, if
 * nothing looks, right before the sheet is stored: without the wall the request is then answered as done.
 */
export function newSheetWallCases(get: () => MultiOrgFixture, setStrict: (strict: boolean) => void): void {
  const requests = {
    'a copy': async () => {
      const { db, objects, call } = get()
      const source = `sheet_${randomUUID()}`
      await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [source, objects.a.ids.base])
      return {
        ask: () => call('aAdmin', 'POST', `/api/multitable/sheets/${source}/copy`, { body: { withData: false, permissionMode: 'inherit' } }),
        // A refusal is written down with the answer that was given.
        refusal: async () => (await db.query(`SELECT metadata ->> 'statusCode' AS status, metadata ->> 'errorCode' AS code FROM operation_audit_logs
          WHERE action = 'multitable.sheet.copy' AND resource_id = $1`, [source])).rows,
        expected: [{ status: '422', code: 'CROSS_ORG_REFERENCE' }],
      }
    },
    'the People sheet of a base': async () => {
      const { db, orgs, users, call } = get()
      const [base, sheet] = [`base_${randomUUID()}`, `sheet_${randomUUID()}`]
      await db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1, $1, $2, $3)', [base, orgs.a, users.aAdmin])
      await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, base])
      return {
        ask: () => call('aAdmin', 'POST', '/api/multitable/person-fields/prepare', { body: { sheetId: sheet } }),
        refusal: async () => (await db.query('SELECT id FROM meta_sheets WHERE base_id = $1', [base])).rows,
        expected: [{ id: sheet }],
      }
    },
    'a sheet of a template': async () => {
      const { db, call } = get()
      const listed = await call('aAdmin', 'GET', '/api/multitable/templates')
      const baseName = `installed ${randomUUID()}`
      return {
        ask: () => call('aAdmin', 'POST', `/api/multitable/templates/${listed.data.data.templates[0].id}/install`, { body: { baseName } }),
        refusal: async () => (await db.query('SELECT id FROM meta_bases WHERE name = $1', [baseName])).rows,
        expected: [],
      }
    },
  }

  it.each((Object.keys(requests) as Array<keyof typeof requests>).flatMap(what => [[what, true], [what, false]] as const))(
    'refuses %s that a field of another organization names (strict: %s)', async (what, strict) => {
      setStrict(strict)
      const { db, objects } = get()
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      const { ask, refusal, expected } = await requests[what]()
      const pool = poolManager.get()
      const transaction = pool.transaction.bind(pool) as (work: (client: { query: (...args: unknown[]) => unknown }) => unknown) => Promise<unknown>
      const named = new Set<unknown>()
      const spy = vi.spyOn(pool, 'transaction').mockImplementation(((work: (client: object) => unknown) => transaction(client => work({
        ...client,
        query: async (...args: unknown[]) => {
          const [sql, params] = args as [unknown, unknown[] | undefined]
          if (typeof sql === 'string' && /NOT EXISTS \(SELECT 1 FROM meta_sheets WHERE id = \$1\)|INSERT INTO meta_sheets\s/.test(sql) && !named.has(params![0])) {
            named.add(params![0])
            await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, 'Old link', 'link', $3, 1)`,
              [`fld_named_${randomUUID()}`, objects.b.ids.sheet, { foreignSheetId: params![0] }])
          }
          return client.query(...args)
        },
      }))) as never)
      try {
        const reply = await ask()
        expect(named.size).toBeGreaterThan(0)
        if (!strict) expect(reply.status, reply.text).toBeLessThan(300)
        else {
          expect([reply.status, reply.data]).toEqual([422, REFUSED])
          expect(await refusal()).toEqual(expected)
        }
      } finally {
        spy.mockRestore()
        await db.query("DELETE FROM meta_fields WHERE id LIKE 'fld\\_named\\_%'")
      }
    })
}
