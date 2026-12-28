/**
 * iPaaS S1-b — the ConnectionCallPort (ADR adr-ipaas-steps-s1-s4-20261116 §3.2, §3.3).
 *
 * DIRECTION: plugin → core, like `IntegrationRunPort`. An automation step names an APPROVED configured read by
 * reference; the read itself (permission, approval, connection, read fence, outbound call) runs inside
 * plugin-integration-core through the same governed entry its HTTP route runs. Core never sees an address, a
 * request or a credential, and an absent port is a fail-closed step (`port_inactive`).
 *
 * Exactly two methods, both reads. What comes back is re-checked here into closed shapes, so a plugin fault
 * cannot put free text, an unknown column or a partial page into a step.
 *
 * Core's one caller is the `call_connection` action (multitable/automation-call-connection-run.ts).
 */
import type { IntegrationRunPrincipalContext } from './integration-run-port'
import {
  STEP_OUTPUT_REASON_OUTCOME,
  type StepOutputOutcome,
  type StepOutputReason,
} from '../multitable/automation-step-outputs'

export interface ConnectionCallOperation {
  kind: 'read_source_config'
  configId: string
  /** The approved row's own workspace, as pinned at save. */
  workspaceId: string | null
  contentKey: string
}

export interface ConnectionCallInputs {
  key?: string | number
  pageIndex?: number
}

export type ConnectionCallRowSource = 'raw_containers' | 'adapter_records'

interface ConnectionCallShare {
  grantId: string
  ownerId: string
}

export interface ConnectionCallDescribeInput {
  context: IntegrationRunPrincipalContext
  operation: ConnectionCallOperation
  acceptShared?: boolean
  /** Only what admission needs: a page number the kind cannot serve is refused at save, not at run. */
  inputs?: { pageIndex?: number }
}

export type ConnectionCallDescription =
  | {
      ok: true
      systemId: string
      share: ConnectionCallShare | null
      requiredKind: string
      workspaceId: string | null
      contentKey: string
      mode: 'single_record' | 'list_page'
      rowSource: ConnectionCallRowSource
      requiredNamedInputs: string[]
      columns: string[]
    }
  | { ok: false; reason: StepOutputReason }

export interface ConnectionCallReadInput {
  context: IntegrationRunPrincipalContext
  operation: ConnectionCallOperation
  acceptShared?: boolean
  grantId?: string
  /** The governed read still checks whether its approved configuration qualifies. */
  largeRead?: true
  inputs: ConnectionCallInputs
  rowSource: ConnectionCallRowSource
  signal: AbortSignal
  checkpoint: () => Promise<void>
  /** `stepPath` is the step's structural path. Execution id plus path names ONE read. */
  automation: { executionId: string; stepPath: string; origin: 'schedule' | 'steps_preview' | 'steps_draft' }
}

export type ConnectionCallCell = string | number | boolean | null

export interface ConnectionCallResult {
  outcome: StepOutputOutcome
  reason: StepOutputReason
  errorClass?: string
  capReached: boolean
  complete: boolean
  durationMs: number
  /** Only with reason `ok`, and only the whole answer. */
  data?: { columns: string[]; rows: Array<Record<string, ConnectionCallCell>> }
}

/** Results are `unknown` on purpose: callers must go through the two sanitizers below. */
export interface ConnectionCallPort {
  describeRead(input: ConnectionCallDescribeInput): Promise<unknown>
  callRead(input: ConnectionCallReadInput): Promise<unknown>
}

const PORT_METHODS = ['callRead', 'describeRead'] as const
/** Store identifiers may contain spaces or non-ASCII letters. */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
export const CONNECTION_CALL_ID = /^(?!\s)[^\u0000-\u001f\u007f]{1,255}(?<!\s)$/
const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const RESERVED_COLUMN_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
const ERROR_CLASS = /^[A-Z][A-Z0-9_]{0,63}$/
const MODES = new Set<unknown>(['single_record', 'list_page'])
const ROW_SOURCES = new Set<unknown>(['raw_containers', 'adapter_records'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
}

function reasonOf(value: unknown): StepOutputReason | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(STEP_OUTPUT_REASON_OUTCOME, value)
    ? (value as StepOutputReason)
    : null
}

function columnsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length) return null
  const usable = value.every((name) => typeof name === 'string' && COLUMN_NAME.test(name) && !RESERVED_COLUMN_NAMES.has(name))
  return usable ? [...(value as string[])] : null
}

