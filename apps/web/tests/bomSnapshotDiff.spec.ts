import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'

// Service-level test (NOT mocked — imports the real module) for the values-free-by-construction parser
// and the client/server vocabulary tripwire. The SnapshotDiffView spec mocks this module, so it cannot
// exercise the parser; this file does.
import {
  getStockPreparationSnapshotDiff,
  getStockPreparationSnapshotChanges,
  getStockPreparationSnapshotDispatchHistory,
  getStockPreparationSnapshotReceivedLines,
  listStockPreparationSnapshotBatches,
  listStockPreparationProjectBatches,
  isStockPreparationDispatchLocatorHandle,
  listStockPreparationSnapshotDiffRows,
  parseStockPreparationSnapshotDiffRowsResult,
  SNAPSHOT_DIFF_ROWS_MALFORMED,
  STOCK_PREP_DIFF_TYPES,
  STOCK_PREP_REVIEW_STATUSES,
  STOCK_PREP_CHANGE_TYPES,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'
// The AUTHORITATIVE backend vocabularies (frozen). Imported live so a backend vocab change reddens this
// tripwire instead of silently making the client drop every row of the new kind.
const require = createRequire(import.meta.url)
const plugin = '../../../plugins/plugin-integration-core/'
const backendDiff = require(plugin + 'lib/stock-preparation-snapshot-diff.cjs') as {
  planBomSnapshotDiff(input: object): { diffs: unknown[] }
  DIFF_TYPES: Record<string, string>
  REVIEW_STATUSES: Record<string, string>
  CHANGE_TYPES: Record<string, string>
}
const snapshotReads = require(plugin + 'lib/stock-preparation-snapshot-reads.cjs') as {
  BATCH_OBJECT_ID: string
  RUN_OBJECT_ID: string
  LINE_OBJECT_ID: string
  EXCEPTION_OBJECT_ID: string
  getSnapshotDiff(input: object): Promise<unknown>
  listSnapshotDiffRows(input: object): Promise<unknown>
}
const snapshotMapper = require(plugin + 'lib/stock-preparation-expansion-snapshot-mapper.cjs') as {
  mapExpansionRowsToSnapshotLines(rows: object[], options: { snapshotBatchId: string }): { lines: object[] }
}
const snapshotPersist = require(plugin + 'lib/stock-preparation-sync-run-persist.cjs') as {
  __internals: { groundLineRow(line: object): object }
}
const multitableFakes = require(plugin + '__tests__/fixtures/stock-preparation-multitable-fakes.cjs') as {
  physicalRow(projectId: string, objectId: string, record: object, rowId: string): object
  makeFakeProvisioning(input: object): object
  makeStrictRecordsApi(input: object): object
}

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

// Real backend handle/fingerprint shapes (see stock-preparation-snapshot-diff.cjs / -mapper.cjs).
const GOOD_DIFF_ID = 'stockprep_diff_0123456789abcdef'
const GOOD_LINE_ID = 'stockprep_snapshot_line_0123456789abcdef'
const GOOD_FP = 'sha16:0123456789abcdef'
const GOOD_BATCH = 'stockprep_snapshot_0123456789abcdef'

function validRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    diffId: GOOD_DIFF_ID,
    diffType: 'changed',
    reviewStatus: 'held',
    changeTypes: ['quantity_changed', 'unit_changed'],
    reason: 'matched_path_changed',
    rowCount: 1,
    previousSnapshotLineId: GOOD_LINE_ID,
    currentSnapshotLineId: GOOD_LINE_ID,
    keyFingerprint: GOOD_FP,
    previousPathKeyFingerprint: GOOD_FP,
    currentPathKeyFingerprint: null,
    ...overrides,
  }
}

function parseRows(rows: unknown[]): ReturnType<typeof parseStockPreparationSnapshotDiffRowsResult> {
  return parseStockPreparationSnapshotDiffRowsResult({
    snapshotBatchId: GOOD_BATCH,
    baseSnapshotBatchId: null,
    rowCount: rows.length,
    heldRowCount: 0,
    rows,
  })
}

const SECRET = 'DWG-88472-A' // a planted business value; must never survive parsing into a field

