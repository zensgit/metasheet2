import { beforeEach, expect, it, vi } from 'vitest'
import { ApprovalBridgeService } from '../../src/services/ApprovalBridgeService'
import type { ApprovalBridgePlmAdapter } from '../../src/services/approval-bridge-types'

const state = vi.hoisted(() => ({ strict: false, connect: vi.fn(), getApprovals: vi.fn() }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(), isMultiOrgStrict: () => state.strict,
}))
vi.mock('../../src/db/pg', async (original) => ({
  ...await original<typeof import('../../src/db/pg')>(), pool: { connect: state.connect, query: vi.fn() },
}))

beforeEach(() => {
  state.strict = false
  state.connect.mockReset()
  state.getApprovals.mockReset().mockResolvedValue({ data: [] })
})

const service = () => new ApprovalBridgeService({ getApprovals: state.getApprovals } as unknown as ApprovalBridgePlmAdapter)

it('closes the adapter before fetching an organization-less PLM mirror, even for a direct service call', async () => {
  const bridge = service()
  state.strict = true
  await expect(bridge.syncPlmApprovals()).rejects.toMatchObject({ code: 'SURFACE_DISABLED_IN_MULTI_ORG' })
  expect(state.getApprovals).not.toHaveBeenCalled()
  expect(state.connect).not.toHaveBeenCalled()
  state.strict = false
  await expect(bridge.syncPlmApprovals()).resolves.toEqual({ synced: 0, errors: [] })
  expect(state.getApprovals).toHaveBeenCalledTimes(1)
})

it('refuses a late PLM result at the write before obtaining a database connection', async () => {
  state.getApprovals.mockImplementation(async () => {
    state.strict = true
    return { data: [{ id: 'other-org-approval', status: 'pending', title: 'private' }] }
  })
  await expect(service().syncPlmApprovals()).rejects.toMatchObject({ code: 'SURFACE_DISABLED_IN_MULTI_ORG' })
  expect(state.connect).not.toHaveBeenCalled()
})
