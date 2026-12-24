import { describe, expect, it, vi } from 'vitest'

import {
  bindOwnDraftAttachments,
  buildAttachmentSummaries,
  ATTACHMENT_LISTING_ROW_LIMIT,
  deleteAttachmentBinary,
  ensureAttachmentIdsExist,
  findAttachmentListings,
  holdListedAttachments,
  holdListedAttachmentsOrError,
  normalizeAttachmentIds,
  readAttachmentBinary,
  readAttachmentForDelete,
  readAttachmentMetadata,
  removeAttachmentIfUnlisted,
  serializeAttachmentRow,
  serializeAttachmentSummaryMap,
  softDeleteAttachmentRow,
  storeAttachment,
  type AttachmentQueryFn,
  type AttachmentUrlRequestLike,
} from '../../src/multitable/attachment-service'

type QueryRow = Record<string, unknown>

function createQuery(handler: (sql: string, params?: unknown[]) => QueryRow[] | Promise<QueryRow[]>) {
  return vi.fn(async (sql: string, params?: unknown[]) => ({
    rows: await handler(sql, params),
  })) as unknown as AttachmentQueryFn
}

function createRequestLike(host: string = 'example.test', protocol: string = 'https'): AttachmentUrlRequestLike {
  return {
    protocol,
    get: (name: string) => (name.toLowerCase() === 'host' ? host : undefined),
  }
}

function createStorageMock(overrides: {
  upload?: ReturnType<typeof vi.fn>
  download?: ReturnType<typeof vi.fn>
  downloadByKey?: ReturnType<typeof vi.fn>
  deleteFn?: ReturnType<typeof vi.fn>
  deleteByKeyFn?: ReturnType<typeof vi.fn>
} = {}) {
  return {
    upload: overrides.upload ?? vi.fn(async () => ({
      id: 'file_123',
      filename: 'out.bin',
      originalName: 'in.bin',
      mimeType: 'application/octet-stream',
      size: 4,
      // F3 G1: the local provider now returns a server-derived key here (`<uuid>/<safeBasename>`); the
      // mock keeps a representative value that storeAttachment persists as storage_path.
      path: 'file_123/out.bin',
      storageKey: 'file_123/out.bin',
      url: 'http://localhost/files/file_123/out.bin',
      provider: 'local',
      createdAt: new Date('2026-04-23T00:00:00Z'),
    })),
    download: overrides.download ?? vi.fn(async () => Buffer.from('abcd')),
    downloadByKey: overrides.downloadByKey ?? vi.fn(async () => Buffer.from('by-key')),
    delete: overrides.deleteFn ?? vi.fn(async () => undefined),
    // F9 design-lock GF9-1 (owner CHANGES-REQUESTED P2-1①): the index-free delete `deleteAttachmentBinary`
    // now prefers when a `storagePath` is present.
    deleteByKey: overrides.deleteByKeyFn ?? vi.fn(async () => undefined),
  } as any
}

describe('attachment-service: normalizeAttachmentIds', () => {
  it('returns an empty array for null/undefined/empty inputs', () => {
    expect(normalizeAttachmentIds(null)).toEqual([])
    expect(normalizeAttachmentIds(undefined)).toEqual([])
    expect(normalizeAttachmentIds('')).toEqual([])
    expect(normalizeAttachmentIds('   ')).toEqual([])
  })

  it('de-duplicates arrays and preserves order', () => {
    expect(normalizeAttachmentIds(['a', 'b', 'a', 'c '])).toEqual(['a', 'b', 'c'])
  })

  it('parses a JSON-encoded array string', () => {
    expect(normalizeAttachmentIds('["x","y","x"]')).toEqual(['x', 'y'])
  })

  it('splits a comma-separated string', () => {
    expect(normalizeAttachmentIds('one, two , three')).toEqual(['one', 'two', 'three'])
  })

  it('accepts numeric ids', () => {
    expect(normalizeAttachmentIds([1, 2, 2])).toEqual(['1', '2'])
    expect(normalizeAttachmentIds(42)).toEqual(['42'])
  })
})

