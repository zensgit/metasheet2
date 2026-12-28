import * as ownerIdentity from '../../src/integration/yida-owner-identity'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { types } from 'node:util'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import type {
  YidaOwnerRuntimeBinding, YidaOwnerRuntimeDependencies,
} from '../../src/integration/yida-owner-runtime'
// Y9 phase-2d refuter [1]: the REAL owner router, for the recovery entry's end-to-end report check (writebackThroughRoute).
import { createIntegrationYidaOwnerRouter, yidaOwnerNoStoreMiddleware, type YidaOwnerHttpPort } from '../../src/routes/integration-yida-owner'

// CONTROL PATH ONLY. The native core import is substituted below to isolate
// registration, exact switch, cancellation and drain. These green tests do
// not prove JWT, ACL, permanent-owner equality, grants or PostgreSQL authority.
type RuntimeModule = typeof import('../../src/integration/yida-owner-runtime')
type CoreDependencies = {
  context: { actorId: string; tenantId: string; workspaceId: null }
  database: YidaOwnerRuntimeDependencies['database']
  security: YidaOwnerRuntimeDependencies['security']
  primitives: unknown
  multiTarget?: boolean
  // D21 (slice Y5): present only when the host injected a re-authorizer.
  reauthorizeSourceBinding?: unknown
}
type FakeAuthority = {
  prepareDraft(input: unknown): Promise<unknown>
  preview(input: unknown): Promise<unknown>
  approvals: { approve(input: unknown): Promise<unknown>; revoke(input: unknown): Promise<unknown> }
  observe(input: unknown): Promise<unknown>
  proveDraftTarget(input: unknown): Promise<unknown>
}
type Factory = (deps: CoreDependencies) => FakeAuthority
const nativeRequire = createRequire(import.meta.url)
const sourcePath = fileURLToPath(new URL('../../src/integration/yida-owner-runtime.ts', import.meta.url))
const originalSource = readFileSync(sourcePath, 'utf8')
const actor = Object.freeze({ actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null })
const grant = Object.freeze({ grantId: 'synthetic-grant' })
const selected = Object.freeze({ operationId: 'synthetic-operation', rowKey: 'synthetic-row' })
const approved = Object.freeze({ ...selected, confirmationId: 'synthetic-confirmation' })
const submission = Object.freeze({ ...grant, submissionId: 'synthetic-submission' })
const approval = Object.freeze({ ...grant, ...selected, targetRef: 'synthetic-target', approvedAt: 1, expiresAt: 100,
  maxAttempts: 1, remainingAttempts: 0, status: 'admitted', revoked: false,
  admissionId: 'synthetic-admission', ledgerId: 'synthetic-ledger', canSend: false, externalWriteAttempted: false })
const delivered = Object.freeze({ approval,
  delivery: Object.freeze({ id: 'synthetic-ledger', status: 'acknowledged', durable: true }),
  reused: false, status: 'acknowledged', externalWriteAttempted: true, businessVerified: false, durable: true })
function deferred<T = unknown>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function ticks() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
function fakeAuthority(): FakeAuthority {
  return {
    prepareDraft: vi.fn(async () => Object.freeze({ operationId: 'synthetic-operation' })),
    preview: vi.fn(async () => selected),
    approvals: { approve: vi.fn(async () => approval), revoke: vi.fn(async () => approval) },
    observe: vi.fn(async () => Object.freeze({ approval, delivery: null })),
    proveDraftTarget: vi.fn(async () => Object.freeze({ proven: true })),
  }
}
function loadRuntime(factory: Factory, source = originalSource, ownCoreErrors = new WeakMap<object, string>()): RuntimeModule {
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', compiled)((specifier: string) => {
    if (specifier === 'node:util') return { types }
    if (specifier === './yida-owner-identity') return ownerIdentity
    if (specifier === './yida-send-approval-service') return {
      createInternalYidaSendExecutionAuthority: factory,
      yidaSendApprovalErrorCode: (error: unknown) => ownCoreErrors.get(error as object),
    }
    // Y9: the host live re-check of the issue-confirm write-back. The control path never reaches it: only the cursor
    // refusal mapping and the C2 log-code helper below bind the write-back capability, and their runs answer without
    // calling the re-check; it refuses if anything ever calls it.
    if (specifier === './yida-issue-confirm-writeback-authority') return {
      yidaIssueConfirmLiveRecheck: async () => { throw new Error('UNIT_RECHECK_MUST_NOT_RUN') },
    }
    throw new Error('Unexpected unit import')
  }, exports)
  return exports as RuntimeModule
}
function fixture(options: {
  source?: string; enablement?: unknown; readEnablement?: () => unknown; readMultiTarget?: () => unknown
  factory?: Factory; database?: YidaOwnerRuntimeDependencies['database']
  security?: YidaOwnerRuntimeDependencies['security']; result?: unknown
  readMultiTarget?: () => unknown
  // D17 b (R-88): INTEGRATION_YIDA_SHEET_SOURCE_ENABLED as the runtime reads it; handed over only when present.
  readSheetSource?: () => unknown
  // D21 (slice Y5): the host's in-transaction re-authorizer; handed to the runtime only when the option is present.
  reauthorizeSourceBinding?: unknown
  // Y9: the post-ACK log sink; handed to the runtime only when present.
  warn?: (code: string) => void
} = {}) {
  const authority = fakeAuthority()
  const coreFactory = vi.fn(options.factory ?? (() => authority))
  const module = loadRuntime(coreFactory, options.source)
  const query = vi.fn<Queryable['query']>(async () => ({ rows: [{ synthetic: true }], rowCount: 7 }))
  const database = options.database ?? { transaction: vi.fn(async work => work({ query })) }
  const security = options.security ?? { encrypt: vi.fn(async text => `enc:${text}`), decrypt: vi.fn(async () => 'synthetic-plain') }
  const fetcher = vi.fn(async () => { throw new Error('No protocol IO in control unit tests') })
  const readEnablement = vi.fn(options.readEnablement ?? (() => Object.hasOwn(options, 'enablement') ? options.enablement : 'true'))
  const runtime = module.createYidaOwnerRuntime({ database, security, fetch: fetcher, readEnablement,
    ...(options.readMultiTarget ? { readMultiTargetEnablement: options.readMultiTarget } : {}),
    ...(options.readSheetSource ? { readSheetSourceEnablement: options.readSheetSource } : {}),
    ...(Object.hasOwn(options, 'reauthorizeSourceBinding')
      ? { reauthorizeSourceBinding: options.reauthorizeSourceBinding as YidaOwnerRuntimeDependencies['reauthorizeSourceBinding'] } : {}),
    ...(options.warn ? { warn: options.warn } : {}) })
  const submit = vi.fn(async () => options.result ?? delivered)
  const createPrimitives = vi.fn(() => Object.freeze({}))
  const createSendPort = vi.fn(() => Object.freeze({ submit, inspect: vi.fn() }))
  const binding = { createPrimitives, createSendPort } as unknown as YidaOwnerRuntimeBinding
  return { module, runtime, binding, coreFactory, authority, database, security, query, fetcher, readEnablement, createPrimitives, createSendPort, submit }
}
async function active(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options)
  const registration = await f.runtime.createPluginCapability().activate(f.binding)
  return { ...f, registration }
}

// Y6 (carry-forward from #6794): a source binding is produced only by the sheet-source route, which exists only
// while the multi-target switch reads exactly 'true'. If the switch flips OFF during the sheet read, the route
// still hands prepareDraft a binding; the runtime must refuse it at its input boundary, before any authority work.
const boundDraft = Object.freeze({ config: {}, rowsText: '[]', sourceBinding: Object.freeze({ sheetId: 'synthetic-sheet' }) })
const MULTI_TARGET_OFF: ReadonlyArray<[string, (() => unknown) | undefined]> = [['absent', undefined], ["'false'", () => 'false'],
  ["'TRUE'", () => 'TRUE'], ['boolean true', () => true], ['throwing', () => { throw new Error('synthetic-private-switch') }]]
async function sourceBindingRefusedWhileOff(source = originalSource, readSheetSource?: () => unknown) {
  for (const [name, readMultiTarget] of MULTI_TARGET_OFF) {
    const f = await active({ source, readMultiTarget, readSheetSource })
    try {
      await expect(f.runtime.prepareDraft(actor, boundDraft), name).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      expect(f.authority.prepareDraft, name).not.toHaveBeenCalled()
      expect(f.coreFactory, name).not.toHaveBeenCalled()
      expect(f.database.transaction, name).not.toHaveBeenCalled()
    } finally { await f.runtime.stop() }
  }
}

// D17 b (owner 2026-11-07, R-88): INTEGRATION_YIDA_SHEET_SOURCE_ENABLED. With multi-target OFF, a binding (and the
// owner proof the route runs before its sheet read) is admitted only while this switch reads exactly 'true'.
const SHEET_SOURCE_OFF: ReadonlyArray<[string, (() => unknown) | undefined]> = [['absent', undefined], ["'false'", () => 'false'],
  ["'TRUE'", () => 'TRUE'], ["' true'", () => ' true'], ["'true '", () => 'true '], ['boolean true', () => true], ["'1'", () => '1'],
  ['throwing', () => { throw new Error('synthetic-private-switch') }]]
