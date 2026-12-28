'use strict'

// iPaaS S1-b (ADR adr-ipaas-steps-s1-s4-20261116.md §3.2, §3.3): the plugin side of the ConnectionCallPort.
//
// Core describes and calls an APPROVED configured read by reference; it never names an address, a path, a
// method, a limit or a credential. Every call goes through the governed entry the HTTP route runs. This module
// adds what holds for automation callers only: the switch, the kinds and shapes admitted, the read
// authorization purpose, and the rule that a partial page is a failure. Results are a closed reason plus, on
// `ok`, the rows; no adapter message, code or response body leaves here.

const {
  CONFIGURED_READ_AUTOMATION_ROW_CAP,
  incompleteReason,
  isCallConnectionEnabled,
} = require('./connection-call-admission.cjs')
const { GovernedEntryAbortError } = require('./governed-entry-checkpoint.cjs')
const { B2A_PURPOSE_AUTOMATION_CALL_CONNECTION_READ } = require('./b2a-trial-registry.cjs')

const OPERATION_KEYS = ['kind', 'configId', 'workspaceId', 'contentKey']
const INPUT_KEYS = ['key', 'pageIndex']
const DESCRIBE_KEYS = ['context', 'operation', 'inputs', 'acceptShared']
const CALL_KEYS = [...DESCRIBE_KEYS, 'rowSource', 'signal', 'checkpoint', 'automation', 'grantId', 'largeRead']
const ORIGINS = new Set(['schedule', 'steps_preview', 'steps_draft'])
const ID_SHAPE = /^[A-Za-z0-9_:.-]{1,128}$/

const REASON_BY_CODE = Object.freeze({
  READ_SOURCE_CONFIG_NOT_FOUND: 'operation_not_found',
  READ_SOURCE_CONFIG_NOT_APPROVED: 'operation_not_approved',
  READ_SOURCE_SYSTEM_INACTIVE: 'system_inactive',
  READ_SOURCE_READ_KIND_MISMATCH: 'system_unavailable',
  READ_SOURCE_READ_CONTRACT_INVALID: 'input_unresolved',
  CONFIGURED_READ_BUSY: 'busy',
  CONFIGURED_READ_ADAPTER_REFUSED: 'adapter_refused',
  CONFIGURED_READ_GRANT_CHANGED: 'operation_changed',
  CONFIGURED_READ_SHARE_UNAVAILABLE: 'system_unavailable',
})
const TIMEOUT_CODE = 'READ_SOURCE_PROBE_TIMEOUT'

function reasonOfThrown(error) {
  const name = error && typeof error.name === 'string' ? error.name : ''
  if (name === 'B2aReadAuthorizationError') return 'read_authorization_required'
  const code = error && typeof error.code === 'string' ? error.code : ''
  if (Object.prototype.hasOwnProperty.call(REASON_BY_CODE, code)) return REASON_BY_CODE[code]
  if (error && (error.status === 401 || error.status === 403)) return 'principal_unauthorized'
  // The registry and the connection resolver refuse a missing, foreign or dead connection while loading.
  if (name === 'ExternalSystemNotFoundError' || /^Connection/.test(name)) return 'system_unavailable'
  if (name === 'ExternalSystemValidationError' && error.details && error.details.field === 'connectionId') return 'system_unavailable'
  return 'source_error'
}

/** A moment, from a column that keeps one, becomes ISO text; days and clock times without a zone already come as text. */
function withTextDates(row) {
  return Object.fromEntries(Object.entries(row).map(([column, cell]) => [
    column,
    cell instanceof Date && !Number.isNaN(cell.getTime()) ? cell.toISOString() : cell,
  ]))
}

function closedObject(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).every((key) => keys.includes(key))) {
    throw new TypeError(`ConnectionCallPort: ${label} is invalid`)
  }
  return value
}

function acceptsSharing(request) {
  return Object.hasOwn(request, 'acceptShared') && request.acceptShared === true
}

function operationOf(operation) {
  closedObject(operation, OPERATION_KEYS, 'operation')
  if (operation.kind !== 'read_source_config' || typeof operation.configId !== 'string') {
    throw new TypeError('ConnectionCallPort: operation is invalid')
  }
  return operation
}

/** One authorization run per execution AND step: a value stable across triggers would reuse a one-time grant. */
function readRunOf(automation) {
  closedObject(automation, ['executionId', 'stepPath', 'origin'], 'automation')
  const { executionId, stepPath, origin } = automation
  if (!ID_SHAPE.test(executionId || '') || !ID_SHAPE.test(stepPath || '') || !ORIGINS.has(origin)) {
    throw new TypeError('ConnectionCallPort: automation is invalid')
  }
  return Object.freeze({ runId: `call-connection:${executionId}:${stepPath}`, attended: origin !== 'schedule' })
}