describe('attachment-service: serializers', () => {
  it('builds attachment url including thumbnail variant when image mime', () => {
    const req = createRequestLike('host.test', 'http')
    const row = {
      id: 'att_1',
      filename: 'image.png',
      original_name: 'IMG.png',
      mime_type: 'image/png',
      size: 100,
      created_at: new Date('2026-04-23T12:00:00Z'),
    }
    const serialized = serializeAttachmentRow(req, row)
    expect(serialized).toEqual({
      id: 'att_1',
      filename: 'image.png',
      mimeType: 'image/png',
      size: 100,
      url: 'http://host.test/api/multitable/attachments/att_1',
      thumbnailUrl: 'http://host.test/api/multitable/attachments/att_1?thumbnail=true',
      uploadedAt: '2026-04-23T12:00:00.000Z',
    })
  })

  it('omits thumbnail url for non-image mime types and falls back to original_name', () => {
    const req = createRequestLike()
    const row = {
      id: 'att_2',
      original_name: 'report.pdf',
      mime_type: 'application/pdf',
      size: 50,
      created_at: '2026-04-20T01:00:00Z',
    }
    const serialized = serializeAttachmentRow(req, row)
    expect(serialized.filename).toBe('report.pdf')
    expect(serialized.mimeType).toBe('application/pdf')
    expect(serialized.thumbnailUrl).toBeNull()
    expect(serialized.uploadedAt).toBe('2026-04-20T01:00:00Z')
  })

  it('flattens the summary Map into plain-object form', () => {
    const inner = new Map<string, any[]>()
    inner.set('fld_att', [{ id: 'att_1' }])
    const outer = new Map<string, Map<string, any[]>>()
    outer.set('rec_1', inner)
    expect(serializeAttachmentSummaryMap(outer as any)).toEqual({
      rec_1: { fld_att: [{ id: 'att_1' }] },
    })
  })
})

describe('attachment-service: ensureAttachmentIdsExist', () => {
  it('returns null when the input list is empty (no DB call)', async () => {
    const query = createQuery(() => {
      throw new Error('should not call')
    })
    expect(
      await ensureAttachmentIdsExist({ query, sheetId: 's1', fieldId: 'f1', attachmentIds: [] }),
    ).toBeNull()
  })

  it('reports missing ids with the canonical error message', async () => {
    const query = createQuery(() => [{ id: 'att_known', field_id: null }])
    const err = await ensureAttachmentIdsExist({
      query,
      sheetId: 's1',
      fieldId: 'f1',
      attachmentIds: ['att_known', 'att_missing'],
    })
    expect(err).toBe('Attachment(s) not found: att_missing')
  })

  it('reports mismatched field binding', async () => {
    const query = createQuery(() => [{ id: 'att_wrong', field_id: 'fld_other' }])
    const err = await ensureAttachmentIdsExist({
      query,
      sheetId: 's1',
      fieldId: 'fld_me',
      attachmentIds: ['att_wrong'],
    })
    expect(err).toBe('Attachment belongs to a different field: att_wrong')
  })

  it('returns null when all ids are present and correctly scoped', async () => {
    const query = createQuery(() => [
      { id: 'att_a', field_id: 'fld_me' },
      { id: 'att_b', field_id: null },
    ])
    expect(
      await ensureAttachmentIdsExist({
        query,
        sheetId: 's1',
        fieldId: 'fld_me',
        attachmentIds: ['att_a', 'att_b'],
      }),
    ).toBeNull()
  })
})

describe('attachment-service: bindOwnDraftAttachments', () => {
  const base = { sheetId: 's1', recordId: 'rec_new', fieldId: 'fld_me' }

  it('does nothing without a writer or without ids (no DB call)', async () => {
    const query = createQuery(() => {
      throw new Error('should not call')
    })
    expect(await bindOwnDraftAttachments({ ...base, query, attachmentIds: ['att_a'], actorId: null })).toEqual([])
    expect(await bindOwnDraftAttachments({ ...base, query, attachmentIds: ['att_a'], actorId: undefined })).toEqual([])
    expect(await bindOwnDraftAttachments({ ...base, query, attachmentIds: ['att_a'], actorId: '  ' })).toEqual([])
    expect(await bindOwnDraftAttachments({ ...base, query, attachmentIds: [], actorId: 'u1' })).toEqual([])
  })

  it('binds only the writer\'s own drafts pinned to this field or to none', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      calls.push({ sql, params })
      if (sql.includes('SELECT id, field_id, record_id, created_by')) {
        return [
          { id: 'att_own_pinned', field_id: 'fld_me', record_id: null, created_by: 'u1' },
          { id: 'att_own_unpinned', field_id: null, record_id: null, created_by: 'u1' },
          { id: 'att_other_user', field_id: 'fld_me', record_id: null, created_by: 'u2' },
          { id: 'att_no_uploader', field_id: 'fld_me', record_id: null, created_by: null },
          { id: 'att_bound', field_id: 'fld_me', record_id: 'rec_old', created_by: 'u1' },
          { id: 'att_other_field', field_id: 'fld_other', record_id: null, created_by: 'u1' },
        ]
      }
      if (sql.includes('UPDATE multitable_attachments')) {
        return (params?.[1] as string[]).map((id) => ({ id }))
      }
      throw new Error(`unexpected sql: ${sql}`)
    })
    const ids = ['att_own_pinned', 'att_own_unpinned', 'att_other_user', 'att_no_uploader', 'att_bound', 'att_other_field']
    const bound = await bindOwnDraftAttachments({ ...base, query, attachmentIds: ids, actorId: 'u1' })

    expect(bound).toEqual(['att_own_pinned', 'att_own_unpinned'])
    expect(calls).toHaveLength(2)
    expect(calls[0].params).toEqual(['s1', ids])
    expect(calls[0].sql).toContain('deleted_at IS NULL')
    const update = calls[1]
    expect(update.params).toEqual(['s1', ['att_own_pinned', 'att_own_unpinned'], 'rec_new', 'fld_me', 'u1'])
    // The UPDATE repeats every condition, so a row that changed after the SELECT is not bound.
    for (const condition of [
      'sheet_id = $1',
      'id = ANY($2::text[])',
      'record_id IS NULL',
      'deleted_at IS NULL',
      '(field_id IS NULL OR field_id = $4)',
      'created_by = $5',
    ]) {
      expect(update.sql).toContain(condition)
    }
    expect(update.sql).toContain('SET record_id = $3')
    expect(update.sql).toContain('field_id = COALESCE(field_id, $4)')
  })

  it('issues no UPDATE when none of the rows is the writer\'s own draft', async () => {
    const query = createQuery((sql) => {
      if (sql.includes('UPDATE')) throw new Error('should not update')
      // Rows shaped like the existence check's: no record_id or created_by column at all.
      return [{ id: 'att_a', field_id: 'fld_me' }]
    })
    expect(await bindOwnDraftAttachments({ ...base, query, attachmentIds: ['att_a'], actorId: 'u1' })).toEqual([])
  })
})

