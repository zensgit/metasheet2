import type { Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: true }))
vi.mock('../../src/org/multi-org-mode', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(), isMultiOrgStrict: () => strict.on,
}))

import { judgeFieldRetypeConvertGates } from '../../src/multitable/field-retype-convert-gates'
import { isSheetOutsideFence, sendForbidden, sendSheetNotLive } from '../../src/multitable/sheet-refusals'

type About = Parameters<typeof sendForbidden>[1]
function answer(send: (res: Response) => unknown): { status: number; body: unknown } {
  const said = { status: 200, body: undefined as unknown }
  const res = { status(code: number) { said.status = code; return res }, json(body: unknown) { said.body = body; return res } }
  send(res as unknown as Response)
  return said
}
const forbidden = (about?: About) => answer(res => sendForbidden(res, about))
const refusal = (message = 'Insufficient permissions') => ({ status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message } } })
const noSheet = { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Sheet not found' } } }

beforeEach(() => { strict.on = true })

describe('a capability refused on a sheet outside the organization fence', () => {
  it('is the 404 of a sheet that does not exist, whatever the route would have said', () => {
    expect(forbidden({ sheetLiveness: 'absent' })).toEqual(noSheet)
    expect(forbidden({ sheetLiveness: 'absent', message: 'You cannot manage fields on this sheet' })).toEqual(noSheet)
    expect(answer(res => sendSheetNotLive(res, 'absent'))).toEqual(noSheet)
  })

  it('stays a 403 on a sheet of the own organization, live or deleted, and where no sheet was resolved', () => {
    for (const sheetLiveness of ['live', 'deleted'] as const) {
      expect(forbidden({ sheetLiveness })).toEqual(refusal())
      expect(forbidden({ sheetLiveness, message: 'No' })).toEqual(refusal('No'))
    }
    expect(forbidden()).toEqual(refusal())
    expect(forbidden('No')).toEqual(refusal('No'))
  })

  it('stays a 403 in compatibility mode for an absent sheet too', () => {
    strict.on = false
    expect(isSheetOutsideFence('absent')).toBe(false)
    expect(forbidden({ sheetLiveness: 'absent' })).toEqual(refusal())
  })

  it('decides the gates of a field conversion in the same order', async () => {
    const judge = (sheetLiveness: 'live' | 'deleted' | 'absent') => judgeFieldRetypeConvertGates({
      capabilities: { canManageFields: false, canRead: false }, sheetLiveness, hasFullTableReadAccess: async () => false,
    })
    expect(await judge('absent')).toEqual({ gate: 4, kind: 'not_live', sheetLiveness: 'absent' })
    expect(await judge('deleted')).toEqual({ gate: 3, kind: 'forbidden' })
    strict.on = false
    expect(await judge('absent')).toEqual({ gate: 3, kind: 'forbidden' })
  })
})
