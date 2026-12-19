/**
 * OAPI-2a — comments:write token comment-create (real DB, full server).
 *
 * The comment path is a SEPARATE write surface from records (its own router + CommentService + Kysely
 * transaction), so it needs its own golden. Proves, through the full MetaSheetServer (the global gate +
 * the route's apiTokenAuth → rate-limit → requireScope → rbacGuard chain):
 *   - comments:write token → POST /api/comments → 2xx + a COMMITTED audit row (operation=create,
 *     scope=comments:write, actor=creator) — the Kysely in-txn audit path;
 *   - wrong scope (records:read) → 403 INSUFFICIENT_SCOPE + a DENIED audit row + NO comment;
 *   - revoked → 401, no comment.
 * Runs only with DATABASE_URL.
 */
import net from 'net'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import { db } from '../../src/db/db'
import { ApiTokenService } from '../../src/multitable/api-token-service'
import { fixtureIssuanceCredential } from '../helpers/api-token-issuance-credential'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const TS = Date.now()
const CREATOR = `user_oapi2cw_${TS}`
const SHEET = `sheet_oapi2cw_${TS}`
// The comment routes now refuse a sheet that does not exist or was soft-deleted (404, after the capability
// 403), so the fixture must create a LIVE sheet instead of addressing a made-up id.
const BASE = `base_oapi2cw_${TS}`
const ROW = `rec_oapi2cw_${TS}`
const q = (sql: string, params: unknown[]) => poolManager.get().query(sql, params)

async function canListen(): Promise<boolean> {
  return await new Promise((r) => {
    const s = net.createServer()
    s.once('error', () => r(false))
    s.listen(0, '127.0.0.1', () => s.close(() => r(true)))
  })
}

describeIfDatabase('OAPI-2a comments:write token comment-create (real DB, full server)', () => {
  let server: MetaSheetServer | undefined
  let base = ''
  let tokWrite = ''
  let tokWriteId = ''
  let tokWrongScope = ''
  let tokWrongScopeId = ''
  let tokRevoked = ''

  const postComment = (token: string, body: unknown) =>
    fetch(`${base}/api/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const commentCount = async (): Promise<number> =>
    Number(((await q('SELECT COUNT(*)::int AS n FROM meta_comments WHERE spreadsheet_id = $1', [SHEET])).rows[0] as { n: number }).n)
  const auditRows = async (
    tokenId: string,
  ): Promise<Array<{ operation: string; outcome: string; status_code: number | null; scope: string; actor_id: string }>> =>
    (await q('SELECT operation, outcome, status_code, scope, actor_id FROM oapi_write_audit WHERE token_id = $1', [tokenId]))
      .rows as Array<{ operation: string; outcome: string; status_code: number | null; scope: string; actor_id: string }>

  beforeAll(async () => {
    expect(await canListen()).toBe(true)
    // Creator holds comments:write (→ rbacGuard('comments','write') passes) AND multitable:read (→ the G-8
    // sheet-read gate `ensureSheetReadable` passes, since decision A′ makes a comment WRITE token require
    // min(scope, creator RBAC, creator sheet-read); a comment writer must be able to read the target sheet).
    // The comments-RBAC min-spine + the no-sheet-read 403 differential are covered by the OAPI-1 golden.
    await q(
      `INSERT INTO users (id, email, name, password_hash, role, permissions, is_active, is_admin)
       VALUES ($1,$2,$3,'x','member',$4::jsonb, TRUE, TRUE)
       ON CONFLICT (id) DO UPDATE SET is_admin = TRUE, permissions = EXCLUDED.permissions`,
      [CREATOR, `${CREATOR}@t.local`, 'CmtWriter', JSON.stringify(['comments:write', 'multitable:read'])],
    )
    await q(`INSERT INTO meta_bases (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [BASE, 'OAPI-2a Comments Base'])
    await q(`INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`, [SHEET, BASE, 'OAPI-2a Comments Sheet'])

    const svc = new ApiTokenService(db)
    const w = await svc.createToken(CREATOR, { name: 'cw', scopes: ['comments:write'] }, await fixtureIssuanceCredential(db, CREATOR))
    tokWrite = w.plainTextToken
    tokWriteId = w.token.id
    const ws = await svc.createToken(CREATOR, { name: 'rr', scopes: ['records:read'] }, await fixtureIssuanceCredential(db, CREATOR))
    tokWrongScope = ws.plainTextToken
    tokWrongScopeId = ws.token.id
    const rv = await svc.createToken(CREATOR, { name: 'rv', scopes: ['comments:write'] }, await fixtureIssuanceCredential(db, CREATOR))
    tokRevoked = rv.plainTextToken
    await svc.revokeToken(rv.token.id, CREATOR)

    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    await server.start()
    base = `http://127.0.0.1:${server.getAddress()!.port}`
  })

  afterAll(async () => {
    await db.deleteFrom('multitable_api_tokens').where('created_by', '=', CREATOR).execute().catch(() => {})
    await q('DELETE FROM oapi_write_audit WHERE token_id = ANY($1::text[])', [[tokWriteId, tokWrongScopeId]]).catch(() => {})
    await q('DELETE FROM meta_comments WHERE spreadsheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM users WHERE id = $1', [CREATOR]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
    if (server) await server.stop()
  })

  test('sentinel: DATABASE_URL set', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  test('comments:write → POST /api/comments 2xx + committed audit (operation=create, scope=comments:write)', async () => {
    const before = await commentCount()
    const res = await postComment(tokWrite, { spreadsheetId: SHEET, rowId: ROW, content: 'hello from token' })
    expect([200, 201]).toContain(res.status)
    const { data } = await res.json()
    expect(data.comment.authorId).toBe(CREATOR)
    expect(data.comment).not.toHaveProperty('authorName')
    expect(await commentCount()).toBe(before + 1)
    const committed = (await auditRows(tokWriteId)).filter(
      (r) => r.outcome === 'committed' && r.operation === 'create' && r.scope === 'comments:write',
    )
    expect(committed.length).toBeGreaterThanOrEqual(1)
    expect(committed[0].actor_id).toBe(CREATOR) // acts-as-creator
  })

  test('wrong scope (records:read) → 403 INSUFFICIENT_SCOPE + denied audit + no comment', async () => {
    const before = await commentCount()
    const res = await postComment(tokWrongScope, { spreadsheetId: SHEET, rowId: ROW, content: 'should not exist' })
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).toContain('INSUFFICIENT_SCOPE')
    expect(await commentCount()).toBe(before)
    // The finish listener persists asynchronously; observe the row, not a fixed sleep.
    await vi.waitFor(async () => {
      expect((await auditRows(tokWrongScopeId)).some((r) => r.outcome === 'denied' && r.status_code === 403)).toBe(true)
    }, { timeout: 5000, interval: 50 })
  })

  test('revoked token → 401, no comment', async () => {
    const before = await commentCount()
    expect((await postComment(tokRevoked, { spreadsheetId: SHEET, rowId: ROW, content: 'x' })).status).toBe(401)
    expect(await commentCount()).toBe(before)
  })
})