describe('attachment-service: buildAttachmentSummaries', () => {
  it('returns empty map when no rows or no attachment fields', async () => {
    const query = createQuery(() => {
      throw new Error('should not call')
    })
    const req = createRequestLike()
    await expect(
      buildAttachmentSummaries({
        query,
        req,
        sheetId: 's1',
        rows: [],
        attachmentFields: [{ id: 'fld_att', type: 'attachment' }],
      }),
    ).resolves.toEqual(new Map())
    await expect(
      buildAttachmentSummaries({
        query,
        req,
        sheetId: 's1',
        rows: [{ id: 'rec_1', data: {} }],
        attachmentFields: [],
      }),
    ).resolves.toEqual(new Map())
  })

  it('builds a nested map filtered by field pinning', async () => {
    const query = createQuery((_sql, params) => {
      expect(Array.isArray(params)).toBe(true)
      return [
        {
          id: 'att_a',
          sheet_id: 's1',
          record_id: 'rec_1',
          field_id: 'fld_att',
          filename: 'a.png',
          original_name: 'A.png',
          mime_type: 'image/png',
          size: 1,
          created_at: '2026-04-23T00:00:00Z',
        },
        {
          id: 'att_b',
          sheet_id: 's1',
          record_id: 'rec_1',
          field_id: 'fld_other',
          filename: 'b.pdf',
          original_name: 'B.pdf',
          mime_type: 'application/pdf',
          size: 1,
          created_at: '2026-04-23T00:00:00Z',
        },
      ]
    })

    const req = createRequestLike()
    const result = await buildAttachmentSummaries({
      query,
      req,
      sheetId: 's1',
      rows: [{ id: 'rec_1', data: { fld_att: ['att_a', 'att_b'] } }],
      attachmentFields: [{ id: 'fld_att', type: 'attachment' }],
    })

    const fieldMap = result.get('rec_1')
    expect(fieldMap?.get('fld_att')?.map((a) => a.id)).toEqual(['att_a'])
  })

  it('skips records with no matching attachments', async () => {
    const query = createQuery(() => [])
    const req = createRequestLike()
    const result = await buildAttachmentSummaries({
      query,
      req,
      sheetId: 's1',
      rows: [{ id: 'rec_1', data: { fld_att: ['att_missing'] } }],
      attachmentFields: [{ id: 'fld_att', type: 'attachment' }],
    })
    expect(result.size).toBe(0)
  })
})