/** Anything that is not a well-formed description is a refusal; a malformed one is the plugin's fault. */
export function sanitizeConnectionCallDescription(raw: unknown): ConnectionCallDescription {
  const invalid = { ok: false, reason: 'source_error' } as const
  if (!isRecord(raw)) return invalid
  if (raw.ok !== true) {
    const reason = reasonOf(raw.reason)
    return reason && reason !== 'ok' ? { ok: false, reason } : invalid
  }
  const { systemId, requiredKind, contentKey } = raw
  let share: ConnectionCallShare | null = null
  if (raw.share !== undefined && raw.share !== null) {
    const value = raw.share
    if (!isRecord(value) || Object.keys(value).length !== 2
      || !Object.hasOwn(value, 'grantId') || !Object.hasOwn(value, 'ownerId')) return invalid
    const { grantId, ownerId } = value
    if (typeof grantId !== 'string' || !CONNECTION_CALL_ID.test(grantId)
      || typeof ownerId !== 'string' || !CONNECTION_CALL_ID.test(ownerId)) return invalid
    share = { grantId, ownerId }
  }
  const workspaceId = raw.workspaceId === null ? null : isId(raw.workspaceId) ? raw.workspaceId : undefined
  const columns = columnsOf(raw.columns)
  const named: unknown = raw.requiredNamedInputs
  if (
    !columns
    || !isId(systemId) || !isId(requiredKind) || !isId(contentKey)
    || workspaceId === undefined
    || !MODES.has(raw.mode) || !ROW_SOURCES.has(raw.rowSource)
    || !Array.isArray(named) || !named.every((name) => name === 'key')
  ) return invalid
  return {
    ok: true,
    systemId,
    share,
    requiredKind,
    workspaceId,
    contentKey,
    mode: raw.mode as 'single_record' | 'list_page',
    rowSource: raw.rowSource as ConnectionCallRowSource,
    requiredNamedInputs: [...(named as string[])],
    columns,
  }
}

function rowsOf(value: unknown, columns: string[]): Array<Record<string, ConnectionCallCell>> | null {
  if (!Array.isArray(value)) return null
  const rows: Array<Record<string, ConnectionCallCell>> = []
  for (const row of value) {
    if (!isRecord(row) || Object.keys(row).length !== columns.length) return null
    const out: Record<string, ConnectionCallCell> = {}
    for (const column of columns) {
      if (!Object.prototype.hasOwnProperty.call(row, column)) return null
      const cell = row[column]
      const scalar = cell === null || typeof cell === 'string' || typeof cell === 'boolean'
        || (typeof cell === 'number' && Number.isFinite(cell))
      if (!scalar) return null
      out[column] = cell as ConnectionCallCell
    }
    rows.push(out)
  }
  return rows
}

/** `ok` survives only with a complete, uncapped, scalar row set over the declared columns. */
export function sanitizeConnectionCallResult(raw: unknown): ConnectionCallResult {
  const source = isRecord(raw) ? raw : {}
  const durationMs = typeof source.durationMs === 'number' && Number.isFinite(source.durationMs) && source.durationMs >= 0
    ? Math.floor(source.durationMs)
    : 0
  const capReached = source.capReached === true
  const failed = (reason: StepOutputReason, errorClass?: unknown): ConnectionCallResult => ({
    outcome: STEP_OUTPUT_REASON_OUTCOME[reason],
    reason,
    ...(typeof errorClass === 'string' && ERROR_CLASS.test(errorClass) ? { errorClass } : {}),
    capReached,
    complete: false,
    durationMs,
  })
  const reason = reasonOf(source.reason)
  if (!reason) return failed('source_error')
  if (reason !== 'ok') return failed(reason, source.errorClass)
  if (capReached) return failed('row_cap_reached')
  if (source.complete !== true) return failed('source_incomplete')
  const data = isRecord(source.data) ? source.data : {}
  const columns = columnsOf(data.columns)
  if (!columns || !Array.isArray(data.rows)) return failed('source_error')
  const rows = rowsOf(data.rows, columns)
  if (!rows) return failed('output_not_scalar')
  // Past 2^53 the last digits of a whole number are already wrong, and it may be somebody's ID.
  if (rows.some((row) => Object.values(row).some((cell) => Number.isInteger(cell) && !Number.isSafeInteger(cell)))) {
    return failed('output_not_scalar', 'CONNECTION_CALL_NUMBER_TOO_LONG')
  }
  return { outcome: 'completed', reason: 'ok', capReached: false, complete: true, durationMs, data: { columns, rows } }
}

// ── Registry ───────────────────────────────────────────────────────────────────────────────────────────────

let boundPort: ConnectionCallPort | undefined
let boundOwner: string | null = null

function isPort(candidate: unknown): candidate is ConnectionCallPort {
  return isRecord(candidate)
    && Object.keys(candidate).sort().join() === PORT_METHODS.join()
    && PORT_METHODS.every((method) => typeof candidate[method] === 'function')
}

/** Bind the process-wide port for `owner`. The returned unbind works only while this registration holds. */
export function registerConnectionCallPort(owner: string, port: ConnectionCallPort): () => void {
  if (typeof owner !== 'string' || !owner.trim()) throw new TypeError('registerConnectionCallPort: owner is required')
  if (!isPort(port)) throw new TypeError('registerConnectionCallPort: the port has exactly describeRead and callRead')
  boundPort = port
  boundOwner = owner
  return () => {
    if (boundOwner === owner && boundPort === port) {
      boundPort = undefined
      boundOwner = null
    }
  }
}

/** Unbind whatever `owner` holds. A non-owner is a no-op. */
export function unregisterConnectionCallPortOwnedBy(owner: string): boolean {
  if (boundOwner !== owner) return false
  boundPort = undefined
  boundOwner = null
  return true
}

export function getConnectionCallPort(): ConnectionCallPort | undefined {
  return boundPort
}

/** Test isolation only. */
export function clearConnectionCallPortForTest(): void {
  boundPort = undefined
  boundOwner = null
}