describe('bomSnapshotDiff values-free-by-construction parser', () => {
  it.each([
    { diffType: 'added' }, { diffType: 'removed' }, { diffType: 'unchanged' }, { diffType: 'held' },
    { rowCount: 0 }, { rowCount: 2 }, { changeTypes: ['spec_changed', 'spec_changed'] },
    { changeTypes: ['component_code_changed', 'spec_changed'] },
    { changeTypes: ['spec_changed', 'duplicate_path_key'] },
    { changeTypes: ['missing_path_key', 'spec_changed'] },
  ])('does not infer comparable specifications from an impossible row %j', patch => {
    expect(() => parseRows([validRow({ changeTypes: ['spec_changed'], ...patch })])).toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
  })

  it('keeps a well-formed row (real backend shapes)', () => {
    const out = parseRows([validRow()])
    expect(out.rows.length).toBe(1)
    expect(out.rows[0].diffId).toBe(GOOD_DIFF_ID)
    expect(out.rows[0].keyFingerprint).toBe(GOOD_FP)
  })

  // Fail-closed at the ENVELOPE: a business value planted in ANY whitelisted field of ANY row THROWS the
  // whole response into the unavailable state — never a silent per-row drop (which would hide an
  // all-invalid response as "no diff rows" and a mixed one as a silently-incomplete table).
  const throwCases: Array<[string, Record<string, unknown>]> = [
    ['diffId carries a business value', { diffId: SECRET }],
    ['diffType is off-vocabulary', { diffType: SECRET }],
    ['reviewStatus is off-vocabulary', { reviewStatus: 'accepted' }],
    ['a changeType is off-vocabulary', { changeTypes: ['quantity_changed', SECRET] }],
    ['keyFingerprint is not a sha16 handle', { keyFingerprint: SECRET }],
    ['rowCount is negative', { rowCount: -3 }],
    ['rowCount is not an integer', { rowCount: 2.5 }],
  ]
  for (const [name, override] of throwCases) {
    it(`THROWS the whole envelope when ${name}`, () => {
      expect(() => parseRows([validRow(override)])).toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
    })
  }

  it('a MIXED response (one valid + one invalid row) throws — never a silently-incomplete table', () => {
    expect(() => parseRows([validRow(), validRow({ diffId: 'stockprep_diff_ffffffffffffffff', keyFingerprint: SECRET })]))
      .toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
  })

  it('rejects duplicate diff IDs across otherwise valid rows, even if their contents differ', () => {
    expect(() => parseRows([validRow(), validRow({ changeTypes: ['unit_changed'] })]))
      .toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
  })

  it('counts a duplicate-path group from the real diff engine once and preserves its affected lines', () => {
    const plan = backendDiff.planBomSnapshotDiff({
      previousSnapshotBatchId: 'base-a', currentSnapshotBatchId: GOOD_BATCH,
      previousLines: [], currentLines: Array.from({ length: 4 }, () => ({ pathKey: 'same', designQty: 1 })),
    })
    expect(parseRows(plan.diffs)).toMatchObject({
      rowCount: 1, heldRowCount: 1,
      rows: [{ diffType: 'held', changeTypes: ['duplicate_path_key'], rowCount: 4 }],
    })
  })

  it('THROWS on a malformed envelope OR any invalid row; only a valid empty [] is the empty state', () => {
    // null / non-object / rows-not-an-array → unavailable, not empty.
    expect(() => parseStockPreparationSnapshotDiffRowsResult(null)).toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
    expect(() => parseStockPreparationSnapshotDiffRowsResult({ rows: 'nope' })).toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
    // Junk row entries are invalid rows → the whole envelope is unavailable (NOT silently dropped to []).
    expect(() => parseStockPreparationSnapshotDiffRowsResult({ rows: [42, null, 'x'] })).toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
    // A genuinely valid EMPTY array is the ONLY thing that yields the empty state.
    expect(parseStockPreparationSnapshotDiffRowsResult({ rows: [] }).rows).toEqual([])
  })

  it('when EVERY row is valid, rowCount/heldRowCount are computed from them', () => {
    const out = parseStockPreparationSnapshotDiffRowsResult({
      rowCount: 9, heldRowCount: 9, // server envelope counts are ignored — recomputed from the parsed rows
      rows: [validRow({ reviewStatus: 'held' }), validRow({ diffId: 'stockprep_diff_ffffffffffffffff', reviewStatus: 'ready' })],
    })
    expect(out.rows.length).toBe(2)
    expect(out.rowCount).toBe(2)
    expect(out.heldRowCount).toBe(1)
  })
})