describe('attachment-service: storeAttachment', () => {
  it('uploads binary, inserts row, and returns the row + storage metadata', async () => {
    let capturedParams: unknown[] | undefined
    const query = createQuery((sql, params) => {
      expect(sql).toContain('INSERT INTO multitable_attachments')
      expect(params?.[0]).toBe('att_fixed')
      capturedParams = params
      return [
        {
          id: 'att_fixed',
          filename: 'hello.txt',
          original_name: 'hello.txt',
          mime_type: 'text/plain',
          size: 5,
          created_at: '2026-04-23T12:00:00Z',
        },
      ]
    })
    const storage = createStorageMock()
    const result = await storeAttachment({
      query,
      storage,
      sheetId: 's1',
      recordId: 'rec_1',
      fieldId: 'fld_att',
      file: {
        buffer: Buffer.from('hello'),
        originalname: 'hello.txt',
        mimetype: 'text/plain',
        size: 5,
      },
      uploaderId: 'u1',
      idGenerator: () => 'att_fixed',
    })
    expect(storage.upload).toHaveBeenCalledTimes(1)
    expect(result.row.id).toBe('att_fixed')
    expect(result.uploaded.id).toBe('file_123')
    // F3 G8: storage_path (INSERT param index 9) is the physical key the download path reads back by.
    expect(capturedParams?.[9]).toBe('file_123/out.bin')
  })

  it('cleans up storage when the DB insert fails', async () => {
    const dbError = new Error('boom')
    const query = createQuery(() => {
      throw dbError
    })
    const storage = createStorageMock()
    await expect(
      storeAttachment({
        query,
        storage,
        sheetId: 's1',
        recordId: null,
        fieldId: null,
        file: {
          buffer: Buffer.from('x'),
          originalname: 'x.bin',
          mimetype: 'application/octet-stream',
          size: 1,
        },
        uploaderId: 'u1',
        idGenerator: () => 'att_tmp',
      }),
    ).rejects.toThrow('boom')
    expect(storage.delete).toHaveBeenCalledWith('file_123')
  })
})

describe('attachment-service: readAttachmentMetadata & readAttachmentBinary', () => {
  it('returns null when no row matches', async () => {
    const query = createQuery(() => [])
    const result = await readAttachmentMetadata({ query, attachmentId: 'att_missing' })
    expect(result).toBeNull()
  })

  it('maps the selected columns to the expected shape (incl F3 G8 storage_path)', async () => {
    const query = createQuery(() => [
      {
        id: 'att_1',
        sheet_id: 's1',
        record_id: 'rec_1',
        field_id: 'fld_files',
        storage_file_id: 'file_42',
        storage_path: 'file_42/report.pdf',
        filename: 'report.pdf',
        original_name: 'Report.pdf',
        mime_type: 'application/pdf',
        size: 100,
      },
    ])
    const result = await readAttachmentMetadata({ query, attachmentId: 'att_1' })
    expect(result).toEqual({
      id: 'att_1',
      sheetId: 's1',
      recordId: 'rec_1',
      fieldId: 'fld_files',
      storageFileId: 'file_42',
      storagePath: 'file_42/report.pdf',
      filename: 'report.pdf',
      originalName: 'Report.pdf',
      mimeType: 'application/pdf',
      size: 100,
    })
  })

  it('F3 G8 — readAttachmentBinary reads by storage_path (index-free) when present', async () => {
    const storage = createStorageMock({
      download: vi.fn(async () => Buffer.from('via-index')) as any,
      downloadByKey: vi.fn(async () => Buffer.from('via-key')) as any,
    })
    const result = await readAttachmentBinary({ storage, storageFileId: 'file_42', storagePath: 'file_42/report.pdf' })
    expect(storage.downloadByKey).toHaveBeenCalledWith('file_42/report.pdf')
    expect(storage.download).not.toHaveBeenCalled()
    expect(result.toString()).toBe('via-key')
  })

  it('F3 G8 — readAttachmentBinary falls back to the id-based read for a legacy row without storage_path', async () => {
    const storage = createStorageMock({
      download: vi.fn(async () => Buffer.from('via-index')) as any,
      downloadByKey: vi.fn(async () => Buffer.from('via-key')) as any,
    })
    const result = await readAttachmentBinary({ storage, storageFileId: 'file_42', storagePath: null })
    expect(storage.download).toHaveBeenCalledWith('file_42')
    expect(storage.downloadByKey).not.toHaveBeenCalled()
    expect(result.toString()).toBe('via-index')
  })
})

