import { randomUUID } from 'node:crypto'
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import type { MultiOrgFixture } from './multi-org-fixture'

export function filesOrgCases(fixture: () => MultiOrgFixture, setStrict: (strict: boolean) => void): void {
  describe('files and approval attachment organization', () => {
    async function upload(): Promise<string> {
      const body = new FormData()
      body.append('file', new Blob(['file content'], { type: 'text/plain' }), 'evidence.txt')
      const reply = await fixture().call('aMember', 'POST', '/api/files/upload', { body })
      expect(reply.status, reply.text).toBe(200)
      return reply.data.file.id
    }

    it.each([true, false])('writes the session organization on upload (strict %s)', async strict => {
      setStrict(strict)
      const { call, db, orgs } = fixture()
      const id = await upload()
      const presign = await call('bMember', 'POST', '/api/files/presign', { body: { filename: 'evidence.txt', fileId: id } })
      expect(presign.status).toBe(200)
      expect(presign.data.fileId).toBeTruthy()
      expect(presign.text).not.toContain(id)
      const result = await db.query("SELECT to_jsonb(f)->>'org_id' AS org_id FROM files f WHERE id = $1", [id])
      expect(result.rows).toEqual([{ org_id: orgs.a }])
    })

    it('takes an upload in compatibility mode also when the session has no organization that can own a file', async () => {
      const { call, db, orgs, users } = fixture()
      const closed = await call('aAdmin', 'POST', `/api/admin/orgs/${orgs.c}/close`)
      expect(closed.status, closed.text).toBe(200)
      const { filesRouter } = await import('../../src/routes/files')
      // The router on its own: the server of the fixture is strict before a request reaches it.
      const app = express().use(express.json(), filesRouter())
      const send = (claims: Record<string, unknown>) => request(app).post('/api/files/upload')
        .set('authorization', 'Bearer ' + jwt.sign({ email: 'upload@example.test', role: 'user', ...claims }, process.env.JWT_SECRET!))
        .set('x-tenant-id', orgs.b)
        .attach('file', Buffer.from('file content'), 'evidence.txt')
      const owner = async (claims: Record<string, unknown>) => {
        const reply = await send(claims)
        expect(reply.status, reply.text).toBe(200)
        return (await db.query('SELECT org_id FROM files WHERE id = $1', [reply.body.file.id])).rows
      }
      const withoutOrg = { userId: users.noOrg }
      setStrict(false)
      expect(await owner({ userId: users.aMember, tenantId: orgs.a })).toEqual([{ org_id: orgs.a }])
      expect(await owner(withoutOrg)).toEqual([{ org_id: null }])
      expect(await owner({ userId: users.suspended, tenantId: orgs.c })).toEqual([{ org_id: null }])
      process.env.RBAC_TOKEN_TRUST = 'true'
      try {
        expect(await owner({ userId: users.aMember, tenantId: 'not-registered', roles: ['user'], perms: ['multitable:read'] }))
          .toEqual([{ org_id: null }])
      } finally {
        process.env.RBAC_TOKEN_TRUST = 'false'
      }
      setStrict(true)
      const refused = await send(withoutOrg)
      expect([refused.status, refused.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      const presign = await request(app).post('/api/files/presign')
        .set('authorization', 'Bearer ' + jwt.sign({ email: 'upload@example.test', role: 'user', ...withoutOrg }, process.env.JWT_SECRET!))
        .send({ filename: 'evidence.txt' })
      expect([presign.status, presign.body.error?.code]).toEqual([403, 'SESSION_ORG_REQUIRED'])
      expect(presign.text).not.toContain('fileId')
    })

    it('requires the same organization before granting owner or administrator access', async () => {
      const { call, db, users } = fixture()
      const id = await upload()
      const route = `/api/files/${id}`
      expect((await call('aMember', 'GET', route)).status).toBe(200)
      expect((await call('aAdmin', 'GET', route + '/download')).text).toBe('file content')
      expect((await call('delegate', 'GET', route)).status).toBe(404)
      await db.query('UPDATE files SET owner_id = $2 WHERE id = $1', [id, users.bMember])
      for (const actor of ['bMember', 'bAdmin'] as const) {
        const list = await call(actor, 'GET', '/api/files')
        expect(list.status).toBe(200)
        expect.soft(list.text).not.toContain(id)
        for (const path of [route, route + '/download']) {
          const missing = await call(actor, 'GET', path.replace(id, randomUUID()))
          expect(missing.status).toBe(404)
          expect.soft(await call(actor, 'GET', path)).toEqual(missing)
        }
      }
      const override = { headers: { 'x-http-method-override': 'DELETE' } }
      const missing = await call('bAdmin', 'DELETE', '/api/files/' + randomUUID())
      expect(missing.status).toBe(404)
      expect.soft(await call('bAdmin', 'POST', route, override)).toEqual(missing)
      expect.soft(await call('bMember', 'DELETE', route)).toEqual(missing)
      expect((await call('aAdmin', 'GET', '/api/files')).text).toContain(id)
      setStrict(false)
      expect((await call('bMember', 'GET', route)).status).toBe(200)
      expect((await call('bAdmin', 'GET', route)).status).toBe(200)
      setStrict(true)
      expect((await call('aAdmin', 'DELETE', route)).status).toBe(200)
    })

    it('lists files in bounded pages of a fixed order in strict mode, whatever page is asked for', async () => {
      const { call, db, orgs, users } = fixture()
      const owner = users.bMember
      // Three more than a page, all of one moment: only the id puts them in an order.
      await db.query(`INSERT INTO files (id, owner_id, org_id, created_at)
        SELECT 'page-' || lpad(n::text, 4, '0'), $1, $2, '2099-01-01' FROM generate_series(1, 203) n`, [owner, orgs.b])
      try {
        const page = async (query: string) => {
          const reply = await call('bMember', 'GET', '/api/files?' + query)
          expect(reply.status, reply.text).toBe(200)
          return { ...reply.data, data: reply.data.data.map((file: { id: string }) => file.id).filter((id: string) => id.startsWith('page-')) }
        }
        const ids = Array.from({ length: 203 }, (_, n) => 'page-' + String(n + 1).padStart(4, '0'))
        expect(await page('limit=100000')).toMatchObject({ limit: 200, offset: 0, data: ids.slice(0, 200) })
        expect((await page('limit=200&offset=200')).data).toEqual(ids.slice(200))
        expect(await page('limit=-5&offset=-5')).toMatchObject({ limit: 1, offset: 0, data: ids.slice(0, 1) })
        setStrict(false)
        expect((await page('limit=203')).data).toHaveLength(203)
      } finally {
        await db.query("DELETE FROM files WHERE id LIKE 'page-%'")
      }
    })

    it('hides unassigned files and disables the administrator fallback to the storage index', async () => {
      const { call, db } = fixture()
      const id = await upload()
      const route = `/api/files/${id}`
      await db.query('DELETE FROM files WHERE id = $1', [id])
      expect.soft((await call('aAdmin', 'GET', route + '/download')).status).toBe(404)
      await db.query('INSERT INTO files (id, owner_id, storage_key) VALUES ($1, $2, $1)', [id, fixture().users.aMember])
      expect.soft((await call('aMember', 'GET', route)).status).toBe(404)
      expect.soft((await call('aAdmin', 'GET', route)).status).toBe(404)
      await db.query('DELETE FROM files WHERE id = $1', [id])
      setStrict(false)
      expect((await call('aAdmin', 'GET', route + '/download')).text).toBe('file content')
    })

    it.each(['form_field', 'process'])('binds %s only when the instance, attachment and acting organization agree', async kind => {
      const { db, users, orgs, objects } = fixture()
      const { bindAttachmentsOnSubmit } = await import('../../src/services/approval-attachment-reconciler')
      const { bindProcessAttachmentsOnAction } = await import('../../src/services/approval-process-attachment-bind')
      const actorId = users.aAdmin
      const bind = (id: string, instanceId: string, orgId: string) => kind === 'form_field'
        ? bindAttachmentsOnSubmit(db, actorId, orgId, instanceId, { evidence: [id] })
        : bindProcessAttachmentsOnAction(db, {
          attachmentIds: [id], actorId, orgId, instanceId, nodeKey: 'approve', actionRecordId: '1',
        })
      const stage = async (instanceId: string) => {
        const id = randomUUID()
        await db.query(`INSERT INTO approval_attachments
          (id, org_id, uploader_id, field_id, storage_key, file_name, mime_type, size_bytes, bind_kind, staged_instance_id)
          VALUES ($1, $2, $3, $4, $1, 'evidence.txt', 'text/plain', 12, $5, $6)`,
        [id, orgs.a, actorId, kind === 'form_field' ? 'evidence' : null, kind, kind === 'process' ? instanceId : null])
        return id
      }
      const local = objects.a.ids.approval!
      const foreign = objects.b.ids.approval!
      const id = await stage(foreign)
      await expect(bind(id, foreign, orgs.a)).rejects.toMatchObject({ httpStatus: 400 })
      await expect(bind(id, foreign, orgs.b)).rejects.toMatchObject({ httpStatus: 400 })
      expect((await db.query('SELECT status, instance_id FROM approval_attachments WHERE id = $1', [id])).rows)
        .toEqual([{ status: 'unbound', instance_id: null }])
      expect(await bind(await stage(local), local, orgs.a)).toEqual({ bound: 1 })
      setStrict(false)
      expect(await bind(id, foreign, orgs.a)).toEqual({ bound: 1 })
    })

    it('binds process comments in the verified session organization and rolls back foreign references', async () => {
      const { call, db, objects, orgs, users } = fixture()
      const instance = objects.b.ids.approval!
      const stage = async (org: string) => {
        const id = randomUUID()
        await db.query(`INSERT INTO approval_attachments
          (id, org_id, uploader_id, storage_key, file_name, mime_type, size_bytes, bind_kind, staged_instance_id)
          VALUES ($1, $2, $3, $1, 'evidence.txt', 'text/plain', 12, 'process', $4)`, [id, org, users.bAdmin, instance])
        return id
      }
      const comment = (id: string) => call('bAdmin', 'POST', `/api/approvals/${instance}/actions`, {
        body: { action: 'comment', comment: 'review', attachmentIds: [id] },
      })
      const foreign = await stage(orgs.a)
      const missing = await comment(randomUUID())
      expect(missing.status, missing.text).toBe(400)
      expect(await comment(foreign)).toEqual(missing)
      const local = await stage(orgs.b)
      const result = await comment(local)
      expect(result.status, result.text).toBe(200)
      const rows = await db.query('SELECT id, status FROM approval_attachments WHERE id = ANY($1) ORDER BY status', [[local, foreign]])
      expect(rows.rows).toEqual([{ id: local, status: 'bound' }, { id: foreign, status: 'unbound' }])

      // Without a session: the organization the work was started for, and nothing when there is none.
      const { ApprovalProductService } = await import('../../src/services/ApprovalProductService')
      const next = await stage(orgs.b)
      const work = (acting: { actingOrgId?: string }) => new ApprovalProductService().dispatchAction(
        instance, { action: 'comment', comment: 'review', attachmentIds: [next] }, { userId: users.bAdmin, roles: ['admin'], ...acting })
      const status = async () => (await db.query('SELECT status FROM approval_attachments WHERE id = $1', [next])).rows
      await expect(work({})).rejects.toThrow()
      expect(await status()).toEqual([{ status: 'unbound' }])
      await work({ actingOrgId: orgs.b })
      expect(await status()).toEqual([{ status: 'bound' }])
    })

    it('previews and resumes the file fill across orphan rows, preferring the sheet to the uploader home', async () => {
      const { db, orgs, objects, users } = fixture()
      const { backfillFileOrgs } = await import('../../scripts/backfill-file-orgs')
      await db.query('DELETE FROM files WHERE org_id IS NULL')
      await db.query(`INSERT INTO files (id, owner_id) VALUES
        ('fill-a', $1), ('fill-b', $2), ('fill-c', $1), ('fill-d', NULL)`, [users.aMember, users.noOrg])
      await db.query(`INSERT INTO multitable_attachments
        (id, sheet_id, storage_file_id, filename, mime_type, storage_path)
        VALUES ('file-link', $1, 'fill-c', 'attachment.txt', 'text/plain', 'attachment.txt')`, [objects.b.ids.sheet])
      const read = async () => (await db.query("SELECT org_id FROM files WHERE id LIKE 'fill-%' ORDER BY id")).rows.map(row => row.org_id)
      expect(await backfillFileOrgs(db, { batchSize: 1 })).toEqual({ eligible: 2, updated: 0, unresolved: 2 })
      expect(await read()).toEqual([null, null, null, null])
      const evidence = async () => (await db.query(`SELECT row_id, source FROM org_backfill_evidence
        WHERE table_name = 'files' ORDER BY row_id`)).rows
      expect(await evidence()).toEqual([])
      expect(await backfillFileOrgs(db, { batchSize: 1, apply: true })).toEqual({ eligible: 2, updated: 2, unresolved: 2 })
      expect(await read()).toEqual([orgs.a, null, orgs.b, null])
      expect(await backfillFileOrgs(db, { batchSize: 1, apply: true })).toEqual({ eligible: 0, updated: 0, unresolved: 2 })
      expect(await read()).toEqual([orgs.a, null, orgs.b, null])
      expect(await evidence()).toEqual([
        { row_id: 'fill-a', source: 'owner_home' }, { row_id: 'fill-c', source: 'attachment_sheet' },
      ])
      // What an owner decided for a row wins over what the script finds, and settles one it cannot place.
      await db.query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ('files', 'fill-a', $1, 'decision', 'disposition', 'test'), ('files', 'fill-b', $1, 'decision', 'disposition', 'test')`, [orgs.b])
      expect(await backfillFileOrgs(db, { batchSize: 1, apply: true })).toEqual({ eligible: 2, updated: 2, unresolved: 1 })
      expect(await read()).toEqual([orgs.b, orgs.b, orgs.b, null])
    })

    it('fills no file whose uploader is unknown or has been in two organizations, or whose sheet has none yet, and changes none that has one', async () => {
      const { db, orgs, users } = fixture()
      const { backfillFileOrgs } = await import('../../scripts/backfill-file-orgs')
      const [mover, base, sheet, moverFile, sheetFile, anonymousFile, settledFile] = Array.from({ length: 7 }, () => randomUUID())
      await db.query(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
        VALUES ($1, $1 || '@example.test', 'x', 'user', true, 'activated')`, [mover])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, false), ($1, $3, true)', [mover, orgs.a, orgs.b])
      expect((await db.query('SELECT org_id FROM user_home_org WHERE user_id = $1', [mover])).rows).toEqual([{ org_id: orgs.b }])
      await db.query("INSERT INTO meta_bases (id, name) VALUES ($1, 'undecided')", [base])
      await db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'undecided')", [sheet, base])
      await db.query('INSERT INTO files (id, owner_id) VALUES ($1, $2), ($3, $4)', [moverFile, mover, sheetFile, users.aMember])
      // An upload without an account is kept under this name. An account of that name is somebody else.
      await db.query(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
        VALUES ('anonymous', 'anonymous@example.test', 'x', 'user', true, 'activated')`)
      await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('anonymous', $1, true)", [orgs.a])
      // What one organization has already is not moved to the home of its uploader.
      await db.query("INSERT INTO files (id, owner_id, org_id) VALUES ($1, 'anonymous', NULL), ($2, $3, $4)", [anonymousFile, settledFile, users.bMember, orgs.a])
      expect((await db.query("SELECT user_id, org_id FROM user_home_org WHERE user_id IN ('anonymous', $1) ORDER BY org_id = $2", [users.bMember, orgs.b])).rows)
        .toEqual([{ user_id: 'anonymous', org_id: orgs.a }, { user_id: users.bMember, org_id: orgs.b }])
      await db.query(`INSERT INTO multitable_attachments (id, sheet_id, storage_file_id, filename, mime_type, storage_path)
        VALUES ($1, $2, $3, 'attachment.txt', 'text/plain', 'attachment.txt')`, [randomUUID(), sheet, sheetFile])
      const filled = async () => {
        await backfillFileOrgs(db, { apply: true })
        const { rows } = await db.query('SELECT id, org_id FROM files WHERE id = ANY($1)', [[moverFile, sheetFile, anonymousFile, settledFile]])
        return Object.fromEntries(rows.map(row => [row.id, row.org_id]))
      }
      const rest = { [moverFile]: null, [anonymousFile]: null, [settledFile]: orgs.a }
      expect(await filled()).toEqual({ ...rest, [sheetFile]: null })
      // The sheet decides about its files as soon as its base is decided.
      await db.query('UPDATE meta_bases SET org_id = $2 WHERE id = $1', [base, orgs.b])
      expect(await filled()).toEqual({ ...rest, [sheetFile]: orgs.b })
    })

    it('fills every file while there is only one organization', async () => {
      const { db, orgs } = fixture()
      const { backfillFileOrgs } = await import('../../scripts/backfill-file-orgs')
      const client = await db.connect()
      try {
        await client.query('BEGIN')
        // The statement finds this table before the registry of the fixture, which has three.
        await client.query('CREATE TEMP TABLE orgs ON COMMIT DROP AS SELECT * FROM public.orgs WHERE org_id = \'default\'')
        const id = randomUUID()
        await client.query('INSERT INTO files (id) VALUES ($1)', [id])
        await client.query("DELETE FROM org_backfill_evidence WHERE table_name = 'files'")
        expect((await backfillFileOrgs(client as never, { apply: true })).unresolved).toBe(0)
        expect((await client.query(`SELECT f.org_id, e.source FROM files f JOIN org_backfill_evidence e ON e.row_id = f.id
          WHERE f.id = $1 AND e.table_name = 'files'`, [id])).rows).toEqual([{ org_id: orgs.a, source: 'single_org' }])
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    })
  })
}
