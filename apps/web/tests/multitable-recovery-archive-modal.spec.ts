// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type VNode } from 'vue'

import RecoveryArchiveModal from '../src/multitable/components/RecoveryArchiveModal.vue'
import { createGatewayInterferenceError } from '../src/utils/networkErrors'
import ManualArchiveCapture from '../src/multitable/components/ManualArchiveCapture.vue'
import { MultitableApiClient, type RecoveryArchiveCaptureStatus } from '../src/multitable/api/client'
import type {
  RecoveryArchiveCatalogPage,
  RecoveryArchiveExecuteResult,
  RecoveryArchiveJobPage,
  RecoveryArchiveJobSnapshot,
  RecoveryArchivePreview,
} from '../src/multitable/api/client'

const generationId = '4e3ecbc9-62d8-443d-8bc7-56f7d7bd12f9'
const catalog: RecoveryArchiveCatalogPage = {
  entries: [{
    generationId, recoveryPointAt: '2026-08-29T00:00:00Z', archivedAt: '2026-08-29T00:01:00Z',
    expiresAt: '2026-08-30T00:00:00Z', anchorSeq: '12', coverageRowCount: '7', superseded: false,
  }],
  nextCursor: null,
}
const syncPreview = (): RecoveryArchivePreview => ({
  generationId, mode: 'reset', scopeKind: 'whole_sheet', executionKind: 'sync', executable: true, blockedReason: null,
  previewIdentity: 'server-preview-identity',
  summary: { reverts: [{ recordId: 'rec_1', fieldIds: ['fld_1'] }], resurrectIds: ['rec_2'], deleteIds: ['rec_3'], effectiveWriteCount: 3, keptCreatedAfterAnchorCount: 0, driftCount: 0 },
})
const asyncPreview = (): RecoveryArchivePreview => ({
  ...syncPreview(), executionKind: 'async', executable: true, previewIdentity: 'server-async-identity', blockedReason: null,
})
const identityMissingPreview = (): RecoveryArchivePreview => ({
  ...syncPreview(), previewIdentity: null,
})
const asyncIdentityMissingPreview = (): RecoveryArchivePreview => ({
  ...asyncPreview(), previewIdentity: null,
})
const executeResult: RecoveryArchiveExecuteResult = {
  mode: 'reset', anchorSeq: '12', checkpointId: 'checkpoint', revertedCount: 1, resurrectedCount: 1, deletedCount: 1, keptCreatedAfterAnchor: 0,
}
const jobSnapshot = (state: RecoveryArchiveJobSnapshot['state'], completedCount = '0'): RecoveryArchiveJobSnapshot => ({
  jobId: '55555555-5555-4555-8555-555555555555', state, totalCount: '6001', completedCount,
  resumeDeadline: '2026-08-30T00:00:00.000Z', terminalAt: state === 'done' ? '2026-08-29T01:00:00.000Z' : null, rowVersion: '3',
})

const mounted = new Set<() => void>()