describe('attachment-service: readAttachmentForDelete', () => {
  it('returns null when the attachment is absent or already soft-deleted', async () => {
    const query = createQuery(() => [])
    await expect(
      readAttachmentForDelete({ query, attachmentId: 'att_gone' }),
    ).resolves.toBeNull()
  })

  it('returns the permission-relevant columns', async () => {
    const query = createQuery(() => [
      {
        id: 'att_1',
        sheet_id: 's1',
        record_id: 'rec_1',
        field_id: 'fld_att',
        storage_file_id: 'file_7',
        created_by: 'user_1',
      },
    ])
    await expect(
      readAttachmentForDelete({ query, attachmentId: 'att_1' }),
    ).resolves.toEqual({
      id: 'att_1',
      sheetId: 's1',
      recordId: 'rec_1',
      fieldId: 'fld_att',
      storageFileId: 'file_7',
      storagePath: null,
      createdBy: 'user_1',
    })
  })

  it('F9 GF9-1 (owner CHANGES-REQUESTED P2-1①) — SELECTs and returns storage_path, mirroring readAttachmentMetadata', async () => {
    const query = createQuery((sqlText) => {
      expect(sqlText).toContain('storage_path')
      return [
        {
          id: 'att_1',
          sheet_id: 's1',
          record_id: 'rec_1',
          field_id: 'fld_att',
          storage_file_id: 'file_7',
          storage_path: 'file_7/report.pdf',
          created_by: 'user_1',
        },
      ]
    })
    await expect(
      readAttachmentForDelete({ query, attachmentId: 'att_1' }),
    ).resolves.toEqual({
      id: 'att_1',
      sheetId: 's1',
      recordId: 'rec_1',
      fieldId: 'fld_att',
      storageFileId: 'file_7',
      storagePath: 'file_7/report.pdf',
      createdBy: 'user_1',
    })
  })
})

