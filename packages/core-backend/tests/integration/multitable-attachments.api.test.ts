import express from 'express'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import request from 'supertest'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { answerReadDenyFlag, answerSheetLiveness, isSheetLivenessQuery, READ_DENY_FLAG_SQL } from './sheet-liveness-mock'

type QueryResult = {
  rows: any[]
  rowCount?: number
}

type QueryHandler = (sql: string, params?: unknown[]) => QueryResult | Promise<QueryResult>

function createMockPool(queryHandler: QueryHandler) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    // SHEET LIVENESS (soft delete) — see ./sheet-liveness-mock.ts. Translated, not enumerated, so
    // this fixture keeps its own notion of which sheets exist.
    if (isSheetLivenessQuery(sql)) return answerSheetLiveness(queryHandler, params)
    if (sql === READ_DENY_FLAG_SQL) return answerReadDenyFlag(queryHandler, params)
    return queryHandler(sql, params)
  })
  const transaction = vi.fn(async (fn: (client: { query: typeof query }) => Promise<unknown>) => fn({ query }))
  return { query, transaction }
}

async function createApp(args: {
  tokenPerms?: string[]
  tokenRoles?: string[]
  queryHandler?: QueryHandler
  fallbackPermissions?: string[]
  attachmentPath: string
  mockStorageDownload?: Buffer
}) {
  vi.resetModules()
  process.env.ATTACHMENT_PATH = args.attachmentPath
  const publishSpy = vi.fn()
  let downloadSpy: ReturnType<typeof vi.fn> | null = null

  vi.doMock('../../src/rbac/service', () => ({
    isAdmin: vi.fn().mockResolvedValue(false),
    userHasPermission: vi.fn().mockResolvedValue(false),
    listUserPermissions: vi.fn().mockResolvedValue(args.fallbackPermissions ?? []),
    invalidateUserPerms: vi.fn(),
    getPermCacheStatus: vi.fn(),
  }))
  vi.doMock('../../src/integration/events/event-bus', () => ({
    eventBus: { publish: publishSpy },
  }))
  if (args.mockStorageDownload) {
    downloadSpy = vi.fn(async () => args.mockStorageDownload as Buffer)
    vi.doMock('../../src/services/StorageService', async () => {
      const actual = await vi.importActual<any>('../../src/services/StorageService')
      return {
        ...actual,
        StorageServiceImpl: {
          ...actual.StorageServiceImpl,
          createLocalService: vi.fn(() => ({
            download: downloadSpy,
          })),
        },
      }
    })
  } else {
    vi.doUnmock('../../src/services/StorageService')
  }

  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const { univerMetaRouter } = await import('../../src/routes/univer-meta')
  const mockPool = createMockPool(args.queryHandler ?? (() => ({ rows: [], rowCount: 0 })))
  vi.spyOn(poolManager, 'get').mockReturnValue(mockPool as any)

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = {
      id: 'user_multitable_attachments',
      roles: args.tokenRoles ?? [],
      perms: args.tokenPerms ?? [],
    }
    next()
  })
  app.use('/api/multitable', univerMetaRouter())

  return { app, mockPool, publishSpy, downloadSpy }
}

/**
 * The statements of the delete route's per-subject field gate (the one PATCH /records/:recordId has): the sheet
 * has one attachment field, and no rule narrows it for anyone.
 */
function fieldGateRows(sql: string): { rows: unknown[] } | null {
  if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
    return { rows: [{ id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 1 }] }
  }
  if (sql.includes('FROM field_permissions')) return { rows: [] }
  return null
}

