/**
 * Draft attachments bound on write (real DB).
 *
 * A file uploaded before its record exists — the workbench form view creating a new record uploads with no
 * recordId — is stored as a draft (`multitable_attachments.record_id` NULL). Nothing bound it when the form was
 * submitted, and the draft sweep (`cleanupOrphanMultitableAttachments`, on by default when NODE_ENV=production)
 * deletes drafts older than the retention time without looking at any record's list: the file was deleted about
 * a day after it was saved, while the record still listed its id.
 *
 * Every record write that stores attachment ids now binds the writer's own drafts among them to the record
 * (`bindOwnDraftAttachments`): form submit (create and edit), POST /records, PATCH /records/:id and the bulk
 * POST /patch. Everything is driven through the real routes; the first test uploads through the real upload
 * route, the others seed the draft row the way that route writes it (created_by = the uploader's id).
 *
 * The second block: a copied row lists the original's files (the duplicate route copies the ids), so one file can
 * be listed by several records. Removing it from one of them leaves the others alone, and the stored file goes
 * away with the last live record that lists it.
 *
 * Runs only with DATABASE_URL (tasks-realdb.yml, its own step).
 */
import express from 'express'
import request from 'supertest'
import { once } from 'events'
import * as fsp from 'fs/promises'
import type { Server } from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { cleanupOrphanMultitableAttachments } from '../../src/multitable/attachment-orphan-retention'

// The CI lane sets EXPECT_DB=1: there, a missing DATABASE_URL must fail the file instead of skipping it green.
if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) {
  throw new Error('multitable-form-draft-attachment-bind.db.test.ts: EXPECT_DB=1 but DATABASE_URL is not set')
}

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const BASE = `base_o2bind_${TS}`
const SHEET = `sheet_o2bind_${TS}`
const FLD_NAME = `fld_o2bind_name_${TS}`
const FLD_FILES = `fld_o2bind_files_${TS}`
const FORM_VIEW = `view_o2bind_form_${TS}`
const PUBLIC_VIEW = `view_o2bind_public_${TS}`
const PUB_TOKEN = `pub_o2bind_${TS}`
const MEMBER = `u_o2bind_member_${TS}`
const OTHER = `u_o2bind_other_${TS}`
const OWN_ONLY = `u_o2bind_own_${TS}`

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)

// One listening server for the file, on the loopback address itself. Given the bare application, supertest opens
// a port on every address for each request, and a request can then reach another local process on that port.
let app: Server
let attachmentDir = ''
let currentUser: { id: string; roles: string[]; perms: string[] } | undefined
const asUser = (id: string): void => {
  currentUser = { id, roles: ['member'], perms: ['multitable:read', 'multitable:write'] }
}
const asAnonymous = (): void => { currentUser = undefined }

let seedCounter = 0
function nextId(prefix: string): string {
  seedCounter += 1
  return `${prefix}_o2bind_${TS}_${seedCounter}`
}

type AttachmentRow = { record_id: string | null; field_id: string | null; created_by: string | null; deleted_at: unknown }

async function attachmentRow(id: string): Promise<AttachmentRow | undefined> {
  const r = await q('SELECT record_id, field_id, created_by, deleted_at FROM multitable_attachments WHERE id = $1', [id])
  return r.rows[0] as AttachmentRow | undefined
}

/** A draft row as the upload route writes it with no recordId (attachment-service.ts storeAttachment). */
async function seedDraft(uploader: string, fieldId: string | null = FLD_FILES): Promise<string> {
  const id = nextId('att')
  await q(
    `INSERT INTO multitable_attachments
       (id, sheet_id, record_id, field_id, storage_file_id, filename, original_name, mime_type, size, storage_path, storage_provider, metadata, created_by)
     VALUES ($1,$2,NULL,$3,$4,'draft.txt','draft.txt','text/plain',5,$5,'local','{}'::jsonb,$6)`,
    [id, SHEET, fieldId, `storage_${id}`, `${SHEET}/${id}.txt`, uploader],
  )
  return id
}

async function uploadDraft(name: string): Promise<string> {
  const res = await request(app)
    .post('/api/multitable/attachments')
    .field('sheetId', SHEET)
    .field('fieldId', FLD_FILES)
    .attach('file', Buffer.from(`content of ${name}`), name)
  expect(res.status).toBe(201)
  return String((res.body as { data?: { attachment?: { id?: string } } }).data?.attachment?.id)
}

