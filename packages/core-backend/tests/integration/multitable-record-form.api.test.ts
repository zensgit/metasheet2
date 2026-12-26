import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { configRevisionNoop } from './config-revision-mock'
import { answerReadDenyFlag, READ_DENY_FLAG_SQL } from './sheet-liveness-mock'

type QueryResult = {
  rows: any[]
  rowCount?: number
}

type QueryHandler = (sql: string, params?: unknown[]) => QueryResult | Promise<QueryResult>

function createMockPool(queryHandler: QueryHandler) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM spreadsheet_permissions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM field_permissions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM view_permissions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM meta_view_permissions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM record_permissions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM formula_dependencies')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql === READ_DENY_FLAG_SQL) return answerReadDenyFlag(queryHandler, params)
    // SHEET LIVENESS (soft delete). `resolveSheetCapabilities` reads `meta_sheets.deleted_at` before
    // any sheet-addressed work; this fixture predates that query. Translate it into the existence read
    // each handler already answers, so every test keeps its OWN notion of which sheets exist rather
    // than being handed an enumerated list that could drift from its handler.
    if (sql.includes('SELECT deleted_at FROM meta_sheets WHERE id = $1')) {
      for (const probe of [
        'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
        'SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
      ]) {
        try {
          const existing = await queryHandler(probe, params)
          const found = (existing?.rows ?? []).length > 0
          return { rows: found ? [{ deleted_at: null }] : [], rowCount: found ? 1 : 0 }
        } catch {
          // this handler does not know this form — try the next
        }
      }
      // Neither form known: treat as live, which is exactly the pre-change behaviour.
      return { rows: [{ deleted_at: null }], rowCount: 1 }
    }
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
  user?: { id?: string; roles?: string[]; perms?: string[] } | null
}) {
  vi.resetModules()
  vi.doMock('../../src/rbac/service', () => ({
    isAdmin: vi.fn().mockResolvedValue(false),
    userHasPermission: vi.fn().mockResolvedValue(false),
    listUserPermissions: vi.fn().mockResolvedValue(args.fallbackPermissions ?? []),
    invalidateUserPerms: vi.fn(),
    getPermCacheStatus: vi.fn(),
  }))

  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const { univerMetaRouter } = await import('../../src/routes/univer-meta')
  const mockPool = createMockPool(args.queryHandler ?? (() => ({ rows: [], rowCount: 0 })))
  vi.spyOn(poolManager, 'get').mockReturnValue(mockPool as any)

  const app = express()
  app.use(express.json())
  if (args.user !== null) {
    app.use((req, _res, next) => {
      req.user = {
        id: args.user?.id ?? 'user_multitable_2',
        roles: args.user?.roles ?? args.tokenRoles ?? [],
        perms: args.user?.perms ?? args.tokenPerms ?? [],
      }
      next()
    })
  }
  app.use('/api/multitable', univerMetaRouter())

  return { app, mockPool }
}