describe('attachment-service: holdListedAttachments', () => {
  it('runs no statement for a write that stores no attachment ids', async () => {
    const query = createQuery(() => {
      throw new Error('no query expected')
    })
    expect(await holdListedAttachments({ query, sheetId: 'sheet_1', attachmentIdsByField: [] })).toEqual([])
    expect(await holdListedAttachmentsOrError({ query, sheetId: 'sheet_1', attachmentIdsByField: [['fld_a', []]] })).toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it('locks the live rows of the sheet in id order, FOR KEY SHARE, and returns the ids that are gone', async () => {
    const query = createQuery((sql, params) => {
      expect(sql).toContain('FROM multitable_attachments')
      expect(sql).toContain('deleted_at IS NULL')
      expect(sql).toMatch(/ORDER BY id\s+FOR KEY SHARE$/)
      expect(params).toEqual(['sheet_1', ['att_a', 'att_b', 'att_c']])
      return [{ id: 'att_a' }, { id: 'att_c' }]
    })
    const writes: Array<[string, string[]]> = [['fld_x', ['att_c', 'att_a']], ['fld_y', ['att_b', 'att_a']]]

    expect(await holdListedAttachments({ query, sheetId: 'sheet_1', attachmentIdsByField: writes })).toEqual(['att_b'])
    expect(await holdListedAttachmentsOrError({ query, sheetId: 'sheet_1', attachmentIdsByField: writes }))
      .toEqual({ fieldId: 'fld_y', message: 'Attachment(s) not found: att_b' })
    expect(query).toHaveBeenCalledTimes(2)
  })
})

describe('attachment-service: findAttachmentListings', () => {
  const BY_FIELD = 'r.data @> $3::jsonb OR r.data @> $4::jsonb'
  const ANY_FIELD = 'r.data @? $3::jsonpath'

  it('finds the records through the GIN index: by containment in the attachment\'s field, under any key without one', async () => {
    const statements: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      statements.push({ sql, params })
      return sql.includes(BY_FIELD) ? [{ id: 'rec_2' }, { id: 'rec_5' }] : [{ id: 'rec_7' }]
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: [{ id: 'att_1', fieldId: 'fld_files' }, { id: 'att_"2', fieldId: null }],
      exceptRecordId: 'rec_1',
    })

    expect(listings.complete).toBe(true)
    expect(Object.fromEntries(listings.recordIds)).toEqual({ att_1: ['rec_2', 'rec_5'], 'att_"2': ['rec_7'] })
    // Both found: the sheet is not read row by row.
    expect(statements).toHaveLength(2)
    expect(statements[0].sql).toContain(BY_FIELD)
    expect(statements[0].params).toEqual(['sheet_1', 'rec_1', '{"fld_files":["att_1"]}', '{"fld_files":"att_1"}'])
    expect(statements[1].sql).toContain(ANY_FIELD)
    expect(statements[1].params).toEqual(['sheet_1', 'rec_1', '$.*[*] ? (@ == "att_\\"2")'])
    for (const { sql } of statements) expect(sql).not.toMatch(/->|strpos|jsonb_typeof/)
  })

  it('reads the text cells of the attachment fields once for the attachments not found, and parses them like a cell', async () => {
    const statements: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      statements.push({ sql, params })
      if (sql.includes('FROM meta_fields')) return [{ id: 'fld_b' }]
      if (sql.includes('jsonb_typeof')) {
        return [
          { record_id: 'rec_1', field_id: 'fld_a', cell: '["att_1","att_x"]' },
          { record_id: 'rec_2', field_id: 'fld_b', cell: 'att_2,att_9' },
          // att_1 is pinned to fld_a: this cell of another field does not list it.
          { record_id: 'rec_3', field_id: 'fld_b', cell: 'att_1' },
        ]
      }
      return []
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: [{ id: 'att_1', fieldId: 'fld_a' }, { id: 'att_2', fieldId: null }, { id: 'att_3', fieldId: 'fld_a' }],
    })

    expect(listings.complete).toBe(true)
    expect(Object.fromEntries(listings.recordIds)).toEqual({ att_1: ['rec_1'], att_2: ['rec_2'] })
    const textReads = statements.filter(({ sql }) => sql.includes('FROM meta_records r') && sql.includes('jsonb_typeof'))
    expect(textReads).toHaveLength(1)
    expect(textReads[0].params).toEqual(['sheet_1', ['fld_a', 'fld_b'], null])
    // No row limit asked for: no row count either.
    expect(statements.some(({ sql }) => sql.includes('OFFSET'))).toBe(false)
  })

  it('asks the recycle bin about the attachments no live record lists: every deleted row of the sheet, arrays and text', async () => {
    const statements: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      statements.push({ sql, params })
      if (sql.includes('FROM meta_records_trash t')) {
        return [
          { field_id: 'fld_a', cell: ['att_1', 'att_x'] },
          { field_id: 'fld_a', cell: 'att_9,att_2' },
          // Pinned to fld_a: a deleted row's cell of another field does not list it.
          { field_id: 'fld_b', cell: ['att_3'] },
        ]
      }
      if (sql.includes('r.data @> $3::jsonb') && String(params?.[2]).includes('att_4')) return [{ id: 'rec_4' }]
      return []
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: ['att_1', 'att_2', 'att_3', 'att_4'].map((id) => ({ id, fieldId: 'fld_a' })),
    })

    expect(listings.complete).toBe(true)
    expect(Object.fromEntries(listings.recordIds)).toEqual({ att_4: ['rec_4'] })
    expect(Array.from(listings.inRecycleBin).sort()).toEqual(['att_1', 'att_2'])
    const binReads = statements.filter(({ sql }) => sql.includes('FROM meta_records_trash t'))
    expect(binReads).toHaveLength(1)
    // No condition on the record: several deletions of one record are all read.
    expect(binReads[0].sql).not.toContain('record_id')
    expect(binReads[0].params).toEqual(['sheet_1', ['fld_a'], ['att_1', 'att_2', 'att_3']])
  })

  it('looks for an attachment with no field under every key of the deleted rows, also when the sheet has no attachment field left', async () => {
    const statements: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      statements.push({ sql, params })
      // The sheet's attachment column was deleted: no attachment field is left.
      if (sql.includes('FROM meta_fields')) return []
      if (sql.includes('jsonb_each(t.data)')) return [{ cell: ['att_1', 'att_x'] }, { cell: 'att_2' }, { cell: { att_3: true } }]
      return []
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: ['att_1', 'att_2', 'att_3'].map((id) => ({ id, fieldId: null })),
    })

    expect(listings.complete).toBe(true)
    expect(listings.recordIds.size).toBe(0)
    // An array with the id in it, or the bare id: what the search among the live records takes under any key.
    expect(Array.from(listings.inRecycleBin).sort()).toEqual(['att_1', 'att_2'])
    const anyKey = statements.filter(({ sql }) => sql.includes('jsonb_each(t.data)'))
    expect(anyKey).toHaveLength(1)
    expect(anyKey[0].sql).toContain('cell.value ?| $2::text[]')
    expect(anyKey[0].params).toEqual(['sheet_1', ['att_1', 'att_2', 'att_3']])
    // With no attachment field there is no cell to read as text, live or deleted.
    expect(statements.some(({ sql }) => sql.includes('jsonb_typeof'))).toBe(false)
  })

  it('does not read the deleted rows under every key for attachments that have their field', async () => {
    const statements: string[] = []
    const query = createQuery((sql) => {
      statements.push(sql)
      return []
    })

    await findAttachmentListings({ query, sheetId: 'sheet_1', attachments: [{ id: 'att_1', fieldId: 'fld_a' }] })

    expect(statements.some((sql) => sql.includes('FROM meta_records_trash t'))).toBe(true)
    expect(statements.some((sql) => sql.includes('jsonb_each(t.data)'))).toBe(false)
  })

  it('with a row limit, a larger sheet is not read for text lists and the answer says so', async () => {
    const statements: string[] = []
    const query = createQuery((sql, params) => {
      statements.push(sql)
      if (sql.includes('OFFSET $2 LIMIT 1')) {
        expect(params).toEqual(['sheet_1', 5000])
        return [{ '?column?': 1 }]
      }
      return []
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: [{ id: 'att_1', fieldId: 'fld_a' }],
      rowLimit: 5000,
    })

    expect(listings).toEqual({ recordIds: new Map(), inRecycleBin: new Set(), complete: false })
    expect(statements.some((sql) => sql.includes('jsonb_typeof'))).toBe(false)
  })

  it('with a row limit, a recycle bin with more rows of the sheet is not read either', async () => {
    const statements: string[] = []
    const query = createQuery((sql, params) => {
      statements.push(sql)
      if (sql.includes('FROM meta_records_trash WHERE sheet_id = $1 OFFSET $2 LIMIT 1')) {
        expect(params).toEqual(['sheet_1', 5000])
        return [{ '?column?': 1 }]
      }
      return []
    })

    const listings = await findAttachmentListings({
      query,
      sheetId: 'sheet_1',
      attachments: [{ id: 'att_1', fieldId: 'fld_a' }],
      rowLimit: 5000,
    })

    expect(listings).toEqual({ recordIds: new Map(), inRecycleBin: new Set(), complete: false })
    expect(statements.some((sql) => sql.includes('FROM meta_records_trash t'))).toBe(false)
  })
})