async function submitForm(body: Record<string, unknown>, viewId: string = FORM_VIEW): Promise<{ id: string; version: number }> {
  const res = await request(app).post(`/api/multitable/views/${viewId}/submit`).send(body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const record = (res.body as { data?: { record?: { id?: string; version?: number } } }).data?.record
  return { id: String(record?.id), version: Number(record?.version) }
}

async function createRecord(data: Record<string, unknown>): Promise<string> {
  const res = await request(app).post('/api/multitable/records').send({ sheetId: SHEET, data })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return String((res.body as { data?: { record?: { id?: string } } }).data?.record?.id)
}

async function backdate(ids: string[]): Promise<void> {
  await q(
    `UPDATE multitable_attachments SET created_at = now() - interval '48 hours', updated_at = now() - interval '48 hours' WHERE id = ANY($1::text[])`,
    [ids],
  )
}

describeIfDatabase('draft attachments are bound to the record they are saved into (real DB)', () => {
  beforeAll(async () => {
    // The route module reads ATTACHMENT_PATH when it loads: point it at a temporary directory first.
    attachmentDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'o2-draft-bind-'))
    process.env.ATTACHMENT_PATH = attachmentDir
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')

    const routes = express()
    routes.use(express.json())
    routes.use((req, _res, next) => {
      if (currentUser) (req as unknown as { user?: unknown }).user = currentUser
      next()
    })
    routes.use('/api/multitable', univerMetaRouter())
    app = routes.listen(0, '127.0.0.1')
    await once(app, 'listening')

    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE, 'O2 Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [SHEET, BASE, 'O2 Sheet'])
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_NAME, SHEET, 'Name', 'string', '{}', 1],
    )
    await q(
      'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
      [FLD_FILES, SHEET, 'Files', 'attachment', '{}', 2],
    )
    await q(
      'INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [FORM_VIEW, SHEET, 'Form', 'form', '{}'],
    )
    await q(
      'INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [PUBLIC_VIEW, SHEET, 'Public form', 'form', JSON.stringify({ publicForm: { enabled: true, publicToken: PUB_TOKEN, accessMode: 'public' } })],
    )
    for (const userId of [MEMBER, OTHER, OWN_ONLY]) {
      await q(
        "INSERT INTO users (id, password_hash, permissions) VALUES ($1,'x',$2::jsonb) ON CONFLICT (id) DO UPDATE SET permissions = EXCLUDED.permissions, is_active = TRUE",
        [userId, JSON.stringify(['multitable:read', 'multitable:write'])],
      )
    }
    // OWN_ONLY may edit only the records it created.
    await q(
      "INSERT INTO spreadsheet_permissions (sheet_id, user_id, subject_type, subject_id, perm_code) VALUES ($1,$2,'user',$2,'spreadsheet:write-own')",
      [SHEET, OWN_ONLY],
    )
  })

  afterAll(async () => {
    if (app) await new Promise((resolve) => app.close(resolve))
    await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_records_trash WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM multitable_attachments WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_views WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[MEMBER, OTHER, OWN_ONLY]]).catch(() => {})
    if (attachmentDir) await fsp.rm(attachmentDir, { recursive: true, force: true }).catch(() => {})
    delete process.env.ATTACHMENT_PATH
  })

  test('sentinel: DATABASE_URL is set', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  test('form view, new record: the uploaded file is bound to the new record and the draft sweep keeps it', async () => {
    asUser(MEMBER)
    const saved = await uploadDraft('saved.txt')
    const neverSaved = await uploadDraft('never-saved.txt')
    // The upload route stores both as drafts of their uploader.
    expect(await attachmentRow(saved)).toMatchObject({ record_id: null, field_id: FLD_FILES, created_by: MEMBER })
    expect(await attachmentRow(neverSaved)).toMatchObject({ record_id: null, created_by: MEMBER })

    const record = await submitForm({ data: { [FLD_NAME]: 'with a file', [FLD_FILES]: [saved] } })

    expect(await attachmentRow(saved)).toMatchObject({ record_id: record.id, field_id: FLD_FILES, deleted_at: null })
    expect(await attachmentRow(neverSaved)).toMatchObject({ record_id: null, deleted_at: null })

    // Both older than the retention time; the sweep deletes the draft nobody saved and keeps the saved file.
    await backdate([saved, neverSaved])
    const paths = await q('SELECT id, storage_path FROM multitable_attachments WHERE id = ANY($1::text[])', [[saved, neverSaved]])
    const pathOf = new Map((paths.rows as Array<{ id: string; storage_path: string }>).map((row) => [row.id, row.storage_path]))
    const deletedPaths: string[] = []
    await cleanupOrphanMultitableAttachments({
      retentionHours: 24,
      batchSize: 1000,
      storage: { delete: async (_fileId: string, storagePath: string) => { deletedPaths.push(storagePath) } },
    })
    expect((await attachmentRow(neverSaved))?.deleted_at).not.toBeNull()
    expect(deletedPaths).toContain(pathOf.get(neverSaved))
    expect((await attachmentRow(saved))?.deleted_at).toBeNull()
    expect(deletedPaths).not.toContain(pathOf.get(saved))

    const live = await q('SELECT data FROM meta_records WHERE id = $1', [record.id])
    expect((live.rows[0] as { data: Record<string, unknown> }).data[FLD_FILES]).toEqual([saved])
  })

  test('form view, edit: a draft added to an existing record is bound to it', async () => {
    asUser(MEMBER)
    const record = await submitForm({ data: { [FLD_NAME]: 'no files yet' } })
    const draft = await seedDraft(MEMBER)

    await submitForm({ recordId: record.id, expectedVersion: record.version, data: { [FLD_FILES]: [draft] } })

    expect(await attachmentRow(draft)).toMatchObject({ record_id: record.id, field_id: FLD_FILES })
  })

  test('a draft with no field pin is bound and pinned to the field it was saved into', async () => {
    asUser(MEMBER)
    const draft = await seedDraft(MEMBER, null)

    const record = await submitForm({ data: { [FLD_FILES]: [draft] } })

    expect(await attachmentRow(draft)).toMatchObject({ record_id: record.id, field_id: FLD_FILES })
  })

  test("another user's draft is saved into the record but not bound", async () => {
    asUser(MEMBER)
    const othersDraft = await seedDraft(OTHER)

    await submitForm({ data: { [FLD_FILES]: [othersDraft] } })

    expect(await attachmentRow(othersDraft)).toMatchObject({ record_id: null, created_by: OTHER })
  })

  test('an anonymous public-form submission binds nothing', async () => {
    const draft = await seedDraft(MEMBER)
    asAnonymous()

    await submitForm({ publicToken: PUB_TOKEN, data: { [FLD_FILES]: [draft] } }, PUBLIC_VIEW)

    expect(await attachmentRow(draft)).toMatchObject({ record_id: null })
  })

  test('POST /records binds the writer\'s draft to the created record', async () => {
    asUser(MEMBER)
    const draft = await seedDraft(MEMBER)

    const recordId = await createRecord({ [FLD_FILES]: [draft] })

    expect(await attachmentRow(draft)).toMatchObject({ record_id: recordId, field_id: FLD_FILES })
  })

  test('PATCH /records/:id binds the writer\'s draft to the patched record', async () => {
    asUser(MEMBER)
    const recordId = await createRecord({ [FLD_NAME]: 'patch target' })
    const draft = await seedDraft(MEMBER)

    const res = await request(app).patch(`/api/multitable/records/${recordId}`).send({ sheetId: SHEET, data: { [FLD_FILES]: [draft] } })
    expect(res.status, JSON.stringify(res.body)).toBe(200)

    expect(await attachmentRow(draft)).toMatchObject({ record_id: recordId, field_id: FLD_FILES })
  })

  test('bulk POST /patch binds the writer\'s draft to the patched record', async () => {
    asUser(MEMBER)
    const recordId = await createRecord({ [FLD_NAME]: 'bulk target' })
    const draft = await seedDraft(MEMBER)

    const res = await request(app).post('/api/multitable/patch').send({
      sheetId: SHEET,
      changes: [{ recordId, fieldId: FLD_FILES, value: [draft] }],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)

    expect(await attachmentRow(draft)).toMatchObject({ record_id: recordId, field_id: FLD_FILES })
  })

  test('once bound, deleting the file takes it out of the record and moves the record version', async () => {
    asUser(MEMBER)
    const draft = await seedDraft(MEMBER)
    const record = await submitForm({ data: { [FLD_FILES]: [draft] } })

    const res = await request(app).delete(`/api/multitable/attachments/${draft}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)

    const live = await q('SELECT data, version FROM meta_records WHERE id = $1', [record.id])
    const row = live.rows[0] as { data: Record<string, unknown>; version: number }
    expect(row.data[FLD_FILES]).toEqual([])
    expect(Number(row.version)).toBe(record.version + 1)
  })

  describe('a file listed by a copied row as well', () => {
    /** `fieldId` null: an upload that names no field, as the API allows. */
    async function uploadTo(recordId: string, name: string, fieldId: string | null = FLD_FILES): Promise<string> {
      const upload = request(app)
        .post('/api/multitable/attachments')
        .field('sheetId', SHEET)
        .field('recordId', recordId)
      const res = await (fieldId ? upload.field('fieldId', fieldId) : upload)
        .attach('file', Buffer.from(`content of ${name}`), name)
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return String((res.body as { data?: { attachment?: { id?: string } } }).data?.attachment?.id)
    }

    async function setFiles(recordId: string, ids: string[]): Promise<void> {
      const res = await request(app).patch(`/api/multitable/records/${recordId}`).send({ sheetId: SHEET, data: { [FLD_FILES]: ids } })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }

    async function duplicate(recordId: string): Promise<string> {
      const res = await request(app).post(`/api/multitable/records/${recordId}/duplicate`).send({ sheetId: SHEET })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      return String((res.body as { data?: { record?: { id?: string } } }).data?.record?.id)
    }

    /** A record of MEMBER with `count` uploaded files, and its copy made through the duplicate route. */
    async function originalAndCopy(count = 1): Promise<{ original: string; copy: string; files: string[] }> {
      asUser(MEMBER)
      const original = await createRecord({ [FLD_NAME]: 'original' })
      const files: string[] = []
      for (let index = 0; index < count; index += 1) files.push(await uploadTo(original, `shared-${index}.txt`))
      await setFiles(original, files)
      const copy = await duplicate(original)
      expect((await stored(copy)).files).toEqual(files)
      return { original, copy, files }
    }

    async function stored(recordId: string): Promise<{ files: unknown; version: number }> {
      const r = await q('SELECT data, version FROM meta_records WHERE id = $1', [recordId])
      const row = r.rows[0] as { data: Record<string, unknown>; version: number }
      return { files: row.data[FLD_FILES], version: Number(row.version) }
    }

    async function onDisk(attachmentId: string): Promise<boolean> {
      const r = await q('SELECT storage_path FROM multitable_attachments WHERE id = $1', [attachmentId])
      const file = path.join(attachmentDir, (r.rows[0] as { storage_path: string }).storage_path)
      return fsp.access(file).then(() => true, () => false)
    }

    const remove = (attachmentId: string, recordId?: string) =>
      request(app).delete(`/api/multitable/attachments/${attachmentId}`).query(recordId ? { recordId } : {})

    const sweep = () => cleanupOrphanMultitableAttachments({ retentionHours: 24, batchSize: 1000 })

    test('removed from the copy: the original keeps the file and its version; removed from the original too: the file goes', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      const before = await stored(original)
      const copyBefore = await stored(copy)

      const res = await remove(file, copy)
      expect(res.status, JSON.stringify(res.body)).toBe(200)

      expect(await stored(copy)).toEqual({ files: [], version: copyBefore.version + 1 })
      expect(await stored(original)).toEqual(before)
      expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })
      expect(await onDisk(file)).toBe(true)

      expect((await remove(file, original)).status).toBe(200)
      expect((await stored(original)).files).toEqual([])
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
      expect(await onDisk(file)).toBe(false)
    })

    test('removed from the original: the copy still opens the file, which now belongs to the copy', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      const copyBefore = await stored(copy)

      expect((await remove(file, original)).status).toBe(200)

      expect((await stored(original)).files).toEqual([])
      expect(await stored(copy)).toEqual(copyBefore)
      expect(await attachmentRow(file)).toMatchObject({ record_id: copy, deleted_at: null })
      const opened = await request(app).get(`/api/multitable/attachments/${file}`)
      expect(opened.status).toBe(200)
      expect(opened.text).toBe('content of shared-0.txt')

      expect((await remove(file, copy)).status).toBe(200)
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
      expect(await onDisk(file)).toBe(false)
    })

    test('a request that names no record is refused while two records list the file; with one, it means that record', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()

      // It would empty the original, the record the file belongs to, when the caller may have meant the copy.
      const refused = await remove(file)
      expect(refused.status, JSON.stringify(refused.body)).toBe(400)
      expect((refused.body as { error?: { code?: string } }).error?.code).toBe('VALIDATION_ERROR')
      expect(JSON.stringify(refused.body)).not.toContain(copy)
      expect((await stored(original)).files).toEqual([file])
      expect((await stored(copy)).files).toEqual([file])
      expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })

      expect((await remove(file, copy)).status).toBe(200)
      expect((await remove(file)).status).toBe(200)
      expect((await stored(original)).files).toEqual([])
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
      expect(await onDisk(file)).toBe(false)
    })

    test('a request that names no record, for a file that belongs to none: refused while a record lists it, carried out when none does', async () => {
      asUser(MEMBER)
      const record = await createRecord({ [FLD_NAME]: 'deleted and restored' })
      const file = await uploadTo(record, 'belongs-to-none.txt')
      await setFiles(record, [file])
      // Deleting the row unbinds its file, and the restore lists it again without binding it.
      expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)
      expect((await request(app).post(`/api/multitable/records/${record}/restore`).send({})).status).toBe(200)
      expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })

      // No cell would be emptied and the file would stay: the answer is not a 200.
      const refused = await remove(file)
      expect(refused.status, JSON.stringify(refused.body)).toBe(400)
      expect((refused.body as { error?: { code?: string } }).error?.code).toBe('VALIDATION_ERROR')
      expect((await stored(record)).files).toEqual([file])
      expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })

      expect((await remove(file, record)).status).toBe(200)
      expect((await stored(record)).files).toEqual([])
      expect(await onDisk(file)).toBe(false)

      // A file uploaded in a create form and never saved is listed by no record.
      const draft = await uploadDraft('never-saved-then-removed.txt')
      expect((await remove(draft)).status).toBe(200)
      expect((await attachmentRow(draft))?.deleted_at).not.toBeNull()
    })

    test('the record named must be one the caller may edit, in this sheet, and not locked; the original\'s lock does not hold the copy', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      const unchanged = async () => {
        expect((await stored(original)).files).toEqual([file])
        expect((await stored(copy)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })
      }

      asUser(OWN_ONLY)
      expect((await remove(file, copy)).status).toBe(403)
      expect((await remove(file, original)).status).toBe(403)
      await unchanged()

      asUser(MEMBER)
      expect((await remove(file, `rec_o2bind_absent_${TS}`)).status).toBe(404)
      expect((await request(app).delete(`/api/multitable/attachments/${file}?recordId=${copy}&recordId=${original}`)).status).toBe(400)
      await unchanged()

      await q('UPDATE meta_records SET locked = true, locked_by = $2 WHERE id = $1', [copy, MEMBER])
      asUser(OTHER)
      expect((await remove(file, copy)).status).toBe(403)
      await unchanged()

      await q('UPDATE meta_records SET locked = false, locked_by = NULL WHERE id = $1', [copy])
      await q('UPDATE meta_records SET locked = true, locked_by = $2 WHERE id = $1', [original, MEMBER])
      expect((await remove(file, copy)).status).toBe(200)
      expect((await stored(copy)).files).toEqual([])
      expect((await stored(original)).files).toEqual([file])
      expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })
    })

    test('a caller cannot destroy another record\'s file through a record of their own', async () => {
      asUser(MEMBER)
      const original = await createRecord({ [FLD_NAME]: 'upload not saved yet' })
      const pending = await uploadTo(original, 'pending.txt')
      asUser(OWN_ONLY)
      const own = await createRecord({ [FLD_NAME]: 'own' })

      // The record named does not list the file: nothing happens to it.
      expect((await remove(pending, own)).status).toBe(200)
      expect(await attachmentRow(pending)).toMatchObject({ record_id: original, deleted_at: null })

      // It lists the file, which belongs to a record the caller may not edit: only the caller's record changes. The
      // file nothing lists is a draft again, so the draft sweep takes it unless its uploader saves it.
      await setFiles(own, [pending])
      expect((await remove(pending, own)).status).toBe(200)
      expect((await stored(own)).files).toEqual([])
      expect(await attachmentRow(pending)).toMatchObject({ record_id: null, created_by: MEMBER, deleted_at: null })
      expect(await onDisk(pending)).toBe(true)

      asUser(MEMBER)
      await setFiles(original, [pending])
      expect(await attachmentRow(pending)).toMatchObject({ record_id: original, deleted_at: null })
    })

    test('a column the caller may not write: the removal is refused like the PATCH, and tells nothing more', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      const unchanged = async () => {
        expect((await stored(original)).files).toEqual([file])
        expect((await stored(copy)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      }
      const rule = (visible: boolean, readOnly: boolean) => q(
        `INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
         VALUES ($1, $2, 'user', $3, $4, $5)
         ON CONFLICT (sheet_id, field_id, subject_type, subject_id) DO UPDATE SET visible = EXCLUDED.visible, read_only = EXCLUDED.read_only`,
        [SHEET, FLD_FILES, OTHER, visible, readOnly],
      )

      try {
        asUser(OTHER)
        // Read-only for this member, then hidden from them.
        for (const [visible, readOnly] of [[true, true], [false, false]] as const) {
          await rule(visible, readOnly)
          const patched = await request(app).patch(`/api/multitable/records/${copy}`).send({ sheetId: SHEET, data: { [FLD_FILES]: [] } })
          expect(patched.status, JSON.stringify(patched.body)).toBe(403)

          // Whatever record is named, one that does not exist too: the same answer, without the column's id.
          const answers = [await remove(file, copy), await remove(file, original), await remove(file), await remove(file, `rec_o2bind_absent_${TS}`)]
          for (const res of answers) {
            expect(res.status, JSON.stringify(res.body)).toBe(403)
            expect(res.body).toEqual(answers[0].body)
            expect(JSON.stringify(res.body)).not.toContain(FLD_FILES)
          }
          await unchanged()
        }
      } finally {
        await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET])
      }

      // Without the rule the same member removes the file from the copy.
      expect((await remove(file, copy)).status).toBe(200)
      expect((await stored(copy)).files).toEqual([])
      expect((await stored(original)).files).toEqual([file])
    })

    test('a caller cannot destroy another member\'s file by listing it in two records of their own', async () => {
      // Two files of MEMBER no record of MEMBER's lists: a draft, and an upload to a record that is not saved yet.
      asUser(MEMBER)
      const draft = await uploadDraft('members-draft.txt')
      const membersRecord = await createRecord({ [FLD_NAME]: 'upload not saved yet' })
      const pending = await uploadTo(membersRecord, 'members-pending.txt')
      const owners = { [draft]: null, [pending]: membersRecord }

      asUser(OWN_ONLY)
      const first = await createRecord({ [FLD_NAME]: 'own 1', [FLD_FILES]: [draft, pending] })
      const second = await createRecord({ [FLD_NAME]: 'own 2', [FLD_FILES]: [draft, pending] })

      for (const file of [draft, pending]) {
        // The caller's other record lists the file, but the caller has no say over it: it is not given to that record.
        expect((await remove(file, first)).status).toBe(200)
        expect(await attachmentRow(file)).toMatchObject({ record_id: owners[file], created_by: MEMBER, deleted_at: null })

        expect((await remove(file, second)).status).toBe(200)
        expect(await attachmentRow(file)).toMatchObject({ created_by: MEMBER, deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      }
      expect((await stored(first)).files).toEqual([])
      expect((await stored(second)).files).toEqual([])

      // Their uploader can still save them.
      asUser(MEMBER)
      await setFiles(membersRecord, [draft, pending])
      for (const file of [draft, pending]) {
        expect(await attachmentRow(file)).toMatchObject({ record_id: membersRecord, deleted_at: null })
      }
    })

    test('removed from both rows at the same time: neither lists the file and it is gone', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()

      // Hold the attachment row until both requests wait: each has stripped its own record by then, and neither sees
      // the other's uncommitted change.
      let removals: Array<Promise<{ status: number }>> = []
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM multitable_attachments WHERE id = $1 FOR UPDATE', [file])
        removals = [original, copy].map((recordId) => remove(file, recordId).then((res) => ({ status: res.status })))
        await vi.waitFor(async () => {
          const waiting = await q(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          )
          expect((waiting.rows[0] as { n: number }).n).toBe(2)
        }, { timeout: 10_000 })
      })

      expect(await Promise.all(removals)).toEqual([{ status: 200 }, { status: 200 }])
      expect((await stored(original)).files).toEqual([])
      expect((await stored(copy)).files).toEqual([])
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
      expect(await onDisk(file)).toBe(false)
    })

    test('different files removed from both rows at the same time: both requests go through', async () => {
      const { original, copy, files } = await originalAndCopy(12)

      const statuses = await Promise.all(files.map(async (file, index) =>
        (await remove(file, index % 2 === 0 ? original : copy)).status))

      expect(statuses).toEqual(files.map(() => 200))
      expect((await stored(original)).files).toEqual(files.filter((_, index) => index % 2 === 1))
      expect((await stored(copy)).files).toEqual(files.filter((_, index) => index % 2 === 0))
      for (const file of files) expect((await attachmentRow(file))?.deleted_at).toBeNull()
    })

    /** The backends that wait for a lock the given backend holds. */
    async function waitingOn(pid: number): Promise<number[]> {
      const r = await q(
        'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))',
        [pid],
      )
      return (r.rows as Array<{ pid: number }>).map((row) => Number(row.pid))
    }

    type Written = { status: number; recordId: string; body: unknown }
    const written = (res: { status: number; body: unknown }, recordId?: string): Written => ({
      status: res.status,
      recordId: recordId ?? String((res.body as { data?: { record?: { id?: string } } }).data?.record?.id),
      body: res.body,
    })
    type Target = { id: string; version: number }
    // Every route that stores attachment ids in a record. `source` lists the ids already, `target` is another record.
    const writers: Array<[string, (source: string, target: Target, ids: string[]) => Promise<Written>]> = [
      ['POST /records/:id/duplicate', async (source) =>
        written(await request(app).post(`/api/multitable/records/${source}/duplicate`).send({ sheetId: SHEET }))],
      ['POST /records', async (_source, _target, ids) =>
        written(await request(app).post('/api/multitable/records').send({ sheetId: SHEET, data: { [FLD_FILES]: ids } }))],
      ['PATCH /records/:id', async (_source, target, ids) =>
        written(await request(app).patch(`/api/multitable/records/${target.id}`).send({ sheetId: SHEET, data: { [FLD_FILES]: ids } }), target.id)],
      ['POST /patch', async (_source, target, ids) =>
        written(await request(app).post('/api/multitable/patch').send({
          sheetId: SHEET,
          changes: [{ recordId: target.id, fieldId: FLD_FILES, value: ids }],
        }), target.id)],
      ['form submit, new record', async (_source, _target, ids) =>
        written(await request(app).post(`/api/multitable/views/${FORM_VIEW}/submit`).send({ data: { [FLD_FILES]: ids } }))],
      ['form submit, existing record', async (_source, target, ids) =>
        written(await request(app).post(`/api/multitable/views/${FORM_VIEW}/submit`).send({
          recordId: target.id,
          expectedVersion: target.version,
          data: { [FLD_FILES]: ids },
        }), target.id)],
    ]

    test.each(writers)('%s lists the file while it is removed from its record: the removal waits, and the file stays', async (_name, write) => {
      asUser(MEMBER)
      const source = await createRecord({ [FLD_NAME]: 'listed elsewhere meanwhile' })
      const file = await uploadTo(source, 'wanted.txt')
      const target = await submitForm({ data: { [FLD_NAME]: 'target' } })
      // A draft of the writer, listed next to the file. The write binds it after its record row is written, so holding
      // the draft's row keeps the write's transaction open there. Seeded ids sort after uploaded ones, and the write
      // locks the ids in that order.
      const draft = await seedDraft(MEMBER)
      expect(file < draft).toBe(true)
      await q(
        'UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1',
        [source, FLD_FILES, JSON.stringify([file, draft])],
      )

      let writing: Promise<Written> | undefined
      let removing: Promise<number> | undefined
      await poolManager.get().transaction(async ({ query }) => {
        const holder = Number(((await query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid)
        await query('SELECT id FROM multitable_attachments WHERE id = $1 FOR UPDATE', [draft])
        writing = write(source, target, [file, draft])
        const writer = await vi.waitFor(async () => {
          const pids = await waitingOn(holder)
          expect(pids).toHaveLength(1)
          return pids[0]
        }, { timeout: 10_000 })
        // The write is open and its record row is not committed. The removal must not decide before it is.
        let removed = false
        removing = remove(file, source).then((res) => { removed = true; return res.status })
        await vi.waitFor(async () => {
          if (!removed) expect(await waitingOn(writer)).toHaveLength(1)
        }, { timeout: 10_000 })
      })

      const result = await writing!
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(await removing!).toBe(200)
      expect((await stored(source)).files).toEqual([draft])
      expect((await stored(result.recordId)).files).toEqual([file, draft])
      expect(await attachmentRow(file)).toMatchObject({ record_id: result.recordId, deleted_at: null })
      expect(await onDisk(file)).toBe(true)
    })

    const writersOfAnExistingRecord = writers.filter(([name]) => !name.startsWith('POST /records') && !name.endsWith('new record'))

    test.each(writersOfAnExistingRecord)('%s that checked the file before it was removed is refused, and lists nothing', async (_name, write) => {
      asUser(MEMBER)
      const source = await createRecord({ [FLD_NAME]: 'removed first' })
      const file = await uploadTo(source, 'removed.txt')
      await setFiles(source, [file])
      const target = await submitForm({ data: { [FLD_NAME]: 'late target' } })

      // The write has seen that the file exists, and waits for its record's row.
      let writing: Promise<Written> | undefined
      await poolManager.get().transaction(async ({ query }) => {
        const holder = Number(((await query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid)
        await query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [target.id])
        writing = write(source, target, [file])
        await vi.waitFor(async () => expect(await waitingOn(holder)).toHaveLength(1), { timeout: 10_000 })
        expect((await remove(file, source)).status).toBe(200)
      })

      const result = await writing!
      expect(result.status, JSON.stringify(result.body)).toBe(400)
      expect(JSON.stringify(result.body)).toContain(`Attachment(s) not found: ${file}`)
      expect(await stored(target.id)).toEqual({ files: undefined, version: target.version })
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
    })

    test('a restore waits while a file its row lists is being removed', async () => {
      asUser(MEMBER)
      const record = await createRecord({ [FLD_NAME]: 'restored meanwhile' })
      const file = await uploadTo(record, 'restored-meanwhile.txt')
      await setFiles(record, [file])
      expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)

      let restoring: Promise<number> | undefined
      await poolManager.get().transaction(async ({ query }) => {
        const holder = Number(((await query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid)
        // What a removal holds while it looks for the records that list the file.
        await query('SELECT id FROM multitable_attachments WHERE id = $1 FOR UPDATE', [file])
        let restored = false
        restoring = request(app).post(`/api/multitable/records/${record}/restore`).send({}).then((res) => {
          restored = true
          return res.status
        })
        await vi.waitFor(async () => {
          if (!restored) expect(await waitingOn(holder)).toHaveLength(1)
        }, { timeout: 10_000 })
        expect(restored).toBe(false)
      })

      expect(await restoring!).toBe(200)
      expect((await stored(record)).files).toEqual([file])
      expect(await attachmentRow(file)).toMatchObject({ deleted_at: null })
    })

    test('a row whose file is gone already is restored all the same', async () => {
      asUser(MEMBER)
      const record = await createRecord({ [FLD_NAME]: 'file gone' })
      const file = await uploadTo(record, 'gone.txt')
      await setFiles(record, [file])
      expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)
      await q('UPDATE multitable_attachments SET deleted_at = now() WHERE id = $1', [file])

      const restored = await request(app).post(`/api/multitable/records/${record}/restore`).send({})
      expect(restored.status, JSON.stringify(restored.body)).toBe(200)
      expect((await stored(record)).files).toEqual([file])
    })

    const deleteRow = async (recordId: string) =>
      expect((await request(app).delete(`/api/multitable/records/${recordId}`)).status).toBe(200)
    const restoreRow = async (recordId: string) => {
      const res = await request(app).post(`/api/multitable/records/${recordId}/restore`).send({})
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }
    const lastTouched = async (attachmentId: string): Promise<number> => {
      const r = await q('SELECT extract(epoch FROM now() - updated_at)::float8 AS age FROM multitable_attachments WHERE id = $1', [attachmentId])
      return Number((r.rows[0] as { age: number }).age)
    }

    test('the original row deleted: the draft sweep gives the file to the copy; taken off the copy, the deleted row still holds it', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      await deleteRow(original)
      // The row's deletion leaves the file with no record of its own (ON DELETE SET NULL).
      expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })
      await backdate([file])

      await sweep()
      // Bound to the copy, it is no draft any more: the sweep does not come back to it.
      expect(await attachmentRow(file)).toMatchObject({ record_id: copy, deleted_at: null })
      expect(await onDisk(file)).toBe(true)

      // No live record lists it now, but the row in the recycle bin does and can be restored.
      expect((await remove(file, copy)).status).toBe(200)
      expect((await stored(copy)).files).toEqual([])
      expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })
      expect(await onDisk(file)).toBe(true)

      // The sweep keeps it too, and puts it off: it is not looked at again before another retention time is over.
      await backdate([file])
      await sweep()
      expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })
      expect(await onDisk(file)).toBe(true)
      expect(await lastTouched(file)).toBeLessThan(60)

      await restoreRow(original)
      expect((await stored(original)).files).toEqual([file])
      const opened = await request(app).get(`/api/multitable/attachments/${file}`)
      expect(opened.status).toBe(200)
      expect(opened.text).toBe('content of shared-0.txt')

      // Back in a live row, the file is bound to it, and goes when that row gives it up.
      await backdate([file])
      await sweep()
      expect(await attachmentRow(file)).toMatchObject({ record_id: original, deleted_at: null })
      expect((await remove(file, original)).status).toBe(200)
      expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
      expect(await onDisk(file)).toBe(false)
    })

    test('a row deleted more than once: every deletion in the recycle bin counts, and so does a list stored as text', async () => {
      const { original, copy, files: [first, second] } = await originalAndCopy(2)
      await deleteRow(original)
      // A later deletion of the same record that lists neither file, and the earlier one with `second` as text.
      await q(
        `INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version, deleted_at)
         SELECT record_id, sheet_id, jsonb_build_object($2::text, 'again'), original_version, deleted_at + interval '1 second'
         FROM meta_records_trash WHERE record_id = $1`,
        [original, FLD_NAME],
      )
      await q(
        `UPDATE meta_records_trash SET data = data || jsonb_build_object($2::text, $3::jsonb)
         WHERE record_id = $1 AND data ? $2`,
        [original, FLD_FILES, JSON.stringify([first, `${second},att_o2bind_absent`])],
      )
      // The second entry of that array is no id; store `second` the legacy way, as one string, in a third deletion.
      await q(
        `INSERT INTO meta_records_trash (record_id, sheet_id, data, original_version, deleted_at)
         SELECT record_id, sheet_id, jsonb_build_object($2::text, $3::text), original_version, deleted_at - interval '1 second'
         FROM meta_records_trash WHERE record_id = $1 AND data ? $2 LIMIT 1`,
        [original, FLD_FILES, `${second},att_o2bind_absent`],
      )

      for (const file of [first, second]) {
        expect((await remove(file, copy)).status).toBe(200)
        expect(await attachmentRow(file)).toMatchObject({ deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      }
      expect((await stored(copy)).files).toEqual([])

      await backdate([first, second])
      await sweep()
      for (const file of [first, second]) {
        expect(await attachmentRow(file)).toMatchObject({ deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      }

      // Nothing in the recycle bin lists them any more: now they are drafts like any other.
      await q('DELETE FROM meta_records_trash WHERE record_id = $1', [original])
      await backdate([first, second])
      await sweep()
      for (const file of [first, second]) {
        expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
        expect(await onDisk(file)).toBe(false)
      }
    })

    test('drafts the sweep keeps do not use up its batch: the next run reaches the drafts behind them', async () => {
      asUser(MEMBER)
      const record = await createRecord({ [FLD_NAME]: 'lists the drafts of another user' })
      // Not the writer's own drafts, so the write does not bind them; one with no field.
      const kept = [await seedDraft(OTHER), await seedDraft(OTHER, null)]
      const orphan = await seedDraft(OTHER)
      await setFiles(record, kept)
      // Older than anything else in the table, the kept ones first.
      await q(`UPDATE multitable_attachments SET created_at = now() - interval '60 days', updated_at = now() - interval '60 days' WHERE id = ANY($1::text[])`, [kept])
      await q(`UPDATE multitable_attachments SET created_at = now() - interval '59 days', updated_at = now() - interval '59 days' WHERE id = $1`, [orphan])
      const run = () => cleanupOrphanMultitableAttachments({ retentionHours: 24, batchSize: 2, storage: { delete: async () => {} } })

      await run()
      for (const id of kept) expect(await attachmentRow(id)).toMatchObject({ record_id: record, deleted_at: null })
      expect((await attachmentRow(orphan))?.deleted_at).toBeNull()

      await run()
      expect((await attachmentRow(orphan))?.deleted_at).not.toBeNull()
      expect((await stored(record)).files).toEqual(kept)
    })

    test('a list stored as text counts: the removal keeps the file, and the sweep binds a draft listed that way', async () => {
      const { original, copy, files: [file] } = await originalAndCopy()
      const asText = (recordId: string, text: string) =>
        q('UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::text) WHERE id = $1', [recordId, FLD_FILES, text])

      await asText(copy, JSON.stringify([file]))
      expect((await remove(file, original)).status).toBe(200)
      expect(await attachmentRow(file)).toMatchObject({ record_id: copy, deleted_at: null })
      expect(await onDisk(file)).toBe(true)

      const draft = await seedDraft(OTHER)
      await asText(copy, `${file},${draft}`)
      await backdate([draft])
      await sweep()
      expect(await attachmentRow(draft)).toMatchObject({ record_id: copy, deleted_at: null })
    })

    test('a write lists an old draft while the draft sweep runs: the sweep waits for it, and the file stays', async () => {
      asUser(MEMBER)
      const target = await createRecord({ [FLD_NAME]: 'lists an old draft' })
      // Two drafts in the order the write locks them. The first, of another user, is old enough for the sweep. The
      // second is the writer's own: holding its row keeps the write open after it has locked the first.
      const [old, own] = [await seedDraft(OTHER), await seedDraft(OTHER)].sort()
      await q('UPDATE multitable_attachments SET created_by = $2 WHERE id = $1', [own, MEMBER])
      await backdate([old])
      const removed: string[] = []

      let writing: Promise<number> | undefined
      let sweeping: Promise<unknown> | undefined
      await poolManager.get().transaction(async ({ query }) => {
        const holder = Number(((await query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid)
        await query('SELECT id FROM multitable_attachments WHERE id = $1 FOR UPDATE', [own])
        writing = request(app).patch(`/api/multitable/records/${target}`).send({ sheetId: SHEET, data: { [FLD_FILES]: [old, own] } })
          .then((res) => res.status)
        const writer = await vi.waitFor(async () => {
          const pids = await waitingOn(holder)
          expect(pids).toHaveLength(1)
          return pids[0]
        }, { timeout: 10_000 })
        let swept = false
        sweeping = cleanupOrphanMultitableAttachments({
          retentionHours: 24,
          batchSize: 1000,
          storage: { delete: async (storageFileId: string) => { removed.push(storageFileId) } },
        }).then(() => { swept = true })
        await vi.waitFor(async () => {
          if (!swept) expect(await waitingOn(writer)).toHaveLength(1)
        }, { timeout: 10_000 })
      })

      expect(await writing!).toBe(200)
      await sweeping!
      expect((await stored(target)).files).toEqual([old, own])
      expect(await attachmentRow(old)).toMatchObject({ record_id: target, deleted_at: null })
      expect(removed).not.toContain(`storage_${old}`)
    })

    test('a deleted row that was restored keeps its file, and the file can be removed from it', async () => {
      asUser(MEMBER)
      const record = await createRecord({ [FLD_NAME]: 'restored' })
      const file = await uploadTo(record, 'restored.txt')
      await setFiles(record, [file])
      expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)
      const restored = await request(app).post(`/api/multitable/records/${record}/restore`).send({})
      expect(restored.status, JSON.stringify(restored.body)).toBe(200)
      await backdate([file])

      await sweep()
      expect((await stored(record)).files).toEqual([file])
      expect(await attachmentRow(file)).toMatchObject({ deleted_at: null })
      expect(await onDisk(file)).toBe(true)

      expect((await remove(file, record)).status).toBe(200)
      expect((await stored(record)).files).toEqual([])
      expect(await onDisk(file)).toBe(false)

      // The way out the project deletion of stock preparation names for a file a deleted row holds (it refuses
      // while such a file is not purged): the file is purged now, and the row, deleted again, lists none.
      const purged = await q('SELECT blob_purged_at FROM multitable_attachments WHERE id = $1 AND deleted_at IS NOT NULL', [file])
      expect((purged.rows[0] as { blob_purged_at: unknown } | undefined)?.blob_purged_at).not.toBeNull()
      expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)
      const snapshots = await q('SELECT data FROM meta_records_trash WHERE record_id = $1', [record])
      expect(snapshots.rows.map((row) => (row as { data: Record<string, unknown> }).data[FLD_FILES])).toEqual([[]])
    })

    test('the draft sweep removes a stored file only after its tombstone is committed, and comes back to one it could not remove', async () => {
      asUser(MEMBER)
      const draft = await uploadDraft('swept.txt')
      const purgeState = async () => (await q(
        'SELECT deleted_at, blob_purge_claimed_at, blob_purged_at FROM multitable_attachments WHERE id = $1',
        [draft],
      )).rows[0] as { deleted_at: unknown; blob_purge_claimed_at: unknown; blob_purged_at: unknown }

      // The sheet's transaction does all its work and is then rolled back: the draft is live, and has its file.
      await backdate([draft])
      await cleanupOrphanMultitableAttachments({
        retentionHours: 24,
        batchSize: 1000,
        transactionFn: (work) => poolManager.get().transaction(async (client) => {
          await work(client)
          throw new Error('connection lost before the commit')
        }),
      })
      expect(await purgeState()).toEqual({ deleted_at: null, blob_purge_claimed_at: null, blob_purged_at: null })
      expect(await onDisk(draft)).toBe(true)

      // The file cannot be removed: the tombstone is committed and claimed, and does not say the file is gone.
      await backdate([draft])
      await cleanupOrphanMultitableAttachments({
        retentionHours: 24,
        batchSize: 1000,
        storage: { delete: async () => { throw new Error('EACCES: permission denied') } },
      })
      expect(await purgeState()).toMatchObject({ blob_purged_at: null })
      expect((await purgeState()).deleted_at).not.toBeNull()
      expect((await purgeState()).blob_purge_claimed_at).not.toBeNull()
      expect(await onDisk(draft)).toBe(true)

      // The next run, as it is started by default, removes the file and stamps the row.
      await sweep()
      expect((await purgeState()).blob_purged_at).not.toBeNull()
      expect(await onDisk(draft)).toBe(false)
    })

    describe('a file with no field', () => {
      const FLD_MORE = `fld_o2bind_more_${TS}`
      const readOnlyFor = (userId: string, fieldId: string) => q(
        `INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,'user',$3,true,true)`,
        [SHEET, fieldId, userId],
      )
      const cells = async (recordId: string): Promise<Record<string, unknown>> =>
        ((await q('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows[0] as { data: Record<string, unknown> }).data

      /** A record of MEMBER that lists, in the files column, a file uploaded to it with no field. */
      async function recordWithUnpinnedFile(name: string): Promise<{ record: string; file: string }> {
        asUser(MEMBER)
        const record = await createRecord({ [FLD_NAME]: name })
        const file = await uploadTo(record, `${name}.txt`, null)
        await setFiles(record, [file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: record, field_id: null })
        return { record, file }
      }

      beforeAll(async () => {
        await q(
          'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
          [FLD_MORE, SHEET, 'More files', 'attachment', '{}', 3],
        )
      })

      afterAll(async () => {
        await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
        await q('DELETE FROM meta_fields WHERE id = $1', [FLD_MORE]).catch(() => {})
      })

      test('the removal empties the cell that lists it, under the field gate, and the file goes with its last list', async () => {
        const { record, file } = await recordWithUnpinnedFile('no field')
        const copy = await duplicate(record)

        // The column read-only for a member: no removal by them, as no PATCH.
        await readOnlyFor(OTHER, FLD_FILES)
        try {
          asUser(OTHER)
          const refused = await remove(file, record)
          expect(refused.status, JSON.stringify(refused.body)).toBe(403)
          expect(JSON.stringify(refused.body)).not.toContain(FLD_FILES)
        } finally {
          await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET])
        }
        expect((await stored(record)).files).toEqual([file])
        expect((await stored(copy)).files).toEqual([file])
        expect(await onDisk(file)).toBe(true)

        // From the copy: its cell is emptied, and the original keeps its file.
        asUser(MEMBER)
        const copyBefore = await stored(copy)
        expect((await remove(file, copy)).status).toBe(200)
        expect(await stored(copy)).toEqual({ files: [], version: copyBefore.version + 1 })
        expect((await stored(record)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: record, deleted_at: null })

        // From the original: its cell is emptied in one revision, and only then the file goes.
        const before = await stored(record)
        expect((await remove(file, record)).status).toBe(200)
        expect(await stored(record)).toEqual({ files: [], version: before.version + 1 })
        const revision = await q(
          'SELECT source, changed_field_ids, patch FROM meta_record_revisions WHERE record_id = $1 ORDER BY version DESC LIMIT 1',
          [record],
        )
        expect(revision.rows[0]).toEqual({ source: 'attachment', changed_field_ids: [FLD_FILES], patch: { [FLD_FILES]: [] } })
        expect((await attachmentRow(file))?.deleted_at).not.toBeNull()
        expect(await onDisk(file)).toBe(false)
      })

      test('listed in two columns of the record: both cells are emptied in one revision', async () => {
        const { record, file } = await recordWithUnpinnedFile('two columns')
        const other = await uploadTo(record, 'stays.txt', null)
        await q(
          'UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1',
          [record, FLD_MORE, JSON.stringify([other, file])],
        )
        const before = await stored(record)

        expect((await remove(file, record)).status).toBe(200)

        expect(await cells(record)).toMatchObject({ [FLD_FILES]: [], [FLD_MORE]: [other] })
        expect((await stored(record)).version).toBe(before.version + 1)
        const revision = await q(
          'SELECT changed_field_ids, patch FROM meta_record_revisions WHERE record_id = $1 ORDER BY version DESC LIMIT 1',
          [record],
        )
        expect(revision.rows[0]).toEqual({ changed_field_ids: [FLD_FILES, FLD_MORE], patch: { [FLD_FILES]: [], [FLD_MORE]: [other] } })
        expect(await onDisk(file)).toBe(false)
        expect(await onDisk(other)).toBe(true)
      })

      test('a column the caller may not write comes to list it while it is removed: that cell and the file stay', async () => {
        const { record, file } = await recordWithUnpinnedFile('listed meanwhile')
        await readOnlyFor(OTHER, FLD_MORE)
        try {
          asUser(OTHER)
          let removing: Promise<number> | undefined
          await poolManager.get().transaction(async ({ query }) => {
            const holder = Number(((await query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid)
            await query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [record])
            let removed = false
            removing = remove(file, record).then((res) => {
              removed = true
              return res.status
            })
            // The removal has read the record and passed the gate; it now waits for the record's row.
            await vi.waitFor(async () => expect(await waitingOn(holder)).toHaveLength(1), { timeout: 10_000 })
            expect(removed).toBe(false)
            await query(
              'UPDATE meta_records SET data = data || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1',
              [record, FLD_MORE, JSON.stringify([file])],
            )
          })

          expect(await removing!).toBe(200)
          expect(await cells(record)).toMatchObject({ [FLD_FILES]: [], [FLD_MORE]: [file] })
          expect(await attachmentRow(file)).toMatchObject({ record_id: record, deleted_at: null })
          expect(await onDisk(file)).toBe(true)
        } finally {
          await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET])
        }
      })

      test('its column deleted while a deleted row lists it: the draft sweep keeps the file for that row', async () => {
        const FLD_GONE = `fld_o2bind_gone_${TS}`
        await q(
          'INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
          [FLD_GONE, SHEET, 'Column that goes', 'attachment', '{}', 9],
        )
        asUser(MEMBER)
        const record = await createRecord({ [FLD_NAME]: 'deleted, then its column' })
        const file = await uploadTo(record, 'column-gone.txt', FLD_GONE)
        const listed = await request(app).patch(`/api/multitable/records/${record}`).send({ sheetId: SHEET, data: { [FLD_GONE]: [file] } })
        expect(listed.status, JSON.stringify(listed.body)).toBe(200)
        expect((await request(app).delete(`/api/multitable/records/${record}`)).status).toBe(200)
        // The column goes: the file has no field any more, and the deleted row keeps the cell.
        await q('DELETE FROM meta_fields WHERE id = $1', [FLD_GONE])
        expect(await attachmentRow(file)).toMatchObject({ record_id: null, field_id: null, deleted_at: null })
        const bin = await q('SELECT data FROM meta_records_trash WHERE record_id = $1', [record])
        expect((bin.rows[0] as { data: Record<string, unknown> }).data[FLD_GONE]).toEqual([file])
        await backdate([file])

        await sweep()

        expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      })

      test('the draft sweep gives a draft it binds the one column that lists it, and none when two do', async () => {
        asUser(MEMBER)
        // Drafts of another member with no field: saved into a record, they are listed but not bound.
        const oneColumn = await seedDraft(OTHER, null)
        const twoColumns = await seedDraft(OTHER, null)
        const first = await createRecord({ [FLD_NAME]: 'lists both', [FLD_FILES]: [oneColumn, twoColumns] })
        const second = await createRecord({ [FLD_NAME]: 'lists one in the other column', [FLD_MORE]: [twoColumns] })
        await backdate([oneColumn, twoColumns])

        await sweep()

        expect(await attachmentRow(oneColumn)).toMatchObject({ record_id: first, field_id: FLD_FILES, deleted_at: null })
        const unpinned = await attachmentRow(twoColumns)
        expect(unpinned).toMatchObject({ field_id: null, deleted_at: null })
        expect([first, second]).toContain(unpinned?.record_id)
      })
    })

    describe('with rows the read rule hides from the caller', () => {
      beforeAll(async () => {
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [SHEET])
      })

      afterAll(async () => {
        await q('DELETE FROM record_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [SHEET]).catch(() => {})
      })

      const hideFrom = (userId: string, recordId: string) => q(
        `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1,$2,'user',$3,'none')`,
        [SHEET, recordId, userId],
      )
      const open = (attachmentId: string) => request(app).get(`/api/multitable/attachments/${attachmentId}`)
      const ABSENT_RECORD = `rec_o2bind_absent_${TS}`
      const ABSENT_FILE = `att_o2bind_absent_${TS}`

      test('the removal answers for a hidden row as for one that is not there, and takes nothing from it', async () => {
        asUser(MEMBER)
        const hiddenRow = await createRecord({ [FLD_NAME]: 'hidden' })
        const file = await uploadTo(hiddenRow, 'hidden.txt')
        await setFiles(hiddenRow, [file])
        await hideFrom(OTHER, hiddenRow)

        asUser(OTHER)
        expect((await open(file)).status).toBe(404)
        const own = await createRecord({ [FLD_NAME]: 'own', [FLD_FILES]: [file] })

        // Named, the hidden row answers as an absent record; not named (it is the file's record), as an absent file.
        const named = await remove(file, hiddenRow)
        expect(named.status, JSON.stringify(named.body)).toBe(404)
        expect(JSON.stringify(named.body)).toBe(JSON.stringify((await remove(file, ABSENT_RECORD)).body).replace(ABSENT_RECORD, hiddenRow))
        const unnamed = await remove(file)
        expect(unnamed.status, JSON.stringify(unnamed.body)).toBe(404)
        expect(JSON.stringify(unnamed.body)).toBe(JSON.stringify((await remove(ABSENT_FILE)).body).replace(ABSENT_FILE, file))
        expect((await stored(hiddenRow)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: hiddenRow, deleted_at: null })

        // From their own record they may take it: the file stays the hidden row's, and closed to them.
        expect((await remove(file, own)).status).toBe(200)
        expect((await stored(own)).files).toEqual([])
        expect(await attachmentRow(file)).toMatchObject({ record_id: hiddenRow, deleted_at: null })
        expect((await open(file)).status).toBe(404)
      })

      test('the file of a hidden row is not handed to a record of the caller', async () => {
        asUser(MEMBER)
        const hiddenRow = await createRecord({ [FLD_NAME]: 'hidden owner' })
        // The file belongs to the hidden row, which does not list it.
        const file = await uploadTo(hiddenRow, 'kept.txt')
        await hideFrom(OTHER, hiddenRow)

        asUser(OTHER)
        const first = await createRecord({ [FLD_NAME]: 'first', [FLD_FILES]: [file] })
        const second = await createRecord({ [FLD_NAME]: 'second', [FLD_FILES]: [file] })
        expect((await remove(file, first)).status).toBe(200)

        expect((await stored(second)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: hiddenRow, deleted_at: null })
        expect((await open(file)).status).toBe(404)
      })

      test('a hidden copy is not told by the 400: the removal that names no record goes through, and the copy keeps the file', async () => {
        const { original, copy, files: [file] } = await originalAndCopy()
        await hideFrom(OTHER, copy)
        // MEMBER sees both rows and has to say which.
        expect((await remove(file)).status).toBe(400)

        asUser(OTHER)
        const res = await remove(file)
        expect(res.status, JSON.stringify(res.body)).toBe(200)

        expect((await stored(original)).files).toEqual([])
        expect((await stored(copy)).files).toEqual([file])
        expect(await attachmentRow(file)).toMatchObject({ record_id: copy, deleted_at: null })
        expect(await onDisk(file)).toBe(true)
      })

      test('a file kept with no record opens for its uploader and for a reader of a row that lists it, for nobody else', async () => {
        asUser(MEMBER)
        const hiddenRow = await createRecord({ [FLD_NAME]: 'hidden' })
        const file = await uploadTo(hiddenRow, 'kept-without-record.txt')
        await setFiles(hiddenRow, [file])
        await hideFrom(OTHER, hiddenRow)
        asUser(OTHER)
        expect((await open(file)).status).toBe(404)

        // Taken off its row while a deleted copy in the recycle bin lists it: the file is kept, with no record.
        asUser(MEMBER)
        const copy = await duplicate(hiddenRow)
        expect((await request(app).delete(`/api/multitable/records/${copy}`)).status).toBe(200)
        expect((await remove(file, hiddenRow)).status).toBe(200)
        expect(await attachmentRow(file)).toMatchObject({ record_id: null, deleted_at: null })

        const forUploader = await open(file)
        expect(forUploader.status).toBe(200)
        expect(forUploader.text).toBe('content of kept-without-record.txt')
        asUser(OTHER)
        const refused = await open(file)
        expect(refused.status).toBe(404)
        expect(JSON.stringify(refused.body)).toBe(JSON.stringify((await open(ABSENT_FILE)).body).replace(ABSENT_FILE, file))

        // A live row lists it again, saved there by someone who did not upload it, so it stays without a record:
        // the readers of that row open the file, those the row is hidden from do not.
        const lister = await createRecord({ [FLD_NAME]: 'lists it again', [FLD_FILES]: [file] })
        expect(await attachmentRow(file)).toMatchObject({ record_id: null })
        expect((await open(file)).status).toBe(200)
        await hideFrom(OWN_ONLY, lister)
        asUser(OWN_ONLY)
        expect((await open(file)).status).toBe(404)
      })

      test('a file just uploaded in a create form opens for its uploader, saved or not', async () => {
        asUser(OTHER)
        const draft = await uploadDraft('preview.txt')
        const preview = await open(draft)
        expect(preview.status).toBe(200)
        expect(preview.text).toBe('content of preview.txt')

        asUser(MEMBER)
        expect((await open(draft)).status).toBe(404)
      })
    })
  })
})