describe('Multitable attachment API', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    delete process.env.ATTACHMENT_PATH
  })

  test('uploads and downloads a multitable attachment', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-upload-'))
    let storedPath = ''
    let storedFileId = ''
    let uploadedAttachmentId = ''

    try {
      const { app, publishSpy } = await createApp({
        attachmentPath,
        tokenPerms: ['multitable:write', 'multitable:read'],
        queryHandler: async (sql, params) => {
          if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
            expect(params).toEqual(['sheet_ops'])
            return { rows: [{ id: 'sheet_ops' }] }
          }
          if (sql.includes('SELECT id, type FROM meta_fields WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['fld_files', 'sheet_ops'])
            return { rows: [{ id: 'fld_files', type: 'attachment' }] }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_ops']])
            return { rows: [] }
          }
          if (sql.includes('INSERT INTO multitable_attachments')) {
            uploadedAttachmentId = String(params?.[0] ?? '')
            storedFileId = String(params?.[4] ?? '')
            storedPath = String(params?.[9] ?? '')
            return {
              rows: [{
                id: uploadedAttachmentId,
                filename: params?.[5],
                original_name: params?.[6],
                mime_type: params?.[7],
                size: params?.[8],
                created_at: '2026-03-19T10:30:00.000Z',
              }],
            }
          }
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual([uploadedAttachmentId])
          return {
              rows: [{
                id: uploadedAttachmentId,
                sheet_id: 'sheet_ops',
                storage_file_id: storedFileId,
                filename: 'brief.txt',
                original_name: 'brief.txt',
                mime_type: 'text/plain',
                size: 11,
              }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const upload = await request(app)
        .post('/api/multitable/attachments')
        .field('sheetId', 'sheet_ops')
        .field('fieldId', 'fld_files')
        .attach('file', Buffer.from('hello world'), 'brief.txt')
        .expect(201)

      expect(upload.body.ok).toBe(true)
      expect(upload.body.data.attachment).toMatchObject({
        id: uploadedAttachmentId,
        filename: 'brief.txt',
        mimeType: 'text/plain',
        size: 11,
      })
      await expect(fs.stat(path.join(attachmentPath, storedPath))).resolves.toBeTruthy()

      const download = await request(app)
        .get(`/api/multitable/attachments/${uploadedAttachmentId}`)
        .expect(200)

      expect(download.headers['content-type']).toContain('text/plain')
      expect(download.text).toBe('hello world')
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows attachment upload when sheet write grant exists without global multitable permission', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-write-scope-'))
    let storedPath = ''
    let uploadedAttachmentId = ''

    try {
      const { app } = await createApp({
        attachmentPath,
        queryHandler: async (sql, params) => {
          if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
            expect(params).toEqual(['sheet_acl'])
            return { rows: [{ id: 'sheet_acl' }] }
          }
          if (sql.includes('SELECT id, type FROM meta_fields WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['fld_files', 'sheet_acl'])
            return { rows: [{ id: 'fld_files', type: 'attachment' }] }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:write', subject_type: 'user' }],
            }
          }
          if (sql.includes('INSERT INTO multitable_attachments')) {
            uploadedAttachmentId = String(params?.[0] ?? '')
            storedPath = String(params?.[9] ?? '')
            return {
              rows: [{
                id: uploadedAttachmentId,
                filename: params?.[5],
                original_name: params?.[6],
                mime_type: params?.[7],
                size: params?.[8],
                created_at: '2026-04-07T08:00:00.000Z',
              }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const upload = await request(app)
        .post('/api/multitable/attachments')
        .field('sheetId', 'sheet_acl')
        .field('fieldId', 'fld_files')
        .attach('file', Buffer.from('sheet write attachment'), 'sheet-write.txt')
        .expect(201)

      expect(upload.body.data.attachment).toMatchObject({
        id: uploadedAttachmentId,
        filename: 'sheet-write.txt',
        mimeType: 'text/plain',
      })
      await expect(fs.stat(path.join(attachmentPath, storedPath))).resolves.toBeTruthy()
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows draft attachment upload when sheet write-own grant exists without global multitable permission', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-write-own-scope-'))
    let uploadedAttachmentId = ''

    try {
      const { app } = await createApp({
        attachmentPath,
        queryHandler: async (sql, params) => {
          if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
            expect(params).toEqual(['sheet_acl'])
            return { rows: [{ id: 'sheet_acl' }] }
          }
          if (sql.includes('SELECT id, type FROM meta_fields WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['fld_files', 'sheet_acl'])
            return { rows: [{ id: 'fld_files', type: 'attachment' }] }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{
                sheet_id: 'sheet_acl',
                perm_code: 'spreadsheet:write-own',
                subject_type: 'user',
              }],
            }
          }
          if (sql.includes('INSERT INTO multitable_attachments')) {
            uploadedAttachmentId = String(params?.[0] ?? '')
            expect(params?.[2]).toBeNull()
            return {
              rows: [{
                id: uploadedAttachmentId,
                filename: params?.[5],
                original_name: params?.[6],
                mime_type: params?.[7],
                size: params?.[8],
                created_at: '2026-04-07T08:05:00.000Z',
              }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const upload = await request(app)
        .post('/api/multitable/attachments')
        .field('sheetId', 'sheet_acl')
        .field('fieldId', 'fld_files')
        .attach('file', Buffer.from('write own draft'), 'write-own.txt')
        .expect(201)

      expect(upload.body.data.attachment.id).toBe(uploadedAttachmentId)
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows attachment download when sheet read grant exists without global multitable permission', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-read-scope-'))

    try {
      const { app } = await createApp({
        attachmentPath,
        mockStorageDownload: Buffer.from('scoped attachment'),
        queryHandler: async (sql, params) => {
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual(['att_sheet_scope'])
            return {
              rows: [{
                id: 'att_sheet_scope',
                sheet_id: 'sheet_acl',
                storage_file_id: 'storage_att_sheet_scope',
                filename: 'scope.txt',
                original_name: 'scope.txt',
                mime_type: 'text/plain',
                size: 17,
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:read', subject_type: 'user' }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .get('/api/multitable/attachments/att_sheet_scope')
        .expect(200)

      expect(response.headers['content-type']).toContain('text/plain')
      expect(response.text).toBe('scoped attachment')
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows attachment download when sheet write-own grant exists without global multitable permission', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-own-scope-'))

    try {
      const { app } = await createApp({
        attachmentPath,
        mockStorageDownload: Buffer.from('owner scoped attachment'),
        queryHandler: async (sql, params) => {
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual(['att_sheet_write_own'])
            return {
              rows: [{
                id: 'att_sheet_write_own',
                sheet_id: 'sheet_acl',
                storage_file_id: 'storage_att_sheet_write_own',
                filename: 'own.txt',
                original_name: 'own.txt',
                mime_type: 'text/plain',
                size: 23,
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{
                sheet_id: 'sheet_acl',
                perm_code: 'spreadsheet:write-own',
                subject_type: 'user',
              }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .get('/api/multitable/attachments/att_sheet_write_own')
        .expect(200)

      expect(response.headers['content-type']).toContain('text/plain')
      expect(response.text).toBe('owner scoped attachment')
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('rejects attachment download when sheet permission has no read access', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-read-blocked-'))

    try {
      const { app } = await createApp({
        attachmentPath,
        mockStorageDownload: Buffer.from('blocked attachment'),
        queryHandler: async (sql, params) => {
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual(['att_sheet_blocked'])
            return {
              rows: [{
                id: 'att_sheet_blocked',
                sheet_id: 'sheet_acl',
                storage_file_id: 'storage_att_sheet_blocked',
                filename: 'blocked.txt',
                original_name: 'blocked.txt',
                mime_type: 'text/plain',
                size: 18,
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:comment', subject_type: 'user' }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .get('/api/multitable/attachments/att_sheet_blocked')
        .expect(403)

      expect(response.body).toEqual({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
      })
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('F2: rejects attachment download when the attachment field is field-masked', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-field-mask-'))

    try {
      const { app, downloadSpy } = await createApp({
        attachmentPath,
        mockStorageDownload: Buffer.from('SECRET ATTACHMENT BYTES'),
        queryHandler: async (sql, params) => {
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual(['att_field_masked'])
            return {
              rows: [{
                id: 'att_field_masked',
                sheet_id: 'sheet_acl',
                record_id: 'rec_visible',
                field_id: 'fld_secret_files',
                storage_file_id: 'storage_att_field_masked',
                filename: 'secret.txt',
                original_name: 'secret.txt',
                mime_type: 'text/plain',
                size: 23,
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:read', subject_type: 'user' }],
            }
          }
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          if (sql.includes('SELECT row_level_read_permissions_enabled AS enabled, base_id FROM meta_sheets')) {
            expect(params).toEqual(['sheet_acl'])
            return { rows: [{ enabled: false, base_id: null }] }
          }
          if (sql.includes('FROM meta_fields') && sql.includes('ORDER BY "order" ASC')) {
            expect(params).toEqual(['sheet_acl'])
            return {
              rows: [{
                id: 'fld_secret_files',
                name: 'Secret files',
                type: 'attachment',
                property: {},
                order: 1,
              }],
            }
          }
          if (sql.includes('FROM field_permissions fp')) {
            expect(params).toEqual(['user_multitable_attachments', 'sheet_acl'])
            return {
              rows: [{
                field_id: 'fld_secret_files',
                visible: false,
                read_only: false,
              }],
            }
          }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .get('/api/multitable/attachments/att_field_masked')
        .expect(403)

      expect(response.body).toEqual({
        ok: false,
        error: { code: 'FIELD_FORBIDDEN', message: 'Attachment field is not readable' },
      })
      expect(downloadSpy).toHaveBeenCalledTimes(0)
      expect(JSON.stringify(response.body)).not.toContain('SECRET ATTACHMENT BYTES')
      expect(JSON.stringify(response.body)).not.toContain('secret.txt')
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('F2: rejects attachment download when the owning record is row-denied', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-row-deny-'))

    try {
      const { app, downloadSpy } = await createApp({
        attachmentPath,
        mockStorageDownload: Buffer.from('ROW DENIED ATTACHMENT BYTES'),
        queryHandler: async (sql, params) => {
          if (sql.includes('FROM multitable_attachments') && sql.includes('storage_file_id')) {
            expect(params).toEqual(['att_row_denied'])
            return {
              rows: [{
                id: 'att_row_denied',
                sheet_id: 'sheet_acl',
                record_id: 'rec_secret',
                field_id: 'fld_files',
                storage_file_id: 'storage_att_row_denied',
                filename: 'row-secret.txt',
                original_name: 'row-secret.txt',
                mime_type: 'text/plain',
                size: 27,
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:read', subject_type: 'user' }],
            }
          }
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          if (sql.includes('SELECT row_level_read_permissions_enabled AS enabled, base_id FROM meta_sheets')) {
            expect(params).toEqual(['sheet_acl'])
            return { rows: [{ enabled: true, base_id: null }] }
          }
          if (sql.includes('SELECT DISTINCT rp.record_id')) {
            expect(params).toEqual(['user_multitable_attachments', 'sheet_acl'])
            return { rows: [{ record_id: 'rec_secret' }] }
          }
          if (sql.includes('SELECT conditional_read_rules AS rules FROM meta_sheets')) {
            expect(params).toEqual(['sheet_acl'])
            return { rows: [{ rules: [] }] }
          }
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .get('/api/multitable/attachments/att_row_denied')
        .expect(404)

      expect(response.body).toEqual({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Attachment not found: att_row_denied' },
      })
      expect(downloadSpy).toHaveBeenCalledTimes(0)
      expect(JSON.stringify(response.body)).not.toContain('ROW DENIED ATTACHMENT BYTES')
      expect(JSON.stringify(response.body)).not.toContain('row-secret.txt')
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('deletes an attachment and removes it from the owning record field', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-delete-'))
    let storedPath = ''
    let storedFileId = ''
    let uploadedAttachmentId = ''
    const keptRecordData = { fld_files: ['att_keep'], fld_title: 'kept' }

    try {
      const { app, mockPool, publishSpy } = await createApp({
        attachmentPath,
        tokenPerms: ['multitable:write', 'multitable:read'],
        queryHandler: async (sql, params) => {
          if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
            return { rows: params?.[0] === 'sheet_ops' ? [{ id: 'sheet_ops', base_id: null, name: 'Sheet', description: null }] : [] }
          }
          if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
            return { rows: [{ id: 'sheet_ops' }] }
          }
          if (sql.includes('SELECT id, type FROM meta_fields WHERE id = $1 AND sheet_id = $2')) {
            return { rows: [{ id: 'fld_files', type: 'attachment' }] }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_ops']])
            return { rows: [] }
          }
          if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
            return { rows: [{ id: 'rec_ops_1' }] }
          }
          if (sql.includes('SELECT id, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['rec_ops_1', 'sheet_ops'])
            return { rows: [{ id: 'rec_ops_1', created_by: 'user_multitable_attachments' }] }
          }
          if (sql.includes('INSERT INTO multitable_attachments')) {
            uploadedAttachmentId = String(params?.[0] ?? '')
            storedFileId = String(params?.[4] ?? '')
            storedPath = String(params?.[9] ?? '')
            return {
              rows: [{
                id: uploadedAttachmentId,
                filename: params?.[5],
                original_name: params?.[6],
                mime_type: params?.[7],
                size: params?.[8],
                created_at: '2026-03-19T10:40:00.000Z',
              }],
            }
          }
          if (sql.includes('SELECT id, sheet_id, record_id, field_id, storage_file_id')) {
            expect(params).toEqual([uploadedAttachmentId])
            return {
              rows: [{
                id: uploadedAttachmentId,
                sheet_id: 'sheet_ops',
                record_id: 'rec_ops_1',
                field_id: 'fld_files',
                storage_file_id: storedFileId,
              }],
            }
          }
          if (sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
            expect(params).toEqual(['rec_ops_1', 'sheet_ops'])
            return {
              rows: [{
                id: 'rec_ops_1',
                version: 2,
                data: { ...keptRecordData, fld_files: [uploadedAttachmentId, 'att_keep'] },
              }],
            }
          }
          if (sql.includes('SELECT id, created_by FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
            expect(params).toEqual(['sheet_ops', ['rec_ops_1']])
            return {
              rows: [{ id: 'rec_ops_1', created_by: 'user_multitable_attachments' }],
            }
          }
          if (sql.includes('SELECT locked, locked_by, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['rec_ops_1', 'sheet_ops'])
            return { rows: [{ locked: false, locked_by: null, created_by: 'user_multitable_attachments' }] }
          }
          if (
            sql.includes('UPDATE meta_records') && sql.includes('version = version + 1')
            && sql.includes('RETURNING version, data')
          ) {
            expect(params).toEqual([
              JSON.stringify({ fld_files: ['att_keep'] }),
              'rec_ops_1',
              'sheet_ops',
              'user_multitable_attachments',
            ])
            return { rows: [{ version: 3, data: keptRecordData }] }
          }
          if (sql.includes('INSERT INTO meta_record_revisions')) {
            return { rows: [] }
          }
          if (sql === 'UPDATE multitable_attachments SET blob_purged_at = now() WHERE id = $1 AND blob_purged_at IS NULL') {
            return { rows: [] }
          }
          // No other record lists the attachment, nor a deleted row: as an array, as text, in a sheet of few rows.
          if (
            /FROM meta_records(_trash)? [rt]\s/.test(sql)
            || /SELECT 1 FROM meta_records(_trash)? WHERE sheet_id = \$1 OFFSET \$2 LIMIT 1/.test(sql)
            || sql.includes("SELECT id FROM meta_fields WHERE sheet_id = $1 AND lower(btrim(type)) = 'attachment'")
          ) return { rows: [] }
          if (sql.includes('UPDATE multitable_attachments SET deleted_at = now(), updated_at = now()')) {
            expect(params).toEqual([uploadedAttachmentId])
            return { rows: [] }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          const fieldGate = fieldGateRows(sql)
          if (fieldGate) return fieldGate
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      await request(app)
        .post('/api/multitable/attachments')
        .field('sheetId', 'sheet_ops')
        .field('recordId', 'rec_ops_1')
        .field('fieldId', 'fld_files')
        .attach('file', Buffer.from('delete me'), 'cleanup.txt')
        .expect(201)

      await expect(fs.stat(path.join(attachmentPath, storedPath))).resolves.toBeTruthy()

      const deleted = await request(app)
        .delete(`/api/multitable/attachments/${uploadedAttachmentId}`)
        .expect(200)

      expect(deleted.body).toEqual({
        ok: true,
        data: { deleted: uploadedAttachmentId },
      })
      const payload = publishSpy.mock.calls[0]?.[1]
      expect(payload).toEqual({
        spreadsheetId: 'sheet_ops',
        actorId: 'user_multitable_attachments',
        source: 'multitable',
        kind: 'attachment-updated',
        recordId: 'rec_ops_1',
        recordIds: ['rec_ops_1'],
        fieldIds: ['fld_files'],
      })
      expect(payload).not.toHaveProperty('recordPatches')
      expect(JSON.stringify(payload)).not.toContain('att_keep')
      await expect(fs.stat(path.join(attachmentPath, storedPath))).rejects.toThrow()

      expect(mockPool.query).toHaveBeenCalledWith(
        'UPDATE multitable_attachments SET blob_purged_at = now() WHERE id = $1 AND blob_purged_at IS NULL',
        [uploadedAttachmentId],
      )
      const revisions = mockPool.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO meta_record_revisions'))
      expect(revisions).toHaveLength(1)
      const params = revisions[0][1]
      expect(params).toEqual([
        expect.any(String), 'sheet_ops', 'rec_ops_1', 3, 'update', 'attachment',
        'user_multitable_attachments', ['fld_files'],
        JSON.stringify({ fld_files: ['att_keep'] }), JSON.stringify(keptRecordData), params?.[0],
      ])
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows attachment delete when sheet write grant exists without global multitable permission', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-delete-write-scope-'))
    const keptRecordData = { fld_files: ['att_keep'], fld_title: 'kept' }

    try {
      const { app, mockPool, publishSpy } = await createApp({
        attachmentPath,
        queryHandler: async (sql, params) => {
          if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
            return { rows: params?.[0] === 'sheet_acl' ? [{ id: 'sheet_acl', base_id: null, name: 'Sheet', description: null }] : [] }
          }
          if (sql.includes('SELECT id, sheet_id, record_id, field_id, storage_file_id, storage_path, created_by')) {
            expect(params).toEqual(['att_sheet_write'])
            return {
              rows: [{
                id: 'att_sheet_write',
                sheet_id: 'sheet_acl',
                record_id: 'rec_acl_1',
                field_id: 'fld_files',
                storage_file_id: 'storage_att_sheet_write',
                created_by: 'other_user',
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{ sheet_id: 'sheet_acl', perm_code: 'spreadsheet:write', subject_type: 'user' }],
            }
          }
          if (sql.includes('SELECT id, created_by FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
            expect(params).toEqual(['sheet_acl', ['rec_acl_1']])
            return {
              rows: [{ id: 'rec_acl_1', created_by: 'other_user' }],
            }
          }
          if (sql.includes('SELECT locked, locked_by, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
            expect(params).toEqual(['rec_acl_1', 'sheet_acl'])
            return { rows: [{ locked: false, locked_by: null, created_by: 'other_user' }] }
          }
          if (sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
            expect(params).toEqual(['rec_acl_1', 'sheet_acl'])
            return {
              rows: [{
                id: 'rec_acl_1',
                version: 4,
                data: { ...keptRecordData, fld_files: ['att_sheet_write', 'att_keep'] },
              }],
            }
          }
          if (
            sql.includes('UPDATE meta_records') && sql.includes('version = version + 1')
            && sql.includes('RETURNING version, data')
          ) {
            expect(params).toEqual([
              JSON.stringify({ fld_files: ['att_keep'] }),
              'rec_acl_1',
              'sheet_acl',
              'user_multitable_attachments',
            ])
            return { rows: [{ version: 5, data: keptRecordData }] }
          }
          if (sql.includes('INSERT INTO meta_record_revisions')) {
            return { rows: [] }
          }
          // No other record lists the attachment, nor a deleted row: as an array, as text, in a sheet of few rows.
          if (
            /FROM meta_records(_trash)? [rt]\s/.test(sql)
            || /SELECT 1 FROM meta_records(_trash)? WHERE sheet_id = \$1 OFFSET \$2 LIMIT 1/.test(sql)
            || sql.includes("SELECT id FROM meta_fields WHERE sheet_id = $1 AND lower(btrim(type)) = 'attachment'")
          ) return { rows: [] }
          if (sql.includes('UPDATE multitable_attachments SET deleted_at = now(), updated_at = now()')) {
            expect(params).toEqual(['att_sheet_write'])
            return { rows: [] }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          const fieldGate = fieldGateRows(sql)
          if (fieldGate) return fieldGate
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const deleted = await request(app)
        .delete('/api/multitable/attachments/att_sheet_write')
        .expect(200)

      expect(deleted.body).toEqual({
        ok: true,
        data: { deleted: 'att_sheet_write' },
      })
      const payload = publishSpy.mock.calls[0]?.[1]
      expect(payload).toEqual({
        spreadsheetId: 'sheet_acl',
        actorId: 'user_multitable_attachments',
        source: 'multitable',
        kind: 'attachment-updated',
        recordId: 'rec_acl_1',
        recordIds: ['rec_acl_1'],
        fieldIds: ['fld_files'],
      })
      expect(payload).not.toHaveProperty('recordPatches')
      expect(JSON.stringify(payload)).not.toContain('att_keep')

      const revisions = mockPool.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO meta_record_revisions'))
      expect(revisions).toHaveLength(1)
      const params = revisions[0][1]
      expect(params).toEqual([
        expect.any(String), 'sheet_acl', 'rec_acl_1', 5, 'update', 'attachment',
        'user_multitable_attachments', ['fld_files'],
        JSON.stringify({ fld_files: ['att_keep'] }), JSON.stringify(keptRecordData), params?.[0],
      ])
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('allows draft attachment delete when sheet write-own grant matches attachment creator', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-delete-draft-own-'))

    try {
      const { app } = await createApp({
        attachmentPath,
        queryHandler: async (sql, params) => {
          if (sql.includes('SELECT id, sheet_id, record_id, field_id, storage_file_id, storage_path, created_by')) {
            expect(params).toEqual(['att_draft_own'])
            return {
              rows: [{
                id: 'att_draft_own',
                sheet_id: 'sheet_acl',
                record_id: null,
                field_id: 'fld_files',
                storage_file_id: 'storage_att_draft_own',
                created_by: 'user_multitable_attachments',
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{
                sheet_id: 'sheet_acl',
                perm_code: 'spreadsheet:write-own',
                subject_type: 'user',
              }],
            }
          }
          // No other record lists the attachment, nor a deleted row: as an array, as text, in a sheet of few rows.
          if (
            /FROM meta_records(_trash)? [rt]\s/.test(sql)
            || /SELECT 1 FROM meta_records(_trash)? WHERE sheet_id = \$1 OFFSET \$2 LIMIT 1/.test(sql)
            || sql.includes("SELECT id FROM meta_fields WHERE sheet_id = $1 AND lower(btrim(type)) = 'attachment'")
          ) return { rows: [] }
          if (sql.includes('UPDATE multitable_attachments SET deleted_at = now(), updated_at = now()')) {
            expect(params).toEqual(['att_draft_own'])
            return { rows: [] }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          const fieldGate = fieldGateRows(sql)
          if (fieldGate) return fieldGate
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const deleted = await request(app)
        .delete('/api/multitable/attachments/att_draft_own')
        .expect(200)

      expect(deleted.body).toEqual({
        ok: true,
        data: { deleted: 'att_draft_own' },
      })
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })

  test('rejects draft attachment delete when sheet write-own grant targets a different attachment creator', async () => {
    const attachmentPath = await fs.mkdtemp(path.join(os.tmpdir(), 'multitable-attachment-delete-draft-blocked-'))

    try {
      const { app } = await createApp({
        attachmentPath,
        queryHandler: async (sql, params) => {
          if (sql.includes('SELECT id, sheet_id, record_id, field_id, storage_file_id, storage_path, created_by')) {
            expect(params).toEqual(['att_draft_blocked'])
            return {
              rows: [{
                id: 'att_draft_blocked',
                sheet_id: 'sheet_acl',
                record_id: null,
                field_id: 'fld_files',
                storage_file_id: 'storage_att_draft_blocked',
                created_by: 'other_user',
              }],
            }
          }
          if (sql.includes('FROM spreadsheet_permissions')) {
            expect(params).toEqual(['user_multitable_attachments', ['sheet_acl']])
            return {
              rows: [{
                sheet_id: 'sheet_acl',
                perm_code: 'spreadsheet:write-own',
                subject_type: 'user',
              }],
            }
          }
          // A: approval-projection read-guard lookup — no projection sheet in this test
          if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
          const fieldGate = fieldGateRows(sql)
          if (fieldGate) return fieldGate
          throw new Error(`Unhandled SQL in test: ${sql}`)
        },
      })

      const response = await request(app)
        .delete('/api/multitable/attachments/att_draft_blocked')
        .expect(403)

      expect(response.body).toEqual({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Attachment deletion is not allowed for this draft attachment',
        },
      })
    } finally {
      await fs.rm(attachmentPath, { recursive: true, force: true })
    }
  })
})