describe('attachment-service: removeAttachmentIfUnlisted', () => {
  /**
   * A file of rec_owner that no record lists as an array; `largeSheet` answers the row count of the sheet, and
   * `inRecycleBin` whether a deleted row lists the file.
   */
  function removalQuery(largeSheet: boolean, inRecycleBin = false) {
    const writes: Array<{ sql: string; params?: unknown[] }> = []
    const query = createQuery((sql, params) => {
      if (sql.includes('FROM multitable_attachments') && sql.includes('FOR UPDATE')) {
        return [{ id: 'att_1', sheet_id: 'sheet_1', record_id: 'rec_owner', field_id: 'fld_a', storage_file_id: 'file_1', storage_path: 'p', created_by: 'u' }]
      }
      if (sql.includes('OFFSET $2 LIMIT 1')) {
        expect(params).toEqual(['sheet_1', ATTACHMENT_LISTING_ROW_LIMIT])
        return largeSheet && sql.includes('FROM meta_records WHERE') ? [{ '?column?': 1 }] : []
      }
      if (sql.includes('FROM meta_records_trash t')) return inRecycleBin ? [{ field_id: 'fld_a', cell: ['att_1'] }] : []
      if (sql.startsWith('UPDATE multitable_attachments')) writes.push({ sql, params })
      return []
    })
    return { query, writes }
  }

  it('deletes the file no record lists, in a sheet small enough to read for text lists', async () => {
    const { query, writes } = removalQuery(false)
    const removed = await removeAttachmentIfUnlisted({
      query, attachmentId: 'att_1', recordId: 'rec_owner', stripped: true, deletableOwnerIds: ['rec_owner'],
    })
    expect(removed).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toContain('SET deleted_at = now()')
  })

  it('in a larger sheet does not delete: the file becomes a draft, which the draft sweep settles', async () => {
    const { query, writes } = removalQuery(true)
    const removed = await removeAttachmentIfUnlisted({
      query, attachmentId: 'att_1', recordId: 'rec_owner', stripped: true, deletableOwnerIds: ['rec_owner'],
    })
    expect(removed).toBe(false)
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toContain('SET record_id = NULL, updated_at = now()')
    expect(writes[0].params).toEqual(['att_1'])
  })

  it('gives a file other records list to one of them only when the caller may delete it from its present owner', async () => {
    const run = async (deletableOwnerIds: Array<string | null>) => {
      const writes: Array<{ sql: string; params?: unknown[] }> = []
      const query = createQuery((sql, params) => {
        if (sql.includes('FROM multitable_attachments') && sql.includes('FOR UPDATE')) {
          return [{ id: 'att_1', sheet_id: 'sheet_1', record_id: 'rec_owner', field_id: 'fld_a', storage_file_id: 'file_1', storage_path: 'p', created_by: 'u' }]
        }
        if (sql.startsWith('SELECT r.id FROM meta_records r')) return [{ id: 'rec_other' }]
        if (sql.startsWith('UPDATE multitable_attachments')) writes.push({ sql, params })
        return []
      })
      const removed = await removeAttachmentIfUnlisted({
        query, attachmentId: 'att_1', recordId: 'rec_named', stripped: true, deletableOwnerIds,
      })
      expect(removed).toBe(false)
      return writes
    }

    const withAuthority = await run(['rec_named', 'rec_owner'])
    expect(withAuthority).toHaveLength(1)
    expect(withAuthority[0].sql).toContain('SET record_id = COALESCE(')
    expect(withAuthority[0].params).toEqual(['att_1', ['rec_other']])

    // Editing the record named in the request is no authority over the file's owner: nothing is written.
    expect(await run(['rec_named'])).toEqual([])
  })

  it('does not delete a file a deleted row in the recycle bin lists: it becomes a draft the sweep keeps', async () => {
    const { query, writes } = removalQuery(false, true)
    const removed = await removeAttachmentIfUnlisted({
      query, attachmentId: 'att_1', recordId: 'rec_owner', stripped: true, deletableOwnerIds: ['rec_owner'],
    })
    expect(removed).toBe(false)
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toContain('SET record_id = NULL, updated_at = now()')
  })
})