async function sheetSourceRefusedWhileOff(source = originalSource) {
  for (const [name, readSheetSource] of SHEET_SOURCE_OFF) {
    const f = await active({ source, readMultiTarget: () => 'false', readSheetSource })
    try {
      expect(f.runtime.sheetSourceEnabled(), name).toBe(false)
      await expect(f.runtime.prepareDraft(actor, boundDraft), name).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      await expect(f.runtime.proveDraftOwner(actor, {}), name).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      expect(f.authority.prepareDraft, name).not.toHaveBeenCalled()
      expect(f.authority.proveDraftTarget, name).not.toHaveBeenCalled()
      expect(f.coreFactory, name).not.toHaveBeenCalled()
      expect(f.database.transaction, name).not.toHaveBeenCalled()
    } finally { await f.runtime.stop() }
  }
}
// The run's authority is told about the sheet source only while the switch reads exactly 'true'.
async function sheetSourceAuthorityBit(source = originalSource) {
  const { sourceBinding: _binding, ...pasted } = boundDraft
  for (const [name, readSheetSource, expected] of [['off', () => 'false', false], ['on', () => 'true', true]] as const) {
    const f = await active({ source, readMultiTarget: () => 'false', readSheetSource })
    try {
      await f.runtime.prepareDraft(actor, pasted)
      const deps = f.coreFactory.mock.calls[0][0] as unknown as Record<string, unknown>
      expect(Object.hasOwn(deps, 'sheetSource'), name).toBe(expected)
      if (expected) expect(deps.sheetSource, name).toBe(true)
      expect(Object.hasOwn(deps, 'multiTarget'), name).toBe(false)
    } finally { await f.runtime.stop() }
  }
}
// Sheet source without multi-target is slot 1 only: a targetRef stays refused on the draft and on the owner proof.
async function sheetSourceKeepsSlotOne(source = originalSource) {
  const f = await active({ source, readMultiTarget: () => 'false', readSheetSource: () => 'true' })
  try {
    await expect(f.runtime.prepareDraft(actor, { ...boundDraft, targetRef: TARGET_REF_FIXTURE })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    await expect(f.runtime.proveDraftOwner(actor, { targetRef: TARGET_REF_FIXTURE })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    expect(f.authority.prepareDraft).not.toHaveBeenCalled()
    expect(f.authority.proveDraftTarget).not.toHaveBeenCalled()
  } finally { await f.runtime.stop() }
}
const TARGET_REF_FIXTURE = '00000000-0000-4000-8000-0000000000aa'
// Y9 sweep (round-3 refuter F3): the runtime's own mapping of the core's closed cursor refusal, with the owner proof
// passing (this harness substitutes the core authority, so proveDraftTarget resolves). A capability that answers
// { enabled: true, results: [], refused: 'STALE' } is the runtime's own error with the wire code
// YIDA_ISSUE_CONFIRM_CURSOR_STALE (the plugin core's fixed text; the host never imports the plugin, so the literal is
// pinned here), 'AFTER' is YIDA_OWNER_RUNTIME_INPUT, and any other refusal is UNAVAILABLE. Each after the live proof,
// with the run called exactly once.
const SWEEP_CURSOR_FIXTURE = 'c3ludGhldGljLXN3ZWVwLWN1cnNvcg'
async function writebackCursorRefusals(source = originalSource) {
  for (const [refused, code] of [['STALE', 'YIDA_ISSUE_CONFIRM_CURSOR_STALE'], ['AFTER', 'YIDA_OWNER_RUNTIME_INPUT'],
    ['OTHER', 'YIDA_OWNER_RUNTIME_UNAVAILABLE']] as const) {
    const f = fixture({ source })
    const run = vi.fn(async () => Object.freeze({ enabled: true, results: [], refused }))
    const createIssueConfirmWriteback = vi.fn(() => Object.freeze({ run }))
    await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback,
      issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
    try {
      const error = await f.runtime.issueConfirmWriteback(actor, { after: SWEEP_CURSOR_FIXTURE }).then(() => undefined, (caught: unknown) => caught)
      expect(error, refused).toBeInstanceOf(f.module.YidaOwnerRuntimeError)
      expect([(error as { code?: unknown }).code, (error as Error).message], refused).toEqual([code, code])
      expect(f.authority.proveDraftTarget, refused).toHaveBeenCalledWith({})
      expect(run, refused).toHaveBeenCalledTimes(1)
      expect(run.mock.calls[0][0], refused).toEqual({ after: SWEEP_CURSOR_FIXTURE })
    } finally { await f.runtime.stop() }
  }
}

// Y9 (stock-prep C2): the post-ACK run's log codes, as the runtime maps the write-back answer of an acknowledged send.
// A run that finished with a retryable row logs YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED once; a skip or a traced outcome
// logs nothing; a rejected run logs the failure code alone.
async function writebackDeferredSignal(source = originalSource) {
  const ledgerId = delivered.delivery.id
  for (const [name, answer, expected] of [
    ['retryable', async () => Object.freeze({ enabled: true, results: [{ ledgerId, kind: 'retryable', code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' }] }),
      ['YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED']],
    ['skip project_sheets_disabled', async () => Object.freeze({ enabled: true, results: [{ ledgerId, kind: 'skip', reason: 'project_sheets_disabled' }] }), []],
    ['outcome written', async () => Object.freeze({ enabled: true, results: [{ ledgerId, kind: 'outcome', outcome: 'written', recorded: true }] }), []],
    ['rejected', async () => { throw new Error('SYNTHETIC_WRITEBACK_REJECTED') }, ['YIDA_ISSUE_CONFIRM_WRITEBACK_AFTER_ACK_FAILED']],
    // Once per run, not once per row (stock-prep EX-04): two retryable rows in one (fake, multi-row) answer, one line.
    ['two retryable rows', async () => Object.freeze({ enabled: true, results: [{ ledgerId, kind: 'retryable', code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' },
      { ledgerId: 'synthetic-ledger-2', kind: 'retryable', code: 'YIDA_ISSUE_CONFIRM_RECORDS_INVALID' }] }), ['YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED']],
  ] as const) {
    const warnings: string[] = []
    const f = fixture({ source, warn: code => { warnings.push(code) } })
    const run = vi.fn(answer)
    const createIssueConfirmWriteback = vi.fn(() => Object.freeze({ run }))
    await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback,
      issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
    try {
      await expect(f.runtime.submit(actor, submission), name).resolves.toMatchObject({ status: 'acknowledged' })
      const deadline = Date.now() + 2000
      while (run.mock.calls.length === 0 || (expected.length > 0 && warnings.length === 0)) {
        if (Date.now() > deadline) break
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(run.mock.calls, name).toEqual([[{ ledgerIds: [ledgerId] }]])
      expect(warnings, name).toEqual(expected)
    } finally { await f.runtime.stop() }
  }
}

// Y9 (stock-prep ruling on post-ACK terminal non-write outcomes): a post-ACK run that finished with such an outcome logs
// YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN plus `outcome=count` pairs (the core's vocabulary order) once; written /
// already_set / kept_existing, a skip or an unknown outcome string log nothing; with a retryable row as well, DEFERRED
// comes first. The recovery entry never logs it (its caller sees the rows).
const UNWRITTEN = 'YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN'
async function postAckWarnings(source: string, answer: () => Promise<unknown>, name: string, expected: readonly string[]) {
  const ledgerId = delivered.delivery.id
  const warnings: string[] = []
  const f = fixture({ source, warn: code => { warnings.push(code) } })
  const run = vi.fn(answer)
  await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback: vi.fn(() => Object.freeze({ run })),
    issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
  try {
    await expect(f.runtime.submit(actor, submission), name).resolves.toMatchObject({ status: 'acknowledged' })
    const deadline = Date.now() + 2000
    while (run.mock.calls.length === 0 || warnings.length < expected.length) {
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(run.mock.calls, name).toEqual([[{ ledgerIds: [ledgerId] }]])
    expect(warnings, name).toEqual(expected)
  } finally { await f.runtime.stop() }
}
async function writebackUnwrittenSignal(source = originalSource) {
  const ledgerId = delivered.delivery.id
  const row = (outcome: string, id = ledgerId) => ({ ledgerId: id, kind: 'outcome', outcome, recorded: true })
  const other = (n: number) => `synthetic-ledger-${n}`
  for (const [name, results, expected] of [
    ['row_absent', [row('row_absent')], [`${UNWRITTEN} row_absent=1`]],
    ['already_set', [{ ...row('already_set'), date: '2026-03-02', timeZone: 'Asia/Shanghai' }], []],
    ['kept_existing', [row('kept_existing')], []],
    ['an outcome outside the vocabulary is never echoed', [row('synthetic_unknown')], []],
    ['mixed, with a retryable row', [row('source_unbound', other(1)), { ledgerId: other(2), kind: 'retryable', code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' },
      row('project_archived', other(3)), { ...row('written', other(4)), date: '2026-03-02', timeZone: 'Asia/Shanghai' }, row('project_archived', other(5))],
    ['YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED', `${UNWRITTEN} project_archived=2 source_unbound=1`]],
    // Stock-prep ruling 2026-11-17: only rows THIS run traced are counted — a recorded:false row (another run traced it
    // first, perhaps as written) logs nothing, alone or next to recorded rows.
    ['recorded false only', [{ ...row('row_absent'), recorded: false }], []],
    ['recorded false next to recorded', [{ ...row('project_archived', other(1)), recorded: false }, row('project_archived', other(2)),
      { ...row('sheet_mismatch', other(3)), recorded: false }], [`${UNWRITTEN} project_archived=1`]],
  ] as const) {
    await postAckWarnings(source, async () => Object.freeze({ enabled: true, results }), name, expected)
  }
  // The recovery entry (owner proof passing): the same answer reaches its caller, and nothing is logged.
  const warnings: string[] = []
  const f = fixture({ source, warn: code => { warnings.push(code) } })
  const run = vi.fn(async () => Object.freeze({ enabled: true, results: [row('row_absent')], next: null }))
  await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback: vi.fn(() => Object.freeze({ run })),
    issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
  try {
    const answer = await f.runtime.issueConfirmWriteback(actor, {})
    expect((answer as { results: unknown[] }).results).toEqual([row('row_absent')])
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(warnings, 'recovery entry').toEqual([])
  } finally { await f.runtime.stop() }
}

// Y9 D3-1 (owner ruling, register R-96 ⑦, 2026-11-17): a post-ACK run that finished with a written_inactive row (the
// date written onto the inactive row its key found) logs YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE count=<n> once —
// its own line, never folded into UNWRITTEN, after DEFERRED / UNWRITTEN; a written row or a D14 skip logs nothing; the
// recovery entry logs nothing (its caller sees the rows and the report).
const WRITTEN_INACTIVE = 'YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE'
const ISSUE_DAY = Object.freeze({ date: '2026-03-02', timeZone: 'Asia/Shanghai' })
async function writebackWrittenInactiveSignal(source = originalSource) {
  const ledgerId = delivered.delivery.id
  const inactive = (id = ledgerId, recordId = 'synthetic-record-predecessor') =>
    ({ ledgerId: id, kind: 'outcome', outcome: 'written_inactive', recorded: true, ...ISSUE_DAY, recordId })
  const other = (n: number) => `synthetic-ledger-${n}`
  for (const [name, results, expected] of [
    ['written_inactive', [inactive()], [`${WRITTEN_INACTIVE} count=1`]],
    // The count ignores recorded (R-96 ③): the date was patched in THIS run even when another run's trace won the row.
    ['written_inactive recorded false (another run traced first)', [{ ...inactive(), recorded: false }], [`${WRITTEN_INACTIVE} count=1`]],
    ['written', [{ ledgerId, kind: 'outcome', outcome: 'written', recorded: true, ...ISSUE_DAY }], []],
    ['skip project_sheets_disabled (D14)', [{ ledgerId, kind: 'skip', reason: 'project_sheets_disabled' }], []],
    ['row_absent is UNWRITTEN, never WRITTEN_INACTIVE', [{ ledgerId, kind: 'outcome', outcome: 'row_absent', recorded: true }], [`${UNWRITTEN} row_absent=1`]],
    ['mixed: retryable, row_absent and two written_inactive', [inactive(other(1), 'synthetic-record-1'),
      { ledgerId: other(2), kind: 'retryable', code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' },
      { ledgerId: other(3), kind: 'outcome', outcome: 'row_absent', recorded: true }, inactive(other(4), 'synthetic-record-4')],
    ['YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED', `${UNWRITTEN} row_absent=1`, `${WRITTEN_INACTIVE} count=2`]],
  ] as const) {
    await postAckWarnings(source, async () => Object.freeze({ enabled: true, results }), name, expected)
  }
  // The recovery entry (owner proof passing): the answer and its report reach the caller, and nothing is logged.
  const warnings: string[] = []
  const f = fixture({ source, warn: code => { warnings.push(code) } })
  const run = vi.fn(async () => Object.freeze({ enabled: true, results: [inactive()], next: null }))
  await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback: vi.fn(() => Object.freeze({ run })),
    issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
  try {
    const answer = await f.runtime.issueConfirmWriteback(actor, {}) as { results: unknown[]; report: unknown }
    expect(answer.results).toEqual([inactive()])
    expect(answer.report).toEqual({ counts: { written_inactive: 1, row_absent: 0, duplicate_key: 0, kept_existing: 0 },
      writtenInactive: [{ ledgerId, recordId: 'synthetic-record-predecessor' }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(warnings, 'recovery entry').toEqual([])
  } finally { await f.runtime.stop() }
}
// Y9 D3-1: the run report on the runtime's view (the recovery entry's answer and the post-ACK result): derived from the
// closed rows, every key present (zeros too), the written_inactive rows listed with their record ids; a record id is
// admitted on a dated written_inactive row only.
async function writebackRunReport(source = originalSource) {
  const answerOf = async (answer: unknown) => {
    const f = fixture({ source })
    const run = vi.fn(async () => answer)
    await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback: vi.fn(() => Object.freeze({ run })),
      issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
    try { return await f.runtime.issueConfirmWriteback(actor, {}).then(value => ({ value }), (error: unknown) => ({ error })) }
    finally { await f.runtime.stop() }
  }
  const results = [
    { ledgerId: 'synthetic-ledger-1', kind: 'outcome', outcome: 'written_inactive', recorded: true, ...ISSUE_DAY, recordId: 'synthetic-record-1' },
    { ledgerId: 'synthetic-ledger-2', kind: 'outcome', outcome: 'kept_existing', recorded: true },
    { ledgerId: 'synthetic-ledger-3', kind: 'outcome', outcome: 'duplicate_key', recorded: false },
    { ledgerId: 'synthetic-ledger-4', kind: 'outcome', outcome: 'row_absent', recorded: true },
    { ledgerId: 'synthetic-ledger-5', kind: 'outcome', outcome: 'row_absent', recorded: true },
    { ledgerId: 'synthetic-ledger-6', kind: 'outcome', outcome: 'written', recorded: true, ...ISSUE_DAY },
    { ledgerId: 'synthetic-ledger-7', kind: 'skip', reason: 'project_sheets_disabled' },
  ]
  expect(await answerOf(Object.freeze({ enabled: true, results, next: null }))).toEqual({ value: { enabled: true, results, next: null,
    report: { counts: { written_inactive: 1, row_absent: 2, duplicate_key: 1, kept_existing: 1 },
      writtenInactive: [{ ledgerId: 'synthetic-ledger-1', recordId: 'synthetic-record-1' }] } } })
  expect(await answerOf(Object.freeze({ enabled: true, results: [] }))).toEqual({ value: { enabled: true, results: [],
    report: { counts: { written_inactive: 0, row_absent: 0, duplicate_key: 0, kept_existing: 0 }, writtenInactive: [] } } })
  // A switched-off core's answer (enabled false) carries no report at all (phase-2d refuter [1], fix 3).
  const off = await answerOf(Object.freeze({ enabled: false, results: [] }))
  expect(off).toEqual({ value: { enabled: false, results: [] } })
  expect(Object.hasOwn((off as { value: object }).value, 'report')).toBe(false)
  for (const [name, row] of [
    ['a record id on a written row', { ...results[5], recordId: 'synthetic-record-6' }],
    ['a record id on an undated row', { ...results[1], recordId: 'synthetic-record-2' }],
    ['written_inactive without its record id', { ledgerId: 'synthetic-ledger-1', kind: 'outcome', outcome: 'written_inactive', recorded: true, ...ISSUE_DAY }],
    ['written_inactive without its date', { ledgerId: 'synthetic-ledger-1', kind: 'outcome', outcome: 'written_inactive', recorded: true, recordId: 'synthetic-record-1' }],
    ['written_inactive with a padded record id', { ...results[0], recordId: ' synthetic-record-1' }],
  ] as const) {
    const answer = await answerOf(Object.freeze({ enabled: true, results: [row] }))
    expect(answer, name).toHaveProperty('error')
    expect(['YIDA_OWNER_RUNTIME_INPUT', 'YIDA_OWNER_RUNTIME_UNAVAILABLE'], name).toContain((answer as { error: { code?: unknown } }).error.code)
  }
}

// Phase-2d refuter [1]: the recovery entry END TO END — this runtime source (the core authority substituted, so the owner
// proof passes) composed with the REAL owner router as its port, a fake write-back capability answering a written_inactive
// page and an empty page. The route checks the runtime's report against its own recomputation; both sides must agree as
// data, so a reply is 200 with the report. (200 paths only: the router decodes errors with the real runtime module's
// brand, which a runtime loaded from source does not carry.)
async function routeDispatch(port: unknown, body: unknown) {
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/issue-confirm-writeback',
    originalUrl: '/api/integration/yida-owner-send/issue-confirm-writeback', headers: {}, query: {},
    body, user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, aborted: false })
  let status = 0
  const router = createIntegrationYidaOwnerRouter(port as YidaOwnerHttpPort)
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, setHeader() {},
    status(value: number) { status = value; return this }, json(_body: unknown) {} })
  const result = await new Promise<unknown>((resolve, reject) => {
    res.json = (payload: unknown) => { res.writableEnded = true; resolve(payload) }
    yidaOwnerNoStoreMiddleware(req as unknown as Request, res as unknown as Response, () => {
      router(req as unknown as Request, res as unknown as Response, reject)
    })
  })
  return { status, result }
}
async function writebackThroughRoute(source = originalSource) {
  const day = Object.freeze({ date: '2026-03-02', timeZone: 'Asia/Shanghai' })
  const page = [
    { ledgerId: 'synthetic-ledger-1', kind: 'outcome', outcome: 'written_inactive', recorded: true, ...day, recordId: 'synthetic-record-1' },
    { ledgerId: 'synthetic-ledger-2', kind: 'outcome', outcome: 'row_absent', recorded: true },
    { ledgerId: 'synthetic-ledger-3', kind: 'outcome', outcome: 'kept_existing', recorded: false },
    { ledgerId: 'synthetic-ledger-4', kind: 'outcome', outcome: 'written_inactive', recorded: false, ...day, recordId: 'synthetic-record-4' },
    { ledgerId: 'synthetic-ledger-5', kind: 'outcome', outcome: 'written', recorded: true, ...day },
  ]
  for (const [name, results, report] of [
    ['a written_inactive page', page, { counts: { written_inactive: 2, row_absent: 1, duplicate_key: 0, kept_existing: 1 },
      writtenInactive: [{ ledgerId: 'synthetic-ledger-1', recordId: 'synthetic-record-1' }, { ledgerId: 'synthetic-ledger-4', recordId: 'synthetic-record-4' }] }],
    ['an empty page', [], { counts: { written_inactive: 0, row_absent: 0, duplicate_key: 0, kept_existing: 0 }, writtenInactive: [] }],
  ] as const) {
    const f = fixture({ source })
    const run = vi.fn(async () => Object.freeze({ enabled: true, results, next: null }))
    await f.runtime.createPluginCapability().activate({ ...f.binding, createIssueConfirmWriteback: vi.fn(() => Object.freeze({ run })),
      issueConfirmWritebackEnabled: () => true } as unknown as YidaOwnerRuntimeBinding)
    try {
      const reply = await routeDispatch(f.runtime, {})
      expect(reply, name).toEqual({ status: 200, result: { ok: true, data: { enabled: true, results, next: null, report } } })
      expect(f.authority.proveDraftTarget, name).toHaveBeenCalledWith({})
      expect(run.mock.calls, name).toEqual([[{}]])
    } finally { await f.runtime.stop() }
  }
}

const networkSpies: ReturnType<typeof vi.spyOn>[] = []
beforeAll(() => {
  for (const [module, methods] of [
    ['node:net', ['connect', 'createConnection']], ['node:tls', ['connect']],
    ['node:http', ['request', 'get']], ['node:https', ['request', 'get']],
  ] as const) {
    const api = nativeRequire(module)
    for (const method of methods) networkSpies.push(vi.spyOn(api, method).mockImplementation(() => { throw new Error('Native network forbidden') }))
  }
  networkSpies.push(vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Native fetch forbidden') }))
})
afterEach(() => { for (const spy of networkSpies) expect(spy).not.toHaveBeenCalled() })
afterAll(() => { for (const spy of networkSpies) spy.mockRestore() })

describe('Yida owner runtime control paths (NOT positive authority proof)', () => {
  it('looks up only the fixed plugin scope in role mode and keeps the live actor in core', async () => {
    const f = await active()
    const operator = { ...actor, actorId: 'synthetic-operator' }
    try {
      for (const value of [undefined, 'TRUE', 'true ', '1']) {
        vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', value)
        await f.runtime.observe(actor, grant)
      }
      expect(f.database.transaction).not.toHaveBeenCalled()
      expect(f.coreFactory.mock.calls.every(([deps]) => !Object.hasOwn(deps, 'fixedOwnerId'))).toBe(true)
      vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
      f.query.mockResolvedValueOnce({ rows: [{ owner_id: actor.actorId }], rowCount: 1 })
      await f.runtime.observe(operator, grant)
      expect(f.query).toHaveBeenCalledTimes(1)
      expect(f.query).toHaveBeenCalledWith(expect.stringContaining('SELECT owner_id FROM integration_yida_approved_target'), [actor.tenantId])
      expect(f.createPrimitives).toHaveBeenLastCalledWith(actor)
      expect(f.coreFactory.mock.calls.at(-1)?.[0]).toMatchObject({ fixedOwnerId: actor.actorId, context: operator })
    } finally {
      vi.unstubAllEnvs()
      await f.runtime.stop()
    }
  })

  it('registers while OFF without DB/material/network and copies the factory closures before any await', async () => {
    const f = fixture({ enablement: 'false' })
    const capability = f.runtime.createPluginCapability()
    const pending = capability.activate(f.binding)
    f.binding = { createPrimitives: () => { throw new Error('Replacement') }, createSendPort: () => { throw new Error('Replacement') } }
    await pending
    expect(f.createPrimitives).not.toHaveBeenCalled()
    expect(f.createSendPort).not.toHaveBeenCalled()
    expect(f.database.transaction).not.toHaveBeenCalled()
    expect(f.security.encrypt).not.toHaveBeenCalled()
    expect(f.security.decrypt).not.toHaveBeenCalled()
    expect(f.fetcher).not.toHaveBeenCalled()
    await f.runtime.observe(actor, grant)
    await f.runtime.revoke(actor, grant)
    expect(f.coreFactory).toHaveBeenCalledTimes(2)
    const captured = f.coreFactory.mock.calls[0][0]
    expect(captured.context).toEqual(actor)
    expect(Object.isFrozen(captured.context)).toBe(true)
    expect(Object.keys(captured.security).sort()).toEqual(['decrypt', 'encrypt'])
    expect(Object.keys(f.createPrimitives.mock.calls[0][0]).sort()).toEqual(['actorId', 'tenantId', 'workspaceId'])
    expect(f.readEnablement).not.toHaveBeenCalled()
    await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    await expect(f.runtime.preview(actor, selected)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    await expect(f.runtime.approve(actor, approved)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    await f.runtime.stop()
  })

  it.each([undefined, null, false, true, 1, 'TRUE', 'true ', new String('true')])('rejects nonliteral enablement %s', async value => {
    const f = await active({ enablement: value })
    await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    expect(f.createPrimitives).not.toHaveBeenCalled()
    expect(f.createSendPort).not.toHaveBeenCalled()
    await f.runtime.stop()
  })

  it.each([['true', true], [undefined, false], [null, false], [false, false], [true, false], [1, false], ['TRUE', false],
    ['true ', false], [new String('true'), false]])('sendEnabled() display bit is exact-literal for %s and admits nothing', async (value, expected) => {
    const f = await active({ enablement: value })
    expect(f.runtime.sendEnabled()).toBe(expected)
    expect(f.coreFactory).not.toHaveBeenCalled(); expect(f.database.transaction).not.toHaveBeenCalled()
    expect(f.createSendPort).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled()
    await f.runtime.stop()
  })

  it('sendEnabled() defaults OFF, never throws and observes a rejected switch promise', async () => {
    const errors: unknown[] = [], listener = (error: unknown) => errors.push(error)
    process.on('unhandledRejection', listener)
    try {
      const f = fixture()
      expect(f.module.createYidaOwnerRuntime({ database: f.database, security: f.security, fetch: f.fetcher }).sendEnabled()).toBe(false)
      const thrown = fixture({ readEnablement: () => { throw new Error('synthetic-private-switch') } })
      expect(thrown.runtime.sendEnabled()).toBe(false)
      const rejected = fixture({ readEnablement: () => Promise.reject(new Error('synthetic-private-switch')) })
      expect(rejected.runtime.sendEnabled()).toBe(false)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(errors).toEqual([])
    } finally { process.off('unhandledRejection', listener) }
  })

  it('observes rejected native switch promises without admitting or leaking unhandled rejection', async () => {
    const errors: unknown[] = [], listener = (error: unknown) => errors.push(error)
    process.on('unhandledRejection', listener)
    try {
      const f = await active({ readEnablement: () => Promise.reject(new Error('synthetic-private-switch')) })
      await expect(f.runtime.preview(actor, selected)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(errors).toEqual([])
      await f.runtime.stop()
    } finally { process.off('unhandledRejection', listener) }
  })

  it('makes capabilities one use and rejects stale capabilities and malformed bindings without touching getters/proxies', async () => {
    const f = fixture()
    const stale = f.runtime.createPluginCapability(), fresh = f.runtime.createPluginCapability()
    await expect(stale.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    await fresh.activate(f.binding)
    await expect(fresh.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    await f.runtime.deactivate()
    const get = vi.fn(() => { throw new Error('Getter touched') })
    const invalid = Object.defineProperty({ createSendPort: f.binding.createSendPort }, 'createPrimitives', { enumerable: true, get })
    await expect(f.runtime.createPluginCapability().activate(invalid as YidaOwnerRuntimeBinding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    expect(get).not.toHaveBeenCalled()
    const traps = vi.fn(() => { throw new Error('Proxy touched') })
    const proxy = new Proxy({}, { get: traps, getPrototypeOf: traps, ownKeys: traps })
    await expect(f.runtime.createPluginCapability().activate(proxy as YidaOwnerRuntimeBinding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    expect(traps).not.toHaveBeenCalled()
    await f.runtime.stop()
  })

  it('captures mutable binding functions and passes EXACT trusted contexts/options to actual factory slots', async () => {
    const f = fixture()
    const original = f.binding as { createPrimitives: YidaOwnerRuntimeBinding['createPrimitives']; createSendPort: YidaOwnerRuntimeBinding['createSendPort'] }
    await f.runtime.createPluginCapability().activate(original)
    original.createPrimitives = () => { throw new Error('mutated primitives') }
    original.createSendPort = () => { throw new Error('mutated sender') }
    await f.runtime.submit(actor, submission)
    expect(f.createPrimitives).toHaveBeenCalledTimes(1)
    expect(f.createSendPort).toHaveBeenCalledTimes(1)
    const options = f.createSendPort.mock.calls[0][0]
    expect(Object.keys(options).sort()).toEqual(['authority', 'context', 'fetch', 'readEnablement', 'timeoutMs'])
    expect(options.context).toEqual(actor)
    expect(options.authority).toBe(f.authority)
    expect(options.timeoutMs).toBe(10000)
    expect(Object.isFrozen(options)).toBe(true)
    await f.runtime.stop()
  })

  it('D21 (slice Y5): an injected re-authorizer reaches the core authority factory unchanged on every run; none injected, the factory gets no such key (the core service then refuses every bound row); a non-function or proxy is refused at construction', async () => {
    const reauthorizeSourceBinding = vi.fn(async () => Object.freeze({ authorized: true }))
    const f = await active({ reauthorizeSourceBinding })
    await f.runtime.observe(actor, grant)
    await f.runtime.preview(actor, selected)
    expect(f.coreFactory).toHaveBeenCalledTimes(2)
    for (const [dependencies] of f.coreFactory.mock.calls) {
      expect(Object.keys(dependencies).sort()).toEqual(['context', 'database', 'primitives', 'reauthorizeSourceBinding', 'security', 'unboundTestTargetRefs'])
      expect(dependencies.reauthorizeSourceBinding).toBe(reauthorizeSourceBinding)
    }
    // The runtime only hands it over: the core service calls it inside its own approval / admission transactions.
    expect(reauthorizeSourceBinding).not.toHaveBeenCalled()
    await f.runtime.stop()
    const g = await active()
    await g.runtime.observe(actor, grant)
    expect(Object.keys(g.coreFactory.mock.calls[0][0]).sort()).toEqual(['context', 'database', 'primitives', 'security', 'unboundTestTargetRefs'])
    expect(Object.hasOwn(g.coreFactory.mock.calls[0][0], 'reauthorizeSourceBinding')).toBe(false)
    await g.runtime.stop()
    for (const invalid of [null, 'synthetic', {}, new Proxy(reauthorizeSourceBinding, {})]) {
      expect(() => fixture({ reauthorizeSourceBinding: invalid })).toThrow('YIDA_OWNER_RUNTIME_INPUT')
    }
  })

  it('rejects caller identity additions, inherited fields, getters, proxies and closed execution/options extras', async () => {
    const f = await active()
    const getter = vi.fn(() => actor.actorId)
    const withGetter = Object.defineProperty({ tenantId: actor.tenantId, workspaceId: null }, 'actorId', { enumerable: true, get: getter })
    const invalid = [ { ...actor, ownerId: actor.actorId }, { ...actor, permission: true }, { ...actor, workspaceId: 'workspace' },
      Object.create(actor), withGetter, new Proxy(actor, {}) ]
    for (const scope of invalid) await expect(f.runtime.observe(scope, grant)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    expect(getter).not.toHaveBeenCalled()
    for (const extra of ['context', 'config', 'payload', 'permission', 'credential', 'fetch', 'readEnablement']) {
      await expect(f.runtime.submit(actor, { ...submission, [extra]: 'synthetic' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      await expect(f.runtime.submit(actor, submission, { [extra]: 'synthetic' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    }
    for (const signal of [{}, Object.create(AbortSignal.prototype), new Proxy(new AbortController().signal, {})]) {
      await expect(f.runtime.submit(actor, submission, { signal })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
    }
    expect(f.coreFactory).not.toHaveBeenCalled()
    await f.runtime.stop()
  })

  it('closes admission and aborts the actual pending native signal synchronously; stop waits for the original promise', async () => {
    const f = await active(), pending = deferred(), settled = vi.fn()
    let originalSignal!: AbortSignal
    f.submit.mockImplementation((_input, options) => { originalSignal = options.signal; return pending.promise })
    const run = f.runtime.submit(actor, submission)
    await ticks()
    expect(Object.getPrototypeOf(originalSignal)).toBe(AbortSignal.prototype)
    expect(originalSignal.aborted).toBe(false)
    const stopping = f.runtime.stop()
    expect(originalSignal.aborted).toBe(true)
    expect(f.runtime.stop()).toBe(stopping)
    stopping.then(settled)
    await ticks()
    expect(settled).not.toHaveBeenCalled()
    await expect(f.runtime.observe(actor, grant)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    expect(() => f.runtime.createPluginCapability()).toThrow('YIDA_OWNER_RUNTIME_INACTIVE')
    pending.resolve(delivered)
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await stopping
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('gate 1: a caller abort after admission neither aborts the port signal nor fails the run; a preaborted caller is refused before admission', async () => {
    const f = await active(), pending = deferred(), caller = new AbortController()
    let signal!: AbortSignal
    f.submit.mockImplementation((_input, options) => { signal = options.signal; return pending.promise })
    const run = f.runtime.submit(actor, submission, { signal: caller.signal }), settled = vi.fn()
    run.then(settled, settled)
    await ticks()
    caller.abort()
    // The run signal handed to the plugin is the host lifetime signal only; the browser going away
    // (timeout, unmount, dropped connection) is not a reason to burn the one-time attempt.
    expect(signal.aborted).toBe(false)
    await ticks()
    expect(settled).not.toHaveBeenCalled()
    pending.resolve(delivered)
    await expect(run).resolves.toEqual(delivered)
    const before = f.coreFactory.mock.calls.length
    await expect(f.runtime.submit(actor, submission, { signal: caller.signal })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    expect(f.coreFactory).toHaveBeenCalledTimes(before)
    await f.runtime.stop()
  })

  it('gate 1: a caller abort while the plugin is inside a host transaction does not reject its query receipt', async () => {
    const gate = deferred<{ rows: Record<string, unknown>[]; rowCount: number | null }>(), consumed = vi.fn(), caller = new AbortController()
    const f = await active({ factory: deps => ({ ...fakeAuthority(), observe: () => deps.database.transaction(async trx => {
      consumed(await trx.query('synthetic query'))
      return Object.freeze({ approval, delivery: null })
    }) }), database: { transaction: work => work({ query: () => gate.promise }) } })
    f.createSendPort.mockImplementation(options => ({ submit: async () => { await options.authority.observe(grant); return delivered }, inspect: vi.fn() }))
    const run = f.runtime.submit(actor, submission, { signal: caller.signal })
    await ticks()
    caller.abort()
    gate.resolve({ rows: [{ synthetic: true }], rowCount: 7 })
    await expect(run).resolves.toEqual(delivered)
    expect(consumed).toHaveBeenCalledTimes(1)
    await f.runtime.stop()
  })

  it('uses the native aborted getter even if a signal acquires a shadow getter', async () => {
    const f = await active(), gate = deferred(), getter = vi.fn(() => false)
    f.submit.mockImplementation((_input, options) => {
      Object.defineProperty(options.signal, 'aborted', { get: getter })
      return gate.promise
    })
    const run = f.runtime.submit(actor, submission)
    await ticks()
    const stopping = f.runtime.stop()
    gate.resolve(delivered)
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await stopping
    expect(getter).not.toHaveBeenCalled()
  })

  it('deactivation drains before new registration and old stop handles cannot close a new generation', async () => {
    const f = await active(), pending = deferred()
    f.submit.mockImplementation(() => pending.promise)
    const run = f.runtime.submit(actor, submission)
    await ticks()
    const unused = f.runtime.createPluginCapability()
    const retiring = f.runtime.deactivate()
    expect(f.registration.stop()).toBe(retiring)
    await expect(unused.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    await expect(f.runtime.createPluginCapability().activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    pending.resolve(delivered)
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await retiring
    const newRegistration = await f.runtime.createPluginCapability().activate(f.binding)
    await f.registration.stop()
    await expect(f.runtime.observe(actor, grant)).resolves.toEqual({ approval, delivery: null })
    await newRegistration.stop()
    await f.runtime.stop()
  })

  it('bounds all outstanding original runs at 32 and drains all pending work', async () => {
    const waits = Array.from({ length: 32 }, () => deferred()), authority = fakeAuthority()
    let ordinal = 0
    authority.observe = () => waits[ordinal++].promise
    const f = await active({ factory: () => authority })
    const runs = waits.map(() => f.runtime.observe(actor, grant))
    await expect(f.runtime.observe(actor, grant)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' })
    await ticks()
    expect(ordinal).toBe(32)
    const stopped = vi.fn(), stopping = f.runtime.stop()
    stopping.then(stopped)
    for (const wait of waits.slice(0, 31)) wait.resolve({ approval, delivery: null })
    await ticks()
    expect(stopped).not.toHaveBeenCalled()
    waits[31].resolve({ approval, delivery: null })
    for (const run of runs) await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await stopping
  })

  it('preserves raw rows/rowCount and rejects late query/security/COMMIT receipts without inventing rollback', async () => {
    const queryPending = deferred<{ rows: Record<string, unknown>[]; rowCount: number | null }>(), returned = { rows: [{ synthetic: true }], rowCount: 7 }
    const factory: Factory = deps => ({ ...fakeAuthority(), preview: () => deps.database.transaction(trx => trx.query('synthetic query')) })
    const f = await active({ factory })
    await expect(f.runtime.preview(actor, selected)).resolves.toEqual(returned)
    f.query.mockImplementation(() => queryPending.promise)
    const run = f.runtime.preview(actor, selected)
    await ticks()
    const stopping = f.runtime.stop(), done = vi.fn()
    stopping.then(done)
    await ticks()
    expect(done).not.toHaveBeenCalled()
    queryPending.resolve(returned)
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await stopping
    expect(f.query.mock.calls.map(call => call[0])).toEqual(['synthetic query', 'synthetic query'])

    const commit = deferred(), g = await active({ factory,
      database: { transaction: async work => { await work({ query: async () => returned }); await commit.promise; throw new Error('synthetic COMMIT response lost') } } })
    const committed = g.runtime.preview(actor, selected)
    await ticks()
    commit.resolve(null)
    await expect(committed).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' })
    expect(g.createSendPort).not.toHaveBeenCalled()
    await g.runtime.stop()
  })

  it('retains original host dependencies after a plugin waiter finishes early, and drains them before retirement', async () => {
    const gate = deferred<string>(), authority = fakeAuthority(), consumed = vi.fn()
    const f = await active({ factory: deps => {
      authority.preview = async () => {
        // Model the real token-client cancellation: its waiter can finish
        // while loadCredential/exchange remains genuinely outstanding.
        deps.security.decrypt('enc:synthetic').then(consumed, () => {})
        return selected
      }
      return authority
    }, security: { encrypt: async text => text, decrypt: () => gate.promise } })
    const run = f.runtime.preview(actor, selected), runDone = vi.fn()
    run.then(runDone, runDone)
    await ticks()
    expect(runDone).not.toHaveBeenCalled()
    const retiring = f.runtime.deactivate(), retired = vi.fn()
    retiring.then(retired)
    await ticks()
    expect(retired).not.toHaveBeenCalled()
    await expect(f.runtime.createPluginCapability().activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' })
    gate.resolve('synthetic-private')
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    await retiring
    expect(consumed).not.toHaveBeenCalled()
    expect(runDone).toHaveBeenCalledTimes(1)
    await f.runtime.stop()
  })

  it('rechecks exact enablement after slow host queries, security and fetch, before exposing outputs', async () => {
    for (const kind of ['query', 'security', 'fetch']) {
      const gate = deferred(), read = vi.fn(() => 'true')
      const authority = fakeAuthority()
      const f = await active({ readEnablement: read, factory: deps => {
        authority.preview = () => kind === 'query'
          ? deps.database.transaction(trx => trx.query('synthetic query')) : deps.security.decrypt('enc:synthetic')
        return authority
      }, database: { transaction: work => work({ query: async () => { await gate.promise; return { rows: [], rowCount: 0 } } }) },
      security: { encrypt: async text => text, decrypt: async () => { await gate.promise; return 'synthetic-plain' } } })
      if (kind === 'fetch') {
        f.fetcher.mockImplementation(async () => { await gate.promise; return new Response('synthetic') })
        f.createSendPort.mockImplementation(options => ({ submit: async () => { await options.fetch('https://synthetic.invalid'); return delivered }, inspect: vi.fn() }))
      }
      const run = kind === 'fetch' ? f.runtime.submit(actor, submission) : f.runtime.preview(actor, selected)
      await ticks()
      read.mockReturnValue('false')
      gate.resolve(null)
      await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
      await f.runtime.stop()
    }
  })

  it('gate 6 (c4): a Response already received is handed to the port when the switch flips mid-flight; only the output recheck refuses', async () => {
    const gate = deferred(), read = vi.fn(() => 'true'), received = vi.fn()
    const f = await active({ readEnablement: read })
    f.fetcher.mockImplementation(async () => { await gate.promise; return new Response('synthetic') })
    f.createSendPort.mockImplementation(options => ({ submit: async () => {
      received((await options.fetch('https://synthetic.invalid')) instanceof Response)
      return delivered
    }, inspect: vi.fn() }))
    const run = f.runtime.submit(actor, submission)
    await ticks()
    read.mockReturnValue('false')
    gate.resolve(null)
    // The ledger (written by the plugin from that Response) is the record; the API answer is DISABLED.
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' })
    expect(received).toHaveBeenCalledWith(true)
    await f.runtime.stop()
  })

  it('gate 6 (c4): a Response already received is handed to the port when the host is stopped mid-flight; stop still drains it', async () => {
    const gate = deferred(), received = vi.fn()
    const f = await active()
    f.fetcher.mockImplementation(async () => { await gate.promise; return new Response('synthetic') })
    f.createSendPort.mockImplementation(options => ({ submit: async () => {
      received((await options.fetch('https://synthetic.invalid')) instanceof Response)
      return delivered
    }, inspect: vi.fn() }))
    const run = f.runtime.submit(actor, submission)
    await ticks()
    const stopping = f.runtime.stop(), stopped = vi.fn()
    stopping.then(stopped)
    await ticks()
    expect(stopped).not.toHaveBeenCalled()
    gate.resolve(null)
    await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' })
    expect(received).toHaveBeenCalledWith(true)
    await stopping
  })

  it('closes foreign proxy rejections without inspecting their properties, preserving only own core brands', async () => {
    const touched = vi.fn(() => { throw new Error('Foreign proxy trap') }), foreign = new Proxy({}, { get: touched, getPrototypeOf: touched, ownKeys: touched })
    const f = await active()
    f.authority.observe = async () => { throw foreign }
    const error = await f.runtime.observe(actor, grant).catch(reason => reason)
    expect(error.message).toBe('YIDA_OWNER_RUNTIME_UNAVAILABLE')
    expect(f.module.yidaOwnerRuntimeErrorCode(error)).toBe('YIDA_OWNER_RUNTIME_UNAVAILABLE')
    expect(f.module.yidaOwnerRuntimeErrorCode(foreign)).toBeUndefined()
    expect(touched).not.toHaveBeenCalled()
    await f.runtime.stop()
    const branded = new Error('fixed safe core error'), own = new WeakMap<object, string>([[branded, 'YIDA_SEND_APPROVAL_CONFLICT']])
    const authority = fakeAuthority()
    authority.observe = async () => { throw branded }
    const module = loadRuntime(() => authority, originalSource, own)
    const g = fixture()
    const runtime = module.createYidaOwnerRuntime({ database: g.database, security: g.security, fetch: g.fetcher })
    await runtime.createPluginCapability().activate(g.binding)
    await expect(runtime.observe(actor, grant)).rejects.toBe(branded)
    await runtime.stop()
  })

  it('Y6: prepareDraft refuses a sourceBinding unless the multi-target switch reads exactly true (absent, false, TRUE, true, throwing)', async () => {
    await sourceBindingRefusedWhileOff()
    // Positive control: with the switch exactly 'true' the same input reaches the authority unchanged.
    const on = await active({ readMultiTarget: () => 'true' })
    try {
      await expect(on.runtime.prepareDraft(actor, boundDraft)).resolves.toEqual({ operationId: 'synthetic-operation' })
      expect(on.authority.prepareDraft).toHaveBeenCalledTimes(1)
      expect(on.authority.prepareDraft.mock.calls[0][0]).toEqual(boundDraft)
    } finally { await on.runtime.stop() }
    // A draft without a binding (pasted rows) is not affected by the switch.
    const off = await active({ readMultiTarget: () => 'false' })
    try {
      const { sourceBinding: _binding, ...pasted } = boundDraft
      await expect(off.runtime.prepareDraft(actor, pasted)).resolves.toEqual({ operationId: 'synthetic-operation' })
    } finally { await off.runtime.stop() }
  })

  it('D17 b: with multi-target OFF, a sourceBinding and the owner proof need the sheet-source switch to read exactly true', async () => {
    await sheetSourceRefusedWhileOff()
    // The Y6 pin still holds with the new reader absent (above: sourceBindingRefusedWhileOff, no sheet-source reader).
    await sourceBindingRefusedWhileOff(originalSource, () => 'false')
    // Positive control: switch exactly 'true' -> the same bound input reaches the authority unchanged; the owner proof
    // runs (no targetRef); the shape bit reads true; the authority gets sheetSource and never multiTarget.
    const on = await active({ readMultiTarget: () => 'false', readSheetSource: () => 'true' })
    try {
      expect(on.runtime.sheetSourceEnabled()).toBe(true)
      expect(on.runtime.multiTargetEnabled()).toBe(false)
      await expect(on.runtime.prepareDraft(actor, boundDraft)).resolves.toEqual({ operationId: 'synthetic-operation' })
      expect(on.authority.prepareDraft.mock.calls[0][0]).toEqual(boundDraft)
      await expect(on.runtime.proveDraftOwner(actor, {})).resolves.toEqual({ proven: true })
      expect(on.authority.proveDraftTarget.mock.calls[0][0]).toEqual({})
    } finally { await on.runtime.stop() }
    await sheetSourceAuthorityBit()
    await sheetSourceKeepsSlotOne()
    // With multi-target ON the switch changes nothing: a targetRef is still accepted whatever it reads.
    const multi = await active({ readMultiTarget: () => 'true', readSheetSource: () => 'false' })
    try {
      await expect(multi.runtime.proveDraftOwner(actor, { targetRef: TARGET_REF_FIXTURE })).resolves.toEqual({ proven: true })
      await expect(multi.runtime.prepareDraft(actor, boundDraft)).resolves.toEqual({ operationId: 'synthetic-operation' })
    } finally { await multi.runtime.stop() }
  })

  it('Y9 sweep: a cursor refusal of the write-back core is mapped by the runtime itself — STALE is YIDA_ISSUE_CONFIRM_CURSOR_STALE, AFTER is INPUT, anything else UNAVAILABLE (owner proof passing)', async () => {
    await writebackCursorRefusals()
  })

  it('Y9 C2: a post-ACK run that finished with a retryable row logs YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED once; a skip or a written outcome logs nothing; a rejected run logs the failure code alone', async () => {
    await writebackDeferredSignal()
  })

  it('Y9 UNWRITTEN: a post-ACK run that finished with a terminal non-write outcome logs YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN with outcome=count pairs once (DEFERRED first when a row is retryable too); the recovery entry logs nothing', async () => {
    await writebackUnwrittenSignal()
  })

  it('Y9 UNWRITTEN: the counted outcomes are exactly the write-back core\'s closed vocabulary minus written, already_set, kept_existing and (D3-1) written_inactive, in its order', async () => {
    const core = nativeRequire(fileURLToPath(new URL('../../../../plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs', import.meta.url))) as
      { ISSUE_CONFIRM_WRITEBACK_OUTCOMES: readonly string[]; ISSUE_CONFIRM_DATED_OUTCOMES: readonly string[] }
    expect(core.ISSUE_CONFIRM_WRITEBACK_OUTCOMES).toHaveLength(13)
    const nonWrite = core.ISSUE_CONFIRM_WRITEBACK_OUTCOMES.filter(outcome => !['written', 'already_set', 'kept_existing', 'written_inactive'].includes(outcome))
    expect(nonWrite).toEqual(['row_absent', 'duplicate_key', 'project_absent', 'project_archived', 'project_mismatch',
      'payload_unmapped', 'sheet_mismatch', 'permission_revoked', 'source_unbound'])
    for (const outcome of core.ISSUE_CONFIRM_WRITEBACK_OUTCOMES) {
      const dated = core.ISSUE_CONFIRM_DATED_OUTCOMES.includes(outcome) ? { date: '2026-03-02', timeZone: 'Asia/Shanghai' } : {}
      const handle = outcome === 'written_inactive' ? { recordId: 'synthetic-record-predecessor' } : {}
      await postAckWarnings(originalSource, async () => Object.freeze({ enabled: true,
        results: [{ ledgerId: delivered.delivery.id, kind: 'outcome', outcome, recorded: true, ...dated, ...handle }] }), outcome,
      nonWrite.includes(outcome) ? [`${UNWRITTEN} ${outcome}=1`] : outcome === 'written_inactive' ? [`${WRITTEN_INACTIVE} count=1`] : [])
    }
    // All nine in one (fake, multi-row) answer: one line, the core's order.
    await postAckWarnings(originalSource, async () => Object.freeze({ enabled: true,
      results: [...nonWrite].reverse().map((outcome, index) => ({ ledgerId: `synthetic-ledger-${index}`, kind: 'outcome', outcome, recorded: true })) }),
    'all nine', [`${UNWRITTEN} ${nonWrite.map(outcome => `${outcome}=1`).join(' ')}`])
  })

  it('Y9 D3-1 WRITTEN_INACTIVE: a post-ACK run that finished with a written_inactive row logs YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE count=<n> once, its own line after DEFERRED and UNWRITTEN; written, a D14 skip and the recovery entry log nothing', async () => {
    await writebackWrittenInactiveSignal()
  })

  it('Y9 D3-1 report: the runtime\'s view carries the run report (counts of written_inactive, row_absent, duplicate_key, kept_existing; the written_inactive rows with their record ids) and admits a record id on a dated written_inactive row only', async () => {
    await writebackRunReport()
  })

  it('Y9 D3-1 report end to end (phase-2d refuter [1]): this runtime composed with the real owner router answers a written_inactive page and an empty page with 200 and the report', async () => {
    await writebackThroughRoute()
  })

  it('Y9 D3-1 report end to end: the route compares the runtime\'s report as data — a runtime that lists the counted outcomes, or the handle keys, in another order still answers 200 with the same report', async () => {
    const counted = "const WRITEBACK_REPORT_COUNTED = Object.freeze([WRITTEN_INACTIVE, 'row_absent', 'duplicate_key', 'kept_existing'])"
    const handle = 'Object.freeze({ ledgerId: entry.ledgerId, recordId: entry.recordId })'
    expect(originalSource.includes(counted) && originalSource.includes(handle)).toBe(true)
    const reordered = originalSource
      .replace(counted, "const WRITEBACK_REPORT_COUNTED = Object.freeze(['kept_existing', 'duplicate_key', 'row_absent', WRITTEN_INACTIVE])")
      .replace(handle, 'Object.freeze({ recordId: entry.recordId, ledgerId: entry.ledgerId })')
    await writebackThroughRoute(reordered)
  })

  it('projects a closed submit view and rejects execution authority/material additions', async () => {
    for (const key of ['permit', 'handle', 'credential', 'material', 'token', 'config']) {
      const f = await active({ result: { ...delivered, [key]: 'synthetic-private' } })
      await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      await f.runtime.stop()
    }
    const f = await active()
    const output = await f.runtime.submit(actor, submission)
    expect(output).toEqual(delivered)
    expect(Object.isFrozen(output)).toBe(true)
    await f.runtime.stop()
  })
})

// Y2 multi-target switch on the OWNER runtime (INTEGRATION_YIDA_MULTI_TARGET_ENABLED, danger: high), pinned in
// this file. The R82 mutants MT_owner_always_on (`const on = true`) and MT_owner_flag_coerced (truthiness instead
// of the exact literal) survived this file because nothing here passed the reader. The switch is the exact literal
// 'true', defaults OFF, is read per call, and is captured once per run. While it is OFF a targetRef (drafts,
// preview, approvals) or a proveDraftOwner call is refused as INPUT before any core authority is built.
describe('Y2 multi-target switch (owner runtime): exact literal, default OFF, never authority', () => {
  const targetRef = 'synthetic-target'
  it('accepts a manual preview echo only in role mode, including the single-target path', async () => {
    const f = await active()
    const previewDigest = 'b'.repeat(64), command = { ...approved, previewDigest }
    try {
      vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'false')
      await expect(f.runtime.approve(actor, command)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
      await expect(f.runtime.approve(actor, { ...command, previewDigest: 'BAD' }))
        .rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      expect(f.database.transaction).not.toHaveBeenCalled()
      f.query.mockResolvedValueOnce({ rows: [{ owner_id: actor.actorId }], rowCount: 1 })
      await f.runtime.approve(actor, command)
      expect(f.authority.approvals.approve).toHaveBeenCalledWith(command)
    } finally {
      vi.unstubAllEnvs()
      await f.runtime.stop()
    }
  })

  it('forwards a reviewed item only with both lowercase digests and a named target', async () => {
    const f = await active({ readMultiTarget: () => 'true' })
    try {
      const planDigest = 'a'.repeat(64), rowPayloadDigest = '0'.repeat(64)
      for (const supplied of [{ planDigest, rowPayloadDigest }, { targetRef, planDigest }, { targetRef, rowPayloadDigest },
        { targetRef, planDigest: 'A'.repeat(64), rowPayloadDigest }, { targetRef, planDigest, rowPayloadDigest: '0' }]) {
        await expect(f.runtime.approve(actor, { ...approved, ...supplied })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      }
      expect(f.authority.approvals.approve).not.toHaveBeenCalled()
      const input = { ...approved, targetRef, planDigest, rowPayloadDigest }
      await f.runtime.approve(actor, input)
      expect(f.authority.approvals.approve).toHaveBeenCalledWith(input)
    } finally { await f.runtime.stop() }
  })
  const offReaders: Array<[string, (() => unknown) | undefined]> = [['absent reader', undefined], ['undefined', () => undefined],
    ['false', () => 'false'], ['TRUE', () => 'TRUE'], [' true', () => ' true'], ['true ', () => 'true '], ['boolean true', () => true],
    ['number 1', () => 1], ['String object', () => new String('true')], ['promise of true', () => Promise.resolve('true')],
    ['throwing reader', () => { throw new Error('synthetic-private-switch') }]]
  it.each(offReaders)('switch %s: multiTargetEnabled() is false and targetRef/proveDraftOwner are INPUT before any core authority', async (_name, read) => {
    const errors: unknown[] = [], listener = (error: unknown) => errors.push(error)
    process.on('unhandledRejection', listener)
    try {
      const f = await active({ readMultiTarget: read })
      try {
        // The refusal (the actual authority boundary) is asserted first; the display bit after it.
        await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]', targetRef })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        expect(f.runtime.multiTargetEnabled()).toBe(false)
        await expect(f.runtime.proveDraftOwner(actor, {})).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        await expect(f.runtime.proveDraftOwner(actor, { targetRef })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        await expect(f.runtime.preview(actor, { ...selected, targetRef })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        await expect(f.runtime.approve(actor, { ...approved, targetRef })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        expect(f.coreFactory).not.toHaveBeenCalled()
        expect(f.createPrimitives).not.toHaveBeenCalled()
        expect(f.database.transaction).not.toHaveBeenCalled()
        // A run without a targetRef still works, and its authority is built WITHOUT the multi-target mode.
        await f.runtime.observe(actor, grant)
        expect(f.coreFactory).toHaveBeenCalledTimes(1)
        expect(Object.hasOwn(f.coreFactory.mock.calls[0][0], 'multiTarget')).toBe(false)
      } finally { await f.runtime.stop() }
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(errors).toEqual([])
    } finally { process.off('unhandledRejection', listener) }
  })

  it("control: exact 'true' turns it ON, read per call; a flip back to OFF refuses the next targetRef and the next run's authority", async () => {
    let value: unknown = 'true'
    const f = await active({ readMultiTarget: () => value })
    try {
      expect(f.runtime.multiTargetEnabled()).toBe(true)
      await f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]', targetRef })
      expect(f.authority.prepareDraft).toHaveBeenCalledTimes(1)
      expect((vi.mocked(f.authority.prepareDraft).mock.calls[0][0] as { targetRef?: unknown }).targetRef).toBe(targetRef)
      expect(f.coreFactory.mock.calls[0][0].multiTarget).toBe(true)
      await f.runtime.proveDraftOwner(actor, { targetRef })
      expect(f.authority.proveDraftTarget).toHaveBeenCalledWith({ targetRef })
      value = 'false'
      expect(f.runtime.multiTargetEnabled()).toBe(false)
      await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]', targetRef })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
      expect(f.authority.prepareDraft).toHaveBeenCalledTimes(1)
      await f.runtime.observe(actor, grant)
      expect(Object.hasOwn(f.coreFactory.mock.calls[f.coreFactory.mock.calls.length - 1][0], 'multiTarget')).toBe(false)
    } finally { await f.runtime.stop() }
  })
})

describe('in-memory guard mutation probes (no repository writes)', () => {
  it('kills each removed control guard with its behavioral assertion', async () => {
    type Probe = { name: string; from: string; to: string; test(source: string): Promise<void> }
    const deniedActor = async (source: string, supplied: unknown) => {
      const f = await active({ source })
      try { await expect(f.runtime.observe(supplied, grant)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
      finally { await f.runtime.stop() }
    }
    const probes: Probe[] = [
      { name: 'record/proxy', from: "types.isProxy(value) || Array.isArray(value)", to: 'Array.isArray(value)', test: source => deniedActor(source, new Proxy(actor, {})) },
      { name: 'record/prototype', from: "if (proto !== Object.prototype && proto !== null) fail('INPUT')", to: '', test: source => deniedActor(source, Object.assign(Object.create({ synthetic: true }), actor)) },
      { name: 'record/closed-keys', from: "typeof key !== 'string' || !keys.includes(key)", to: "typeof key !== 'string'", test: source => deniedActor(source, { ...actor, ownerId: actor.actorId }) },
      { name: 'record/required-keys', from: "|| required.some(key => !Object.hasOwn(descriptors, key))", to: '', test: async source => {
        const f = await active({ source })
        try { await expect(f.runtime.prepareDraft(actor, { rowsText: '[]' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'record/data-descriptors', from: "if (!property.enumerable || !Object.hasOwn(property, 'value')) fail('INPUT')", to: '', test: source => deniedActor(source, Object.defineProperty({ ...actor }, 'actorId', { value: actor.actorId, enumerable: false })) },
      { name: 'identity/null-workspace', from: "if (input.workspaceId !== null) fail('INPUT')", to: '', test: source => deniedActor(source, { ...actor, workspaceId: 'synthetic-workspace' }) },
      { name: 'identity/canonical-id', from: "|| value.trim() !== value", to: '', test: source => deniedActor(source, { ...actor, actorId: ' synthetic-owner' }) },
      { name: 'draft/bounded-text', from: "|| Buffer.byteLength(parsed.rowsText, 'utf8') > 16 * 1024 * 1024", to: '', test: async source => {
        const f = await active({ source })
        try { await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: 'x'.repeat(16 * 1024 * 1024 + 1) })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'switch/exact-literal', from: "if (value !== 'true')", to: 'if (!value)', test: async source => {
        const f = await active({ source, enablement: true })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'display/exact-literal', from: "if (value === 'true') return true", to: 'if (value) return true', test: async source => {
        const f = fixture({ source, enablement: true })
        expect(f.runtime.sendEnabled()).toBe(false)
      } },
      { name: 'display/never-throws', from: 'try { value = readEnablement() } catch { return false }', to: 'value = readEnablement()', test: async source => {
        const f = fixture({ source, readEnablement: () => { throw new Error('synthetic-private-switch') } })
        expect(f.runtime.sendEnabled()).toBe(false)
      } },
      { name: 'switch/default-OFF', from: "dependencies.readEnablement ?? (() => 'false')", to: "dependencies.readEnablement ?? (() => 'true')", test: async source => {
        const f = fixture({ source })
        const runtime = f.module.createYidaOwnerRuntime({ database: f.database, security: f.security, fetch: f.fetcher })
        await runtime.createPluginCapability().activate(f.binding)
        try { await expect(runtime.preview(actor, selected)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' }) }
        finally { await runtime.stop() }
      } },
      { name: 'reauthorization/handed-to-core', from: '...(reauthorizeSourceBinding ? { reauthorizeSourceBinding } : {})', to: '', test: async source => {
        const reauthorizeSourceBinding = vi.fn()
        const f = await active({ source, reauthorizeSourceBinding })
        try {
          await f.runtime.observe(actor, grant)
          expect(f.coreFactory.mock.calls[0][0].reauthorizeSourceBinding).toBe(reauthorizeSourceBinding)
        } finally { await f.runtime.stop() }
      } },
      { name: 'dependencies/bounded-timeout', from: '|| !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 60000', to: '', test: async source => {
        const f = fixture({ source })
        expect(() => f.module.createYidaOwnerRuntime({ database: f.database, security: f.security, fetch: f.fetcher, timeoutMs: 1 })).toThrow('YIDA_OWNER_RUNTIME_INPUT')
        await f.runtime.stop()
      } },
      { name: 'capability/generation', from: '|| generation !== capabilityGeneration', to: '', test: async source => {
        const f = fixture({ source }), stale = f.runtime.createPluginCapability()
        f.runtime.createPluginCapability()
        try { await expect(stale.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'capability/one-use', from: 'terminal || used || generation', to: 'terminal || generation', test: async source => {
        const f = fixture({ source }), capability = f.runtime.createPluginCapability()
        await expect(capability.activate({ unexpected: true })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        try { await expect(capability.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'capability/singleton', from: 'generation !== capabilityGeneration || active', to: 'generation !== capabilityGeneration', test: async source => {
        const f = await active({ source })
        try { await expect(f.runtime.createPluginCapability().activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'capability/proxy-functions', from: "typeof closed[key] !== 'function' || types.isProxy(closed[key])", to: "typeof closed[key] !== 'function'", test: async source => {
        const f = fixture({ source }), binding = { ...f.binding, createPrimitives: new Proxy(f.binding.createPrimitives, {}) }
        try { await expect(f.runtime.createPluginCapability().activate(binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'capability/captured-closure', from: "closed.createPrimitives as YidaOwnerRuntimeBinding['createPrimitives']", to: 'context => binding.createPrimitives(context)', test: async source => {
        const f = await active({ source })
        const binding = f.binding as { createPrimitives: YidaOwnerRuntimeBinding['createPrimitives'] }
        binding.createPrimitives = () => { throw new Error('mutated binding') }
        try { await expect(f.runtime.observe(actor, grant)).resolves.toEqual({ approval, delivery: null }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'capability/retirement-generation', from: 'if (active === state && !state.closed) ++capabilityGeneration', to: '', test: async source => {
        const f = await active({ source }), stale = f.runtime.createPluginCapability()
        await f.registration.stop()
        try { await expect(stale.activate(f.binding)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'shutdown/terminal-capability', from: "if (terminal) fail('INACTIVE')", to: '', test: async source => {
        const f = fixture({ source })
        await f.runtime.stop()
        expect(() => f.runtime.createPluginCapability()).toThrow('YIDA_OWNER_RUNTIME_INACTIVE')
      } },
      { name: 'admission/bound32', from: "if (state.runs.size >= MAX_RUNS) fail('UNAVAILABLE')", to: '', test: async source => {
        const gate = deferred(), f = await active({ source, factory: () => ({ ...fakeAuthority(), observe: () => gate.promise }) })
        const runs = Array.from({ length: 32 }, () => f.runtime.observe(actor, grant))
        const extra = f.runtime.observe(actor, grant)
        // Resolve before assertion: a removed bound must fail promptly rather
        // than leave this mutation probe waiting forever.
        gate.resolve({ approval, delivery: null })
        try { await expect(extra).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await Promise.allSettled(runs); await f.runtime.stop() }
      } },
      { name: 'admission/active-registration', from: "if (terminal || !state || state.closed) fail('INACTIVE')", to: '', test: async source => {
        const f = fixture({ source })
        try { await expect(f.runtime.observe(actor, grant)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INACTIVE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'signal/native-brand', from: "try { abortedGetter.call(signal) } catch { fail('INPUT') }", to: '', test: async source => {
        const f = await active({ source })
        try { await expect(f.runtime.submit(actor, submission, { signal: Object.create(AbortSignal.prototype) })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'signal/native-prototype', from: '|| Object.getPrototypeOf(signal) !== AbortSignal.prototype', to: '', test: async source => {
        const f = await active({ source }), controller = new AbortController()
        Object.setPrototypeOf(controller.signal, Object.create(AbortSignal.prototype))
        try { await expect(f.runtime.submit(actor, submission, { signal: controller.signal })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'signal/preabort-admission', from: "if (caller && abortedGetter.call(caller)) fail('CANCELLED')", to: '', test: async source => {
        const f = await active({ source }), caller = new AbortController()
        caller.abort()
        const run = f.runtime.submit(actor, submission, { signal: caller.signal })
        try { expect(f.readEnablement).not.toHaveBeenCalled(); await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' }) }
        finally { await run.catch(() => {}); await f.runtime.stop() }
      } },
      { name: 'lifetime/abort-before-await', from: 'for (const run of state.runs) run.controller.abort()', to: '', test: async source => {
        const f = await active({ source }), gate = deferred()
        let signal!: AbortSignal
        f.submit.mockImplementation((_input, options) => { signal = options.signal; return gate.promise })
        const run = f.runtime.submit(actor, submission)
        await ticks()
        const stopping = f.runtime.stop()
        try { expect(signal.aborted).toBe(true) }
        finally { gate.resolve(delivered); await run.catch(() => {}); await stopping }
      } },
      { name: 'lifetime/reject-late-output', from: "if (abortedGetter.call(controller.signal)) fail('CANCELLED')", to: '', test: async source => {
        const gate = deferred<string>(), caught = vi.fn()
        const f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: async () => {
          try { await deps.security.decrypt('enc:synthetic') }
          catch (error) { caught(f.module.yidaOwnerRuntimeErrorCode(error)) }
          return selected
        } }), security: { encrypt: async text => text, decrypt: () => gate.promise } })
        const run = f.runtime.preview(actor, selected)
        await ticks()
        const stopping = f.runtime.stop()
        gate.resolve('synthetic-private')
        await run.catch(() => {})
        try { expect(caught).toHaveBeenCalledWith('YIDA_OWNER_RUNTIME_CANCELLED') }
        finally { await stopping }
      } },
      { name: 'drain/original-pending', from: 'Promise.allSettled([...state.runs].map(run => run.pending))', to: 'Promise.resolve([])', test: async source => {
        const f = await active({ source }), gate = deferred()
        f.submit.mockImplementation(() => gate.promise)
        const run = f.runtime.submit(actor, submission)
        await ticks()
        const stopping = f.runtime.stop(), done = vi.fn()
        stopping.then(done)
        await ticks()
        try { expect(done).not.toHaveBeenCalled() }
        finally { gate.resolve(delivered); await run.catch(() => {}); await stopping }
      } },
      { name: 'drain/reuse-original', from: 'if (state.draining) return state.draining', to: '', test: async source => {
        const f = await active({ source })
        const first = f.registration.stop(), second = f.registration.stop()
        try { expect(second).toBe(first) }
        finally { await Promise.allSettled([first, second]); await f.runtime.stop() }
      } },
      { name: 'drain/original-host-dependencies', from: 'while (run.dependencies.size > 0) await Promise.allSettled([...run.dependencies])', to: '', test: async source => {
        const gate = deferred<string>(), f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: async () => {
          deps.security.decrypt('enc:synthetic').catch(() => {})
          return selected
        } }), security: { encrypt: async text => text, decrypt: () => gate.promise } })
        const run = f.runtime.preview(actor, selected), done = vi.fn()
        run.then(done, done)
        await ticks()
        await ticks()
        try { expect(done).not.toHaveBeenCalled() }
        finally { gate.resolve('synthetic-private'); await run.catch(() => {}); await f.runtime.stop() }
      } },
      { name: 'drain/reject-retired-output', from: "if (terminal || state.closed || state !== active) fail('CANCELLED')", to: '', test: async source => {
        const gate = deferred<string>(), f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: async () => {
          deps.security.decrypt('enc:synthetic').catch(() => {})
          return selected
        } }), security: { encrypt: async text => text, decrypt: () => gate.promise } })
        const run = f.runtime.preview(actor, selected)
        await ticks()
        await ticks()
        const stopping = f.runtime.deactivate()
        gate.resolve('synthetic-private')
        try { await expect(run).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_CANCELLED' }) }
        finally { await stopping; await f.runtime.stop() }
      } },
      { name: 'query/reject-late-receipt', from: 'return checked(() => raw.query(sql, params))', to: 'return raw.query(sql, params)', test: async source => {
        const gate = deferred<{ rows: Record<string, unknown>[]; rowCount: number | null }>(), consumed = vi.fn()
        const f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: () => deps.database.transaction(async trx => {
          const returned = await trx.query('synthetic query')
          consumed(returned)
          return selected
        }) }), database: { transaction: work => work({ query: () => gate.promise }) } })
        const run = f.runtime.preview(actor, selected)
        await ticks()
        const stopping = f.runtime.stop()
        gate.resolve({ rows: [{ synthetic: true }], rowCount: 7 })
        await run.catch(() => {})
        try { expect(consumed).not.toHaveBeenCalled() }
        finally { await stopping }
      } },
      { name: 'security/reject-late-receipt', from: 'decrypt(value: string) { return checked(() => decrypt(value)) }', to: 'decrypt(value: string) { return decrypt(value) }', test: async source => {
        const gate = deferred<string>(), consumed = vi.fn()
        const f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: async () => {
          consumed(await deps.security.decrypt('enc:synthetic'))
          return selected
        } }), security: { encrypt: async text => text, decrypt: () => gate.promise } })
        const run = f.runtime.preview(actor, selected)
        await ticks()
        const stopping = f.runtime.stop()
        gate.resolve('synthetic-private')
        await run.catch(() => {})
        try { expect(consumed).not.toHaveBeenCalled() }
        finally { await stopping }
      } },
      { name: 'transaction/reject-late-COMMIT', from: 'return checked(() => transaction(async raw => {', to: 'return transaction(async raw => {', test: async source => {
        const gate = deferred(), consumed = vi.fn()
        const f = await active({ source, factory: deps => ({ ...fakeAuthority(), preview: async () => {
          consumed(await deps.database.transaction(async () => selected))
          return selected
        } }), database: { transaction: async work => {
          const output = await work({ query: async () => ({ rows: [], rowCount: 0 }) })
          await gate.promise
          return output
        } } })
        const run = f.runtime.preview(actor, selected)
        await ticks()
        const stopping = f.runtime.stop()
        gate.resolve(null)
        await run.catch(() => {})
        try { expect(consumed).not.toHaveBeenCalled() }
        finally { await stopping }
      } },
      { name: 'port/closed-return', from: "['submit', 'inspect'], ['submit'])", to: "['submit', 'inspect', 'material'], ['submit'])", test: async source => {
        const f = await active({ source })
        f.createSendPort.mockImplementation(() => ({ submit: f.submit, inspect: vi.fn(), material: 'synthetic-private' }))
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'port/proxy-submit', from: "typeof port.submit !== 'function' || types.isProxy(port.submit)", to: "typeof port.submit !== 'function'", test: async source => {
        const f = await active({ source })
        f.createSendPort.mockImplementation(() => ({ submit: new Proxy(f.submit, {}), inspect: vi.fn() }))
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'output/closed-projection', from: "return submitView(response, parsed.grantId)", to: 'return response', test: async source => {
        const f = await active({ source, result: { ...delivered, permit: 'synthetic-private' } })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'output/safe-metadata', from: 'raw.canSend !== false', to: 'false', test: async source => {
        const f = await active({ source, result: { ...delivered, approval: Object.freeze({ ...approval, canSend: true }) } })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'output/no-business-proof', from: 'raw.businessVerified !== false', to: 'false', test: async source => {
        const f = await active({ source, result: { ...delivered, businessVerified: true } })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'output/bounded-clock', from: "if (!Number.isSafeInteger(raw[key]) || Number(raw[key]) < 1) fail('UNAVAILABLE')", to: '', test: async source => {
        const f = await active({ source, result: { ...delivered, approval: Object.freeze({ ...approval, approvedAt: 0 }) } })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'output/durable-delivery-status', from: "if (!DELIVERY_STATES.has(row.status as string) || row.durable !== true) fail('UNAVAILABLE')", to: '', test: async source => {
        const f = await active({ source, result: { ...delivered, delivery: { ...delivered.delivery, status: 'synthetic-unknown-state' } } })
        try { await expect(f.runtime.submit(actor, submission)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_UNAVAILABLE' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'draft/source-binding-switch-gated', from: "if (Object.hasOwn(parsed, 'sourceBinding') && !sourceBindingOn()) fail('INPUT')", to: '',
        test: source => sourceBindingRefusedWhileOff(source) },
      // D17 b (R-88): the sheet-source switch is its own exact literal; a folded or trimmed read must not admit a binding.
      { name: 'draft/sheet-source-exact-literal', from: "try { flag = readSheetSource() } catch { return false }\n    const on = flag === 'true'",
        to: "try { flag = readSheetSource() } catch { return false }\n    const on = String(flag).trim().toLowerCase() === 'true'",
        test: source => sheetSourceRefusedWhileOff(source) },
      { name: 'draft/source-binding-needs-a-switch', from: 'const sourceBindingOn = (): boolean => multiTargetOn() || sheetSourceOn()', to: 'const sourceBindingOn = (): boolean => true',
        test: source => sheetSourceRefusedWhileOff(source) },
      { name: 'authority/sheet-source-only-when-on', from: "...(sheetSourceOn() ? { sheetSource: true } : {}),", to: 'sheetSource: true,',
        test: source => sheetSourceAuthorityBit(source) },
      { name: 'prove/target-needs-multi-target', from: "if (Object.hasOwn(parsed, 'targetRef') && !multiTargetOn()) fail('INPUT')\n        return Object.hasOwn(parsed, 'targetRef') ? { targetRef: id(parsed.targetRef) } : {}",
        to: "return Object.hasOwn(parsed, 'targetRef') ? { targetRef: id(parsed.targetRef) } : {}",
        test: source => sheetSourceKeepsSlotOne(source) },
      // Y9 sweep (round-3 refuter F3): the two runtime mutants that left the host unit files green, and the wire text.
      { name: 'writeback/stale-is-cursor-stale', from: "fail(raw.refused === SWEEP_STALE ? 'CURSOR_STALE' : 'INPUT')", to: "fail('INPUT')",
        test: source => writebackCursorRefusals(source) },
      { name: 'writeback/stale-recognised', from: '(raw.refused !== SWEEP_REFUSED && raw.refused !== SWEEP_STALE)', to: 'raw.refused !== SWEEP_REFUSED',
        test: source => writebackCursorRefusals(source) },
      { name: 'writeback/stale-wire-text', from: "code === 'CURSOR_STALE' ? 'YIDA_ISSUE_CONFIRM_CURSOR_STALE' : `YIDA_OWNER_RUNTIME_${code}`",
        to: '`YIDA_OWNER_RUNTIME_${code}`', test: source => writebackCursorRefusals(source) },
      // Y9 C2 (stock-prep hard condition): the DEFERRED log line — never dropped, only for a retryable row, its fixed text.
      { name: 'writeback/deferred-logged', from: 'if (deferred) warn(YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED)', to: '',
        test: source => writebackDeferredSignal(source) },
      { name: 'writeback/deferred-retryable-only', from: ".some(row => row.kind === 'retryable')", to: '.some(() => true)',
        test: source => writebackDeferredSignal(source) },
      { name: 'writeback/deferred-wire-text', from: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED = 'YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED'",
        to: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED = 'YIDA_ISSUE_CONFIRM_WRITEBACK_RETRYABLE'", test: source => writebackDeferredSignal(source) },
      // Y9 UNWRITTEN (stock-prep ruling on post-ACK terminal non-write outcomes): logged, terminal non-write outcomes
      // only, once per run, with its counts, after DEFERRED, its fixed text, its closed list.
      { name: 'writeback/unwritten-logged', from: 'if (unwritten !== undefined) warn(unwritten)', to: '',
        test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-terminal-only', from: "row.kind === 'outcome' && row.outcome === outcome", to: "row.kind === 'outcome'",
        test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-once-per-run', from: 'if (unwritten !== undefined) warn(unwritten)',
        to: 'if (unwritten !== undefined) { for (const _row of view?.results as unknown[]) warn(unwritten) }', test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-counts', from: 'counts.push(`${outcome}=${count}`)', to: 'counts.push(outcome)',
        test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-after-deferred', from: 'if (deferred) warn(YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED)\n      if (unwritten !== undefined) warn(unwritten)',
        to: 'if (unwritten !== undefined) warn(unwritten)\n      if (deferred) warn(YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED)', test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-closed-list', from: "'sheet_mismatch', 'permission_revoked', 'source_unbound'])",
        to: "'sheet_mismatch', 'permission_revoked'])", test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/unwritten-wire-text', from: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN = 'YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN'",
        to: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_UNWRITTEN = 'YIDA_ISSUE_CONFIRM_WRITEBACK_FINAL'", test: source => writebackUnwrittenSignal(source) },
      // Y9 D3-1 (owner ruling, R-96 ⑦): the WRITTEN_INACTIVE line — logged, its own code (never folded into UNWRITTEN),
      // count only, post-ACK only, its fixed text; the run report — derived counts, the record handle, the closed row shape.
      { name: 'writeback/written-inactive-logged', from: 'if (writtenInactive !== undefined) warn(writtenInactive)', to: '',
        test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/written-inactive-not-unwritten', from: "'sheet_mismatch', 'permission_revoked', 'source_unbound'])",
        to: "'sheet_mismatch', 'permission_revoked', 'source_unbound', 'written_inactive'])", test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/written-inactive-count', from: '`${YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE} count=${inactiveCount}`',
        to: 'YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE', test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/written-inactive-once-per-run', from: 'if (writtenInactive !== undefined) warn(writtenInactive)',
        to: 'if (writtenInactive !== undefined) { for (const _row of view?.results as unknown[]) warn(writtenInactive) }',
        test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/written-inactive-post-ack-only', from: 'return writebackView(await (writeback.run as (input: unknown) => Promise<unknown>)(parsed))',
        to: '{ const seen = writebackView(await (writeback.run as (input: unknown) => Promise<unknown>)(parsed)); const line = writtenInactiveText(seen.results as ReadonlyArray<Readonly<Row>>); if (line !== undefined) warn(line); return seen }',
        test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/written-inactive-wire-text', from: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE = 'YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE'",
        to: "export const YIDA_ISSUE_CONFIRM_WRITEBACK_WRITTEN_INACTIVE = 'YIDA_ISSUE_CONFIRM_WRITEBACK_INACTIVE_ROW'", test: source => writebackWrittenInactiveSignal(source) },
      { name: 'writeback/report-counts-derived', from: 'for (const name of WRITEBACK_REPORT_COUNTED) counts[name] = outcomeRows(results, name).length',
        to: 'for (const name of WRITEBACK_REPORT_COUNTED) counts[name] = 0', test: source => writebackRunReport(source) },
      { name: 'writeback/report-record-handle', from: 'Object.freeze({ ledgerId: entry.ledgerId, recordId: entry.recordId })',
        to: 'Object.freeze({ ledgerId: entry.ledgerId })', test: source => writebackRunReport(source) },
      { name: 'writeback/report-on-enabled-answers', from: '...(raw.enabled === true ? { report: writebackReport(results) } : {}),', to: '',
        test: source => writebackRunReport(source) },
      { name: 'writeback/record-id-written-inactive-only', from: "...(inactive ? ['recordId'] : [])]", to: "'recordId']",
        test: source => writebackRunReport(source) },
      // Phase-2e: the stock-prep ruling (2026-11-17) counts only rows THIS run traced; the DEFERRED line is once per run
      // (stock-prep EX-04); a switched-off answer carries no report; the report's handle reaches the route intact.
      { name: 'writeback/unwritten-recorded-only', from: ' && row.recorded === true).length', to: ').length',
        test: source => writebackUnwrittenSignal(source) },
      { name: 'writeback/deferred-once-per-run', from: 'if (deferred) warn(YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED)',
        to: 'if (deferred) { for (const entry of view?.results as ReadonlyArray<Readonly<Row>>) if (entry.kind === \'retryable\') warn(YIDA_ISSUE_CONFIRM_WRITEBACK_DEFERRED) }',
        test: source => writebackDeferredSignal(source) },
      { name: 'writeback/report-only-on-enabled-answers', from: '...(raw.enabled === true ? { report: writebackReport(results) } : {}),',
        to: 'report: writebackReport(results),', test: source => writebackRunReport(source) },
      { name: 'writeback/report-handle-through-route', from: 'Object.freeze({ ledgerId: entry.ledgerId, recordId: entry.recordId })',
        to: 'Object.freeze({ ledgerId: entry.recordId, recordId: entry.ledgerId })', test: source => writebackThroughRoute(source) },
      { name: 'writeback/report-counts-through-route', from: 'counts[name] = outcomeRows(results, name).length',
        to: 'counts[name] = outcomeRows(results, name).filter(entry => entry.recorded === true).length', test: source => writebackThroughRoute(source) },
      { name: 'errors/own-runtime-brand', from: 'if (own) fail(own)', to: '', test: async source => {
        const f = await active({ source, enablement: 'false' })
        try { await expect(f.runtime.preview(actor, selected)).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_DISABLED' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'errors/only-own-core-brand', from: "if (yidaSendApprovalErrorCode(error) !== undefined) throw error", to: '', test: async source => {
        const branded = new Error('fixed safe core error'), own = new WeakMap<object, string>([[branded, 'YIDA_SEND_APPROVAL_CONFLICT']])
        const authority = fakeAuthority(), f = fixture()
        authority.observe = async () => { throw branded }
        const runtime = loadRuntime(() => authority, source, own).createYidaOwnerRuntime({ database: f.database, security: f.security, fetch: f.fetcher })
        await runtime.createPluginCapability().activate(f.binding)
        try { await expect(runtime.observe(actor, grant)).rejects.toBe(branded) }
        finally { await runtime.stop() }
      } },
      // Y2 multi-target switch. These probes guard future edits of the anchors; the behavioural witness for the
      // R82 mutants is the 'Y2 multi-target switch (owner runtime)' describe above, not this table.
      { name: 'multi-target/exact-literal', from: "const on = flag === 'true'", to: "const on = Boolean(flag) && flag !== 'false'", test: async source => {
        const f = await active({ source, readMultiTarget: () => true })
        try {
          expect(f.runtime.multiTargetEnabled()).toBe(false)
          await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]', targetRef: 'synthetic-target' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' })
        } finally { await f.runtime.stop() }
      } },
      { name: 'multi-target/never-always-on', from: "const on = flag === 'true'", to: 'const on = true', test: async source => {
        const f = await active({ source })
        try { await expect(f.runtime.prepareDraft(actor, { config: {}, rowsText: '[]', targetRef: 'synthetic-target' })).rejects.toMatchObject({ code: 'YIDA_OWNER_RUNTIME_INPUT' }) }
        finally { await f.runtime.stop() }
      } },
      { name: 'multi-target/default-OFF', from: "dependencies.readMultiTargetEnablement ?? (() => 'false')", to: "dependencies.readMultiTargetEnablement ?? (() => 'true')", test: async source => {
        const f = await active({ source })
        try { expect(f.runtime.multiTargetEnabled()).toBe(false) }
        finally { await f.runtime.stop() }
      } },
      { name: 'multi-target/per-run-capture', from: '(multiTargetOn() ? { multiTarget: true } : {})', to: '{ multiTarget: true }', test: async source => {
        const f = await active({ source })
        try {
          await f.runtime.observe(actor, grant)
          expect(Object.hasOwn(f.coreFactory.mock.calls[0][0], 'multiTarget')).toBe(false)
        } finally { await f.runtime.stop() }
      } },
    ]
    const killed: string[] = []
    for (const probe of probes) {
      expect(originalSource.includes(probe.from), probe.name).toBe(true)
      await probe.test(originalSource)
      let mutation = originalSource.replace(probe.from, probe.to)
      if (probe.name === 'transaction/reject-late-COMMIT') mutation = mutation.replace('          }))\n        },', '          })\n        },')
      const syntax = ts.transpileModule(mutation, { reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).diagnostics
      expect(syntax?.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error), `${probe.name} mutation must parse`).toEqual([])
      let red = false
      try { await probe.test(mutation) } catch { red = true }
      expect(red, `Removing ${probe.name} must make its behavioral test red`).toBe(true)
      killed.push(probe.name)
    }
    console.log(`YIDA_OWNER_RUNTIME_MUTATIONS killed=${killed.length}/${probes.length} ${killed.join(', ')}`)
  }, 120_000) // One coverage run compiles and checks all 81 probes sequentially.
})