function createConnectionCallPort({ governedEntries, env = process.env } = {}) {
  if (
    !governedEntries
    || typeof governedEntries.runGovernedConfiguredRead !== 'function'
    || typeof governedEntries.describeGovernedConfiguredRead !== 'function'
  ) {
    throw new TypeError('createConnectionCallPort: the configured-read governed entries are required')
  }

  async function describe(context, operation, pageIndex, acceptShared) {
    try {
      return await governedEntries.describeGovernedConfiguredRead(context, {
        configId: operation.configId,
        workspaceId: operation.workspaceId ?? null,
        pageIndex,
        acceptShared,
      })
    } catch (error) {
      return { ok: false, reason: reasonOfThrown(error) }
    }
  }

  return Object.freeze({
    async describeRead(request = {}) {
      const { context, operation, inputs } = closedObject(request, DESCRIBE_KEYS, 'request')
      operationOf(operation)
      closedObject(inputs || {}, INPUT_KEYS, 'inputs')
      return describe(context, operation, inputs ? inputs.pageIndex : undefined, acceptsSharing(request))
    },

    async callRead(request = {}) {
      const { context, operation, inputs, rowSource, signal, checkpoint, automation } = closedObject(request, CALL_KEYS, 'request')
      const largeRead = Object.hasOwn(request, 'largeRead')
      if (largeRead && request.largeRead !== true) throw new TypeError('ConnectionCallPort: largeRead is invalid')
      const startedAt = Date.now()
      const settle = (reason, extra = {}) => ({
        reason, capReached: false, complete: false, durationMs: Date.now() - startedAt, ...extra,
      })
      operationOf(operation)
      closedObject(inputs || {}, INPUT_KEYS, 'inputs')
      const readRun = readRunOf(automation)
      if (!isCallConnectionEnabled(env)) return settle('action_disabled')

      const acceptShared = acceptsSharing(request)
      const pinnedGrantId = acceptShared && Object.hasOwn(request, 'grantId') ? request.grantId ?? null : null
      const described = await describe(context, operation, inputs ? inputs.pageIndex : undefined, acceptShared)
      if (!described.ok) return settle(described.reason)
      const grantId = described.share?.grantId ?? null
      if (described.contentKey !== operation.contentKey || described.rowSource !== rowSource
        || grantId !== pinnedGrantId) {
        return settle('operation_changed')
      }

      let result
      try {
        result = await governedEntries.runGovernedConfiguredRead(context, {
          configId: operation.configId,
          workspaceId: described.workspaceId,
          inputs,
          rowSource: described.rowSource,
        }, {
          ...(signal ? { signal } : {}),
          ...(checkpoint ? { checkpoint } : {}),
          readPurpose: B2A_PURPOSE_AUTOMATION_CALL_CONNECTION_READ,
          readRun,
          rowCap: CONFIGURED_READ_AUTOMATION_ROW_CAP,
          ...(largeRead ? { largeRead: true } : {}),
          ...(grantId ? { grantId } : {}),
        })
      } catch (error) {
        // A stop is the caller's own decision (its signal or its checkpoint), never a source fault.
        if (error instanceof GovernedEntryAbortError) throw error
        return settle(reasonOfThrown(error))
      }

      const { evidence, data, page } = result
      if (evidence.ok !== true || !data) {
        // `errorCode` is already clamped to the evidence contract's closed set.
        const errorClass = typeof evidence.errorCode === 'string' ? { errorClass: evidence.errorCode } : {}
        return settle(evidence.errorCode === TIMEOUT_CODE ? 'timeout' : 'source_error', errorClass)
      }
      const capReached = evidence.capReached === true
      const incomplete = incompleteReason(evidence, page)
      if (incomplete) return settle(incomplete, { capReached })
      // A mapped column no row has was renamed or dropped at the source. It reads as null everywhere, which a later
      // step would take for an empty cell.
      const { records } = data.containers.primary
      const found = page.fieldResolution
      if (records.length > 0 && described.columns.some((column) => !Object.hasOwn(found, column))) {
        return settle('source_error', { errorClass: 'CONNECTION_CALL_COLUMN_MISSING' })
      }
      return settle('ok', {
        complete: true,
        data: { columns: described.columns, rows: records.map(withTextDates) },
      })
    },
  })
}

module.exports = { createConnectionCallPort }