describe('Multitable record and form context API', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  test('returns validation error when record create omits sheet and view context', async () => {
    const { app } = await createApp({})

    const response = await request(app)
      .post('/api/multitable/records')
      .send({ data: {} })
      .expect(400)

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'sheetId or viewId is required',
      },
    })
  })

  test('returns record drawer context with link summaries', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2') {
          expect(params).toEqual(['rec_1', 'sheet_orders'])
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_orders' }] }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, modified_by, created_at, updated_at, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_1'])
          return {
            rows: [{
              id: 'rec_1',
              sheet_id: 'sheet_orders',
              version: 3,
              data: { fld_name: 'Order A', fld_vendor_link: ['vendor_1'], fld_files: ['att_1'] },
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          if (params?.[0] === 'sheet_orders') {
            return { rows: [{ id: 'sheet_orders', base_id: 'base_ops', name: 'Orders', description: 'Ops orders' }] }
          }
          if (params?.[0] === 'sheet_vendors') {
            return { rows: [{ id: 'sheet_vendors', base_id: 'base_ops', name: 'Vendors', description: null }] }
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          if (params?.[0] === 'sheet_orders') {
            return {
              rows: [
                { id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 3 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [
                { id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 },
              ],
            }
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_1']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_1', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1']])
          return { rows: [{ id: 'vendor_1', data: { fld_vendor_name: 'Acme Supply' } }] }
        }
        if (sql.includes('FROM multitable_attachments')) {
          expect(params).toEqual(['sheet_orders', ['att_1']])
          return {
            rows: [{
              id: 'att_1',
              sheet_id: 'sheet_orders',
              record_id: 'rec_1',
              field_id: 'fld_files',
              filename: 'order.pdf',
              original_name: 'order.pdf',
              mime_type: 'application/pdf',
              size: 1024,
              created_at: '2026-03-19T10:00:00.000Z',
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/records/rec_1')
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.sheet).toMatchObject({ id: 'sheet_orders', baseId: 'base_ops' })
    expect(response.body.data.record).toMatchObject({
      id: 'rec_1',
      version: 3,
      data: {
        fld_name: 'Order A',
        fld_vendor_link: ['vendor_1'],
        fld_files: ['att_1'],
      },
    })
    expect(response.body.data.commentsScope).toMatchObject({
      targetType: 'meta_record',
      targetId: 'rec_1',
      baseId: 'base_ops',
      sheetId: 'sheet_orders',
      viewId: null,
      recordId: 'rec_1',
      containerType: 'meta_sheet',
      containerId: 'sheet_orders',
    })
    expect(response.body.data.linkSummaries).toEqual({
      fld_vendor_link: [{ id: 'vendor_1', display: 'Acme Supply' }],
    })
    expect(response.body.data.attachmentSummaries).toEqual({
      fld_files: [expect.objectContaining({
        id: 'att_1',
        filename: 'order.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        url: expect.stringContaining('/api/multitable/attachments/att_1'),
        thumbnailUrl: null,
        uploadedAt: '2026-03-19T10:00:00.000Z',
      })],
    })
  })

  test('returns form context with hidden fields filtered and readOnly when user cannot write', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{
              id: 'view_form_ops',
              sheet_id: 'sheet_ops',
              name: 'Intake Form',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: ['fld_internal'],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: 'Ops intake' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              { id: 'fld_title', name: 'Title', type: 'string', property: { required: true }, order: 1 },
              { id: 'fld_internal', name: 'Internal Only', type: 'string', property: {}, order: 2 },
              { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 3 },
            ],
          }
        }
        if (
          sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2')
          || sql.includes('SELECT id, version, data, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')
        ) {
          expect(params).toEqual(['rec_existing', 'sheet_ops'])
          return {
            rows: [{ id: 'rec_existing', version: 5, data: { fld_title: 'Existing record', fld_internal: 'secret', fld_files: ['att_form_1'] } }],
          }
        }
        if (sql.includes('FROM multitable_attachments')) {
          expect(params).toEqual(['sheet_ops', ['att_form_1']])
          return {
            rows: [{
              id: 'att_form_1',
              sheet_id: 'sheet_ops',
              record_id: 'rec_existing',
              field_id: 'fld_files',
              filename: 'intake.docx',
              original_name: 'intake.docx',
              mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              size: 2048,
              created_at: '2026-03-19T11:00:00.000Z',
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', '')
    const response = await request(app)
      .get('/api/multitable/form-context')
      .query({ viewId: 'view_form_ops', recordId: 'rec_existing' })
      .expect(200)
    vi.unstubAllEnvs()

    expect(response.body.ok).toBe(true)
    // 客户反馈 2026-09-24 #4c: the form never loads /context, so form-context carries the business timezone.
    expect(response.body.data.businessTimezone).toBe('Asia/Shanghai')
    expect(response.body.data.mode).toBe('form')
    expect(response.body.data.readOnly).toBe(true)
    expect(response.body.data.sheet).toMatchObject({ id: 'sheet_ops', baseId: 'base_ops' })
    expect(response.body.data.view).toMatchObject({ id: 'view_form_ops', type: 'form' })
    expect(response.body.data.fields).toEqual([
      expect.objectContaining({ id: 'fld_title', name: 'Title' }),
      expect.objectContaining({ id: 'fld_files', name: 'Files' }),
    ])
    expect(response.body.data.capabilityOrigin).toEqual({
      source: 'global-rbac',
      hasSheetAssignments: false,
    })
    expect(response.body.data.record).toMatchObject({ id: 'rec_existing', version: 5 })
    expect(response.body.data.commentsScope).toMatchObject({
      targetType: 'meta_record',
      targetId: 'rec_existing',
      baseId: 'base_ops',
      sheetId: 'sheet_ops',
      viewId: 'view_form_ops',
      recordId: 'rec_existing',
      containerType: 'meta_sheet',
      containerId: 'sheet_ops',
    })
    expect(response.body.data.attachmentSummaries).toEqual({
      fld_files: [expect.objectContaining({
        id: 'att_form_1',
        filename: 'intake.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 2048,
        url: expect.stringContaining('/api/multitable/attachments/att_form_1'),
        thumbnailUrl: null,
        uploadedAt: '2026-03-19T11:00:00.000Z',
      })],
    })
  })

  test('allows anonymous public form context and submission with a valid public token', async () => {
    const { app } = await createApp({
      user: null,
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_public_form'])
          return {
            rows: [{
              id: 'view_public_form',
              sheet_id: 'sheet_public',
              name: 'Public Intake',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {
                publicForm: {
                  enabled: true,
                  publicToken: 'pub_token_123',
                  expiresAt: '2099-12-31T23:59:59.000Z',
                },
              },
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_public'])
          return { rows: [{ id: 'sheet_public', base_id: 'base_public', name: 'Public', description: 'Public intake' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_public'])
          return {
            rows: [
              { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
            ],
          }
        }
        if (sql === 'SELECT pg_advisory_xact_lock(hashtext($1))') {
          expect(params).toEqual(['meta:auto-number:sheet:sheet_public'])
          return { rows: [{}] }
        }
        if (sql.includes('INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by)')) {
          // created_by and modified_by share $4. Anonymous public submit has no actor.
          expect(params).toHaveLength(4)
          expect(params?.[1]).toBe('sheet_public')
          expect(params?.[2]).toBe(JSON.stringify({ fld_title: 'Anonymous submission' }))
          expect(params?.[3]).toBeNull()
          return { rows: [{ id: 'rec_public_1', version: 1 }] }
        }
        // D-1c slice ① (ratified 2026-07-13): form-submit CREATE now emits a same-txn revision (the fix —
        // this route previously mutated meta_records with no revision at all).
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [] }
        }
        if (sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_public_1', 'sheet_public'])
          return {
            rows: [{
              id: 'rec_public_1',
              version: 1,
              data: { fld_title: 'Anonymous submission' },
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Tokyo')
    const formResponse = await request(app)
      .get('/api/multitable/form-context')
      .query({ viewId: 'view_public_form', publicToken: 'pub_token_123' })
      .expect(200)
    vi.unstubAllEnvs()

    expect(formResponse.body.ok).toBe(true)
    // 客户反馈 2026-09-24 #4c: the ANONYMOUS public form learns the instance business timezone here too —
    // the env value verbatim (a zone id, nothing actor- or tenant-derived).
    expect(formResponse.body.data.businessTimezone).toBe('Asia/Tokyo')
    expect(formResponse.body.data.readOnly).toBe(false)
    expect(formResponse.body.data.submitPath).toBe('/api/multitable/views/view_public_form/submit?publicToken=pub_token_123')
    expect(formResponse.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: false,
    })

    const submitResponse = await request(app)
      .post(formResponse.body.data.submitPath)
      .send({
        data: {
          fld_title: 'Anonymous submission',
        },
      })
      .expect(200)

    expect(submitResponse.body.ok).toBe(true)
    expect(submitResponse.body.data.mode).toBe('create')
    expect(submitResponse.body.data.record).toEqual({
      id: 'rec_public_1',
      version: 1,
      data: {
        fld_title: 'Anonymous submission',
      },
    })
  })

  test('rejects anonymous public form access when the public link is expired', async () => {
    const { app } = await createApp({
      user: null,
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_public_form'])
          return {
            rows: [{
              id: 'view_public_form',
              sheet_id: 'sheet_public',
              name: 'Public Intake',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {
                publicForm: {
                  enabled: true,
                  publicToken: 'pub_token_123',
                  expiresAt: '2020-01-01T00:00:00.000Z',
                },
              },
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/form-context')
      .query({ viewId: 'view_public_form', publicToken: 'pub_token_123' })
      .expect(401)

    expect(response.body.error).toBe('Authentication required')
  })

  test('rejects loading an existing record through a public form link', async () => {
    const { app } = await createApp({
      user: null,
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_public_form'])
          return {
            rows: [{
              id: 'view_public_form',
              sheet_id: 'sheet_public',
              name: 'Public Intake',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {
                publicForm: {
                  enabled: true,
                  publicToken: 'pub_token_123',
                  expiresAt: '2099-12-31T23:59:59.000Z',
                },
              },
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_public'])
          return { rows: [{ id: 'sheet_public', base_id: 'base_public', name: 'Public', description: 'Public intake' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_public'])
          return { rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/form-context')
      .query({ viewId: 'view_public_form', publicToken: 'pub_token_123', recordId: 'rec_existing' })
      .expect(400)

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Public forms do not support loading an existing record',
      },
    })
  })

  test('rejects updating an existing record through a public form link', async () => {
    const { app } = await createApp({
      user: null,
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_public_form'])
          return {
            rows: [{
              id: 'view_public_form',
              sheet_id: 'sheet_public',
              name: 'Public Intake',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {
                publicForm: {
                  enabled: true,
                  publicToken: 'pub_token_123',
                  expiresAt: '2099-12-31T23:59:59.000Z',
                },
              },
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_public'])
          return { rows: [{ id: 'sheet_public', base_id: 'base_public', name: 'Public', description: 'Public intake' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/views/view_public_form/submit?publicToken=pub_token_123')
      .send({
        recordId: 'rec_existing',
        data: {
          fld_title: 'Should fail',
        },
      })
      .expect(400)

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Public forms do not support updating an existing record',
      },
    })
  })

  test('marks computed and explicitly readonly fields as readOnly across form and record contexts', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2') {
          expect(params).toEqual(['rec_perm_1', 'sheet_ops'])
          return { rows: [{ id: 'rec_perm_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops_permissions'])
          return {
            rows: [{
              id: 'view_ops_permissions',
              sheet_id: 'sheet_ops',
              name: 'Ops Grid',
              type: 'grid',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: ['fld_hidden_lookup'],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, modified_by, created_at, updated_at, locked, locked_by, locked_at FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_perm_1', 'sheet_ops'])
          return {
            rows: [{
              id: 'rec_perm_1',
              sheet_id: 'sheet_ops',
              version: 7,
              data: {
                fld_title: 'Editable title',
                fld_formula_total: '42',
                fld_hidden_lookup: 'Derived',
                fld_locked: 'Locked value',
                fld_secret: 'Restricted value',
              },
            }],
          }
        }
        if (
          sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2')
          || sql.includes('SELECT id, version, data, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')
        ) {
          expect(params).toEqual(['rec_perm_1', 'sheet_ops'])
          return {
            rows: [{
              id: 'rec_perm_1',
              version: 7,
              data: {
                fld_title: 'Editable title',
                fld_formula_total: '42',
                fld_hidden_lookup: 'Derived',
                fld_locked: 'Locked value',
                fld_secret: 'Restricted value',
              },
            }],
          }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, modified_by, created_at, updated_at, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_perm_1'])
          return {
            rows: [{
              id: 'rec_perm_1',
              sheet_id: 'sheet_ops',
              version: 7,
              data: {
                fld_title: 'Editable title',
                fld_formula_total: '42',
                fld_hidden_lookup: 'Derived',
                fld_locked: 'Locked value',
                fld_secret: 'Restricted value',
              },
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: 'Ops intake' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
              { id: 'fld_formula_total', name: 'Total', type: 'formula', property: { expression: '{fld_amount} * 2' }, order: 2 },
              { id: 'fld_hidden_lookup', name: 'Lookup', type: 'lookup', property: { linkFieldId: 'fld_vendor', targetFieldId: 'fld_name' }, order: 3 },
              { id: 'fld_locked', name: 'Locked', type: 'string', property: { readOnly: true }, order: 4 },
              { id: 'fld_secret', name: 'Secret', type: 'string', property: { hidden: true }, order: 5 },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const formResponse = await request(app)
      .get('/api/multitable/form-context')
      .query({ viewId: 'view_ops_permissions', recordId: 'rec_perm_1' })
      .expect(200)

    expect(formResponse.body.data.readOnly).toBe(false)
    expect(formResponse.body.data.fields.map((field: { id: string }) => field.id)).toEqual([
      'fld_title',
      'fld_formula_total',
      'fld_locked',
    ])
    expect(formResponse.body.data.fieldPermissions).toEqual({
      fld_title: { visible: true, readOnly: false },
      fld_formula_total: { visible: true, readOnly: true },
      fld_hidden_lookup: { visible: false, readOnly: true },
      fld_locked: { visible: true, readOnly: true },
      fld_secret: { visible: false, readOnly: false },
    })
    expect(formResponse.body.data.record.data).toEqual({
      fld_title: 'Editable title',
      fld_formula_total: '42',
      fld_locked: 'Locked value',
    })

    const recordResponse = await request(app)
      .get('/api/multitable/records/rec_perm_1')
      .query({ viewId: 'view_ops_permissions' })
      .expect(200)

    expect(recordResponse.body.data.fields.map((field: { id: string }) => field.id)).toEqual([
      'fld_title',
      'fld_formula_total',
      'fld_hidden_lookup',
      'fld_locked',
    ])
    expect(recordResponse.body.data.fieldPermissions).toEqual({
      fld_title: { visible: true, readOnly: false },
      fld_formula_total: { visible: true, readOnly: true },
      fld_hidden_lookup: { visible: false, readOnly: true },
      fld_locked: { visible: true, readOnly: true },
      fld_secret: { visible: false, readOnly: false },
    })
    expect(recordResponse.body.data.record.data).toMatchObject({
      fld_title: 'Editable title',
      fld_formula_total: '42',
      fld_locked: 'Locked value',
    })
    expect(recordResponse.body.data.record.data).toHaveProperty('fld_hidden_lookup')
    expect(recordResponse.body.data.record.data).not.toHaveProperty('fld_secret')
    expect(recordResponse.body.data.rowActions).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: true,
    })
    expect(recordResponse.body.data.capabilityOrigin).toEqual({
      source: 'global-rbac',
      hasSheetAssignments: false,
    })
  })

  test('returns grid view data with optional link summaries', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
          const id = params?.[0]
          expect(params).toHaveLength(1)
          expect(['sheet_orders', 'sheet_vendors']).toContain(id)
          return { rows: [{ id, base_id: 'base_ops', name: id === 'sheet_orders' ? 'Orders' : 'Vendors', description: null }] }
        }
        if (sql === "SELECT description, (to_jsonb(s) ->> 'system_kind') AS system_kind FROM meta_sheets s WHERE id = $1") {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ description: null, system_kind: null }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_orders'])
          return {
            rows: [{
              id: 'view_orders',
              sheet_id: 'sheet_orders',
              name: 'Orders Grid',
              type: 'grid',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, name FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ id: 'sheet_orders', name: 'Orders' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC')) {
          if (params?.[0] === 'sheet_orders') {
            return {
              rows: [
                { id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 3 },
                { id: 'fld_secret', name: 'Secret', type: 'string', property: { hidden: true }, order: 4 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }],
            }
          }
        }
        if (sql.includes('SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')) {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [
              {
                id: 'rec_1',
                version: 2,
                data: { fld_name: 'Order A', fld_vendor_link: ['vendor_1'], fld_files: ['att_view_1'], fld_secret: 'Internal note' },
              },
            ],
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_1']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_1', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1']])
          return { rows: [{ id: 'vendor_1', data: { fld_vendor_name: 'Acme Supply' } }] }
        }
        if (sql.includes('FROM multitable_attachments')) {
          expect(params).toEqual(['sheet_orders', ['att_view_1']])
          return {
            rows: [{
              id: 'att_view_1',
              sheet_id: 'sheet_orders',
              record_id: 'rec_1',
              field_id: 'fld_files',
              filename: 'invoice.png',
              original_name: 'invoice.png',
              mime_type: 'image/png',
              size: 512,
              created_at: '2026-03-19T12:00:00.000Z',
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/view')
      .query({ viewId: 'view_orders', includeLinkSummaries: 'true' })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.id).toBe('sheet_orders')
    expect(response.body.data.fields.map((field: { id: string }) => field.id)).toEqual([
      'fld_name',
      'fld_vendor_link',
      'fld_files',
    ])
    expect(response.body.data.rows).toEqual([
      {
        id: 'rec_1',
        version: 2,
        data: {
          fld_name: 'Order A',
          fld_vendor_link: ['vendor_1'],
          fld_files: ['att_view_1'],
        },
        // Record-locking metadata now rides top-level on every row (unlocked → false/null).
        locked: false,
        lockedBy: null,
        lockedAt: null,
      },
    ])
    expect(response.body.data.linkSummaries).toEqual({
      rec_1: {
        fld_vendor_link: [{ id: 'vendor_1', display: 'Acme Supply' }],
      },
    })
    expect(response.body.data.attachmentSummaries).toEqual({
      rec_1: {
        fld_files: [expect.objectContaining({
          id: 'att_view_1',
          filename: 'invoice.png',
          mimeType: 'image/png',
          size: 512,
          url: expect.stringContaining('/api/multitable/attachments/att_view_1'),
          thumbnailUrl: expect.stringContaining('/api/multitable/attachments/att_view_1?thumbnail=true'),
          uploadedAt: '2026-03-19T12:00:00.000Z',
        })],
      },
    })
  })

  test('applies server-side search before pagination for multitable view data', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql === "SELECT description, (to_jsonb(s) ->> 'system_kind') AS system_kind FROM meta_sheets s WHERE id = $1") {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ description: null, system_kind: null }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_orders_search'])
          return {
            rows: [{
              id: 'view_orders_search',
              sheet_id: 'sheet_orders',
              name: 'Orders Search',
              type: 'grid',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, name FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ id: 'sheet_orders', name: 'Orders' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC')) {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [
              { id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 },
              { id: 'fld_amount', name: 'Amount', type: 'number', property: {}, order: 2 },
            ],
          }
        }
        if (sql.includes('SELECT id, version, data, locked, locked_by, locked_at, COUNT(*) OVER()::int AS total') && sql.includes('WHERE sheet_id = $1 AND (')) {
          expect(params).toEqual(['sheet_orders', '%120%', 'fld_name', 'fld_amount', 1, 0])
          return {
            rows: [
              {
                id: 'rec_2',
                version: 2,
                data: { fld_name: 'Beta rollout', fld_amount: 1200 },
                total: 2,
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/view')
      .query({ viewId: 'view_orders_search', search: '120', limit: '1', offset: '0' })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.rows).toEqual([
      {
        id: 'rec_2',
        version: 2,
        data: {
          fld_name: 'Beta rollout',
          fld_amount: 1200,
        },
        locked: false,
        lockedBy: null,
        lockedAt: null,
      },
    ])
    expect(response.body.data.page).toEqual({
      offset: 0,
      limit: 1,
      total: 2,
      hasMore: true,
    })
  })

  test('returns field-aware link options with selected records and search results', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, property FROM meta_fields WHERE id = $1')) {
          expect(params).toEqual(['fld_vendor_link'])
          return {
            rows: [{
              id: 'fld_vendor_link',
              sheet_id: 'sheet_orders',
              name: 'Vendor',
              type: 'link',
              property: { foreignSheetId: 'sheet_vendors' },
            }],
          }
        }
        if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
          const id = params?.[0]
          expect(params).toHaveLength(1)
          expect(['sheet_orders', 'sheet_vendors']).toContain(id)
          return { rows: [{ id, base_id: 'base_ops', name: id === 'sheet_orders' ? 'Orders' : 'Vendors', description: null }] }
        }
        if (sql === "SELECT description, (to_jsonb(s) ->> 'system_kind') AS system_kind FROM meta_sheets s WHERE id = $1") {
          expect(params).toEqual(['sheet_vendors'])
          return { rows: [{ description: null, system_kind: null }] }
        }
        if (sql === 'SELECT row_level_read_permissions_enabled AS enabled, base_id FROM meta_sheets WHERE id = $1') {
          return { rows: [{ enabled: false, base_id: 'base_ops' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_1', 'sheet_orders'])
          return { rows: [{ id: 'rec_1' }] }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_1']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_1', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('SELECT id, name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_vendors'])
          return {
            rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string' }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_vendors'])
          return {
            rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1']])
          return { rows: [{ id: 'vendor_1', data: { fld_vendor_name: 'Acme Supply' } }] }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')) {
          expect(params).toEqual(['sheet_vendors'])
          return {
            rows: [
              { id: 'vendor_1', data: { fld_vendor_name: 'Acme Supply' } },
              { id: 'vendor_2', data: { fld_vendor_name: 'Acme Industrial' } },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/fields/fld_vendor_link/link-options')
      .query({ recordId: 'rec_1', search: 'acme', limit: '20', offset: '0' })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.field).toEqual({
      id: 'fld_vendor_link',
      name: 'Vendor',
      type: 'link',
    })
    expect(response.body.data.targetSheet).toMatchObject({
      id: 'sheet_vendors',
      baseId: 'base_ops',
      name: 'Vendors',
    })
    expect(response.body.data.selected).toEqual([{ id: 'vendor_1', display: 'Acme Supply' }])
    expect(response.body.data.records).toEqual([
      { id: 'vendor_1', display: 'Acme Supply' },
      { id: 'vendor_2', display: 'Acme Industrial' },
    ])
    expect(response.body.data.page).toEqual({
      offset: 0,
      limit: 20,
      total: 2,
      hasMore: false,
    })
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('row_level_read_permissions_enabled AS enabled'), ['sheet_vendors'],
    )
  })

  test('submits form updates through a single view endpoint', async () => {
    const recordData = { fld_title: 'Updated title', fld_vendor_link: ['vendor_1'], fld_files: ['att_submit_1'] }
    const { app } = await createApp({
      tokenPerms: ['multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{
              id: 'view_form_ops',
              sheet_id: 'sheet_ops',
              name: 'Ops Form',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          if (params?.[0] === 'sheet_vendors') {
            expect(params).toEqual(['sheet_vendors'])
            return { rows: [{ id: 'sheet_vendors', base_id: 'base_ops', name: 'Vendors', description: null }] }
          }
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: 'Ops intake' }] }
        }
        const orderedFields = 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC'
        if (sql === orderedFields || sql === orderedFields + ', id ASC') {
          if (params?.[0] === 'sheet_ops') {
            return {
              rows: [
                { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 3 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }],
            }
          }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1']])
          return { rows: [{ id: 'vendor_1' }] }
        }
        if (sql === 'SELECT pg_advisory_xact_lock(hashtext($1))') {
          expect(params).toEqual(['meta:auto-number:sheet:sheet_ops'])
          return { rows: [{}] }
        }
        if (sql.includes('SELECT id, version, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
          expect(params).toEqual(['rec_existing', 'sheet_ops'])
          return { rows: [{ id: 'rec_existing', version: 5, created_by: null, locked: false, locked_by: null }] }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, data')) {
          expect(params).toEqual([
            JSON.stringify({ fld_title: 'Updated title', fld_vendor_link: ['vendor_1'] }),
            'rec_existing', 'sheet_ops', 'user_multitable_2',
          ])
          return { rows: [{ version: 6, data: recordData }] }
        }
        // D-1c slice ① (ratified 2026-07-13): form-submit EDIT now emits a same-txn revision (the fix —
        // this route previously mutated meta_records with no revision at all).
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [] }
        }
        if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
          expect(params).toEqual(['fld_vendor_link', 'rec_existing'])
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO meta_links')) {
          expect(params?.[1]).toBe('fld_vendor_link')
          expect(params?.[2]).toBe('rec_existing')
          expect(params?.[3]).toBe('vendor_1')
          return { rows: [] }
        }
        if (sql === 'SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
          expect(params).toEqual(['rec_existing', 'sheet_ops'])
          return {
            rows: [{
              id: 'rec_existing',
              version: 6,
              data: recordData,
            }],
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_existing']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_existing', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('FROM multitable_attachments')) {
          expect(params).toEqual(['sheet_ops', ['att_submit_1']])
          return {
            rows: [{
              id: 'att_submit_1',
              sheet_id: 'sheet_ops',
              record_id: 'rec_existing',
              field_id: 'fld_files',
              filename: 'submitted.pdf',
              original_name: 'submitted.pdf',
              mime_type: 'application/pdf',
              size: 333,
              created_at: '2026-03-19T12:30:00.000Z',
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/views/view_form_ops/submit')
      .send({
        recordId: 'rec_existing',
        expectedVersion: 5,
        data: {
          fld_title: 'Updated title',
          fld_vendor_link: ['vendor_1'],
        },
      })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.mode).toBe('update')
    expect(response.body.data.record).toEqual({
      id: 'rec_existing',
      version: 6,
      data: {
        fld_title: 'Updated title',
        fld_vendor_link: ['vendor_1'],
        fld_files: ['att_submit_1'],
      },
    })
    expect(response.body.data.attachmentSummaries).toEqual({
      fld_files: [expect.objectContaining({
        id: 'att_submit_1',
        filename: 'submitted.pdf',
        mimeType: 'application/pdf',
        size: 333,
        url: expect.stringContaining('/api/multitable/attachments/att_submit_1'),
        thumbnailUrl: null,
        uploadedAt: '2026-03-19T12:30:00.000Z',
      })],
    })
    expect(response.body.data.commentsScope).toMatchObject({
      targetType: 'meta_record',
      targetId: 'rec_existing',
      baseId: 'base_ops',
      sheetId: 'sheet_ops',
      viewId: 'view_form_ops',
      recordId: 'rec_existing',
      containerType: 'meta_sheet',
      containerId: 'sheet_ops',
    })
  })

  test('patches a single multitable record through the adapter endpoint', async () => {
    const recordData = { fld_title: 'Patched title', fld_vendor_link: ['vendor_1'], fld_files: ['att_patch_1'] }
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (
          sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1')
          || sql.includes('SELECT id, sheet_id, created_by, locked, locked_by FROM meta_records WHERE id = $1')
        ) {
          expect(params).toEqual(['rec_existing'])
          return { rows: [{ id: 'rec_existing', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: 'Ops intake' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          if (params?.[0] === 'sheet_ops') {
            return {
              rows: [
                { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 3 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }],
            }
          }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1']])
          return { rows: [{ id: 'vendor_1' }] }
        }
        if (sql === 'SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE') {
          expect(params).toEqual(['rec_existing', 'sheet_ops'])
          return { rows: [{ id: 'rec_existing', version: 3, data: { fld_files: ['att_patch_1'] }, created_by: null, locked: false, locked_by: null }] }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, yjs_incarnation')) {
          expect(params).toEqual([
            JSON.stringify({ fld_title: 'Patched title', fld_vendor_link: ['vendor_1'] }),
            'rec_existing', 'sheet_ops', 'user_multitable_2',
          ])
          return { rows: [{ version: 4, yjs_incarnation: null }] }
        }
        if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
          expect(params).toEqual(['fld_vendor_link', 'rec_existing'])
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO meta_links')) {
          expect(params?.[1]).toBe('fld_vendor_link')
          expect(params?.[2]).toBe('rec_existing')
          expect(params?.[3]).toBe('vendor_1')
          return { rows: [] }
        }
        if (sql === 'SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE id = $1 AND sheet_id = $2') {
          expect(params).toEqual(['rec_existing', 'sheet_ops'])
          return {
            rows: [{
              id: 'rec_existing',
              version: 4,
              locked: false,
              locked_by: null,
              locked_at: null,
              data: recordData,
            }],
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_existing']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_existing', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('FROM multitable_attachments')) {
          expect(params).toEqual(['sheet_ops', ['att_patch_1']])
          return {
            rows: [{
              id: 'att_patch_1',
              sheet_id: 'sheet_ops',
              record_id: 'rec_existing',
              field_id: 'fld_files',
              filename: 'patched.png',
              original_name: 'patched.png',
              mime_type: 'image/png',
              size: 444,
              created_at: '2026-03-19T12:45:00.000Z',
            }],
          }
        }
        if (sql === 'SELECT id, version, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])') {
          expect(params).toEqual(['sheet_ops', ['rec_existing']])
          return { rows: [{ id: 'rec_existing', version: 4, data: recordData }] }
        }
        if (sql.includes('SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])')) {
          expect(params).toEqual([['rec_existing']])
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          expect(params?.slice(1, 7)).toEqual(['sheet_ops', 'rec_existing', 4, 'update', 'rest', 'user_multitable_2'])
          return { rows: [] }
        }
        if (sql.includes('FROM meta_record_subscriptions')) return { rows: [] }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_existing')
      .send({
        expectedVersion: 3,
        data: {
          fld_title: 'Patched title',
          fld_vendor_link: ['vendor_1'],
        },
      })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.record).toEqual({
      id: 'rec_existing',
      version: 4,
      locked: false,
      lockedBy: null,
      lockedAt: null,
      data: {
        fld_title: 'Patched title',
        fld_vendor_link: ['vendor_1'],
        fld_files: ['att_patch_1'],
      },
    })
    expect(response.body.data.attachmentSummaries).toEqual({
      fld_files: [expect.objectContaining({
        id: 'att_patch_1',
        filename: 'patched.png',
        mimeType: 'image/png',
        size: 444,
        url: expect.stringContaining('/api/multitable/attachments/att_patch_1'),
        thumbnailUrl: expect.stringContaining('/api/multitable/attachments/att_patch_1?thumbnail=true'),
        uploadedAt: '2026-03-19T12:45:00.000Z',
      })],
    })
    expect(response.body.data.commentsScope).toMatchObject({
      targetType: 'meta_record',
      targetId: 'rec_existing',
      baseId: 'base_ops',
      sheetId: 'sheet_ops',
      viewId: null,
      recordId: 'rec_existing',
      containerType: 'meta_sheet',
      containerId: 'sheet_ops',
    })
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM meta_record_subscriptions'), ['sheet_ops', 'rec_existing', 'user_multitable_2'],
    )
  })

  test('returns 404 when patching a missing multitable record through the direct endpoint', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (
          sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')
          || sql.includes('SELECT id, sheet_id, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')
        ) {
          expect(params).toEqual(['rec_missing', 'sheet_ops'])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_missing')
      .send({
        sheetId: 'sheet_ops',
        expectedVersion: 1,
        data: {
          fld_title: 'Missing title',
        },
      })
      .expect(404)

    expect(response.body.ok).toBe(false)
    expect(response.body.error.code).toBe('NOT_FOUND')
    expect(response.body.error.message).toBe('Record not found: rec_missing')
  })

  test('returns link summaries from patch response for updated multitable link fields', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
          const id = params?.[0]
          expect(params).toHaveLength(1)
          expect(['sheet_orders', 'sheet_vendors']).toContain(id)
          return { rows: [{ id, base_id: 'base_ops', name: id === 'sheet_orders' ? 'Orders' : 'Vendors', description: null }] }
        }
        if (sql === 'SELECT row_level_read_permissions_enabled AS enabled, base_id FROM meta_sheets WHERE id = $1') {
          return { rows: [{ enabled: false, base_id: 'base_ops' }] }
        }
        if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC' && params?.[0] === 'sheet_orders') {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [
              { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' } },
            ],
          }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
          expect(params).toEqual(['sheet_orders', 'rec_1'])
          return { rows: [{ id: 'rec_1', version: 2, data: { fld_vendor_link: ['vendor_1'] }, created_by: null, locked: false, locked_by: null }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1', 'vendor_2']])
          return { rows: [{ id: 'vendor_1' }, { id: 'vendor_2' }] }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('WHERE sheet_id = $2 AND id = $3') && sql.includes('RETURNING version, yjs_incarnation')) {
          expect(params).toEqual([JSON.stringify({ fld_vendor_link: ['vendor_1', 'vendor_2'] }), 'sheet_orders', 'rec_1', 'user_multitable_2'])
          return { rows: [{ version: 3, yjs_incarnation: null }] }
        }
        if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
          expect(params).toEqual(['fld_vendor_link', 'rec_1'])
          return { rows: [{ foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('INSERT INTO meta_links')) {
          expect(params?.[1]).toBe('fld_vendor_link')
          expect(params?.[2]).toBe('rec_1')
          expect(params?.[3]).toBe('vendor_2')
          return { rows: [] }
        }
        if (sql.includes('SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])')) {
          expect(params).toEqual([['rec_1']])
          return { rows: [] }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_1']])
          return {
            rows: [
              { field_id: 'fld_vendor_link', record_id: 'rec_1', foreign_record_id: 'vendor_1' },
              { field_id: 'fld_vendor_link', record_id: 'rec_1', foreign_record_id: 'vendor_2' },
            ],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_vendors'])
          return {
            rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_vendors', ['vendor_1', 'vendor_2']])
          return {
            rows: [
              { id: 'vendor_1', data: { fld_vendor_name: 'Acme Supply' } },
              { id: 'vendor_2', data: { fld_vendor_name: 'Beacon Labs' } },
            ],
          }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          expect(params?.slice(1, 8)).toEqual(['sheet_orders', 'rec_1', 3, 'update', 'rest', 'user_multitable_2', ['fld_vendor_link']])
          return { rows: [] }
        }
        if (sql.includes('FROM meta_record_subscriptions')) return { rows: [] }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/patch')
      .send({
        sheetId: 'sheet_orders',
        changes: [{
          recordId: 'rec_1',
          fieldId: 'fld_vendor_link',
          value: ['vendor_1', 'vendor_2'],
          expectedVersion: 2,
        }],
      })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.updated).toEqual([{ recordId: 'rec_1', version: 3 }])
    expect(response.body.data.linkSummaries).toEqual({
      rec_1: {
        fld_vendor_link: [
          { id: 'vendor_1', display: 'Acme Supply' },
          { id: 'vendor_2', display: 'Beacon Labs' },
        ],
      },
    })
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('row_level_read_permissions_enabled AS enabled'), ['sheet_vendors'],
    )
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM meta_record_subscriptions'), ['sheet_orders', 'rec_1', 'user_multitable_2'],
    )
  })

  test('recalculates formula fields on patch even when formula_dependencies is empty', async () => {
    const materializedFormulaPatches: unknown[][] = []
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_calc'])
          return {
            rows: [
              { id: 'fld_a', name: 'A', type: 'number', property: {}, order: 1 },
              { id: 'fld_b', name: 'B', type: 'number', property: {}, order: 2 },
              { id: 'fld_sum', name: 'Sum', type: 'formula', property: { expression: '={fld_a}+{fld_b}' }, order: 3 },
            ],
          }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
          expect(params).toEqual(['sheet_calc', 'rec_1'])
          return {
            rows: [{
              id: 'rec_1',
              version: 7,
              data: { fld_a: 10, fld_b: 5, fld_sum: null },
              created_by: 'user_multitable_2',
              locked: false,
              locked_by: null,
            }],
          }
        }
        if (sql.includes('SELECT id, version, created_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
          expect(params).toEqual(['sheet_calc', 'rec_1'])
          return { rows: [{ id: 'rec_1', version: 7, created_by: 'user_multitable_2' }] }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('WHERE sheet_id = $2 AND id = $3')) {
          expect(params).toEqual([JSON.stringify({ fld_a: 20 }), 'sheet_calc', 'rec_1', 'user_multitable_2'])
          return { rows: [{ version: 8 }] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('UPDATE meta_records SET data = data || $1::jsonb, updated_at = now() WHERE id = $2 AND sheet_id = $3')) {
          expect(params).toEqual([JSON.stringify({ fld_sum: 25 }), 'rec_1', 'sheet_calc'])
          materializedFormulaPatches.push(params ?? [])
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM meta_record_subscriptions')) {
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])')) {
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_1', 'sheet_calc'])
          return { rows: [{ id: 'rec_1', data: { fld_a: 20, fld_b: 5, fld_sum: null } }] }
        }
        if (sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_1', 'sheet_calc'])
          return {
            rows: [{
              id: 'rec_1',
              version: 8,
              data: { fld_a: 20, fld_b: 5, fld_sum: null },
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/patch')
      .send({
        sheetId: 'sheet_calc',
        changes: [{
          recordId: 'rec_1',
          fieldId: 'fld_a',
          value: 20,
          expectedVersion: 7,
        }],
      })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.updated).toEqual([{ recordId: 'rec_1', version: 8 }])
    expect(response.body.data.records).toEqual([{ recordId: 'rec_1', data: { fld_sum: 25 } }])
    expect(materializedFormulaPatches).toEqual([[JSON.stringify({ fld_sum: 25 }), 'rec_1', 'sheet_calc']])
  })

  test('returns attachment summaries from patch response for updated multitable attachment fields', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ id: 'sheet_orders', base_id: 'base_ops', name: 'Orders', description: null }] }
        }
        if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [
              { id: 'fld_files', name: 'Files', type: 'attachment', property: {} },
            ],
          }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
          expect(params).toEqual(['sheet_orders', 'rec_1'])
          return { rows: [{ id: 'rec_1', version: 7, data: {}, created_by: null, locked: false, locked_by: null }] }
        }
        if (sql.includes('FROM multitable_attachments')) {
          if (sql.includes('deleted_at IS NULL') && sql.includes('id = ANY($2::text[])')) {
            expect(params).toEqual(['sheet_orders', ['att_patch_a', 'att_patch_b']])
            return {
              rows: [
                {
                  id: 'att_patch_a',
                  sheet_id: 'sheet_orders',
                  record_id: 'rec_1',
                  field_id: 'fld_files',
                  filename: 'evidence-a.png',
                  original_name: 'evidence-a.png',
                  mime_type: 'image/png',
                  size: 100,
                  created_at: '2026-03-19T13:00:00.000Z',
                },
                {
                  id: 'att_patch_b',
                  sheet_id: 'sheet_orders',
                  record_id: 'rec_1',
                  field_id: 'fld_files',
                  filename: 'evidence-b.pdf',
                  original_name: 'evidence-b.pdf',
                  mime_type: 'application/pdf',
                  size: 200,
                  created_at: '2026-03-19T13:01:00.000Z',
                },
              ],
            }
          }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('WHERE sheet_id = $2 AND id = $3') && sql.includes('RETURNING version, yjs_incarnation')) {
          expect(params).toEqual([JSON.stringify({ fld_files: ['att_patch_a', 'att_patch_b'] }), 'sheet_orders', 'rec_1', 'user_multitable_2'])
          return { rows: [{ version: 8, yjs_incarnation: null }] }
        }
        if (sql.includes('SELECT id, version, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_orders', ['rec_1']])
          return {
            rows: [{
              id: 'rec_1',
              version: 8,
              data: { fld_files: ['att_patch_a', 'att_patch_b'] },
            }],
          }
        }
        if (sql.includes('SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])')) {
          expect(params).toEqual([['rec_1']])
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          expect(params?.slice(1, 8)).toEqual(['sheet_orders', 'rec_1', 8, 'update', 'rest', 'user_multitable_2', ['fld_files']])
          return { rows: [] }
        }
        if (sql.includes('FROM meta_record_subscriptions')) return { rows: [] }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/patch')
      .send({
        sheetId: 'sheet_orders',
        changes: [{
          recordId: 'rec_1',
          fieldId: 'fld_files',
          value: ['att_patch_a', 'att_patch_b'],
          expectedVersion: 7,
        }],
      })
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.updated).toEqual([{ recordId: 'rec_1', version: 8 }])
    expect(response.body.data.attachmentSummaries).toEqual({
      rec_1: {
        fld_files: [
          expect.objectContaining({
            id: 'att_patch_a',
            filename: 'evidence-a.png',
            mimeType: 'image/png',
            size: 100,
            url: expect.stringContaining('/api/multitable/attachments/att_patch_a'),
            thumbnailUrl: expect.stringContaining('/api/multitable/attachments/att_patch_a?thumbnail=true'),
            uploadedAt: '2026-03-19T13:00:00.000Z',
          }),
          expect.objectContaining({
            id: 'att_patch_b',
            filename: 'evidence-b.pdf',
            mimeType: 'application/pdf',
            size: 200,
            url: expect.stringContaining('/api/multitable/attachments/att_patch_b'),
            thumbnailUrl: null,
            uploadedAt: '2026-03-19T13:01:00.000Z',
          }),
        ],
      },
    })
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM meta_record_subscriptions'), ['sheet_orders', 'rec_1', 'user_multitable_2'],
    )
  })

  test('returns form fieldErrors when hidden fields are submitted', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{
              id: 'view_form_ops',
              sheet_id: 'sheet_ops',
              name: 'Ops Form',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: ['fld_internal'],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
              { id: 'fld_internal', name: 'Internal Only', type: 'string', property: {}, order: 2 },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/views/view_form_ops/submit')
      .send({
        data: {
          fld_internal: 'secret',
        },
      })
      .expect(400)

    expect(response.body.ok).toBe(false)
    expect(response.body.error.code).toBe('VALIDATION_ERROR')
    expect(response.body.error.fieldErrors).toEqual({
      fld_internal: 'Field is not available in this form',
    })
  })

  test('returns 403 when property-hidden fields are submitted through form views', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{
              id: 'view_form_ops',
              sheet_id: 'sheet_ops',
              name: 'Ops Form',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 },
              { id: 'fld_secret', name: 'Secret', type: 'string', property: { hidden: true }, order: 2 },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/views/view_form_ops/submit')
      .send({
        data: {
          fld_secret: 'restricted',
        },
      })
      .expect(403)

    expect(response.body.ok).toBe(false)
    expect(response.body.error.code).toBe('FIELD_HIDDEN')
    expect(response.body.error.fieldErrors).toEqual({
      fld_secret: 'Field is hidden',
    })
  })

  test('returns 403 when property-hidden fields are patched through bulk multitable patch', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql === 'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL') {
          expect(params).toEqual(['sheet_orders'])
          return { rows: [{ id: 'sheet_orders', base_id: 'base_ops', name: 'Orders', description: null }] }
        }
        if (sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC') {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [
              { id: 'fld_secret', name: 'Secret', type: 'string', property: { hidden: true }, order: 1 },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/patch')
      .send({
        sheetId: 'sheet_orders',
        changes: [{
          recordId: 'rec_1',
          fieldId: 'fld_secret',
          value: 'restricted',
          expectedVersion: 1,
        }],
      })
      .expect(403)

    // The route rejects the hidden field before RecordWriteService opens a transaction.
    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Field(s) not writable for this user: fld_secret' },
    })
    expect(mockPool.transaction).not.toHaveBeenCalled()
  })
})