describe('attachment-service: soft delete and binary delete', () => {
  it('softDeleteAttachmentRow issues the canonical UPDATE', async () => {
    const query = createQuery((sql, params) => {
      expect(sql).toContain('UPDATE multitable_attachments SET deleted_at')
      expect(params).toEqual(['att_1'])
      return []
    })
    await softDeleteAttachmentRow({ query, attachmentId: 'att_1' })
  })

  it('deleteAttachmentBinary swallows storage adapter errors', async () => {
    const storage = createStorageMock({
      deleteFn: vi.fn(async () => {
        throw new Error('ENOENT')
      }) as any,
    })
    await expect(
      deleteAttachmentBinary({ storage, storageFileId: 'file_bad' }),
    ).resolves.toBeUndefined()
    expect(storage.delete).toHaveBeenCalledWith('file_bad')
  })

  it('F9 GF9-1 (owner CHANGES-REQUESTED P2-1①) — with a storagePath, deletes index-free via deleteByKey and never calls the id-keyed delete', async () => {
    const storage = createStorageMock()
    await deleteAttachmentBinary({ storage, storageFileId: 'file_7', storagePath: 'file_7/report.pdf' })
    expect(storage.deleteByKey).toHaveBeenCalledWith('file_7/report.pdf')
    expect(storage.delete).not.toHaveBeenCalled()
  })

  it('F9 GF9-1 — without a storagePath (legacy/defensive), falls back to the id-keyed delete', async () => {
    const storage = createStorageMock()
    await deleteAttachmentBinary({ storage, storageFileId: 'file_7', storagePath: null })
    expect(storage.delete).toHaveBeenCalledWith('file_7')
    expect(storage.deleteByKey).not.toHaveBeenCalled()
  })

  it('F9 GF9-1 — deleteByKey throwing (a genuine, non-ENOENT physical failure) is swallowed, same best-effort contract as the delete() fallback', async () => {
    const storage = createStorageMock({
      deleteByKeyFn: vi.fn(async () => {
        throw new Error('EACCES: permission denied')
      }) as any,
    })
    await expect(
      deleteAttachmentBinary({ storage, storageFileId: 'file_7', storagePath: 'file_7/report.pdf' }),
    ).resolves.toBeUndefined()
  })

  it('F9 GF9-2 (owner CHANGES-REQUESTED P2-1②, Option A) — a resolved deleteByKey, with query + attachmentId supplied, stamps blob_purged_at', async () => {
    const storage = createStorageMock()
    const query = createQuery((sqlText, params) => {
      expect(sqlText).toContain('UPDATE multitable_attachments SET blob_purged_at')
      expect(params).toEqual(['att_1'])
      return []
    })
    await deleteAttachmentBinary({
      storage,
      storageFileId: 'file_7',
      storagePath: 'file_7/report.pdf',
      query,
      attachmentId: 'att_1',
    })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('F9 GF9-2 — a genuine (non-ENOENT) physical delete failure never stamps blob_purged_at (leaves it NULL for the compensating sweep)', async () => {
    const storage = createStorageMock({
      deleteByKeyFn: vi.fn(async () => {
        throw new Error('EACCES: permission denied')
      }) as any,
    })
    const query = vi.fn(async () => ({ rows: [] })) as unknown as AttachmentQueryFn
    await deleteAttachmentBinary({
      storage,
      storageFileId: 'file_7',
      storagePath: 'file_7/report.pdf',
      query,
      attachmentId: 'att_1',
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('F9 GF9-2 — omitting query/attachmentId (legacy callers) skips the stamp attempt entirely; the physical delete still runs', async () => {
    const storage = createStorageMock()
    await deleteAttachmentBinary({ storage, storageFileId: 'file_7', storagePath: 'file_7/report.pdf' })
    expect(storage.deleteByKey).toHaveBeenCalledWith('file_7/report.pdf')
  })

  it('F9 GF9-2 — the blob_purged_at stamp UPDATE itself failing is swallowed (best-effort; the sweep will simply retry)', async () => {
    const storage = createStorageMock()
    const query = vi.fn(async () => {
      throw new Error('connection reset')
    }) as unknown as AttachmentQueryFn
    await expect(
      deleteAttachmentBinary({
        storage,
        storageFileId: 'file_7',
        storagePath: 'file_7/report.pdf',
        query,
        attachmentId: 'att_1',
      }),
    ).resolves.toBeUndefined()
  })
})