describe('snapshot GET response binding', () => {
  const scope = { tenantId: 'tenant', workspaceId: 'workspace', projectId: 'project' }
  const pair = { snapshotBatchId: GOOD_BATCH, baseSnapshotBatchId: 'base-a' }
  const summaryData = {
    ...pair, blockingExceptionCount: 0, changeCounts: {
      added: 0, removed: 0, quantityChanged: 1, unitChanged: 0, versionChanged: 0, pathChanged: 0,
      missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0,
    },
  }
  const complete = {
    snapshotBatchId: GOOD_BATCH, snapshotVersion: 2, snapshotStatus: 'active', syncRunId: 'run-2',
    lineCount: 12, createdAtPresent: true, incomplete: false,
  }
  const details = { ...pair, rowCount: 1, heldRowCount: 1, rows: [validRow()] }
  const fetch = vi.mocked(apiFetch)
  function reply(data: unknown) {
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data })))
  }

  beforeEach(() => { fetch.mockReset() })

  function snapshotRequest(records: Record<string, object[]>) {
    const stagingProjectId = 'synthetic:integration-core'
    const sheets = Object.fromEntries(Object.keys(records).map(id => [id, id]))
    const rowsBySheet = Object.fromEntries(Object.entries(records).map(([id, rows]) => [
      id, rows.map((row, index) => multitableFakes.physicalRow(stagingProjectId, id, row, `${id}-${index}`)),
    ]))
    return {
      targetProjectId: stagingProjectId, businessProjectId: scope.projectId, snapshotBatchId: GOOD_BATCH, permission: 'admin',
      provisioning: multitableFakes.makeFakeProvisioning({ stagingProjectId, sheetIdByObjectId: sheets }),
      recordsApi: multitableFakes.makeStrictRecordsApi({ stagingProjectId, objectIdBySheetId: sheets, rowsBySheet }),
    }
  }

  it('reads a first snapshot against an empty baseline and counts resolved blocking exceptions too', async () => {
    const { BATCH_OBJECT_ID, RUN_OBJECT_ID, LINE_OBJECT_ID, EXCEPTION_OBJECT_ID } = snapshotReads
    const batch = { projectId: scope.projectId, snapshotBatchId: GOOD_BATCH, snapshotVersion: 1, syncRunId: 'run-1' }
    const request = snapshotRequest({
      [BATCH_OBJECT_ID]: [batch],
      [RUN_OBJECT_ID]: [{ runId: batch.syncRunId }],
      [LINE_OBJECT_ID]: ['a', 'b'].map(pathKey => ({ snapshotBatchId: GOOD_BATCH, pathKey, designQty: 1 })),
      [EXCEPTION_OBJECT_ID]: [
        ...['open', 'resolved'].map(status => ({ projectId: scope.projectId, snapshotBatchId: GOOD_BATCH, status, severity: 'blocking' })),
        { projectId: 'other-project', snapshotBatchId: GOOD_BATCH, status: 'open', severity: 'blocking' },
      ],
    })
    reply(await snapshotReads.getSnapshotDiff(request))
    const summary = await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)
    expect(summary).toMatchObject({ baseSnapshotBatchId: null, changeCounts: { added: 2 }, blockingExceptionCount: 2 })
    reply(await snapshotReads.listSnapshotDiffRows(request))
    const rows = await listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, { baseSnapshotBatchId: summary.baseSnapshotBatchId })
    expect(rows.rows.map(row => row.diffType)).toEqual(['added', 'added'])
  })

  it('lists a puller’s registered batches without sending tenant or staging IDs and follows only the server page', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3 }
    const page = { index: 0, next: 1 }
    reply({ batches: [{ ...batch, extra: 'ignored' }], page, projectId: 'ignored' })
    await expect(listStockPreparationProjectBatches('SYN A+B', 0)).resolves.toEqual({ batches: [batch], page })
    expect(fetch.mock.calls[0]).toEqual([
      '/api/integration/stock-preparation/projects/SYN%20A%2BB/snapshot-batches?page=0',
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal), assertSession: expect.any(Function) }),
    ])
    reply({ batches: [], page: { index: 1, next: null } })
    await expect(listStockPreparationProjectBatches('SYN A+B', 1)).resolves.toMatchObject({ batches: [] })
    for (const malformed of [
      { batches: [], page }, { batches: [batch, batch], page },
      { batches: [batch, { ...batch, snapshotBatchId: 'other' }], page },
      { batches: [{ ...batch, snapshotVersion: 0 }], page }, { batches: [{ ...batch, snapshotBatchId: '..' }], page },
      { batches: [batch], page: { index: 1, next: null } }, { batches: [batch], page: { index: 0, next: 2 } },
    ]) {
      reply(malformed)
      await expect(listStockPreparationProjectBatches('SYN', 0)).rejects.toThrow('PROJECT_SNAPSHOT_BATCHES_MALFORMED')
    }
    fetch.mockClear()
    await expect(listStockPreparationProjectBatches('..', 0)).rejects.toThrow('PROJECT_SNAPSHOT_BATCHES_MALFORMED')
    await expect(listStockPreparationProjectBatches('SYN', -1)).rejects.toThrow('PROJECT_SNAPSHOT_BATCHES_MALFORMED')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses the authenticated scope for registered details, matching the selected version and the server’s bounded row count', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3 }
    const registered = { ...scope, registeredProjectNo: 'SYN' }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2', designUnit: '件', receivedQuantity: 5 }
    const received = { ...batch, receivedCount: 1, page: { index: 0, count: 1, next: null }, rows: [row] }
    reply(received)
    await expect(getStockPreparationSnapshotReceivedLines(batch, 0, registered)).resolves.toEqual(received)
    reply({ ...batch, dispatchedCount: 0, rows: [] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, registered)).resolves.toMatchObject({ rows: [] })
    const prefix = '/api/integration/stock-preparation/snapshot-batches/' + GOOD_BATCH
    expect(fetch.mock.calls.map(call => call[0])).toEqual([prefix + '/received-lines?page=0', prefix + '/dispatch-history'])
    for (const patch of [{ receivedCount: 2 }, { snapshotVersion: 2 }, { receivedCount: null }, { snapshotBatchId: 'other' }]) {
      reply({ ...received, ...patch })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 0, registered)).rejects.toThrow('SNAPSHOT_RECEIVED_LINES_MALFORMED')
    }
  })

  it('reads a scoped comparison, rejects a gap or wrong row kind, and keeps unrelated fields private', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, designUnit: '件',
      beforeQuantity: 6, afterQuantity: 5, beforeSpecification: 'M1', afterSpecification: 'M2', changes: ['decreased', 'specChanged'] }
    const result = { ...batch, baseSnapshotVersion: 2,
      counts: { added: 0, removed: 0, increased: 0, decreased: 1, specChanged: 1 }, reviewCount: 2,
      page: { index: 0, count: 1, next: null }, rows: [row] }
    reply({ ...result, projectId: 'private', rows: [{ ...row, path: 'private' }] })
    await expect(getStockPreparationSnapshotChanges(batch, 0)).resolves.toEqual(result)
    expect(fetch.mock.calls[0]).toEqual([
      `/api/integration/stock-preparation/snapshot-batches/${GOOD_BATCH}/changes?page=0`,
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    ])
    for (const malformed of [
      { ...result, baseSnapshotVersion: 1 },
      { ...result, baseSnapshotVersion: null },
      { ...result, rows: [{ ...row, changes: ['unknown'] }] },
      { ...result, rows: [{ ...row, changes: ['decreased', 'decreased'] }] },
      { ...result, counts: { ...result.counts, decreased: -1 } },
      { ...result, counts: { ...result.counts, decreased: 2 } },
      { ...result, reviewCount: -1 },
      { ...result, page: { index: 0, count: 2, next: null } },
    ]) {
      reply(malformed)
      await expect(getStockPreparationSnapshotChanges(batch, 0)).rejects.toThrow('SNAPSHOT_CHANGES_MALFORMED')
    }
    const first = { ...batch, snapshotVersion: 1 }
    const baseline = { ...result, ...first, baseSnapshotVersion: null, reviewCount: 0,
      counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 0 }, rows: [] }
    reply(baseline)
    await expect(getStockPreparationSnapshotChanges(first, 0)).resolves.toEqual(baseline)
  })

  it('prefers the full comparison of a newer server and pages by it, never by the older top level', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, beforeUnit: 'mg', afterUnit: 'Mg',
      beforeQuantity: 6, afterQuantity: 5, beforeSpecification: 'M1', afterSpecification: 'M1', changes: ['unitChanged', 'versionChanged'],
      fields: [{ field: 'sourceVersion', before: 'A', after: 'B' }] }
    const none = { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 0 }
    const counts = { ...none, unitChanged: 1, positionChanged: 0, levelChanged: 0, parentChanged: 0, versionChanged: 101, materialChanged: 0,
      nameChanged: 0, perLevelChanged: 0, statusChanged: 0, contentChanged: 0 }
    const item = { componentCode: 'SYN-B', componentName: null, specification: 'M8', reason: 'position_ambiguous', beforeLines: 2, afterLines: 1 }
    const details = { counts, reviewCount: 101, notCompared: { material: 2 }, rows: [row], reviewItems: [item],
      page: { index: 1, count: 2, next: null } }
    const top = { ...batch, baseSnapshotVersion: 2, counts: none, reviewCount: 1, page: { index: 1, count: 1, next: null }, rows: [] }
    reply({ ...top, details: { ...details, rows: [{ ...row, pathKey: 'private' }], reviewItems: [{ ...item, pathKey: 'private' }] } })
    await expect(getStockPreparationSnapshotChanges(batch, 1)).resolves.toEqual({
      ...batch, baseSnapshotVersion: 2, ...details, rows: [{ ...row, designUnit: 'Mg' }],
    })
    // A part that is only held has a row without quantities and units.
    const own = { ...row, beforeQuantity: null, afterQuantity: null, beforeUnit: null, afterUnit: null, changes: ['versionChanged'] }
    reply({ ...top, details: { ...details, rows: [own] } })
    expect((await getStockPreparationSnapshotChanges(batch, 1)).rows).toEqual([{ ...own, designUnit: null }])
    const { specification: _specification, ...olderItem } = item
    reply({ ...top, details: { ...details, reviewItems: [olderItem] } })
    expect((await getStockPreparationSnapshotChanges(batch, 1)).reviewItems).toEqual([{ ...item, specification: null }])
    for (const malformed of [
      { ...details, counts: none },
      { ...details, reviewItems: [{ ...item, specification: 8 }] },
      { ...details, rows: [{ ...row, changes: ['unknown'] }] },
      { ...details, rows: [{ ...row, fields: [{ field: 'material', before: {}, after: null }] }] },
      { ...details, reviewItems: undefined },
      { ...details, reviewItems: [{ ...item, beforeLines: -1 }] },
      { ...details, notCompared: { material: -1 } },
    ]) {
      reply({ ...top, details: malformed })
      await expect(getStockPreparationSnapshotChanges(batch, 1)).rejects.toThrow('SNAPSHOT_CHANGES_MALFORMED')
    }
  })

  it('reads only received cells from the exact archived page, preserving null, zero and fractional quantities', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, lineCount: 103 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2', designUnit: '米', receivedQuantity: 2.75 }
    const data = {
      snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, receivedCount: 103, page: { index: 1, count: 2, next: null },
      rows: [row, { ...row, snapshotLineId: 'line-b', receivedQuantity: 0 }, { ...row, snapshotLineId: 'line-c', receivedQuantity: null }],
    }
    reply({ ...data, projectNo: 'hidden', rows: data.rows.map(line => ({ ...line, sourcePath: 'hidden' })) })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual(data)
    expect(fetch.mock.calls[0]).toEqual([
      `/api/integration/stock-preparation/snapshot-batches/${GOOD_BATCH}/received-lines?tenantId=tenant&workspaceId=workspace&projectId=project&page=1`,
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal), assertSession: expect.any(Function) }),
    ])
    const first = { ...data, page: { index: 0, count: 2, next: 1 },
      rows: Array.from({ length: 100 }, (_, index) => ({ ...row, snapshotLineId: 'line-' + index })) }
    reply(first)
    await expect(getStockPreparationSnapshotReceivedLines(batch, 0, scope)).resolves.toEqual(first)
    expect(fetch.mock.calls[1][0]).toMatch(/&page=0$/)
    for (const patch of [
      { snapshotBatchId: 'other' }, { snapshotVersion: 2 }, { receivedCount: 104 },
      { page: { index: 0, count: 2, next: 1 } }, { page: { index: 1, count: 3, next: 2 } },
      { page: { index: 1, count: 2, next: 2 } }, { rows: [row] }, { rows: [row, row, row] },
      { rows: [{ ...row, receivedQuantity: '2.75' }, ...data.rows.slice(1)] },
      { rows: [{ ...row, componentName: {} }, ...data.rows.slice(1)] },
    ]) {
      reply({ ...data, ...patch })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).rejects.toThrow('SNAPSHOT_RECEIVED_LINES_MALFORMED')
    }
    fetch.mockClear()
    await expect(getStockPreparationSnapshotReceivedLines(batch, 2, scope)).rejects.toThrow('SNAPSHOT_RECEIVED_LINES_MALFORMED')
    await expect(getStockPreparationSnapshotReceivedLines(batch, 0, {})).rejects.toThrow('SNAPSHOT_RECEIVED_LINES_MALFORMED')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('accepts the optional archived source version without discarding legacy rows or leaking extra cells', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, lineCount: 4 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2',
      designUnit: '米', receivedQuantity: 2 }
    const data = {
      snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, receivedCount: 4, page: { index: 0, count: 1, next: null },
      rows: [{ ...row, sourceVersion: 'SYN-V2' }, { ...row, snapshotLineId: 'line-b', sourceVersion: null },
        { ...row, snapshotLineId: 'line-c' }, { ...row, snapshotLineId: 'line-d' }],
    }
    for (const malformed of [42, { value: 'SYN-V3' }, '   ']) {
      reply({ ...data, rows: [...data.rows.slice(0, 3), { ...data.rows[3], sourceVersion: malformed, sourcePath: 'SYN-HIDDEN' }] })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 0, scope)).resolves.toEqual(data)
    }
  })

  it('accepts only complete, unique protected-spec reviews of this received page', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, lineCount: 102 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2', designUnit: '件', receivedQuantity: 5 }
    const data = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, receivedCount: 102, page: { index: 1, count: 2, next: null },
      rows: [row, { ...row, snapshotLineId: 'line-b' }] }
    const review = { snapshotLineId: 'line-a', confirmedAt: '2026-12-20T03:00:00.000Z',
      invalidatedAt: '2026-12-20T03:02:00.000Z', deferredAt: '2026-12-20T03:05:00.000Z' }
    const reviews = [review, { ...review, snapshotLineId: 'line-b', deferredAt: null }]
    reply({ ...data, protectedSpecReviews: reviews })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual({ ...data, protectedSpecReviews: reviews })
    const reopenedGroup = reviews.map(value => ({ ...value, planRecordCount: 2 }))
    reply({ ...data, protectedSpecReviews: reopenedGroup })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual({ ...data, protectedSpecReviews: reopenedGroup })
    for (const invalid of [
      [], review, [null], [review, review], [{ ...review, snapshotLineId: 'other-page' }],
      [{ ...review, planRecordCount: 1 }], [{ ...review, planRecordCount: '2' }],
      [{ ...review, reason: 'unknown' }], [{ ...review, confirmedAt: '2026-02-30T03:00:00.000Z' }],
      [{ ...review, invalidatedAt: '2026-12-20T02:59:00.000Z' }],
      [{ ...review, deferredAt: undefined }], [{ ...review, deferredAt: review.confirmedAt }],
      [review, { ...review, snapshotLineId: 'other-page' }],
    ]) {
      reply({ ...data, protectedSpecReviews: invalid })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual(data)
    }
  })

  it('accepts applied specifications only when the written model and ordered evidence match this received page', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, lineCount: 103 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2', designUnit: '件', receivedQuantity: 2 }
    const data = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, receivedCount: 103, page: { index: 1, count: 2, next: null },
      rows: [row, { ...row, snapshotLineId: 'line-b' }, { ...row, snapshotLineId: 'line-c' }] }
    const change = { snapshotLineId: 'line-a', beforeSpecification: 'M1', afterSpecification: 'M2',
      confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt: '2026-12-20T03:05:00.000Z' }
    const protectedReview = { snapshotLineId: 'line-c', confirmedAt: change.confirmedAt, invalidatedAt: change.writtenAt, deferredAt: null }
    const withProtection = { ...data, protectedSpecReviews: [protectedReview] }
    const changes = [change, { ...change, snapshotLineId: 'line-b', beforeSpecification: null, reviewedAt: null }]
    reply({ ...withProtection, appliedSpecChanges: changes })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual({ ...withProtection, appliedSpecChanges: changes })
    for (const invalid of [
      [], change, [null], [change, change], [{ ...change, snapshotLineId: 'other-page' }],
      [{ ...change, dispatchedQuantity: 2 }], [{ ...change, afterSpecification: 'M3' }], [{ ...change, afterSpecification: ' ' }],
      [{ ...change, beforeSpecification: 'M2' }], [{ ...change, beforeSpecification: undefined }],
      [{ ...change, writtenAt: null }], [{ ...change, confirmedAt: '2026-02-30T03:00:00.000Z' }],
      [{ ...change, writtenAt: '2026-12-20T02:59:00.000Z' }], [{ ...change, reviewedAt: change.confirmedAt }],
      [{ ...change, reviewedAt: undefined }], [change, { ...change, snapshotLineId: 'other-page' }],
    ]) {
      reply({ ...withProtection, appliedSpecChanges: invalid })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual(withProtection)
    }
    reply({ ...data, appliedSpecChanges: changes, protectedSpecReviews: [{ ...protectedReview, snapshotLineId: 'other-page' }] })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual({ ...data, appliedSpecChanges: changes })
    const legacyBlank = { ...change, beforeSpecification: '' }
    reply({ ...data, appliedSpecChanges: [legacyBlank] })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual({ ...data, appliedSpecChanges: [legacyBlank] })
  })

  it('keeps name write history only for the exact received line and name on this page', async () => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3 }
    const registered = { registeredProjectNo: 'SYN-PROJECT' }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: '新名称', specification: 'M2', designUnit: '件', receivedQuantity: 2 }
    const data = { ...batch, receivedCount: 102, page: { index: 1, count: 2, next: null },
      rows: [row, { ...row, snapshotLineId: 'line-b', componentName: '另一物料' }],
      standaloneDeferrals: [{ snapshotLineId: 'line-b', deferredAt: '2026-12-20T03:03:00.000Z' }] }
    const change = { snapshotLineId: 'line-a', beforeName: '原名称', afterName: row.componentName,
      confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt: '2026-12-20T03:05:00.000Z' }
    const valid = { ...data, appliedNameChanges: [change,
      { ...change, snapshotLineId: 'line-b', beforeName: null, afterName: '另一物料', reviewedAt: null }] }
    reply(valid)
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, registered)).resolves.toEqual(valid)
    for (const invalid of [
      [change, change], [{ ...change, snapshotLineId: 'other-page' }], [{ ...change, snapshotLineId: 'line-b' }],
      [{ ...change, beforeName: change.afterName }], [{ ...change, beforeName: 1 }],
      [{ ...change, afterName: ' ' }], [{ ...change, afterName: '其他名称' }],
      [{ ...change, writtenAt: '2026-12-20T02:59:00.000Z' }], [{ ...change, reviewedAt: change.confirmedAt }],
      [{ ...change, actorId: 'private-actor' }],
    ]) {
      reply({ ...data, appliedNameChanges: invalid })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 1, registered)).resolves.toEqual(data)
    }
    const paddedName = '新名称 '
    const paddedLine = { ...data, rows: [{ ...row, componentName: paddedName }, data.rows[1]] }
    reply({ ...paddedLine, appliedNameChanges: [{ ...change, afterName: paddedName }] })
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, registered)).resolves.toEqual(paddedLine)
  })

  it.each([
    ['selectedDeferrals', 'standaloneDeferrals'],
    ['standaloneDeferrals', 'selectedDeferrals'],
  ] as const)('validates %s independently for unique lines of this received page', async (field, otherField) => {
    const batch = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, lineCount: 102 }
    const row = { snapshotLineId: 'line-a', componentCode: 'SYN-A', componentName: null, specification: 'M2', designUnit: '件', receivedQuantity: 6 }
    const data = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, receivedCount: 102, page: { index: 1, count: 2, next: null },
      rows: [row, { ...row, snapshotLineId: 'line-b' }] }
    const deferral = { snapshotLineId: 'line-a', deferredAt: '2026-12-20T03:02:00.000Z' }
    const otherDeferral = { ...deferral, deferredAt: '2026-12-20T03:01:00.000Z' }
    const withOtherDeferral = { ...data, [otherField]: [otherDeferral] }
    const withBothDeferrals = { ...withOtherDeferral, [field]: [deferral] }
    reply(withBothDeferrals)
    await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual(withBothDeferrals)
    for (const invalid of [
      [], null, [deferral, deferral], [{ ...deferral, snapshotLineId: 'other-page' }],
      [{ ...deferral, deferredAt: null }], [{ ...deferral, deferredAt: '2026-02-30T03:02:00.000Z' }],
      [{ ...deferral, holdId: 'private-id' }],
    ]) {
      reply({ ...withOtherDeferral, [field]: invalid })
      await expect(getStockPreparationSnapshotReceivedLines(batch, 1, scope)).resolves.toEqual(withOtherDeferral)
    }
  })

  it('only renders dispatch receipts from the requested batch and version with consistent quantities', async () => {
    const row = {
      snapshotLineId: 'line-a', recordId: 'rec-a', componentCode: 'SYNTHETIC', mode: 'supplement',
      designUnit: '件', receivedQuantity: 6, dispatchedQuantity: 2, comparisonQuantity: 4,
    }
    const result = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, dispatchedCount: 1, rows: [row] }
    reply({ ...result, rows: [{ ...row, actorId: 'private-actor' }] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).resolves.toEqual(result)
    reply({ ...result, snapshotVersion: 2 })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).rejects.toThrow('SNAPSHOT_DISPATCH_HISTORY_MALFORMED')
    reply({ ...result, rows: [{ ...row, comparisonQuantity: 2 }] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).rejects.toThrow('SNAPSHOT_DISPATCH_HISTORY_MALFORMED')
    const withBasis = { ...row, comparisonBasisBatchVersion: 2 }
    reply({ ...result, rows: [withBasis] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).resolves.toMatchObject({ rows: [withBasis] })
    reply({ ...result, rows: [{ ...withBasis, comparisonBasisBatchVersion: 3 }] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).rejects.toThrow('SNAPSHOT_DISPATCH_HISTORY_MALFORMED')
    const withModel = { ...row, modelChange: { priorModel: 'M1', receivedModel: 'M2' } }
    reply({ ...result, rows: [withModel] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).resolves.toMatchObject({ rows: [withModel] })
    reply({ ...result, rows: [{ ...withModel, comparisonBasisBatchVersion: 2 }] })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).rejects.toThrow('SNAPSHOT_DISPATCH_HISTORY_MALFORMED')
  })

  it('keeps optional dispatch bindings only for the matching registered project and complete handles', async () => {
    const row = {
      snapshotLineId: 'line-a', recordId: 'rec-a', componentCode: 'SYNTHETIC', mode: 'independent',
      designUnit: '件', receivedQuantity: 6, dispatchedQuantity: 6, comparisonQuantity: null,
    }
    const result = { snapshotBatchId: GOOD_BATCH, snapshotVersion: 3, dispatchedCount: 1, rows: [row] }
    const registered = { registeredProjectNo: 'SYN-A' }
    const registeredTarget = { projectNo: 'SYN-A', sheetId: 'syn-sheet', registrationId: 'syn-registration' }
    reply({ ...result, registeredTarget: { ...registeredTarget, ownerId: 'private-actor' } })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, registered)).resolves.toEqual({ ...result, registeredTarget })
    reply({ ...result, registeredTarget })
    await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, scope)).resolves.toEqual(result)
    for (const target of [{ ...registeredTarget, projectNo: 'SYN-B' }, { ...registeredTarget, sheetId: '..' },
      { projectNo: 'SYN-A', sheetId: 'syn-sheet' }]) {
      reply({ ...result, registeredTarget: target })
      await expect(getStockPreparationSnapshotDispatchHistory(GOOD_BATCH, 3, registered)).resolves.toEqual(result)
    }
  })

  it.each(['.', '..', 'one/two', 'one\\two', 'one%2ftwo', 'one?two', 'one#two', 'one\n', 'one\u0000two'])(
    'rejects a receipt ID that cannot be used as a single opaque path segment (%j)', id => {
      expect(isStockPreparationDispatchLocatorHandle(id)).toBe(false)
    },
  )

  it('carries spec changes from grounded snapshot lines through both review GETs without exposing either value', async () => {
    const { BATCH_OBJECT_ID, RUN_OBJECT_ID, LINE_OBJECT_ID, EXCEPTION_OBJECT_ID } = snapshotReads
    const batches = [pair.baseSnapshotBatchId, GOOD_BATCH].map((snapshotBatchId, index) => ({
      projectId: scope.projectId, snapshotBatchId, snapshotVersion: index + 1, syncRunId: `run-${index + 1}`,
    }))
    const lines = batches.flatMap(({ snapshotBatchId }) => {
      const current = snapshotBatchId === GOOD_BATCH
      const spec = current ? 'synthetic-new-spec' : 'synthetic-old-spec'
      const expansion = [
        { path: 'a', componentCode: 'A', rawQuantity: 1, spec },
        { path: 'b', componentCode: 'B', rawQuantity: current ? 2 : 1, spec },
        // Older snapshots may have no spec field. Adding that column cannot prove a change.
        { path: 'c', componentCode: 'C', rawQuantity: 1, ...(current ? { spec } : {}) },
      ]
      return snapshotMapper.mapExpansionRowsToSnapshotLines(expansion, { snapshotBatchId }).lines
        .map(snapshotPersist.__internals.groundLineRow)
    })
    const request = snapshotRequest({
      [BATCH_OBJECT_ID]: batches,
      [RUN_OBJECT_ID]: batches.map(batch => ({ runId: batch.syncRunId })),
      [LINE_OBJECT_ID]: lines,
      [EXCEPTION_OBJECT_ID]: [],
    })
    const rawSummary = await snapshotReads.getSnapshotDiff(request)
    reply(rawSummary)
    const summary = await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)
    expect(summary).toMatchObject({
      ...pair, blockingExceptionCount: 0, changeCounts: { specChanged: 2, quantityChanged: 1, fingerprintChanged: 1 },
    })
    const base = { baseSnapshotBatchId: summary.baseSnapshotBatchId }
    const rawRows = await snapshotReads.listSnapshotDiffRows({ ...request, ...base })
    expect(JSON.stringify([rawSummary, rawRows])).not.toMatch(/synthetic-(old|new)-spec/)
    reply(rawRows)
    const result = await listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, base)
    expect(result).toMatchObject({ rowCount: 3, heldRowCount: 1 })
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ diffType: 'changed', reviewStatus: 'ready', changeTypes: ['spec_changed'] }),
      expect.objectContaining({
        diffType: 'changed', reviewStatus: 'held',
        changeTypes: expect.arrayContaining(['quantity_changed', 'source_fingerprint_changed', 'spec_changed']),
      }),
      expect.objectContaining({ diffType: 'unchanged', reviewStatus: 'ready', changeTypes: [] }),
    ]))
  })

  it('distinguishes an older summary without spec counts from a measured zero', async () => {
    reply(summaryData)
    const legacy = await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)
    expect(legacy.changeCounts).not.toHaveProperty('specChanged')
    reply({ ...summaryData, changeCounts: { ...summaryData.changeCounts, specChanged: 0 } })
    const current = await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)
    expect(current.changeCounts).toHaveProperty('specChanged', 0)
  })

  it('checks the project and current batch echoed by the list and summary', async () => {
    const list = { projectId: scope.projectId, batchCount: 0, batches: [] }
    reply(list)
    await expect(listStockPreparationSnapshotBatches(scope)).resolves.toEqual(list)
    reply({ ...list, projectId: SECRET })
    await expect(listStockPreparationSnapshotBatches(scope)).rejects.toThrow(/^SNAPSHOT_BATCH_LIST_MALFORMED$/)
    reply({ ...summaryData, snapshotBatchId: SECRET })
    await expect(getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).rejects.toThrow(/^SNAPSHOT_DIFF_MALFORMED$/)
  })

  it('drops unrelated data from batch metadata and counts, tolerating a marked incomplete batch', async () => {
    const incomplete = { ...complete, snapshotBatchId: 'draft', syncRunId: null, lineCount: 0, incomplete: true, snapshotStatus: SECRET }
    reply({ projectId: scope.projectId, batchCount: 2, batches: [{ ...complete, extra: SECRET }, incomplete], extra: SECRET })
    expect(await listStockPreparationSnapshotBatches(scope)).toEqual({
      projectId: scope.projectId, batchCount: 2, batches: [complete, { ...incomplete, snapshotStatus: 'unknown' }],
    })
    reply({ ...summaryData, extra: SECRET, changeCounts: { ...summaryData.changeCounts, extra: SECRET } })
    expect(await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).toEqual(summaryData)
  })

  it.each([
    [complete, complete], [{ ...complete, incomplete: undefined }], [{ ...complete, lineCount: 0 }],
    [{ ...complete, snapshotVersion: SECRET }], [{ ...complete, lineCount: SECRET }], [{ ...complete, syncRunId: null }],
  ].map(batches => ({ batches })))('rejects incomplete or ambiguous metadata %#', async ({ batches }) => {
    reply({ projectId: scope.projectId, batchCount: batches.length, batches })
    await expect(listStockPreparationSnapshotBatches(scope)).rejects.toThrow(/^SNAPSHOT_BATCH_LIST_MALFORMED$/)
  })

  it.each([SECRET, '0', null, false, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])('never displays malformed snapshot counts %#', async counter => {
    reply({ ...summaryData, changeCounts: { ...summaryData.changeCounts, specChanged: counter } })
    await expect(getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).rejects.toThrow(/^SNAPSHOT_DIFF_MALFORMED$/)
    reply({ ...summaryData, changeCounts: { ...summaryData.changeCounts, materialChanged: counter } })
    await expect(getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).rejects.toThrow(/^SNAPSHOT_DIFF_MALFORMED$/)
    reply({ ...summaryData, blockingExceptionCount: counter })
    await expect(getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).rejects.toThrow(/^SNAPSHOT_DIFF_MALFORMED$/)
  })

  it.each([undefined, '', '  ', ' base-a ', GOOD_BATCH, 42])('rejects unusable summary base %s', async (baseSnapshotBatchId) => {
    reply({ ...summaryData, baseSnapshotBatchId })
    await expect(getStockPreparationSnapshotDiff(GOOD_BATCH, scope)).rejects.toThrow(/^SNAPSHOT_DIFF_MALFORMED$/)
  })

  it('sends the exact summary base with scope, then drops both batch handles from the parsed rows', async () => {
    reply(summaryData)
    const summary = await getStockPreparationSnapshotDiff(GOOD_BATCH, scope)
    reply(details)
    const result = await listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, {
      baseSnapshotBatchId: summary.baseSnapshotBatchId,
    })
    const request = {
      cache: 'no-store', headers: { 'X-Stock-Prep-Snapshot-Spec': '1' },
      signal: expect.any(AbortSignal), assertSession: expect.any(Function),
    }
    expect(fetch.mock.calls[0]).toEqual([
      `/api/integration/stock-preparation/snapshot-batches/${GOOD_BATCH}/diff?tenantId=tenant&workspaceId=workspace&projectId=project`,
      request,
    ])
    expect(fetch.mock.calls[1]).toEqual([
      `/api/integration/stock-preparation/snapshot-batches/${GOOD_BATCH}/diff/rows?tenantId=tenant&workspaceId=workspace&projectId=project&baseSnapshotBatchId=base-a`,
      request,
    ])
    expect(result).toEqual(parseRows(details.rows))
  })

  it('keeps the project optional without inferring one from the batch handle', async () => {
    reply(summaryData)
    await getStockPreparationSnapshotDiff(GOOD_BATCH, { tenantId: 'tenant' }, { cache: 'no-store' })
    expect(fetch.mock.calls[0]).toEqual([
      `/api/integration/stock-preparation/snapshot-batches/${GOOD_BATCH}/diff?tenantId=tenant`,
      {
        cache: 'no-store', headers: { 'X-Stock-Prep-Snapshot-Spec': '1' },
        signal: expect.any(AbortSignal), assertSession: expect.any(Function),
      },
    ])
  })

  it.each([
    { rowCount: 2 }, { rowCount: '1' }, { heldRowCount: 0 }, { heldRowCount: 2 }, { rows: [] },
  ])('rejects inconsistent row coverage before an unfiltered preview %#', async override => {
    reply({ ...details, ...override })
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope)).rejects.toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
  })

  it('allows server-filtered rows to have fewer holds than the full comparison', async () => {
    reply({ ...details, rowCount: 0, rows: [] })
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, { reviewStatus: 'ready' }))
      .resolves.toEqual({ rowCount: 0, heldRowCount: 0, rows: [] })
  })

  it('keeps a previously full comparison readable when one move splits into two rows', async () => {
    const { BATCH_OBJECT_ID, RUN_OBJECT_ID, LINE_OBJECT_ID } = snapshotReads
    const batches = [pair.baseSnapshotBatchId, GOOD_BATCH].map((snapshotBatchId, i) => ({
      projectId: scope.projectId, snapshotBatchId, snapshotVersion: i + 1, syncRunId: 'run-' + i,
    }))
    const request = snapshotRequest({
      [BATCH_OBJECT_ID]: batches,
      [RUN_OBJECT_ID]: batches.map(batch => ({ runId: batch.syncRunId })),
      [LINE_OBJECT_ID]: batches.flatMap(({ snapshotBatchId }, side) => Array.from({ length: 2000 }, (_, i) => ({
        snapshotBatchId, childDrawingNo: SECRET, childVersion: 'A', designQty: 1,
        pathKey: JSON.stringify([String(i), String(i === 1999 ? side : i % 2)]),
      }))),
    })
    // The strict physical-record fake returns all matches. Apply the requested page here.
    const api = request.recordsApi as { queryRecords(input: { offset: number, limit: number }): Promise<object[]> }
    const readAll = api.queryRecords.bind(api)
    api.queryRecords = async input => (await readAll(input)).slice(input.offset, input.offset + input.limit)
    fetch.mockImplementation(async url => {
      const query = new URLSearchParams(url.split('?')[1])
      try {
        const data = await snapshotReads.listSnapshotDiffRows({
          ...request, baseSnapshotBatchId: query.get('baseSnapshotBatchId'), diffType: query.get('diffType'),
        })
        return Response.json({ ok: true, data })
      } catch (error) {
        const { status, code, details } = error as { status: number, code: string, details: object }
        return Response.json({ ok: false, error: { code, details } }, { status })
      }
    })
    const result = await listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, { baseSnapshotBatchId: pair.baseSnapshotBatchId })
    expect([result.rowCount, result.heldRowCount]).toEqual([2001, 2])
    expect(result.rows.filter(row => row.reviewStatus === 'held').map(row => row.diffType).sort()).toEqual(['added', 'removed'])
    expect(JSON.stringify(result).includes(SECRET)).toBe(false)
  })

  it('rejects incomplete type groups and never retries an ordinary over-limit response', async () => {
    const filters = { baseSnapshotBatchId: pair.baseSnapshotBatchId }
    const tooLarge = (details: object) => Response.json({ ok: false, error: { code: 'SNAPSHOT_READS_ROWS_TOO_LARGE', details } }, { status: 422 })
    fetch.mockResolvedValueOnce(tooLarge({ maxRows: 2000 }))
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, filters)).rejects.toMatchObject({ status: 422 })
    expect(fetch).toHaveBeenCalledTimes(1)
    fetch.mockResolvedValueOnce(tooLarge({ maxRows: 2000, byDiffType: { added: 1, removed: 1, unchanged: 1999 }, heldRowCount: 2 }))
    for (let i = 0; i < 3; i++) reply({ ...pair, rowCount: 0, heldRowCount: 2, rows: [] })
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, filters)).rejects.toThrow(SNAPSHOT_DIFF_ROWS_MALFORMED)
  })

  it.each([
    { label: 'wrong current', expected: 'base-a', echo: { snapshotBatchId: SECRET } },
    { label: 'missing current', expected: 'base-a', echo: { snapshotBatchId: undefined } },
    { label: 'C/B in place of C/A', expected: 'base-a', echo: { baseSnapshotBatchId: 'base-b' } },
    { label: 'missing predecessor', expected: 'base-a', echo: { baseSnapshotBatchId: null } },
    { label: 'new predecessor after first-batch summary', expected: null, echo: { baseSnapshotBatchId: 'base-a' } },
    { label: 'missing first-batch echo', expected: null, echo: { baseSnapshotBatchId: undefined } },
  ])('rejects $label even with an empty rows array', async ({ expected, echo }) => {
    reply({ ...pair, ...echo, rowCount: 0, heldRowCount: 0, rows: [] })
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, { baseSnapshotBatchId: expected }))
      .rejects.toThrow(/^SNAPSHOT_DIFF_ROWS_MALFORMED$/)
  })

  it('omits a null base on the wire and keeps auto-pick available to callers without a base', async () => {
    reply({ ...details, baseSnapshotBatchId: null })
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope, { baseSnapshotBatchId: null }))
      .resolves.toEqual(parseRows(details.rows))
    reply(details)
    await expect(listStockPreparationSnapshotDiffRows(GOOD_BATCH, scope)).resolves.toEqual(parseRows(details.rows))
    for (const [url] of fetch.mock.calls) expect(url).not.toContain('baseSnapshotBatchId')
  })
})

describe('client/server vocabulary tripwire (drift guard)', () => {
  const sorted = (xs: readonly string[]) => [...xs].sort()

  it('client STOCK_PREP_DIFF_TYPES equals the backend DIFF_TYPES', () => {
    expect(sorted(STOCK_PREP_DIFF_TYPES)).toEqual(sorted(Object.values(backendDiff.DIFF_TYPES)))
  })
  it('client STOCK_PREP_REVIEW_STATUSES equals the backend REVIEW_STATUSES', () => {
    expect(sorted(STOCK_PREP_REVIEW_STATUSES)).toEqual(sorted(Object.values(backendDiff.REVIEW_STATUSES)))
  })
  it('client STOCK_PREP_CHANGE_TYPES equals the backend CHANGE_TYPES', () => {
    expect(sorted(STOCK_PREP_CHANGE_TYPES)).toEqual(sorted(Object.values(backendDiff.CHANGE_TYPES)))
  })
})
