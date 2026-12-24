import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  RecoveryArchiveSheetScopeError,
  type RecoveryArchiveSheetScopeActor,
} from '../../src/multitable/recovery-archive-sheet-scope'
import { SheetNotLiveError } from '../../src/multitable/sheet-liveness'
import {
  registerRecoveryArchiveSheetScopeRoutes,
  type RecoveryArchiveSheetScopeRouteDependencies,
} from '../../src/routes/recovery-archive-sheet-scope'
import { usePinnedServer } from '../utils/pinned-server'

const SHEET_ID = 'sheet-scope-route'
const PATH = `/api/multitable/sheets/${SHEET_ID}/recovery-archive/scope`
const CONFIRM = { confirmSheetId: SHEET_ID }
const context: RecoveryArchiveSheetScopeActor = { sheetId: SHEET_ID, actorId: 'administrator', authorize: async () => true }

const pinned = usePinnedServer()
const resolveContext = vi.fn<RecoveryArchiveSheetScopeRouteDependencies['resolveContext']>()
const read = vi.fn<RecoveryArchiveSheetScopeRouteDependencies['service']['read']>()
const enable = vi.fn<RecoveryArchiveSheetScopeRouteDependencies['service']['enable']>()

beforeEach(() => {
  resolveContext.mockReset().mockResolvedValue({ ok: true, context })
  read.mockReset().mockResolvedValue('available')
  enable.mockReset().mockResolvedValue({ created: true })
  vi.stubEnv('STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED', 'true')
  const app = express()
  app.use(express.json())
  const router = express.Router()
  registerRecoveryArchiveSheetScopeRoutes(router, { resolveContext, service: { read, enable } })
  app.use('/api/multitable', router)
  pinned.setApp(app)
})
afterEach(() => vi.unstubAllEnvs())

const get = () => request(pinned.url()).get(PATH)
const post = (body: object = CONFIRM) => request(pinned.url()).post(PATH).send(body)

describe('recovery archive sheet scope routes', () => {
  it('reports the state and separates the first confirmation from a repeat', async () => {
    expect((await get().expect(200)).body).toEqual({ ok: true, data: { state: 'available' } })
    expect((await post().expect(201)).body).toEqual({ ok: true, data: { state: 'enabled', created: true } })
    enable.mockResolvedValue({ created: false })
    expect((await post().expect(200)).body).toEqual({ ok: true, data: { state: 'enabled', created: false } })
    expect(enable).toHaveBeenCalledWith(context)
  })

  it.each([
    {},
    { confirmSheetId: 'another-sheet' },
    { confirmSheetId: '' },
    { ...CONFIRM, workspaceId: 'typed-by-hand' },
    { ...CONFIRM, tenantId: 'typed-by-hand' },
  ])('refuses an unconfirmed or caller-supplied scope before any lookup: %j', async (body) => {
    expect((await post(body).expect(400)).body.error.code).toBe('VALIDATION_ERROR')
    expect(resolveContext).not.toHaveBeenCalled()
    expect(enable).not.toHaveBeenCalled()
  })

  it.each([undefined, '', 'false', 'TRUE', ' true', '1'])('stays closed unless the switch is exactly true: %j', async (value) => {
    vi.stubEnv('STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED', value)
    for (const response of [await get(), await post()]) {
      expect(response.status).toBe(503)
      expect(response.body.error.code).toBe('RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED')
    }
    expect(read).not.toHaveBeenCalled()
    expect(enable).not.toHaveBeenCalled()
  })

  it('judges the caller before disclosing whether setup is switched on', async () => {
    vi.stubEnv('STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED', 'false')
    for (const [status, code] of [[401, 'UNAUTHENTICATED'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND']] as const) {
      resolveContext.mockResolvedValue({ ok: false, status, code })
      for (const response of [await get(), await post()]) {
        expect(response.status).toBe(status)
        expect(response.body.error.code).toBe(code)
      }
    }
    expect(read).not.toHaveBeenCalled()
    expect(enable).not.toHaveBeenCalled()
  })

  it.each([
    [new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED'), 403, 'FORBIDDEN'],
    [new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED'), 409, 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED'],
    [new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED'), 409, 'RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED'],
    [new RecoveryArchiveSheetScopeError('RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED'), 409, 'RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED'],
    [new SheetNotLiveError(SHEET_ID, 'deleted'), 404, 'NOT_FOUND'],
    [new Error('synthetic database detail'), 500, 'INTERNAL_ERROR'],
  ])('maps a refusal without leaking detail: %s', async (error, status, code) => {
    enable.mockRejectedValue(error)
    const response = await post()
    expect(response.status).toBe(status)
    expect(response.body.error.code).toBe(code)
    expect(JSON.stringify(response.body)).not.toContain('synthetic database detail')
  })
})
