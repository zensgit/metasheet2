import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { registerStockCommands } from '../../src/commands/stock/register.js'
import { run } from '../../src/program.js'
import {
  expectFailure,
  harness,
  response,
} from './helpers.js'

const LIST = '/api/integration/stock-preparation/snapshot-batches?projectId=demo-project'
const DIFF = '/api/integration/stock-preparation/snapshot-batches/batch-002/diff?baseSnapshotBatchId=batch-001'

const counts = {
  added: 0, removed: 0, quantityChanged: 0, unitChanged: 0, versionChanged: 0,
  pathChanged: 0, missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0,
}

function batchList(batches: Array<Record<string, unknown>> = []) {
  return response({
    projectId: 'demo-project',
    batchCount: batches.length,
    batches,
  })
}

function listedBatch() {
  return {
    snapshotBatchId: 'batch-002',
    snapshotVersion: 4,
    snapshotStatus: 'sealed',
    syncRunId: 'run-secret',
    lineCount: 12,
    createdAtPresent: true,
    incomplete: false,
  }
}

function diffBody(overrides: Record<string, unknown> = {}) {
  return response({
    snapshotBatchId: 'batch-002',
    baseSnapshotBatchId: 'batch-001',
    changeCounts: { ...counts, added: 2 },
    blockingExceptionCount: 3,
    ...overrides,
  })
}

function noVerdict(text: string) {
  expect(text).not.toMatch(/对账通过|无差异|未解决阻断/)
}

async function runCommand(args: string[], routes: Parameters<typeof harness>[0] = {}) {
  const h = harness(routes)
  let exitCode = -1
  const program = new Command()
  program.exitOverride()
  program.configureOutput({ writeOut() {}, writeErr() {} })
  program.option('--json')
  program.option('--quiet')
  registerStockCommands(program, { ...h.deps, setExitCode: (code) => { exitCode = code } })
  try {
    await program.parseAsync(['--json', ...args], { from: 'user' })
  } catch {
    exitCode = exitCode === -1 ? 2 : exitCode
  }
  return { h, exitCode }
}

