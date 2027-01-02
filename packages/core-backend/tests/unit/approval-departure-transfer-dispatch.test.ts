import { describe, expect, it, vi } from 'vitest'
import { dispatchApprovalDepartureTransfersForRun } from '../../src/approvals/approval-departure-transfer-dispatch'
import type { ApprovalDepartureManagerContext } from '../../src/services/ApprovalDirectoryOrg'

const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const CONTEXT: ApprovalDepartureManagerContext = {
  integrationId: 'integration-a',
  requesterExternalId: 'external-departed',
  primaryDepartmentExternalId: 'dept-a',
}

describe('dispatchApprovalDepartureTransfersForRun', () => {
  it('consumes only exact applied user_changed effects and passes the post-commit manager to the writer', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-a', local_user_id: 'local-departed' }],
    }))
    const resolveManager = vi.fn(async () => 'local-manager')
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', CONTEXT]]),
    }, {
      query,
      resolveManager,
      approvals: { applyApprovalDepartureTransfer },
    })

    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain("event.event_origin = 'sync'")
    expect(sql).toContain("event.status = 'applied'")
    expect(sql).toContain('event.run_id = $1::uuid')
    expect(sql).toContain('event.integration_id = $2::uuid')
    expect(sql).toContain('effect.local_user_id = event.local_user_id')
    expect(sql).toContain("effect.effect_type = 'user_changed'")
    expect(sql).toContain("effect.status = 'applied'")
    expect(params).toEqual(['run-a', 'integration-a'])
    expect(resolveManager).toHaveBeenCalledWith(CONTEXT, query)
    expect(applyApprovalDepartureTransfer).toHaveBeenCalledWith('local-departed', {
      resolvedManagerId: 'local-manager',
    })
    expect(result).toEqual({
      signalCount: 1,
      dispatchedCount: 1,
      failedCount: 0,
      unresolvedContextCount: 0,
    })
  })

  it('strict mode: an ended membership is a signal too, and only approvals of the organization somebody left are handed over', async () => {
    const query = vi.fn(async () => ({
      rows: [
        { directory_account_id: 'account-a', local_user_id: 'local-departed', left_org_id: 'org-left', account_off: false },
        { directory_account_id: 'account-a', local_user_id: 'local-switched-off', left_org_id: 'org-left', account_off: true },
      ],
    }))
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [],
    }))
    const dispatch = () => dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', CONTEXT]]),
    }, {
      query,
      resolveManager: vi.fn(async () => 'local-manager'),
      approvals: { applyApprovalDepartureTransfer },
    })

    mode.strict = true
    const result = await dispatch().finally(() => { mode.strict = false })
    expect(query.mock.calls[0][0]).toContain("effect.effect_type IN ('user_changed', 'membership_changed')")
    const handedOver = { resolvedManagerId: 'local-manager', orgId: 'org-left' }
    expect(applyApprovalDepartureTransfer.mock.calls).toEqual([['local-departed', handedOver], ['local-switched-off', handedOver]])
    // The caller compares the signals with the accounts the run switched off: here one of the two.
    expect(result).toMatchObject({ signalCount: 1, dispatchedCount: 2 })

    // Without strict mode only a switched-off account is a signal.
    await dispatch()
    expect(query.mock.calls[1][0]).not.toContain('membership_changed')
  })

  it('does not resolve a manager or dispatch a departure without an organization in strict mode', async () => {
    const query = vi.fn(async () => ({ rows: [
      { directory_account_id: 'account-a', local_user_id: 'local-departed', left_org_id: null, account_off: true },
      { directory_account_id: 'account-a', local_user_id: 'local-departed', left_org_id: '  ', account_off: false },
    ] }))
    const resolveManager = vi.fn(async () => 'local-manager')
    const applyApprovalDepartureTransfer = vi.fn()
    mode.strict = true
    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a', integrationId: 'integration-a', managerContexts: new Map([['account-a', CONTEXT]]),
    }, { query, resolveManager, approvals: { applyApprovalDepartureTransfer } }).finally(() => { mode.strict = false })
    expect(result).toMatchObject({ failedCount: 2, dispatchedCount: 0 })
    expect(resolveManager).not.toHaveBeenCalled()
    expect(applyApprovalDepartureTransfer).not.toHaveBeenCalled()
  })

  it('applies the fail-closed no-manager outcome when the captured source context is missing', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-missing', local_user_id: 'local-departed' }],
    }))
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map(),
    }, {
      query,
      resolveManager: vi.fn(),
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(applyApprovalDepartureTransfer).toHaveBeenCalledWith('local-departed', {
      resolvedManagerId: null,
    })
    expect(result.unresolvedContextCount).toBe(1)
    expect(result.dispatchedCount).toBe(1)
  })

  it('rejects a captured manager context from another integration', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-a', local_user_id: 'local-departed' }],
    }))
    const resolveManager = vi.fn(async () => 'local-manager')
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', {
        ...CONTEXT,
        integrationId: 'integration-b',
      }]]),
    }, {
      query,
      resolveManager,
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(resolveManager).not.toHaveBeenCalled()
    expect(applyApprovalDepartureTransfer).toHaveBeenCalledWith('local-departed', {
      resolvedManagerId: null,
    })
    expect(result.unresolvedContextCount).toBe(1)
  })

  it('counts a valid source context whose live manager no longer resolves as unresolved', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-a', local_user_id: 'local-departed' }],
    }))
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', CONTEXT]]),
    }, {
      query,
      resolveManager: vi.fn(async () => undefined),
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(applyApprovalDepartureTransfer).toHaveBeenCalledWith('local-departed', {
      resolvedManagerId: null,
    })
    expect(result.unresolvedContextCount).toBe(1)
  })

  it('isolates one failed approval write and continues the remaining durable signals', async () => {
    const query = vi.fn(async () => ({
      rows: [
        { directory_account_id: 'account-a', local_user_id: 'local-a' },
        { directory_account_id: 'account-b', local_user_id: 'local-b' },
      ],
    }))
    const applyApprovalDepartureTransfer = vi.fn()
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce({ transferred: [], noManagerResolved: [], skipped: [] })

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([
        ['account-a', CONTEXT],
        ['account-b', CONTEXT],
      ]),
    }, {
      query,
      resolveManager: vi.fn(async () => 'local-manager'),
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(applyApprovalDepartureTransfer).toHaveBeenCalledTimes(2)
    expect(result).toEqual({
      signalCount: 2,
      dispatchedCount: 1,
      failedCount: 1,
      unresolvedContextCount: 0,
    })
  })

  it('reports a writer-captured per-instance error as unresolved durable work', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-a', local_user_id: 'local-departed' }],
    }))
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [{ id: 'instance-a', reason: 'error' as const }],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', CONTEXT]]),
    }, {
      query,
      resolveManager: vi.fn(async () => 'local-manager'),
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(result).toEqual({
      signalCount: 1,
      dispatchedCount: 0,
      failedCount: 1,
      unresolvedContextCount: 0,
    })
  })

  it('counts a handled business skip as a completed durable signal', async () => {
    const query = vi.fn(async () => ({
      rows: [{ directory_account_id: 'account-a', local_user_id: 'local-departed' }],
    }))
    const applyApprovalDepartureTransfer = vi.fn(async () => ({
      transferred: [],
      noManagerResolved: [],
      skipped: [{ id: 'instance-a', reason: 'target-is-requester' as const }],
    }))

    const result = await dispatchApprovalDepartureTransfersForRun({
      runId: 'run-a',
      integrationId: 'integration-a',
      managerContexts: new Map([['account-a', CONTEXT]]),
    }, {
      query,
      resolveManager: vi.fn(async () => 'local-manager'),
      approvals: { applyApprovalDepartureTransfer },
    })

    expect(result).toEqual({
      signalCount: 1,
      dispatchedCount: 1,
      failedCount: 0,
      unresolvedContextCount: 0,
    })
  })
})