function mountHost(render: () => VNode) {
  const app = createApp({ render })
  const container = document.createElement('div')
  document.body.appendChild(container)
  app.mount(container)
  const unmount = () => {
    if (!mounted.delete(unmount)) return
    app.unmount()
    container.remove()
  }
  mounted.add(unmount)
  return unmount
}

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}
const q = (selector: string) => document.body.querySelector(selector) as HTMLElement | null
afterEach(() => {
  for (const unmount of mounted) unmount()
  document.body.innerHTML = ''
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function mountManual(over: Partial<InstanceType<typeof ManualArchiveCapture>['$props']> = {}) {
  const sheet = ref('sheet_1')
  const capture = vi.fn(async (_sheet: string, requestId: string): Promise<RecoveryArchiveCaptureStatus> => ({ requestId, generationId, state: 'recoverable' }))
  const read = vi.fn(async (_sheet: string, requestId: string): Promise<RecoveryArchiveCaptureStatus> => ({ requestId, generationId, state: 'pending' }))
  const completed = vi.fn()
  const unmount = mountHost(() => h(ManualArchiveCapture, {
    isZh: false, sheetName: 'Projects', capture, read, onCompleted: completed, ...over, sheetId: sheet.value,
  }))
  return { capture, read, completed, sheet, unmount }
}

async function confirmManual() {
  const checkbox = q('[data-test="manual-archive-confirm"]') as HTMLInputElement
  checkbox.checked = true
  checkbox.dispatchEvent(new Event('change', { bubbles: true }))
  await flush()
}

describe('ManualArchiveCapture', () => {
  it.each([
    [false, 503, 'RECOVERY_ARCHIVE_MANUAL_ATTACHMENT_UNAVAILABLE', 'Attachment content or storage configuration is unavailable; this archive is incomplete.'],
    [true, 503, 'RECOVERY_ARCHIVE_MANUAL_ATTACHMENT_UNAVAILABLE', '附件内容或存储配置不可用；本次归档未完成。'],
    [false, 403, 'RECOVERY_ARCHIVE_MANUAL_ATTACHMENT_UNAVAILABLE', 'Your current identity cannot archive this table'],
    [false, 503, 'RECOVERY_ARCHIVE_MANUAL_ATTACHMENT_UNAVAILABLE_private', 'Archive unavailable; check configuration and retry'],
  ])('uses exact safe manual diagnostics (%s/%s/%s)', async (isZh, status, code, expected) => {
    const capture = vi.fn().mockRejectedValue({ status, code, message: 'private-provider-value' })
    const ctx = mountManual({ isZh, capture })
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    expect(q('[data-test="manual-archive-error"]')?.textContent).toBe(expected)
    expect(document.body.textContent).not.toContain('private-provider-value')
    expect(q('[data-test="manual-archive-status"]')).toBeNull()
    expect(ctx.completed).not.toHaveBeenCalled()
  })
  it.each([[true, '请点击“准备新归档”并重新创建一次'], [false, 'select “New archive” and create it again']])(
    'says how to unlock the table after an archive did not finish (zh %s)', async (isZh, expected) => {
      const capture = vi.fn(async (_sheet: string, requestId: string) => ({ requestId, generationId, state: 'incomplete' as const }))
      mountManual({ isZh, capture })
      await confirmManual()
      expect(q('[data-test="manual-archive-incomplete-hint"]')).toBeNull()
      q('[data-test="manual-archive-submit"]')!.click()
      await flush()
      expect(q('[data-test="manual-archive-incomplete-hint"]')?.textContent).toContain(expected)
      expect(q('[data-test="manual-archive-new"]')).not.toBeNull()
    })

  it('requires explicit confirmation and persists identity before POST without restoring data', async () => {
    const ctx = mountManual()
    await flush()
    expect(q('[data-test="manual-archive"]')?.textContent).toContain('Projects')
    expect((q('[data-test="manual-archive-submit"]') as HTMLButtonElement).disabled).toBe(true)
    expect(ctx.capture).not.toHaveBeenCalled()
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    const id = sessionStorage.getItem('metasheet.manual-archive.request:sheet_1')
    expect(ctx.capture.mock.calls).toEqual([['sheet_1', id]])
    expect(q('[data-test="manual-archive-status"]')?.textContent).toContain('available for recovery')
    expect(ctx.completed).toHaveBeenCalledTimes(1)
    expect(q('[data-test="manual-archive-submit"]')).toBeNull()
    q('[data-test="manual-archive-new"]')!.click()
    await flush()
    expect(sessionStorage.getItem('metasheet.manual-archive.request:sheet_1')).toBeNull()
    expect((q('[data-test="manual-archive-submit"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('reuses the original identity after ambiguous failure and reads it after remount', async () => {
    const capture = vi.fn().mockRejectedValueOnce(new Error('private-provider-path')).mockImplementation(async (_sheet, requestId) => ({ requestId, generationId, state: 'pending' }))
    const ctx = mountManual({ capture })
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    expect(q('[data-test="manual-archive-error"]')?.textContent).not.toContain('private-provider-path')
    const id = sessionStorage.getItem('metasheet.manual-archive.request:sheet_1')
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    expect(capture.mock.calls).toEqual([['sheet_1', id], ['sheet_1', id]])
    ctx.unmount()
    const fresh = mountManual()
    await flush()
    expect(fresh.read.mock.calls).toEqual([['sheet_1', id]])
    expect(fresh.capture).not.toHaveBeenCalled()
    expect(fresh.completed).not.toHaveBeenCalled()
  })

  it('ignores a completed response from the previous sheet', async () => {
    let finish!: (value: RecoveryArchiveCaptureStatus) => void
    const capture = vi.fn(() => new Promise<RecoveryArchiveCaptureStatus>((resolve) => { finish = resolve }))
    const ctx = mountManual({ capture })
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    ctx.sheet.value = 'sheet_2'
    await flush()
    finish({ requestId: '11111111-1111-4111-8111-111111111111', generationId, state: 'recoverable' })
    await flush()
    expect(ctx.completed).not.toHaveBeenCalled()
    expect(q('[data-test="manual-archive-status"]')).toBeNull()
    expect((q('[data-test="manual-archive-submit"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('does not submit when durable request identity cannot be saved', async () => {
    const ctx = mountManual()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    expect(ctx.capture).not.toHaveBeenCalled()
    expect(q('[data-test="manual-archive-error"]')).not.toBeNull()
  })

  it('does not treat cached identity as completion and discards another actor missing request', async () => {
    sessionStorage.setItem('metasheet.manual-archive.request:sheet_1', '11111111-1111-4111-8111-111111111111')
    const read = vi.fn().mockRejectedValue({ status: 404 })
    const ctx = mountManual({ read })
    await flush()
    expect(read).toHaveBeenCalledTimes(1)
    expect(ctx.completed).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('metasheet.manual-archive.request:sheet_1')).toBeNull()
    expect(q('[data-test="manual-archive-status"]')).toBeNull()
  })

  it('refreshes catalog once on pending completion, not on every successful reload', async () => {
    const id = '11111111-1111-4111-8111-111111111111'
    sessionStorage.setItem('metasheet.manual-archive.request:sheet_1', id)
    const read = vi.fn().mockResolvedValueOnce({ requestId: id, generationId, state: 'pending' })
      .mockResolvedValue({ requestId: id, generationId, state: 'recoverable' })
    const ctx = mountManual({ read })
    await flush()
    q('[data-test="manual-archive-refresh"]')!.click()
    await flush()
    expect(ctx.completed).toHaveBeenCalledTimes(1)
    q('[data-test="manual-archive-refresh"]')!.click()
    await flush()
    expect(ctx.completed).toHaveBeenCalledTimes(1)
    ctx.unmount()
    const fresh = mountManual({ read })
    await flush()
    expect(fresh.completed).not.toHaveBeenCalled()
    expect(q('[data-test="manual-archive-status"]')?.textContent).toContain('available for recovery')
  })

  it('removes stale recoverable status after authority is revoked on refresh', async () => {
    const id = '11111111-1111-4111-8111-111111111111'
    sessionStorage.setItem('metasheet.manual-archive.request:sheet_1', id)
    const read = vi.fn().mockResolvedValueOnce({ requestId: id, generationId, state: 'recoverable' })
      .mockRejectedValue({ status: 403 })
    mountManual({ read })
    await flush()
    expect(q('[data-test="manual-archive-status"]')).not.toBeNull()
    q('[data-test="manual-archive-refresh"]')!.click()
    await flush()
    expect(q('[data-test="manual-archive-status"]')).toBeNull()
    expect(q('[data-test="manual-archive-error"]')?.textContent).toContain('cannot archive')
  })
})

function mount(over: Partial<Record<string, unknown>> = {}) {
  const listCatalog = vi.fn(async () => catalog)
  const listJobs = vi.fn(async (): Promise<RecoveryArchiveJobPage> => ({ entries: [], nextCursor: null }))
  const previewArchive = vi.fn(async () => syncPreview())
  const executeArchive = vi.fn(async () => executeResult)
  const acceptJob = vi.fn(async () => jobSnapshot('planned'))
  const readJob = vi.fn(async () => jobSnapshot('applying', '2500'))
  const resumeJob = vi.fn(async () => jobSnapshot('planned', '2500'))
  const cancelJob = vi.fn(async () => jobSnapshot('abandoned_partial', '2500'))
  const effectiveListCatalog = (over.listCatalog as typeof listCatalog | undefined) ?? listCatalog
  const effectiveListJobs = (over.listJobs as typeof listJobs | undefined) ?? listJobs
  const effectivePreviewArchive = (over.previewArchive as typeof previewArchive | undefined) ?? previewArchive
  const effectiveExecuteArchive = (over.executeArchive as typeof executeArchive | undefined) ?? executeArchive
  const effectiveAcceptJob = (over.acceptJob as typeof acceptJob | undefined) ?? acceptJob
  const effectiveReadJob = (over.readJob as typeof readJob | undefined) ?? readJob
  const effectiveResumeJob = (over.resumeJob as typeof resumeJob | undefined) ?? resumeJob
  const effectiveCancelJob = (over.cancelJob as typeof cancelJob | undefined) ?? cancelJob
  const onExecuted = vi.fn()
  const onRefresh = vi.fn()
  const sheetId = ref('sheet_1')
  const visible = ref(true)
  const unmount = mountHost(() => h(RecoveryArchiveModal, {
    isZh: false,
    fields: [{ id: 'fld_1', name: 'Name' }, { id: 'fld_2', name: 'Status' }],
    selectedRecordIds: ['rec_1', 'rec_2'],
    onExecuted, onRefresh, ...over,
    visible: visible.value,
    sheetId: sheetId.value,
    listCatalog: effectiveListCatalog,
    listJobs: effectiveListJobs,
    previewArchive: effectivePreviewArchive,
    executeArchive: effectiveExecuteArchive,
    acceptJob: effectiveAcceptJob,
    readJob: effectiveReadJob,
    resumeJob: effectiveResumeJob,
    cancelJob: effectiveCancelJob,
  }))
  return {
    listCatalog: effectiveListCatalog,
    listJobs: effectiveListJobs,
    previewArchive: effectivePreviewArchive,
    executeArchive: effectiveExecuteArchive,
    acceptJob: effectiveAcceptJob,
    readJob: effectiveReadJob,
    resumeJob: effectiveResumeJob,
    cancelJob: effectiveCancelJob,
    onExecuted,
    onRefresh,
    sheetId,
    visible,
    unmount,
  }
}

describe('RecoveryArchiveModal', () => {
  it.each([
    [false, '7 archive evidence entries'],
    [true, '7 项归档证据'],
  ])('does not present coverage evidence as business record count (Chinese=%s)', async (isZh, expected) => {
    mount({ isZh })
    await flush()
    expect(q('.archive-recovery__entry-meta')?.textContent).toBe(expected)
  })
  it('shows the recovery point in the business timezone, 24-hour, to the second (客户反馈 2026-09-24 #4c follow-up)', async () => {
    mount()
    await flush()
    // recoveryPointAt 2026-08-29T00:00:00Z → 08:00 北京时间 (Asia/Shanghai default), whatever the browser zone.
    expect(q('.archive-recovery__entry-time')?.textContent?.trim()).toBe('2026-08-29 08:00:00')
  })
  it('wires manual completion to catalog rediscovery without starting a restore', async () => {
    const captureArchive = vi.fn(async (_sheet, requestId) => ({ requestId, generationId, state: 'recoverable' as const }))
    const readCapture = vi.fn(async (_sheet, requestId) => ({ requestId, generationId, state: 'recoverable' as const }))
    const ctx = mount({ captureArchive, readCapture, sheetName: 'Projects' })
    await flush()
    await confirmManual()
    q('[data-test="manual-archive-submit"]')!.click()
    await flush()
    expect(captureArchive).toHaveBeenCalledTimes(1)
    expect(ctx.listCatalog).toHaveBeenCalledTimes(2)
    expect(ctx.executeArchive).not.toHaveBeenCalled()
    expect(ctx.acceptJob).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(q('[data-test="manual-archive-status"]')?.textContent).toContain('available for recovery'))
  })
  it.each([
    ['RECOVERY_ARCHIVE_CATALOG_DISABLED', 'Archive recovery is not enabled.'],
    ['RECOVERY_ARCHIVE_PREVIEW_DISABLED', 'Archive recovery is not enabled.'],
    ['RECOVERY_ARCHIVE_RESTORE_JOB_DISABLED', 'Archive recovery is not enabled.'],
    ['RECOVERY_ARCHIVE_RUNTIME_UNAVAILABLE', 'The archive recovery service is not ready.'],
    ['RECOVERY_ARCHIVE_PREVIEW_RUNTIME_UNAVAILABLE', 'The archive recovery service is not ready.'],
    ['RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE', 'Archive recovery is not enabled for this sheet. Ask a platform administrator to enable it here.'],
    ['RECOVERY_ARCHIVE_PREVIEW_SUBSTRATE_INVALID', 'Archive recovery data is currently unavailable.'],
    ['RECOVERY_ARCHIVE_CATALOG_PERSISTENCE_INVALID', 'Archive recovery data is currently unavailable.'],
    ['RECOVERY_ARCHIVE_RESTORE_JOB_PERSISTENCE_INVALID', 'Archive recovery data is currently unavailable.'],
    ['UNRECOGNIZED_DISABLED', 'Archive recovery is currently unavailable.'],
  ])('classifies %s without rendering raw server evidence', async (code, expected) => {
    const props = mount({ listJobs: vi.fn().mockRejectedValue({ status: 503, code, message: 'PRIVATE_PROVIDER_DETAIL' }) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe(expected)
    expect(document.body.textContent).not.toContain('PRIVATE_PROVIDER_DETAIL')
    expect(document.body.textContent).not.toContain(code)
    expect(props.listCatalog).not.toHaveBeenCalled()
    expect(props.executeArchive).not.toHaveBeenCalled()
    expect(props.acceptJob).not.toHaveBeenCalled()
  })

  const scopeMissing = { status: 503, code: 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE' }
  const enableScopeInUi = async () => {
    const confirm = q('[data-test="archive-recovery-scope-confirm"]') as HTMLInputElement
    confirm.checked = true
    confirm.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    q('[data-test="archive-recovery-scope-enable"]')!.click()
    // Enable, job discovery and the catalog load follow one another.
    await flush()
    await flush()
  }

  it('lets a platform administrator enable one sheet after confirming, then loads its recovery points', async () => {
    const listJobs = vi.fn().mockRejectedValueOnce(scopeMissing).mockResolvedValue({ entries: [], nextCursor: null })
    const enableScope = vi.fn(async () => 'enabled' as const)
    const ctx = mount({ listJobs, enableScope, readScope: vi.fn(async () => 'available' as const), sheetName: 'Projects' })
    await flush()
    expect(q('[data-test="archive-recovery-scope-setup"]')?.textContent).toContain('Projects')
    expect((q('[data-test="archive-recovery-scope-enable"]') as HTMLButtonElement).disabled).toBe(true)
    await enableScopeInUi()
    expect(enableScope.mock.calls).toEqual([['sheet_1']])
    expect(ctx.listCatalog).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-scope-setup"]')).toBeNull()
    expect(q(`[data-test="archive-recovery-entry-${generationId}"]`)).not.toBeNull()
  })

  it('does not claim that nothing was written when the scope of a partly applied job is withdrawn', async () => {
    const active = jobSnapshot('paused_retryable', '2500')
    mount({
      listJobs: vi.fn(async () => ({ entries: [active], nextCursor: null })),
      resumeJob: vi.fn().mockRejectedValue(scopeMissing),
    })
    await flush()
    expect(q('[data-test="archive-recovery-job-paused-hint"]')?.textContent).toContain('handed off or submitted for approval')
    q('[data-test="archive-recovery-job-resume"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    const text = q('[data-test="archive-recovery-job-error"]')?.textContent
    expect(text).toContain('Anything already written stays')
    expect(text).not.toContain('no data was changed')
  })

  it('sends anyone but a platform administrator to one', async () => {
    const readScope = vi.fn().mockRejectedValue({ status: 403, code: 'FORBIDDEN' })
    mount({ listJobs: vi.fn().mockRejectedValue(scopeMissing), readScope, enableScope: vi.fn() })
    await flush()
    expect(readScope).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-scope-setup"]')).toBeNull()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toContain('Ask a platform administrator')
  })

  it.each([
    ['setup is switched off', () => Promise.reject({ status: 503, code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED' }), 'enabling is switched off'],
    ['the sheet does not qualify', () => Promise.resolve('unsupported'), 'does not qualify'],
    ['its pull columns are not locked', () => Promise.resolve('unlocked'), 'run the options sync'],
  ])('tells an administrator why nothing can be enabled when %s', async (_label, answer, expected) => {
    mount({ listJobs: vi.fn().mockRejectedValue(scopeMissing), readScope: vi.fn(answer), enableScope: vi.fn() })
    await flush()
    expect(q('[data-test="archive-recovery-scope-setup"]')?.textContent).toContain(expected)
    expect(q('[data-test="archive-recovery-scope-enable"]')).toBeNull()
    // It would send the administrator to themselves.
    expect(q('[data-test="archive-recovery-discovery-error"]')).toBeNull()
  })

  it('explains a stale sheet scope without offering to enable it again', async () => {
    mount({ listJobs: vi.fn().mockRejectedValue(scopeMissing), readScope: vi.fn(async () => 'invalid' as const), enableScope: vi.fn() })
    await flush()
    expect(q('[data-test="archive-recovery-scope-setup"]')?.textContent).toContain('cannot be enabled again here')
    expect(q('[data-test="archive-recovery-scope-enable"]')).toBeNull()
  })

  it.each([
    [new Error('socket closed'), 'Could not confirm whether it was enabled.'],
    [{ status: 409, code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED' }, 'does not qualify'],
    [{ status: 409, code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED' }, 'run the options sync'],
    [{ status: 409, code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED' }, 'cannot be enabled again here'],
    [{ status: 503, code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_DISABLED' }, 'enabling is switched off'],
  ])('does not report success when enabling fails: %#', async (failure, expected) => {
    const listJobs = vi.fn().mockRejectedValue(scopeMissing)
    mount({ listJobs, readScope: vi.fn(async () => 'available' as const), enableScope: vi.fn().mockRejectedValue(failure) })
    await flush()
    await enableScopeInUi()
    expect(q('[data-test="archive-recovery-scope-setup"]')?.textContent).toContain(expected)
    expect(listJobs).toHaveBeenCalledTimes(1)
  })

  it('does not carry a setup offer from one sheet to the next', async () => {
    let answer!: (state: 'available') => void
    const readScope = vi.fn(() => new Promise<'available'>((resolve) => { answer = resolve }))
    const listJobs = vi.fn().mockRejectedValueOnce(scopeMissing).mockResolvedValue({ entries: [], nextCursor: null })
    const ctx = mount({ listJobs, readScope, enableScope: vi.fn() })
    await flush()
    ctx.sheetId.value = 'sheet_2'
    await flush()
    answer('available')
    await flush()
    expect(q('[data-test="archive-recovery-scope-setup"]')).toBeNull()
  })

  it.each([
    [401, 'Sign in again to access archive recovery.'],
    [403, 'You do not have archive recovery permission.'],
    [404, 'The recovery point or job was not found.'],
    [409, 'Recovery state changed. Refresh and try again.'],
  ])('preserves HTTP %s precedence over an archive diagnostic', async (status, expected) => {
    mount({ listJobs: vi.fn().mockRejectedValue({ status, code: 'RECOVERY_ARCHIVE_CATALOG_DISABLED' }) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe(expected)
  })

  it('#6867: a gateway-rewritten failure keeps the modal copy and adds the interception notice with time and request id', async () => {
    const at = new Date(2026, 11, 5, 8, 30, 0)
    const rewritten = createGatewayInterferenceError({
      status: 500, reason: 'nul-padded-body', requestId: 'web-req-1', at, isZh: false,
    })
    mount({ isZh: true, listJobs: vi.fn().mockRejectedValue(rewritten) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe(
      '归档恢复请求失败。 请求可能被网络安全设备拦截，请联系网络管理员（时间：2026-12-05 08:30:00；请求 ID：web-req-1）',
    )
  })

  it('#6867: a gateway-rewritten 404 is not reported as a missing recovery point', async () => {
    const rewritten = createGatewayInterferenceError({
      status: 404, reason: 'rewritten-error-page', requestId: 'web-req-2', responseRequestId: 'waf-9', isZh: false,
    })
    mount({ listJobs: vi.fn().mockRejectedValue(rewritten) })
    await flush()
    const text = q('[data-test="archive-recovery-discovery-error"]')?.textContent ?? ''
    expect(text.startsWith('Archive recovery request failed. The request may have been blocked by a network security device.')).toBe(true)
    expect(text).toContain('Request ID: web-req-2; ID returned by the network device: waf-9')
    expect(text).not.toContain('was not found')
  })

  it('does not classify arbitrary code substrings as archive readiness facts', async () => {
    mount({ listJobs: vi.fn().mockRejectedValue({ code: 'HOST_PRIVATE_UNAVAILABLE', message: 'PRIVATE_PROVIDER_DETAIL' }) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe('Archive recovery request failed.')
  })

  it('shows localized disabled copy and an accessible read-only refresh control', async () => {
    mount({ isZh: true, listJobs: vi.fn().mockRejectedValue({ status: 503, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_DISABLED' }) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe('归档恢复尚未启用。')
    const refresh = q('[data-test="archive-recovery-recheck"]')!
    expect(refresh.getAttribute('aria-label')).toBe('重新检查归档恢复')
    expect(refresh.getAttribute('title')).toBe('重新检查归档恢复')
  })

  it('rechecks discovery after failure, serializes clicks, and never starts a recovery write', async () => {
    let resolveRetry!: (value: RecoveryArchiveJobPage) => void
    const listJobs = vi.fn()
      .mockRejectedValueOnce({ status: 503, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_DISABLED' })
      .mockImplementationOnce(() => new Promise<RecoveryArchiveJobPage>((resolve) => { resolveRetry = resolve }))
    const props = mount({ listJobs })
    await flush()
    const refresh = q('[data-test="archive-recovery-recheck"]') as HTMLButtonElement
    refresh.click()
    refresh.click()
    await flush()
    expect(refresh.disabled).toBe(true)
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect(props.listCatalog).not.toHaveBeenCalled()
    resolveRetry({ entries: [jobSnapshot('paused_retryable')], nextCursor: null })
    await flush()
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Paused and resumable')
    expect(props.listCatalog).not.toHaveBeenCalled()
    expect(props.previewArchive).not.toHaveBeenCalled()
    expect(props.executeArchive).not.toHaveBeenCalled()
    expect(props.acceptJob).not.toHaveBeenCalled()
    expect(props.resumeJob).not.toHaveBeenCalled()
    expect(props.cancelJob).not.toHaveBeenCalled()
  })

  it('rechecks jobs before retrying a failed catalog and distinguishes an empty result', async () => {
    const listCatalog = vi.fn().mockRejectedValueOnce({ status: 503, code: 'RECOVERY_ARCHIVE_CATALOG_PERSISTENCE_INVALID' })
      .mockResolvedValueOnce({ entries: [], nextCursor: null })
    const props = mount({ listCatalog })
    await flush()
    expect(q('[data-test="archive-recovery-catalog-error"]')?.textContent).toBe('Archive recovery data is currently unavailable.')
    ;(q('[data-test="archive-recovery-recheck"]') as HTMLButtonElement).click()
    await flush()
    expect(props.listJobs).toHaveBeenCalledTimes(2)
    expect(listCatalog).toHaveBeenCalledTimes(2)
    expect(props.listJobs.mock.invocationCallOrder[1]).toBeLessThan(listCatalog.mock.invocationCallOrder[1])
    expect(q('[data-test="archive-recovery-empty"]')?.textContent).toBe('No archive recovery points are available.')
    expect(q('[data-test="archive-recovery-catalog-error"]')).toBeFalsy()
  })

  it('invalidates an executable preview and confirmation before rediscovering a job', async () => {
    const listJobs = vi.fn().mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValueOnce({ entries: [jobSnapshot('planned')], nextCursor: null })
    const props = mount({ listJobs })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-recheck"]') as HTMLButtonElement).click()
    await flush()
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-preview-area"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Queued')
    expect(props.executeArchive).not.toHaveBeenCalled()
  })

  it('discards an old refresh reply after switching sheets', async () => {
    let resolveRetry!: (page: RecoveryArchiveJobPage) => void
    const listJobs = vi.fn().mockRejectedValueOnce({ status: 503 })
      .mockImplementationOnce(() => new Promise<RecoveryArchiveJobPage>((resolve) => { resolveRetry = resolve }))
      .mockResolvedValue({ entries: [], nextCursor: null })
    const props = mount({ listJobs })
    await flush()
    ;(q('[data-test="archive-recovery-recheck"]') as HTMLButtonElement).click()
    await flush()
    props.sheetId.value = 'sheet_2'
    await flush()
    resolveRetry({ entries: [jobSnapshot('planned')], nextCursor: null })
    await flush()
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
    expect(props.listCatalog).toHaveBeenCalledTimes(1)
    expect(props.listCatalog).toHaveBeenCalledWith('sheet_2', { limit: 50 })
    expect(props.acceptJob).not.toHaveBeenCalled()
  })

  it('ignores a late catalog error after closing and reopens through job discovery', async () => {
    let rejectCatalog!: (error: unknown) => void
    const listCatalog = vi.fn().mockImplementationOnce(() => new Promise<RecoveryArchiveCatalogPage>((_resolve, reject) => { rejectCatalog = reject }))
      .mockResolvedValueOnce({ entries: [], nextCursor: null })
    const props = mount({ listCatalog })
    await flush()
    expect((q('[data-test="archive-recovery-recheck"]') as HTMLButtonElement).disabled).toBe(true)
    ;(q('.archive-recovery__close') as HTMLButtonElement).click()
    await flush()
    rejectCatalog({ status: 503, code: 'RECOVERY_ARCHIVE_CATALOG_PERSISTENCE_INVALID' })
    await flush()
    expect(q('[data-test="archive-recovery-catalog-error"]')).toBeFalsy()
    props.visible.value = false
    await flush()
    props.visible.value = true
    await flush()
    expect(props.listJobs).toHaveBeenCalledTimes(2)
    expect(q('[data-test="archive-recovery-empty"]')?.textContent).toBe('No archive recovery points are available.')
  })

  it('rediscovers the newest durable job after a full reload and resumes status polling without an action', async () => {
    vi.useFakeTimers()
    const listJobs = vi.fn(async (): Promise<RecoveryArchiveJobPage> => ({
      entries: [jobSnapshot('applying', '2500')],
      nextCursor: null,
    }))
    const readJob = vi.fn(async () => jobSnapshot('applying', '5000'))
    const props = mount({ listJobs, readJob })
    await flush()

    expect(listJobs).toHaveBeenCalledWith('sheet_1', { limit: 1 })
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Applying')
    expect(q('[data-test="archive-recovery-empty"]')).toBeFalsy()
    expect(props.acceptJob).not.toHaveBeenCalled()
    expect(props.resumeJob).not.toHaveBeenCalled()
    expect(props.cancelJob).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(readJob).toHaveBeenCalledWith('sheet_1', '55555555-5555-4555-8555-555555555555')
  })

  it('does not apply a stale job-discovery response after changing sheets', async () => {
    let resolveSheetOne!: (page: RecoveryArchiveJobPage) => void
    const listJobs = vi.fn((sheetId: string): Promise<RecoveryArchiveJobPage> => {
      if (sheetId === 'sheet_1') {
        return new Promise((resolve) => { resolveSheetOne = resolve })
      }
      return Promise.resolve({ entries: [], nextCursor: null })
    })
    const props = mount({ listJobs })
    await flush()

    props.sheetId.value = 'sheet_2'
    await flush()
    resolveSheetOne({ entries: [jobSnapshot('applying', '2500')], nextCursor: null })
    await flush()

    expect(listJobs).toHaveBeenCalledWith('sheet_2', { limit: 1 })
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()

    props.sheetId.value = 'sheet_1'
    await flush()
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
  })

  it('blocks catalog and actions when durable-job discovery fails', async () => {
    const listJobs = vi.fn(async (): Promise<RecoveryArchiveJobPage> => {
      throw { status: 503 }
    })
    const props = mount({ listJobs })
    await flush()

    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe('Archive recovery is currently unavailable.')
    expect(props.listCatalog).not.toHaveBeenCalled()
    expect(q(`[data-test="archive-recovery-entry-${generationId}"]`)).toBeFalsy()
    expect(props.previewArchive).not.toHaveBeenCalled()
    expect(props.acceptJob).not.toHaveBeenCalled()
  })

  it('does not cache a late discovery response after the modal closes', async () => {
    let resolveDiscovery!: (page: RecoveryArchiveJobPage) => void
    const listJobs = vi.fn(() => new Promise<RecoveryArchiveJobPage>((resolve) => { resolveDiscovery = resolve }))
    mount({ listJobs })
    await flush()

    ;(q('.archive-recovery__close') as HTMLButtonElement).click()
    await flush()
    resolveDiscovery({ entries: [jobSnapshot('applying', '2500')], nextCursor: null })
    await flush()

    expect(listJobs).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
  })

  it('does not schedule polling from a late discovery response after unmount', async () => {
    vi.useFakeTimers()
    let resolveDiscovery!: (page: RecoveryArchiveJobPage) => void
    const listJobs = vi.fn(() => new Promise<RecoveryArchiveJobPage>((resolve) => { resolveDiscovery = resolve }))
    const readJob = vi.fn(async () => jobSnapshot('applying', '5000'))
    const props = mount({ listJobs, readJob })
    await flush()

    props.unmount()
    resolveDiscovery({ entries: [jobSnapshot('applying', '2500')], nextCursor: null })
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()

    expect(readJob).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'])('does not restart job polling after unmount on a late read %s', async (outcome) => {
    vi.useFakeTimers()
    let resolveRead!: (snapshot: RecoveryArchiveJobSnapshot) => void
    let rejectRead!: (error: unknown) => void
    const readJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve, reject) => {
      resolveRead = resolve
      rejectRead = reject
    }))
    const props = mount({
      listJobs: vi.fn(async () => ({ entries: [jobSnapshot('planned')], nextCursor: null })),
      readJob,
    })
    await flush()
    ;(q('[data-test="archive-recovery-job-refresh"]') as HTMLButtonElement).click()
    await flush()
    expect(readJob).toHaveBeenCalledTimes(1)
    props.unmount()
    if (outcome === 'success') resolveRead(jobSnapshot('applying', '2500'))
    else rejectRead(new Error('private-provider-error'))
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(readJob).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(props.cancelJob).not.toHaveBeenCalled()
  })

  it('does not restart job polling when async acceptance arrives after unmount', async () => {
    vi.useFakeTimers()
    let resolveAccept!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { resolveAccept = resolve }))
    const props = mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()
    expect(acceptJob).toHaveBeenCalledTimes(1)
    props.unmount()
    resolveAccept(jobSnapshot('planned'))
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(props.readJob).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    expect(props.cancelJob).not.toHaveBeenCalled()
  })

  it('executes only a server-executable whole-sheet preview after explicit confirmation', async () => {
    const props = mount()
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-mode-reset"]') as HTMLButtonElement).click()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()

    expect(props.previewArchive).toHaveBeenCalledWith('sheet_1', {
      generationId, mode: 'reset', scope: { kind: 'whole_sheet' },
    })
    const executeButton = q('[data-test="archive-recovery-execute"]') as HTMLButtonElement
    expect(executeButton.disabled).toBe(true)
    expect(document.body.textContent).not.toContain('server-preview-identity')

    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    executeButton.click()
    await flush()

    expect(props.executeArchive).toHaveBeenCalledWith('sheet_1', {
      previewIdentity: 'server-preview-identity', scope: { kind: 'whole_sheet' },
    })
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-result"]')?.textContent).toContain('1 reverted, 1 restored, 1 deleted')
  })

  it('accepts an executable async preview as a durable job and never calls sync execute', async () => {
    const acceptJob = vi.fn(async () => jobSnapshot('planned'))
    const props = mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()

    expect(q('[data-test="archive-recovery-async-required"]')).toBeTruthy()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()

    expect(acceptJob).toHaveBeenCalledWith('sheet_1', 'server-async-identity')
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Queued')
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toContain('0 / 6001')
    expect(props.executeArchive).not.toHaveBeenCalled()
  })

  async function submitPreview() {
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    q('[data-test="archive-recovery-execute"]')!.click()
    await flush()
  }

  it('keeps a late async acceptance bound to its originating sheet', async () => {
    let resolveAccept!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { resolveAccept = resolve }))
    const props = mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob })
    await submitPreview()

    props.sheetId.value = 'sheet_2'
    await flush()
    resolveAccept(jobSnapshot('planned'))
    await flush()

    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
    expect(props.onExecuted).not.toHaveBeenCalled()

    props.sheetId.value = 'sheet_1'
    await flush()
    expect(q('[data-test="archive-recovery-job"]')).toBeTruthy()
    expect(props.readJob).toHaveBeenCalledWith('sheet_1', '55555555-5555-4555-8555-555555555555')
  })

  it.each(['same', 'different'])('keeps the rediscovered job during cancellation when a late accept returns the %s job', async (identity) => {
    vi.useFakeTimers()
    const accepted = jobSnapshot('planned')
    const active = {
      ...jobSnapshot('applying', '2500'), rowVersion: '4',
      jobId: identity === 'same' ? accepted.jobId : '66666666-6666-4666-8666-666666666666',
    }
    let resolveAccept!: (snapshot: RecoveryArchiveJobSnapshot) => void
    let rejectCancel!: (error: unknown) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { resolveAccept = resolve }))
    const cancelJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((_, reject) => { rejectCancel = reject }))
    const readJob = vi.fn(async () => active)
    const listJobs = vi.fn()
      .mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValueOnce({ entries: [active], nextCursor: null })
    const props = mount({ previewArchive: async () => asyncPreview(), acceptJob, listJobs, readJob, cancelJob })
    await submitPreview()

    props.sheetId.value = 'sheet_2'
    await flush()
    props.sheetId.value = 'sheet_1'
    await flush()
    q('[data-test="archive-recovery-job-cancel"]')!.click()
    expect(cancelJob).toHaveBeenCalledWith('sheet_1', active.jobId)
    resolveAccept(accepted)
    await flush()
    rejectCancel({ status: 409, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY' })
    await flush()
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toContain('sheet is busy')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(readJob.mock.calls).toEqual([['sheet_1', active.jobId]])
    expect(cancelJob).toHaveBeenCalledTimes(1)
    readJob.mockResolvedValueOnce({ ...active, state: 'done', completedCount: '6001', terminalAt: '2026-08-29T01:00:00.000Z' })
    listJobs.mockResolvedValueOnce({ entries: [accepted], nextCursor: null })
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(listJobs).toHaveBeenCalledTimes(identity === 'different' ? 4 : 3)
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe(identity === 'different' ? 'Queued' : 'Completed')
    expect(q('[data-test="archive-recovery-job-error"]')).toBeFalsy()
    if (identity === 'different') {
      readJob.mockResolvedValueOnce(accepted)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(readJob).toHaveBeenLastCalledWith('sheet_1', accepted.jobId)
    }
    expect(cancelJob).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('rechecks after acceptance when returning too early to see the new job (previous terminal=%s)', async (hasPrevious) => {
    vi.useFakeTimers()
    const previous = { ...jobSnapshot('done', '6001'), jobId: '66666666-6666-4666-8666-666666666666' }
    const latest = jobSnapshot('applying', '2500')
    const olderPage = { entries: hasPrevious ? [previous] : [], nextCursor: null }
    const listJobs = vi.fn()
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce({ entries: [latest], nextCursor: null })
    let resolveAccept!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { resolveAccept = resolve }))
    const props = mount({ previewArchive: async () => asyncPreview(), listJobs, acceptJob })
    await flush()
    if (hasPrevious) q('[data-test="archive-recovery-new"]')!.click()
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await flush()
    props.sheetId.value = 'sheet_1'
    await flush()
    expect(listJobs).toHaveBeenCalledTimes(3)
    resolveAccept(jobSnapshot('planned'))
    await flush()
    expect(listJobs).toHaveBeenCalledTimes(4)
    expect(listJobs).toHaveBeenLastCalledWith('sheet_1', { limit: 1 })
    expect(props.onExecuted).toHaveBeenCalledTimes(hasPrevious ? 1 : 0)
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(props.readJob).toHaveBeenCalledWith('sheet_1', latest.jobId)
    expect(acceptJob).toHaveBeenCalledTimes(1)
  })

  it.each(['async', 'sync'])('blocks another %s submission only on the sheet with a pending acceptance', async (kind) => {
    const previewArchive = vi.fn()
      .mockResolvedValueOnce(asyncPreview())
      .mockResolvedValueOnce(kind === 'async' ? asyncPreview() : syncPreview())
    let resolveAccept!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { resolveAccept = resolve }))
    const props = mount({ previewArchive, acceptJob })
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await flush()
    props.sheetId.value = 'sheet_1'
    await flush()
    await submitPreview()
    const submit = q('[data-test="archive-recovery-execute"]') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    submit.dispatchEvent(new MouseEvent('click'))
    await flush()
    expect(acceptJob).toHaveBeenCalledTimes(1)
    expect(props.executeArchive).not.toHaveBeenCalled()
    props.listJobs.mockResolvedValueOnce({ entries: [jobSnapshot('applying', '2500')], nextCursor: null })
    resolveAccept(jobSnapshot('planned'))
    await flush()
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
  })

  it('allows submission on another sheet while the first acceptance is pending', async () => {
    let finish!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((resolve) => { finish = resolve }))
    const previewArchive = vi.fn().mockResolvedValueOnce(asyncPreview()).mockResolvedValueOnce(syncPreview())
    const props = mount({ previewArchive, acceptJob })
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await submitPreview()
    expect(props.executeArchive).toHaveBeenCalledWith('sheet_2', expect.anything())
    finish(jobSnapshot('planned'))
    await flush()
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-result"]')).toBeTruthy()
  })

  it('does not apply a late synchronous result to a different sheet', async () => {
    let resolveExecute!: (result: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>((resolve) => { resolveExecute = resolve }))
    const props = mount({ executeArchive })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()

    props.sheetId.value = 'sheet_2'
    await flush()
    resolveExecute(executeResult)
    await flush()

    expect(props.onExecuted).not.toHaveBeenCalled()
    expect(q('[data-test="archive-recovery-result"]')).toBeFalsy()
  })

  it('blocks a second restore after leaving and returning, then reports the first one when it completes', async () => {
    let finish!: (result: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>((resolve) => { finish = resolve }))
    const previewArchive = vi.fn(async () => syncPreview()).mockResolvedValueOnce(syncPreview()).mockResolvedValueOnce(asyncPreview())
    const props = mount({ executeArchive, previewArchive })
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await flush()
    props.sheetId.value = 'sheet_1'
    await flush()
    await submitPreview()
    const submit = q('[data-test="archive-recovery-execute"]') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    submit.dispatchEvent(new MouseEvent('click'))
    await flush()
    expect(executeArchive).toHaveBeenCalledTimes(1)
    expect(props.acceptJob).not.toHaveBeenCalled()

    finish(executeResult)
    await flush()
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-result"]')).toBeTruthy()
    // The preview made while the restore was running is stale.
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    await submitPreview()
    expect(executeArchive).toHaveBeenCalledTimes(2)
  })

  it('does not block another sheet while a synchronous restore is pending', async () => {
    let finish!: (result: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(async () => executeResult)
      .mockImplementationOnce(() => new Promise<RecoveryArchiveExecuteResult>((resolve) => { finish = resolve }))
    const props = mount({ executeArchive })
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await submitPreview()
    expect(executeArchive).toHaveBeenLastCalledWith('sheet_2', expect.anything())
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    finish(executeResult)
    await flush()
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no response', { status: 0, code: 'NETWORK_UNAVAILABLE', message: 'PRIVATE_DETAIL' }],
    ['an internal error', { status: 500, code: 'INTERNAL_ERROR', message: 'PRIVATE_DETAIL' }],
    ['a request timeout', { status: 408 }],
    ['an unreadable success response', new Error('PRIVATE_DETAIL')],
    ['a gateway-rewritten 403', createGatewayInterferenceError({ status: 403, reason: 'rewritten-error-page', requestId: 'web-req-3', isZh: false })],
  ])('does not report a synchronous restore as failed after %s, refreshes the sheet and never resends', async (_name, error) => {
    const executeArchive = vi.fn().mockRejectedValue(error)
    const props = mount({ executeArchive })
    await submitPreview()
    expect(q('[data-test="archive-recovery-unconfirmed"]')?.textContent).toContain('Could not confirm whether the recovery ran.')
    expect(document.body.textContent).not.toContain('PRIVATE_DETAIL')
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(props.onRefresh).toHaveBeenCalledTimes(1)
    expect(props.onExecuted).not.toHaveBeenCalled()
    expect(executeArchive).toHaveBeenCalledTimes(1)

    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-execute"]')).toBeTruthy()
  })

  it.each([
    [409, 'PREVIEW_IDENTITY_INVALID', 'Recovery state changed. Refresh and try again.'],
    [409, 'RECOVERY_IN_PROGRESS', 'Another recovery or archive task is running on this sheet. Try again shortly.'],
    [409, 'RECORD_LOCKED', 'A record in this recovery is locked, so nothing was written. Unlock it, then preview again.'],
    [409, 'RECOVERY_TRUST_REQUIRED', 'The safety checks required for recovery are not ready, so nothing was written. Retrying will not help. Ask an administrator to check the recovery safety setup, then preview again.'],
    [403, 'FORBIDDEN', 'You do not have archive recovery permission.'],
    [503, 'RECOVERY_ARCHIVE_PREVIEW_DISABLED', 'Archive recovery is not enabled.'],
    [503, 'RECOVERY_ARCHIVE_RUNTIME_UNAVAILABLE', 'The archive recovery service is not ready.'],
  ])('keeps a definite refusal (%s %s) as a plain failure', async (status, code, expected) => {
    const props = mount({ executeArchive: vi.fn().mockRejectedValue({ status, code }) })
    await submitPreview()
    expect(q('[data-test="archive-recovery-preview-error"]')?.textContent).toBe(expected)
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
    expect(props.onRefresh).not.toHaveBeenCalled()
  })

  it('keeps an unconfirmed restore notice with its own sheet', async () => {
    let fail!: (error: unknown) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>((_, reject) => { fail = reject }))
    const props = mount({ executeArchive })
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await flush()
    fail({ status: 0 })
    await flush()
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
    expect(props.onRefresh).not.toHaveBeenCalled()
    props.sheetId.value = 'sheet_1'
    await flush()
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeTruthy()
  })

  it('finds the accepted job when the acceptance response is lost', async () => {
    const listJobs = vi.fn().mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValue({ entries: [jobSnapshot('applying', '2500')], nextCursor: null })
    const acceptJob = vi.fn().mockRejectedValue({ status: 0 })
    mount({ previewArchive: async () => asyncPreview(), listJobs, acceptJob })
    await submitPreview()
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
    expect(acceptJob).toHaveBeenCalledTimes(1)
  })

  it('does not present an earlier completed job as the outcome of a lost acceptance', async () => {
    const listJobs = vi.fn(async () => ({ entries: [jobSnapshot('done', '6001')], nextCursor: null }))
    const props = mount({ previewArchive: async () => asyncPreview(), listJobs, acceptJob: vi.fn().mockRejectedValue({ status: 502 }) })
    await flush()
    q('[data-test="archive-recovery-new"]')!.click()
    await submitPreview()
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-unconfirmed"]')?.textContent).toContain('Could not confirm whether the recovery job was created.')
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
  })

  const earlierJob = (): RecoveryArchiveJobSnapshot => ({ ...jobSnapshot('done', '6001'), jobId: '66666666-6666-4666-8666-666666666666' })
  const jobsOnFirstSheet = () => {
    let current: RecoveryArchiveJobSnapshot = earlierJob()
    const listJobs = vi.fn(async (sheetId: string): Promise<RecoveryArchiveJobPage> => ({
      entries: sheetId === 'sheet_1' ? [current] : [], nextCursor: null,
    }))
    return { listJobs, appear: (job: RecoveryArchiveJobSnapshot) => { current = job } }
  }
  const lookAgain = async (props: ReturnType<typeof mount>, path: string) => {
    if (path === 'recheck') q('[data-test="archive-recovery-recheck"]')!.click()
    else if (path === 'reopen') {
      props.visible.value = false
      await flush()
      props.visible.value = true
    } else {
      props.sheetId.value = 'sheet_2'
      await flush()
      props.sheetId.value = 'sheet_1'
    }
    await flush()
  }

  it.each(['recheck', 'reopen', 'switch sheets'])('never passes the earlier job off as the lost one, and offers to cancel the new job (%s)', async (path) => {
    const jobs = jobsOnFirstSheet()
    const props = mount({
      previewArchive: async () => asyncPreview(), listJobs: jobs.listJobs, acceptJob: vi.fn().mockRejectedValue({ status: 0 }),
      readJob: vi.fn(async () => jobSnapshot('applying', '2500')),
    })
    await flush()
    q('[data-test="archive-recovery-new"]')!.click()
    await submitPreview()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await lookAgain(props, path)
      expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
      expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeTruthy()
    }
    // A preview does not tell whether the job exists, so it settles nothing.
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeTruthy()

    jobs.appear(jobSnapshot('applying', '2500'))
    await lookAgain(props, path)
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
    q('[data-test="archive-recovery-job-cancel"]')!.click()
    await flush()
    expect(props.cancelJob).toHaveBeenCalledWith('sheet_1', jobSnapshot('applying').jobId)
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
  })

  it.each(['reopen', 'switch sheets'])('shows a job started elsewhere instead of the finished one it still remembers (%s)', async (path) => {
    const jobs = jobsOnFirstSheet()
    const props = mount({ listJobs: jobs.listJobs })
    await flush()
    await lookAgain(props, path)
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Completed')

    jobs.appear(jobSnapshot('applying', '2500'))
    await lookAgain(props, path)
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    expect(q('[data-test="archive-recovery-job-cancel"]')).toBeTruthy()
    // The finished job is reported once, however often it is found again.
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
  })

  it('does not show the earlier job when returning before the acceptance fails', async () => {
    const jobs = jobsOnFirstSheet()
    let fail!: (error: unknown) => void
    const acceptJob = vi.fn(() => new Promise<RecoveryArchiveJobSnapshot>((_, reject) => { fail = reject }))
    const props = mount({ previewArchive: async () => asyncPreview(), listJobs: jobs.listJobs, acceptJob })
    await flush()
    q('[data-test="archive-recovery-new"]')!.click()
    await submitPreview()
    await lookAgain(props, 'switch sheets')
    expect(q('[data-test="archive-recovery-job"]')).toBeFalsy()
    jobs.appear(jobSnapshot('planned'))
    fail({ status: 0 })
    await flush()
    expect(q('[data-test="archive-recovery-job-cancel"]')).toBeTruthy()
    expect(acceptJob).toHaveBeenCalledTimes(1)
  })

  it('shows the earlier job again after a definite refusal', async () => {
    const jobs = jobsOnFirstSheet()
    const props = mount({
      previewArchive: async () => asyncPreview(), listJobs: jobs.listJobs, acceptJob: vi.fn().mockRejectedValue({ status: 409 }),
    })
    await flush()
    q('[data-test="archive-recovery-new"]')!.click()
    await submitPreview()
    await lookAgain(props, 'recheck')
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Completed')
    expect(q('[data-test="archive-recovery-unconfirmed"]')).toBeFalsy()
  })

  const otherPoint = { ...catalog.entries[0], generationId: '11111111-1111-4111-8111-111111111111', recoveryPointAt: '2026-08-28T00:00:00Z' }
  it('names the recovery point of a late result instead of showing it as the newly selected one', async () => {
    let finish!: (value: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>(resolve => { finish = resolve }))
    const props = mount({ executeArchive, listCatalog: vi.fn(async () => ({ entries: [...catalog.entries, otherPoint], nextCursor: null })) })
    await submitPreview()
    await lookAgain(props, 'switch sheets')
    q(`[data-test="archive-recovery-entry-${otherPoint.generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    finish(executeResult)
    await flush()
    expect(q('[data-test="archive-recovery-result"]')?.textContent).toContain('Recovery point 2026-08-29 08:00:00 completed: 1 reverted')
    expect(q('[data-test="archive-recovery-preview-area"] [data-test="archive-recovery-result"]')).toBeFalsy()
    // The preview of the other point was made against data the restore has since changed.
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    q(`[data-test="archive-recovery-entry-${otherPoint.generationId}"]`)!.click()
    await flush()
    expect(q('[data-test="archive-recovery-result"]')).toBeFalsy()
  })

  it('reports a restore that finished while another sheet was open, on its own sheet only', async () => {
    let finish!: (value: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>(resolve => { finish = resolve }))
    const props = mount({ executeArchive })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    const records = document.body.querySelector('input[value="selected_records"]') as HTMLInputElement
    records.checked = true
    records.dispatchEvent(new Event('change'))
    await submitPreview()
    props.sheetId.value = 'sheet_2'
    await flush()
    finish(executeResult)
    await flush()
    expect(q('[data-test="archive-recovery-result"]')).toBeFalsy()
    props.sheetId.value = 'sheet_1'
    await flush()
    expect(q('[data-test="archive-recovery-result"]')?.textContent).toContain('Recovery point 2026-08-29 08:00:00 completed')
    expect(executeArchive).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['system_managed_fields', '数量请通过重新拉取或核减流程处理'],
    ['system_managed_rows', '请改用“回退”'],
    ['handoff_protected', '请先在备料业务办理入口更正或撤回这些物料'],
  ] as const)('explains %s with the next step and no way to execute', async (blockedReason, nextStep) => {
    const props = mount({ isZh: true, previewArchive: vi.fn(async () => ({ ...syncPreview(), executable: false, previewIdentity: null, blockedReason })) })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    const text = q('[data-test="archive-recovery-blocked"]')?.textContent
    expect(text).toContain('数据未改动')
    expect(text).toContain(nextStep)
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(props.executeArchive).not.toHaveBeenCalled()
  })

  it('leaves columns maintained by the pull out of a chosen-field recovery', async () => {
    const props = mount({ fields: [
      { id: 'fld_qty', name: 'Total quantity', property: { humanWriteLock: 'plm_system' } },
      { id: 'ext_spec', name: 'Spec', property: { stockPreparation: { ownership: 'plm_system', preserveOnRefresh: false, extension: true } } },
      { id: 'fld_note', name: 'Note' },
    ] })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    const scope = document.body.querySelector('input[value="selected_fields"]') as HTMLInputElement
    scope.checked = true
    scope.dispatchEvent(new Event('change'))
    await flush()
    q('.archive-recovery__fields-head button')!.click() // Select all
    await flush()
    const boxes = [...document.body.querySelectorAll('[data-test="archive-recovery-fields"] input')] as HTMLInputElement[]
    expect(boxes.map(({ checked, disabled }) => ({ checked, disabled }))).toEqual([
      { checked: false, disabled: true }, { checked: false, disabled: true }, { checked: true, disabled: false },
    ])
    expect(q('[data-test="archive-recovery-fields"]')?.textContent).toContain('maintained by the stock-preparation pull')
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    expect(props.previewArchive).toHaveBeenCalledWith('sheet_1', expect.objectContaining({
      scope: { kind: 'selected_fields', recordIds: ['rec_1', 'rec_2'], fieldIds: ['fld_note'] },
    }))
  })

  it('keeps the unconfirmed notice when job rediscovery also fails', async () => {
    const listJobs = vi.fn().mockResolvedValueOnce({ entries: [], nextCursor: null }).mockRejectedValue({ status: 0 })
    mount({ isZh: true, previewArchive: async () => asyncPreview(), listJobs, acceptJob: vi.fn().mockRejectedValue({ status: 0 }) })
    await submitPreview()
    expect(q('[data-test="archive-recovery-discovery-error"]')).toBeTruthy()
    expect(q('[data-test="archive-recovery-unconfirmed"]')?.textContent).toContain('未能确认恢复作业是否已创建')
  })

  it.each([
    [false, 'Stopped before writes', 'The job stopped before any write'],
    [true, '未写入并已终止', '作业在写入前已终止'],
  ])('does not describe a job that stopped before its first write as partial (Chinese=%s)', async (isZh, state, outcome) => {
    const props = mount({ isZh, listJobs: async () => ({ entries: [jobSnapshot('abandoned_partial', '0')], nextCursor: null }) })
    await flush()
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe(state)
    expect(q('[data-test="archive-recovery-job-outcome"]')?.textContent).toContain(outcome)
    expect(props.onRefresh).not.toHaveBeenCalled()
    expect(props.onExecuted).not.toHaveBeenCalled()
  })

  it.each(['before-completion', 'after-completion'])('retains synchronous restore results when reopening %s', async timing => {
    let finish!: (result: RecoveryArchiveExecuteResult) => void
    const ctx = mount({ executeArchive: vi.fn(() => new Promise<RecoveryArchiveExecuteResult>(resolve => { finish = resolve })) })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    q('[data-test="archive-recovery-execute"]')!.click()
    await flush()
    ctx.visible.value = false
    await flush()
    if (timing === 'after-completion') { finish(executeResult); await flush() }
    ctx.visible.value = true
    await flush()
    if (timing === 'before-completion') { finish(executeResult); await flush() }
    expect(q('[data-test="archive-recovery-result"]')).not.toBeNull()
    expect(ctx.listCatalog).toHaveBeenCalledTimes(1)
    expect(ctx.onExecuted).toHaveBeenCalledTimes(1)
  })

  it('discovers a new durable job on reopen despite a retained synchronous result', async () => {
    const listJobs = vi.fn().mockResolvedValueOnce({ entries: [], nextCursor: null })
      .mockResolvedValue({ entries: [jobSnapshot('paused_retryable')], nextCursor: null })
    const ctx = mount({ listJobs })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    q('[data-test="archive-recovery-execute"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-result"]')).not.toBeNull()
    ctx.visible.value = false
    await flush()
    ctx.visible.value = true
    await flush()
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Paused and resumable')
    expect(ctx.listCatalog).toHaveBeenCalledTimes(1)
    expect(ctx.acceptJob).not.toHaveBeenCalled()
    expect(ctx.resumeJob).not.toHaveBeenCalled()
  })

  it('pins the recovery point while a synchronous restore is pending', async () => {
    const otherId = '11111111-1111-4111-8111-111111111111'
    let finish!: (result: RecoveryArchiveExecuteResult) => void
    const ctx = mount({
      listCatalog: vi.fn(async () => ({ entries: [...catalog.entries, { ...catalog.entries[0], generationId: otherId }], nextCursor: null })),
      executeArchive: vi.fn(() => new Promise<RecoveryArchiveExecuteResult>(resolve => { finish = resolve })),
    })
    await flush()
    q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
    await flush()
    q('[data-test="archive-recovery-request-preview"]')!.click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    q('[data-test="archive-recovery-execute"]')!.click()
    await flush()
    const other = q(`[data-test="archive-recovery-entry-${otherId}"]`) as HTMLButtonElement
    expect(other.disabled).toBe(true)
    other.dispatchEvent(new Event('click'))
    await flush()
    expect(q(`[data-test="archive-recovery-entry-${generationId}"]`)!.classList.contains('archive-recovery__entry--selected')).toBe(true)
    finish(executeResult)
    await flush()
    expect(q('[data-test="archive-recovery-result"]')).not.toBeNull()
    expect(ctx.executeArchive).toHaveBeenCalledTimes(1)
    expect(other.disabled).toBe(false)
  })

  it('finishes an in-flight synchronous restore after closing and reopening the same sheet', async () => {
    let resolveExecute!: (result: RecoveryArchiveExecuteResult) => void
    const executeArchive = vi.fn(() => new Promise<RecoveryArchiveExecuteResult>((resolve) => { resolveExecute = resolve }))
    const props = mount({ executeArchive })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()

    props.visible.value = false
    await flush()
    props.visible.value = true
    await flush()
    resolveExecute(executeResult)
    await flush()

    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    expect((q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('continues automatic polling after a transient status failure', async () => {
    const readJob = vi.fn()
      .mockRejectedValueOnce(new Error('transient-customer-sentinel'))
      .mockResolvedValueOnce(jobSnapshot('applying', '2500'))
    const _props = mount({ previewArchive: vi.fn(async () => asyncPreview()), readJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    vi.useFakeTimers()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()

    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toBe('Archive recovery request failed.')
    expect(document.body.textContent).not.toContain('transient-customer-sentinel')

    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(readJob).toHaveBeenCalledTimes(2)
    expect(q('[data-test="archive-recovery-job-state"]')?.textContent).toBe('Applying')
  })

  it('continues automatic polling after a transient resume failure', async () => {
    const resumeJob = vi.fn(async () => { throw new Error('resume-customer-sentinel') })
    const readJob = vi.fn(async () => jobSnapshot('applying', '2500'))
    mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob: vi.fn(async () => jobSnapshot('paused_retryable', '2500')), resumeJob, readJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    vi.useFakeTimers()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-job-resume"]') as HTMLButtonElement).click()
    await flush()

    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toBe('Archive recovery request failed.')
    expect(document.body.textContent).not.toContain('resume-customer-sentinel')
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(readJob).toHaveBeenCalledTimes(1)
  })

  it.each([
    [true, '这张表正忙，未能取消恢复作业。请稍后重试。'],
    [false, 'The sheet is busy. Try cancelling the recovery job again shortly.'],
  ] as const)('keeps a busy cancellation actionable while polling without resubmitting (Chinese=%s)', async (isZh, notice) => {
    vi.useFakeTimers()
    const job = jobSnapshot('applying', '2500')
    const client = new MultitableApiClient({
      fetchFn: vi.fn(async () => new Response(JSON.stringify({
        ok: false, error: { code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY', message: 'PRIVATE_LOCK_DETAIL' },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } })),
    })
    const cancelJob = vi.fn()
      .mockImplementationOnce((sheetId: string, jobId: string) => client.cancelRecoveryArchiveJob(sheetId, jobId))
      .mockResolvedValueOnce(jobSnapshot('abandoned_partial', '3000'))
    const readJob = vi.fn(async () => jobSnapshot('applying', '3000'))
    const props = mount({ isZh, listJobs: async () => ({ entries: [job], nextCursor: null }), cancelJob, readJob })
    await flush()
    const cancel = () => q('[data-test="archive-recovery-job-cancel"]') as HTMLButtonElement
    const error = () => q('[data-test="archive-recovery-job-error"]')?.textContent
    cancel().click()
    await vi.advanceTimersByTimeAsync(0)
    await flush()

    expect(error()).toBe(notice)
    expect(document.body.textContent).not.toContain('PRIVATE_LOCK_DETAIL')
    expect(document.body.textContent).not.toContain('RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY')
    expect(cancel().disabled).toBe(false)
    expect(props.onRefresh).not.toHaveBeenCalled()
    expect(props.onExecuted).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(readJob).toHaveBeenCalledWith('sheet_1', job.jobId)
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('3000 / 6001')
    expect(error()).toBe(notice)
    expect(cancelJob).toHaveBeenCalledTimes(1)

    cancel().click()
    await flush()
    expect(cancelJob).toHaveBeenCalledTimes(2)
    expect(cancelJob).toHaveBeenLastCalledWith('sheet_1', job.jobId)
    expect(cancel()).toBeFalsy()
    expect(error()).toBeUndefined()
    expect(props.onRefresh).toHaveBeenCalledTimes(1)
  })

  it.each([
    [409, 'RECOVERY_ARCHIVE_RESTORE_JOB_BLOCK_LOST', 'Recovery state changed. Refresh and try again.'],
    [403, 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY', 'You do not have archive recovery permission.'],
    [500, 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY', 'Archive recovery request failed.'],
  ] as const)('keeps the original cancellation error for status %s and code %s', async (status, code, expected) => {
    const listJobs = async () => ({ entries: [jobSnapshot('planned')], nextCursor: null })
    mount({ listJobs, cancelJob: vi.fn().mockRejectedValue({ status, code }) })
    await flush()
    q('[data-test="archive-recovery-job-cancel"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toBe(expected)
  })

  it('never presents a cancellation retry for a conflict while discovering jobs', async () => {
    mount({ listJobs: vi.fn().mockRejectedValue({ status: 409, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY' }) })
    await flush()
    expect(q('[data-test="archive-recovery-discovery-error"]')?.textContent).toBe('Recovery state changed. Refresh and try again.')
  })

  it('ignores a stale poll after a busy cancellation and clears the notice when a fresh poll completes the job', async () => {
    vi.useFakeTimers()
    let finishOldRead!: (snapshot: RecoveryArchiveJobSnapshot) => void
    const readJob = vi.fn()
      .mockImplementationOnce(() => new Promise<RecoveryArchiveJobSnapshot>(resolve => { finishOldRead = resolve }))
      .mockResolvedValueOnce(jobSnapshot('done', '6001'))
    const cancelJob = vi.fn().mockRejectedValue({ status: 409, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY' })
    const props = mount({
      listJobs: async () => ({ entries: [jobSnapshot('applying', '2500')], nextCursor: null }),
      readJob, cancelJob,
    })
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(readJob).toHaveBeenCalledTimes(1)
    q('[data-test="archive-recovery-job-cancel"]')!.click()
    await flush()
    finishOldRead(jobSnapshot('done', '6001'))
    await flush()
    expect(q('[data-test="archive-recovery-job-counts"]')?.textContent).toBe('2500 / 6001')
    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toContain('sheet is busy')
    expect(props.onExecuted).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(q('[data-test="archive-recovery-job-error"]')).toBeFalsy()
    expect(q('[data-test="archive-recovery-job-cancel"]')).toBeFalsy()
    expect(props.onExecuted).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(readJob).toHaveBeenCalledTimes(2)
    expect(cancelJob).toHaveBeenCalledTimes(1)
  })

  it('does not carry a busy cancellation notice to another sheet', async () => {
    const props = mount({
      listJobs: async () => ({ entries: [jobSnapshot('planned')], nextCursor: null }),
      cancelJob: vi.fn().mockRejectedValue({ status: 409, code: 'RECOVERY_ARCHIVE_RESTORE_JOB_CLEANUP_BUSY' }),
    })
    await flush()
    q('[data-test="archive-recovery-job-cancel"]')!.click()
    await flush()
    expect(q('[data-test="archive-recovery-job-error"]')).toBeTruthy()
    props.sheetId.value = 'sheet_2'
    await flush()
    expect(q('[data-test="archive-recovery-job-cancel"]')).toBeTruthy()
    expect(q('[data-test="archive-recovery-job-error"]')).toBeFalsy()
  })

  it('continues automatic polling after a transient cancel failure', async () => {
    const cancelJob = vi.fn(async () => { throw new Error('cancel-customer-sentinel') })
    const readJob = vi.fn(async () => jobSnapshot('applying', '2500'))
    mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob: vi.fn(async () => jobSnapshot('planned', '2500')), cancelJob, readJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()
    vi.useFakeTimers()
    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-job-cancel"]') as HTMLButtonElement).click()
    await flush()

    expect(q('[data-test="archive-recovery-job-error"]')?.textContent).toBe('Archive recovery request failed.')
    expect(document.body.textContent).not.toContain('cancel-customer-sentinel')
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    expect(readJob).toHaveBeenCalledTimes(1)
  })

  it('previews the chosen record-and-field scope and exposes paused resume plus partial cancel', async () => {
    const acceptJob = vi.fn(async () => jobSnapshot('paused_retryable', '2500'))
    const resumeJob = vi.fn(async () => jobSnapshot('planned', '2500'))
    const cancelJob = vi.fn(async () => jobSnapshot('abandoned_partial', '2500'))
    const props = mount({ previewArchive: vi.fn(async () => asyncPreview()), acceptJob, resumeJob, cancelJob })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()

    const scope = document.body.querySelector('input[value="selected_fields"]') as HTMLInputElement
    scope.checked = true
    scope.dispatchEvent(new Event('change'))
    await flush()
    const fieldCheckboxes = [...document.body.querySelectorAll('[data-test="archive-recovery-fields"] input[type="checkbox"]')] as HTMLInputElement[]
    fieldCheckboxes[1]!.checked = false
    fieldCheckboxes[1]!.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()

    expect(props.previewArchive).toHaveBeenCalledWith('sheet_1', {
      generationId,
      mode: 'revert',
      scope: { kind: 'selected_fields', recordIds: ['rec_1', 'rec_2'], fieldIds: ['fld_1'] },
    })
    expect(document.body.querySelector('[data-test="archive-recovery-summary"]')).toBeTruthy()

    const confirmation = q('[data-test="archive-recovery-confirm-input"]') as HTMLInputElement
    confirmation.checked = true
    confirmation.dispatchEvent(new Event('change'))
    await flush()
    ;(q('[data-test="archive-recovery-execute"]') as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-job-resume"]') as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-job-cancel"]') as HTMLButtonElement).click()
    await flush()

    expect(resumeJob).toHaveBeenCalledWith('sheet_1', '55555555-5555-4555-8555-555555555555')
    expect(cancelJob).toHaveBeenCalledWith('sheet_1', '55555555-5555-4555-8555-555555555555')
    expect(props.onRefresh).toHaveBeenCalledTimes(1)
    expect(q('[data-test="archive-recovery-job-outcome"]')?.textContent).toContain('Only part of the job was applied')
  })

  it.each([[false, 'current service configuration or selected scope'], [true, '当前服务配置或所选范围']] as const)(
    'explains unsupported attachments without offering execution (Chinese=%s)', async (isZh, expected) => {
      const props = mount({ isZh, previewArchive: vi.fn(async () => ({ ...syncPreview(),
        executable: false, previewIdentity: null, blockedReason: 'unsupported_attachments' })) })
      await flush()
      q(`[data-test="archive-recovery-entry-${generationId}"]`)!.click()
      await flush()
      q('[data-test="archive-recovery-request-preview"]')!.click()
      await flush()
      expect(q('[data-test="archive-recovery-blocked"]')?.textContent).toContain(expected)
      expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
      expect(props.executeArchive).not.toHaveBeenCalled()
    },
  )

  it('does not offer execution when the server withholds the preview identity', async () => {
    const props = mount({ previewArchive: vi.fn(async () => identityMissingPreview()) })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()

    expect(q('[data-test="archive-recovery-blocked"]')).toBeTruthy()
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(props.executeArchive).not.toHaveBeenCalled()
  })

  it('does not offer async job acceptance when the server withholds the preview identity', async () => {
    const props = mount({ previewArchive: vi.fn(async () => asyncIdentityMissingPreview()) })
    await flush()
    ;(q(`[data-test="archive-recovery-entry-${generationId}"]`) as HTMLButtonElement).click()
    await flush()
    ;(q('[data-test="archive-recovery-request-preview"]') as HTMLButtonElement).click()
    await flush()

    expect(q('[data-test="archive-recovery-async-required"]')).toBeTruthy()
    expect(q('[data-test="archive-recovery-blocked"]')).toBeTruthy()
    expect(q('[data-test="archive-recovery-execute"]')).toBeFalsy()
    expect(props.acceptJob).not.toHaveBeenCalled()
  })

  it('renders fixed values-free errors instead of throwable contents', async () => {
    mount({ listCatalog: vi.fn(async () => { throw new Error('customer-value-sentinel') }) })
    await flush()

    expect(q('[data-test="archive-recovery-catalog-error"]')?.textContent).toBe('Archive recovery request failed.')
    expect(document.body.textContent).not.toContain('customer-value-sentinel')
  })
})