describe('stock snapshot commands', () => {
  it('lists one project and keeps only the batch id, version, line count, and incomplete flag', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'list', '--project-id', 'demo-project'],
      { [LIST]: batchList([listedBatch()]) },
    )
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: LIST }])
    expect(h.json()).toMatchObject({
      schemaVersion: 1,
      ok: true,
      command: 'stock snapshot list',
      data: {
        projectId: 'demo-project',
        batchCount: 1,
        batches: [{ snapshotBatchId: 'batch-002', snapshotVersion: 4, lineCount: 12, incomplete: false }],
      },
    })
    expect(h.stdout()).not.toMatch(/sealed|run-secret|createdAt/)
    h.assertReadOnly()
  })

  it('keeps a listed batch when the server omits its id', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'list', '--project-id', 'demo-project'],
      { [LIST]: batchList([{ ...listedBatch(), snapshotBatchId: null, lineCount: 3, incomplete: false }]) },
    )
    expect(exitCode).toBe(0)
    expect(h.json().data.batches).toEqual([
      { snapshotBatchId: null, snapshotVersion: 4, lineCount: 3, incomplete: false },
    ])
  })

  it.each(['snapshotStatus', 'syncRunId', 'createdAtPresent'])('rejects a batch missing %s', async (field) => {
    const batch = { ...listedBatch() }
    delete batch[field as keyof ReturnType<typeof listedBatch>]
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'list', '--project-id', 'demo-project'],
      { [LIST]: batchList([batch]) },
    )
    expect(exitCode).toBe(1)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock snapshot list', 'INVALID_RESPONSE', 'snapshot-list')
  })

  it('rejects a complete batch that has no sync run', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'list', '--project-id', 'demo-project'],
      { [LIST]: batchList([{ ...listedBatch(), syncRunId: null, incomplete: false }]) },
    )
    expect(exitCode).toBe(1)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock snapshot list', 'INVALID_RESPONSE', 'snapshot-list')
  })

  it('keeps an incomplete batch with no sync run and does not show the run id', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'list', '--project-id', 'demo-project'],
      { [LIST]: batchList([{ ...listedBatch(), syncRunId: null, incomplete: true }]) },
    )
    expect(exitCode).toBe(0)
    expect(h.stdout()).not.toMatch(/run-secret|syncRunId|sealed|createdAt/)
    expect(h.json().data.batches).toEqual([
      { snapshotBatchId: 'batch-002', snapshotVersion: 4, lineCount: 12, incomplete: true },
    ])
  })

  it.each([
    ['stock', 'snapshot', 'list', '--project-id', '-h'],
    ['stock', 'snapshot', 'diff', 'batch-002', '--base', '-h'],
  ])('rejects a flag used as an identifier before any request: %j', async (...args) => {
    const { h, exitCode } = await runCommand(args)
    expect(exitCode).toBe(2)
    expect(h.calls).toHaveLength(0)
  })

  it('returns an empty list without calling it a reconciliation result', async () => {
    const h = harness({ [LIST]: batchList() })
    h.deps.json = false
    const program = new Command()
    registerStockCommands(program, { ...h.deps, setExitCode: () => undefined })
    await program.parseAsync(['stock', 'snapshot', 'list', '--project-id', 'demo-project'], { from: 'user' })
    expect(h.calls).toHaveLength(1)
    noVerdict(h.stdout())
    expect(h.stdout()).toContain('没有可列出的快照批次')
    expect(h.stdout()).toContain('批次数      0')
  })

  it('diffs an explicit different base once and keeps the blocking count', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-001'],
      { [DIFF]: diffBody() },
    )
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: DIFF }])
    expect(h.json().data).toMatchObject({
      snapshotBatchId: 'batch-002',
      baseSnapshotBatchId: 'batch-001',
      blockingExceptionCount: 3,
      changeCounts: { added: 2 },
    })
    expect(h.calls[0]?.path).not.toContain('/diff/rows')
    h.assertReadOnly()
  })

  it('rejects a non-zero count outside the ten agreed keys', async () => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-001'],
      { [DIFF]: diffBody({ changeCounts: { ...counts, parentChanged: 1 } }) },
    )
    expect(exitCode).toBe(1)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock snapshot diff', 'INVALID_RESPONSE', 'snapshot-diff')
    expect(h.stdout()).not.toContain('parentChanged')
    noVerdict(h.stdout())
  })

  it('prints verified zero counts without a pass label', async () => {
    const h = harness({ [DIFF]: diffBody({ changeCounts: counts, blockingExceptionCount: 0 }) })
    h.deps.json = false
    const program = new Command()
    registerStockCommands(program, { ...h.deps, setExitCode: () => undefined })
    await program.parseAsync(['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-001'], { from: 'user' })
    noVerdict(h.stdout())
    expect(h.stdout()).toContain('阻断级别计数    0')
    expect(h.stdout()).toContain('新增 0')
  })

  it.each([
    ['stock', 'snapshot', 'diff', 'batch-002'],
    ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-002'],
    ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-002', '--base', 'batch-001'],
    ['stock', 'snapshot', 'diff', '', '--base', 'batch-001'],
    ['stock', 'snapshot', 'diff', '..', '--base', 'batch-001'],
    ['stock', 'snapshot', 'diff', 'a/b', '--base', 'batch-001'],
    ['stock', 'snapshot', 'list', '--project-id', ''],
    ['stock', 'snapshot', 'list', '--project-id', '../secret'],
  ])('rejects %j before any request', async (...args) => {
    const { h, exitCode } = await runCommand(args)
    expect(exitCode).toBe(2)
    expect(h.calls).toHaveLength(0)
  })

  it.each([
    [404, 5, 'NOT_FOUND'],
    [409, 6, 'BATCH_INCOMPLETE'],
    [401, 3, 'AUTH_REQUIRED'],
    [403, 4, 'FORBIDDEN'],
  ])('maps diff HTTP %i to exit %i and does not retry', async (status, exitCode, code) => {
    const { h, exitCode: actual } = await runCommand(
      ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-001'],
      { [DIFF]: { status, json: { ok: false, error: { message: 'raw server detail' } } } },
    )
    expect(actual).toBe(exitCode)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock snapshot diff', code, 'snapshot-diff')
    noVerdict(h.stdout())
    expect(h.stdout()).not.toContain('raw server detail')
  })

  it.each([
    [{ snapshotBatchId: 'batch-002', baseSnapshotBatchId: null, changeCounts: counts, blockingExceptionCount: 0 }],
    [{ snapshotBatchId: 'other', baseSnapshotBatchId: 'batch-001', changeCounts: counts, blockingExceptionCount: 0 }],
    [{ snapshotBatchId: 'batch-002', baseSnapshotBatchId: 'batch-001' }],
  ])('rejects an unverified diff body', async (data) => {
    const { h, exitCode } = await runCommand(
      ['stock', 'snapshot', 'diff', 'batch-002', '--base', 'batch-001'],
      { [DIFF]: response(data) },
    )
    expect(exitCode).toBe(1)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock snapshot diff', 'INVALID_RESPONSE', 'snapshot-diff')
    noVerdict(h.stdout())
  })

  it('answers snapshot help without a network call', async () => {
    let called = false
    const code = await run(['stock', 'snapshot', 'list', '--help'], {
      stdout: { write() {} },
      stderr: { write() {} },
      fetch: async () => {
        called = true
        throw new Error('network')
      },
    })
    expect(code).toBe(0)
    expect(called).toBe(false)
  })
})
