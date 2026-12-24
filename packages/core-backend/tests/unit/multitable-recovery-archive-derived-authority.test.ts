import { describe, expect, it, vi } from 'vitest'

import { deriveCapabilities } from '../../src/multitable/access'
import type { QueryFn } from '../../src/multitable/permission-service'
import type { RecoveryArchiveDerivedWork } from '../../src/multitable/recovery-archive-derived-effects'
import { bindRecoveryArchiveDerivedProcessor } from '../../src/multitable/recovery-archive-derived-processor'
import type { RecoverySheetAuthority } from '../../src/multitable/recovery-authorization-stability'

const work: RecoveryArchiveDerivedWork = {
  identity: {
    jobId: '11111111-1111-4111-8111-111111111111',
    workspaceId: 'workspace_1',
    baseId: 'base_1',
    sheetId: 'sheet_source',
    actorId: 'actor_1',
  },
  revisionId: '22222222-2222-4222-8222-222222222222',
  recordId: 'rec_1',
  fieldIds: ['fld_1'],
  linkInvalidations: [{ sheetId: 'sheet_foreign', recordIds: ['rec_2'], fieldIds: ['fld_2'] }],
}

const authorityOf = (userId: string): RecoverySheetAuthority => ({
  access: { userId, permissions: ['multitable:read'], isAdminRole: false },
  capabilities: deriveCapabilities(['multitable:read'], false),
  capabilityOrigin: { source: 'global-rbac', hasSheetAssignments: false },
})

function bind(options: { authorized: boolean; foreign: RecoverySheetAuthority | null }) {
  const query = vi.fn<QueryFn>(async () => { throw new Error('no statement expected') })
  const helpers = vi.fn((): never => { throw new Error('no recompute expected') })
  const invalidate = vi.fn(async () => {})
  const resolveAuthority = vi.fn(async (sheetId: string) => (
    sheetId === 'sheet_foreign' ? options.foreign : authorityOf('actor_1')
  ))
  const process = bindRecoveryArchiveDerivedProcessor({
    query, helpers, invalidate, resolveAuthority, authorize: async () => options.authorized,
  })
  return { process, query, helpers, invalidate, resolveAuthority }
}

describe('recovery archive derived recompute authority', () => {
  it('leaves the work for retry when the actor lost authority after the restore', async () => {
    const ctx = bind({ authorized: false, foreign: authorityOf('actor_1') })
    await expect(ctx.process(work)).resolves.toBe(false)
    expect(ctx.resolveAuthority).not.toHaveBeenCalled()
    expect(ctx.query).not.toHaveBeenCalled()
    expect(ctx.invalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['is no longer readable', null],
    ['resolves to another actor', authorityOf('actor_2')],
  ])('recomputes nothing, the source sheet included, when a linked sheet %s', async (_name, foreign) => {
    const ctx = bind({ authorized: true, foreign })
    await expect(ctx.process(work)).resolves.toBe(false)
    expect(ctx.resolveAuthority.mock.calls.map(([sheetId]) => sheetId)).toEqual(['sheet_source', 'sheet_foreign'])
    expect(ctx.helpers).not.toHaveBeenCalled()
    expect(ctx.query).not.toHaveBeenCalled()
    expect(ctx.invalidate).not.toHaveBeenCalled()
  })
})
