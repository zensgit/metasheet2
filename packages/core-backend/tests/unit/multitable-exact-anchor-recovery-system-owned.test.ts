/** The exact-anchor preview names system-owned stock-preparation data instead of a permission problem. */
import { beforeEach, describe, expect, test, vi } from 'vitest'

const TOKEN = 'synthetic-preview-identity'
const dependencies = vi.hoisted(() => ({
  resolveExactAnchor: vi.fn(),
  precheckSheetHistoryIntegrity: vi.fn(async () => ({ ok: true })),
}))

vi.mock('../../src/multitable/exact-anchor-recovery', async () => ({
  ...await vi.importActual<typeof import('../../src/multitable/exact-anchor-recovery')>('../../src/multitable/exact-anchor-recovery'),
  resolveExactAnchor: dependencies.resolveExactAnchor,
}))
vi.mock('../../src/multitable/history-integrity-precheck', async () => ({
  ...await vi.importActual<typeof import('../../src/multitable/history-integrity-precheck')>('../../src/multitable/history-integrity-precheck'),
  isContiguityStrictMode: () => true,
  precheckSheetHistoryIntegrity: dependencies.precheckSheetHistoryIntegrity,
}))
vi.mock('../../src/multitable/canonical-sheet-fence', async () => ({
  ...await vi.importActual<typeof import('../../src/multitable/canonical-sheet-fence')>('../../src/multitable/canonical-sheet-fence'),
  isWriterFenceEnabled: () => true,
}))
vi.mock('../../src/multitable/live-link-projection-integrity', async () => ({
  ...await vi.importActual<typeof import('../../src/multitable/live-link-projection-integrity')>('../../src/multitable/live-link-projection-integrity'),
  hydrateLiveLinkProjection: async (_query: unknown, live: unknown) => live,
}))

import { httpForPreviewFailure, previewExactAnchorRecovery } from '../../src/multitable/exact-anchor-recovery-route'
import type { EvaluatePlanAuthorization } from '../../src/multitable/exact-anchor-recovery-execute'
import type { QueryFn } from '../../src/multitable/permission-service'

const FIELDS = [
  { id: 'key', type: 'string', property: { humanWriteLock: 'plm_system', stockPreparation: { ownership: 'plm_system', key: true } } },
  { id: 'qty', type: 'number', property: { humanWriteLock: 'plm_system', stockPreparation: { ownership: 'plm_system', key: false } } },
  { id: 'note', type: 'string', property: {} },
]
const live = { key: 'K-1', qty: 7, note: 'live' }

function preview(options: { target?: Record<string, unknown> | null; mode?: 'revert' | 'reset'; allowed?: boolean; handedOff?: boolean; fields?: unknown[] }) {
  const mode = options.mode ?? 'revert'
  const target = options.target === undefined ? { ...live, note: 'old' } : options.target
  dependencies.resolveExactAnchor.mockResolvedValue({
    ok: true, token: TOKEN, anchorSeq: '4', checkpointId: 'cp', trustedSinceSeq: '1', anchorOperationId: 'op', mode, scopeHash: 'hash',
    stateMap: new Map([['r1', { recordId: 'r1', exists: target !== null, data: target, version: 1 }]]),
  })
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('stock_prep_row_handoff_items')) return { rows: options.handedOff ? [{ '?column?': 1 }] : [] }
    if (sql.includes('plugin_multitable_object_registry')) return { rows: [{ plugin_name: 'plugin-integration-core', object_id: 'synthetic' }] }
    if (sql.includes('FROM meta_fields')) return { rows: options.fields ?? FIELDS }
    if (sql.includes('FROM meta_records')) return { rows: [{ id: 'r1', data: live, version: 2 }] }
    throw new Error(`unexpected SQL: ${sql}`)
  })
  // The shape of the real gate: it answers only yes or no.
  const evaluatePlanAuthorization = vi.fn<Parameters<EvaluatePlanAuthorization>, ReturnType<EvaluatePlanAuthorization>>(async (_query, plan) =>
    options.allowed !== false && plan.deleteRecordIds.length === 0
    && !plan.revertWrites.some((write) => write.changedFieldIds.includes('qty')))
  const result = previewExactAnchorRecovery(query as unknown as QueryFn, {
    sheetId: 'sheet', request: { kind: 'exact-anchor', anchorOperationId: 'op' }, actorId: 'actor', mode,
    evaluateFullReadAccess: async () => true, evaluatePlanAuthorization,
  })
  return { query, result }
}

const httpOf = async (result: ReturnType<typeof preview>['result']) => {
  const outcome = await result
  if (outcome.ok) throw new Error('expected a refusal')
  return httpForPreviewFailure(outcome, 'revert')
}

describe('exact-anchor preview of system-owned stock-preparation data', () => {
  beforeEach(() => vi.clearAllMocks())

  test('names columns the pull maintains', async () => {
    const { result } = preview({ target: { ...live, qty: 3, note: 'old' } })
    expect(await result).toEqual({ ok: false, reason: 'system-owned', block: 'system_managed_fields' })
    expect(await httpOf(result)).toMatchObject({ status: 409, code: 'STOCK_PREP_SYSTEM_MANAGED' })
  })

  test('names rows the pull maintains when a reset would delete them', async () => {
    const { result } = preview({ target: null, mode: 'reset' })
    expect(await result).toEqual({ ok: false, reason: 'system-owned', block: 'system_managed_rows' })
    expect(await httpOf(result)).toMatchObject({ status: 409, code: 'STOCK_PREP_SYSTEM_MANAGED' })
  })

  test('issues no identity for a handed-off row', async () => {
    const { result } = preview({ handedOff: true })
    expect(await result).toEqual({ ok: false, reason: 'system-owned', block: 'handoff_protected' })
    expect(await httpOf(result)).toMatchObject({ status: 409, code: 'STOCK_PREP_ROW_PROTECTED' })
  })

  test('keeps the uniform denial for an actor who is refused anyway, without looking at handoffs', async () => {
    const { query, result } = preview({ target: { ...live, qty: 3 }, allowed: false, handedOff: true })
    expect(await result).toEqual({ ok: false, reason: 'forbidden' })
    expect(query.mock.calls.some(([sql]) => sql.includes('stock_prep_row_handoff_items'))).toBe(false)
  })

  test('still issues an identity for manual columns', async () => {
    expect(await preview({}).result).toMatchObject({ ok: true, executable: true, previewIdentity: TOKEN })
  })

  test('asks an ordinary sheet nothing about stock preparation', async () => {
    const { query, result } = preview({ fields: FIELDS.map((field) => ({ ...field, property: {} })) })
    expect(await result).toMatchObject({ ok: true, executable: true, previewIdentity: TOKEN })
    expect(query.mock.calls.some(([sql]) => /handoff|registry/.test(sql))).toBe(false)
  })
})
