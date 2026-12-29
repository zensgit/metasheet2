'use strict'

// ---------------------------------------------------------------------------
// HTTP adapter - plugin-integration-core
//
// Config-driven HTTP source/target adapter for M1. It uses injected `fetch`
// in tests and Node's global fetch in runtime. Credentials must be provided by
// the caller as decrypted values; this adapter never reads credential storage.
//
// W-1(c) OUTBOUND WRITE IS DEFAULT-DENY (owner ruling 2026-08-29). Every outbound
// WRITE this module can emit is refused unless the deployment names the target in
// the server-side file `INTEGRATION_CORE_OUTBOUND_HTTP_WRITE_TARGETS`. READ, LIST,
// SCHEMA and HEALTH legs are untouched: a GET/HEAD/OPTIONS with no body never
// reaches the gate. See lib/outbound-http-write-gate.cjs for the ban-vs-gate
// distinction — this is an AUTHORIZATION GATE, NOT the permanent K3 ban (G-4/E4).
//
// TWO ENFORCEMENT POINTS LIVE IN THIS FILE, and they are independent:
//   1a. `upsert` — first statement, before request normalization, before the object
//       config is read, before any path is built.
//   1b. `requestJson` — the TRANSPORT. A request that carries a BODY, or uses a
//       method outside GET/HEAD/OPTIONS, is a write whatever named operation
//       produced it. This is what covers `testConnection`, whose `method` and
//       `path` come straight off an authenticated request body
//       (http-routes.cjs `externalSystemsTest` -> `adapter.testConnection(requestBody(req))`)
//       and which was therefore a request-steerable outbound verb before this gate.
// If 1a is removed by a future edit, 1b must still guarantee zero outbound writes.
// ---------------------------------------------------------------------------

const {
  AdapterValidationError,
  UnsupportedAdapterOperationError,
  createReadResult,
  createUpsertResult,
  normalizeExternalSystemForAdapter,
  normalizeReadRequest,
  normalizeUpsertRequest,
  unsupportedAdapterOperation,
} = require('../contracts.cjs')
const {
  OUTBOUND_HTTP_WRITE_OPERATION_REQUEST,
  OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
  assertOutboundHttpWriteAuthorized,
  isWriteMethod,
} = require('../outbound-http-write-gate.cjs')

class HttpAdapterError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'HttpAdapterError'
    this.details = details
    this.status = details.status
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function toPlainObject(value, field) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) {
    throw new AdapterValidationError(`${field} must be an object`, { field })
  }
  return { ...value }
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AdapterValidationError('HTTP adapter requires config.baseUrl', { field: 'config.baseUrl' })
  }
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new AdapterValidationError('HTTP adapter baseUrl must be http or https', { field: 'config.baseUrl' })
  }
  return url.toString()
}

function assertRelativePath(path, field) {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new AdapterValidationError(`${field} is required`, { field })
  }
  const trimmed = path.trim()
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
    throw new AdapterValidationError(`${field} must be relative to baseUrl`, { field })
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed) || trimmed.includes('\\')) {
    throw new AdapterValidationError(`${field} must be a safe URL path`, { field })
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function pathForDiagnostics(path) {
  const queryOrFragmentIndex = String(path).search(/[?#]/)
  if (queryOrFragmentIndex === -1) return path
  return path.slice(0, queryOrFragmentIndex) || '/'
}

function getPath(value, path) {
  if (!path) return value
  return String(path).split('.').reduce((current, key) => {
    if (current === undefined || current === null) return undefined
    return current[key]
  }, value)
}

// APIs send flags as booleans, numbers or text; Boolean('false') would end a read early.
function isTrueFlag(value) {
  return value === true || value === 1 || (typeof value === 'string' && ['true', '1', 'y', 'yes'].includes(value.trim().toLowerCase()))
}

function isFalseFlag(value) {
  return value === false || value === 0 || (typeof value === 'string' && ['false', '0', 'n', 'no'].includes(value.trim().toLowerCase()))
}

function getNumberPath(value, path, fallback) {
  const located = getPath(value, path)
  const numeric = Number(located)
  return Number.isFinite(numeric) ? numeric : fallback
}

function appendQuery(url, query) {
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') url.searchParams.append(key, String(item))
      }
      continue
    }
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      url.searchParams.set(key, String(value))
    }
  }
}

function buildUrl(baseUrl, path, query) {
  const url = new URL(assertRelativePath(path, 'path'), baseUrl)
  appendQuery(url, query)
  return url.toString()
}

function normalizeHeaders(value, field) {
  const headers = toPlainObject(value, field)
  const normalized = {}
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined || val === null) continue
    normalized[key] = String(val)
  }
  return normalized
}

function credentialHeaders(credentials, config) {
  if (!isPlainObject(credentials)) return {}
  const headers = {}
  if (credentials.bearerToken) {
    headers.Authorization = `Bearer ${String(credentials.bearerToken)}`
  }
  if (credentials.apiKey) {
    const header = typeof config.apiKeyHeader === 'string' && config.apiKeyHeader.trim()
      ? config.apiKeyHeader.trim()
      : 'X-API-Key'
    headers[header] = String(credentials.apiKey)
  }
  if (credentials.username && credentials.password) {
    const raw = `${String(credentials.username)}:${String(credentials.password)}`
    headers.Authorization = `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
  }
  return headers
}

function mergeHeaders(...sets) {
  return Object.assign({}, ...sets.filter(Boolean))
}

function readOptionsQuery(value) {
  const query = toPlainObject(value, 'options.query')
  const safe = { ...query }
  // Pagination is governed by normalizeReadRequest(). Operator-provided
  // options.query may add vendor filters, but it must not override the guarded
  // limit/cursor values after they have been normalized.
  delete safe.limit
  delete safe.cursor
  return safe
}

async function parseResponseBody(response) {
  const text = typeof response.text === 'function' ? await response.text() : ''
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function responseOk(response) {
  if (typeof response.ok === 'boolean') return response.ok
  return response.status >= 200 && response.status < 300
}

function normalizeObjectConfig(objects, object) {
  const raw = objects[object]
  if (typeof raw === 'string') return { path: raw }
  if (!isPlainObject(raw)) {
    throw new AdapterValidationError(`HTTP object is not configured: ${object}`, { object })
  }
  return { ...raw }
}

function ensureOperation(kind, object, objectConfig, operation) {
  if (Array.isArray(objectConfig.operations) && !objectConfig.operations.includes(operation)) {
    throw new UnsupportedAdapterOperationError(`${kind} object ${object} does not support ${operation}`, {
      kind,
      object,
      operation,
    })
  }
}

function normalizeObjects(config) {
  const objects = toPlainObject(config.objects, 'config.objects')
  const normalized = {}
  for (const [name, value] of Object.entries(objects)) {
    if (typeof value === 'string') {
      normalized[name] = { path: value }
    } else if (isPlainObject(value)) {
      normalized[name] = { ...value }
    } else {
      throw new AdapterValidationError(`config.objects.${name} must be a path string or object`, {
        field: `config.objects.${name}`,
      })
    }
  }
  return normalized
}

function createHttpAdapter({ system, fetchImpl = globalThis.fetch, logger } = {}) {
  const normalizedSystem = normalizeExternalSystemForAdapter(system)
  const config = normalizedSystem.config
  const baseUrl = normalizeBaseUrl(config.baseUrl || config.url)
  const objects = normalizeObjects(config)
  const defaultHeaders = mergeHeaders(
    { Accept: 'application/json' },
    normalizeHeaders(config.headers, 'config.headers'),
    credentialHeaders(normalizedSystem.credentials, config),
  )
  const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 30000

  if (typeof fetchImpl !== 'function') {
    throw new AdapterValidationError('HTTP adapter requires fetch implementation', { field: 'fetchImpl' })
  }

  // The refusal this adapter throws for a gated write. `HttpAdapterError` is used rather than a new
  // class so the refusal rides the mapping every existing caller already has (`testConnection`'s own
  // catch reads `error.details.code`; `http-routes.cjs` `testConnectionErrorResult` reads
  // `error.code`), and BOTH are populated with the SAME fixed token. `status` rides `details` because
  // that is where `HttpAdapterError` reads it from.
  function buildOutboundWriteRefusal(status, code, message, details) {
    const error = new HttpAdapterError(message, { ...details, status })
    error.code = code
    return error
  }

  // W-1(c) ENFORCEMENT POINT 1b — THE TRANSPORT.
  //
  // Structural, not name-based: a request is a WRITE when it carries a body OR uses a method outside
  // GET/HEAD/OPTIONS. Deliberately independent of `upsert`'s own gate, so removing that one does not
  // open the socket. The `writeOperation` a caller declares is the entry point the allowlist matches
  // on — `upsert` declares `upsert`; anything else (today only `testConnection`) falls through to
  // `request`, which an allowlist entry must name EXPLICITLY. An entry written with the default
  // `operations` therefore authorizes the batch-write path and NOT a request-steered verb.
  function assertOutboundWriteAllowed({ method, body, object, writeOperation }) {
    if (body === undefined && !isWriteMethod(method)) return
    assertOutboundHttpWriteAuthorized(buildOutboundWriteRefusal, {
      systemId: normalizedSystem.id,
      systemName: normalizedSystem.name,
      kind: normalizedSystem.kind,
      object: object === undefined ? null : object,
      operation: writeOperation || OUTBOUND_HTTP_WRITE_OPERATION_REQUEST,
    })
  }

  async function requestJson(path, { method = 'GET', query, headers, body, object, writeOperation } = {}) {
    // FIRST, before the path is normalized, before a URL exists, before a timer is armed: an
    // unauthorized write must not even produce a diagnostic that says which endpoint it wanted.
    assertOutboundWriteAllowed({ method, body, object, writeOperation })
    const normalizedPath = assertRelativePath(path, 'path')
    const diagnosticPath = pathForDiagnostics(normalizedPath)
    const url = buildUrl(baseUrl, normalizedPath, query)
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    const requestHeaders = mergeHeaders(
      defaultHeaders,
      body === undefined ? null : { 'Content-Type': 'application/json' },
      normalizeHeaders(headers, 'headers'),
    )

    try {
      let response
      try {
        response = await fetchImpl(url, {
          method,
          headers: requestHeaders,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller ? controller.signal : undefined,
        })
      } catch (error) {
        if (error && error.name === 'AbortError') {
          throw new HttpAdapterError(`HTTP adapter request timed out: ${method} ${diagnosticPath}`, {
            code: 'TIMEOUT',
            method,
            path: diagnosticPath,
            timeoutMs,
          })
        }
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`[plugin-integration-core] HTTP adapter request failed: ${method} ${diagnosticPath}`)
        }
        throw new HttpAdapterError(`HTTP adapter request failed before response: ${method} ${diagnosticPath}`, {
          code: 'FETCH_FAILED',
          method,
          path: diagnosticPath,
          causeName: error && error.name ? error.name : undefined,
        })
      }
      let data
      try {
        data = await parseResponseBody(response)
      } catch (error) {
        throw new HttpAdapterError(`HTTP adapter response body read failed: ${method} ${diagnosticPath}`, {
          code: 'RESPONSE_READ_FAILED',
          status: response && response.status,
          method,
          path: diagnosticPath,
          causeName: error && error.name ? error.name : undefined,
        })
      }
      if (!responseOk(response)) {
        throw new HttpAdapterError(`HTTP adapter request failed: ${method} ${diagnosticPath}`, {
          status: response.status,
          body: data,
          method,
          path: diagnosticPath,
        })
      }
      return { response, data, url, headers: requestHeaders }
    } catch (error) {
      if (error instanceof HttpAdapterError) throw error
      throw error
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }

  function getObjectConfig(object) {
    return normalizeObjectConfig(objects, object)
  }

  async function testConnection(input = {}) {
    const healthPath = input.path || config.healthPath || '/'
    try {
      const { response } = await requestJson(healthPath, {
        method: input.method || 'GET',
        headers: input.headers,
      })
      return {
        ok: true,
        status: response.status,
      }
    } catch (error) {
      return {
        ok: false,
        status: error && error.status,
        code: error && error.details && error.details.code ? error.details.code : 'HTTP_TEST_FAILED',
        message: error && error.message ? error.message : String(error),
      }
    }
  }

  async function listObjects() {
    return Object.entries(objects).map(([name, objectConfig]) => ({
      name,
      label: objectConfig.label || name,
      operations: Array.isArray(objectConfig.operations) ? [...objectConfig.operations] : ['read', 'upsert'],
      schema: Array.isArray(objectConfig.schema) ? objectConfig.schema : undefined,
    }))
  }

  async function getSchema(input = {}) {
    const object = typeof input === 'string' ? input : input.object
    const objectConfig = getObjectConfig(object)
    if (Array.isArray(objectConfig.schema)) {
      return {
        object,
        fields: objectConfig.schema.map((field) => ({ ...field })),
      }
    }
    if (objectConfig.schemaPath) {
      const { data } = await requestJson(objectConfig.schemaPath, {
        method: objectConfig.schemaMethod || 'GET',
        headers: objectConfig.headers,
        object,
      })
      const fields = getPath(data, objectConfig.schemaFieldsPath || 'fields')
      return {
        object,
        fields: Array.isArray(fields) ? fields : [],
        raw: data,
      }
    }
    return { object, fields: [] }
  }

  async function read(input = {}) {
    const request = normalizeReadRequest(input)
    const objectConfig = getObjectConfig(request.object)
    ensureOperation(normalizedSystem.kind, request.object, objectConfig, 'read')
    const path = assertRelativePath(objectConfig.path || objectConfig.readPath, 'object.path')
    const optionsQuery = readOptionsQuery(request.options.query)
    const query = {
      ...toPlainObject(objectConfig.query, 'object.query'),
      ...request.filters,
      ...request.watermark,
      ...optionsQuery,
      limit: request.limit,
      cursor: request.cursor,
    }
    const { data } = await requestJson(path, {
      method: objectConfig.method || objectConfig.readMethod || 'GET',
      query,
      headers: objectConfig.headers,
      object: request.object,
    })
    const locatedRecords = objectConfig.recordsPath ? getPath(data, objectConfig.recordsPath) : data
    const records = Array.isArray(locatedRecords) ? locatedRecords : []
    const sentCursor = getPath(data, objectConfig.nextCursorPath || 'nextCursor')
    const nextCursor = sentCursor === '' ? null : sentCursor
    // Did the source itself state the end? A missing cursor does not count: the API may not page at all.
    const done = objectConfig.donePath
      ? isTrueFlag(getPath(data, objectConfig.donePath))
      : nextCursor === undefined || nextCursor === null
    const hasMore = getPath(data, 'hasMore')
    const statedEnd = objectConfig.donePath ? done : nextCursor === null || isFalseFlag(hasMore)
    const statedMore = isTrueFlag(hasMore)
    return createReadResult({
      records,
      nextCursor,
      done,
      raw: data,
      metadata: {
        object: request.object,
        count: records.length,
        ...(statedMore ? { hasMore: true } : statedEnd ? { hasMore: false } : {}),
        // null at recordsPath is a common way to send an empty list. An empty body also parses to null,
        // and that, like anything else that is no list, says nothing about the source.
        ...(Array.isArray(locatedRecords) || (locatedRecords === null && objectConfig.recordsPath) ? {} : { recordsMissing: true }),
      },
    })
  }

  async function upsert(input = {}) {
    // W-1(c) ENFORCEMENT POINT 1a — THE NAMED WRITE OPERATION.
    //
    // FIRST STATEMENT, on purpose. It runs before `normalizeUpsertRequest`, before the object config
    // is resolved and before any path is built, so an unauthorized target cannot be probed for which
    // objects exist, which paths are configured or how many records a request would have carried.
    // The object is read straight off the RAW input rather than the normalized request for the same
    // reason; an unresolvable object simply fails to match any enumerating entry, which is closed.
    assertOutboundHttpWriteAuthorized(buildOutboundWriteRefusal, {
      systemId: normalizedSystem.id,
      systemName: normalizedSystem.name,
      kind: normalizedSystem.kind,
      object: input && typeof input === 'object' ? input.object : null,
      operation: OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
    })
    const request = normalizeUpsertRequest(input)
    const objectConfig = getObjectConfig(request.object)
    ensureOperation(normalizedSystem.kind, request.object, objectConfig, 'upsert')
    const path = assertRelativePath(objectConfig.upsertPath || objectConfig.path, 'object.upsertPath')
    const body = objectConfig.bodyMode === 'array'
      ? request.records
      : {
          records: request.records,
          keyFields: request.keyFields,
          mode: request.mode,
        }
    const { data } = await requestJson(path, {
      method: objectConfig.upsertMethod || 'POST',
      headers: objectConfig.headers,
      body,
      object: request.object,
      writeOperation: OUTBOUND_HTTP_WRITE_OPERATION_UPSERT,
    })
    const results = objectConfig.resultsPath ? getPath(data, objectConfig.resultsPath) : getPath(data, 'results')
    const errors = objectConfig.errorsPath ? getPath(data, objectConfig.errorsPath) : getPath(data, 'errors')
    return createUpsertResult({
      written: getNumberPath(data, objectConfig.writtenPath || 'written', Array.isArray(results) ? results.length : request.records.length),
      skipped: getNumberPath(data, objectConfig.skippedPath || 'skipped', 0),
      failed: getNumberPath(data, objectConfig.failedPath || 'failed', Array.isArray(errors) ? errors.length : 0),
      results: Array.isArray(results) ? results : [],
      errors: Array.isArray(errors) ? errors : [],
      raw: data,
      metadata: {
        object: request.object,
      },
    })
  }

  return {
    kind: normalizedSystem.kind,
    systemId: normalizedSystem.id,
    testConnection,
    listObjects,
    getSchema,
    read,
    upsert,
  }
}

function createHttpAdapterFactory(defaults = {}) {
  return (input = {}) => createHttpAdapter({ ...defaults, ...input })
}

const HTTP_ADAPTER_METADATA = {
  label: 'HTTP API',
  roles: ['source', 'target', 'bidirectional'],
  advanced: false,
}

module.exports = {
  HTTP_ADAPTER_METADATA,
  createHttpAdapter,
  createHttpAdapterFactory,
  HttpAdapterError,
  // Exposed for contract completeness when a specific config disables writes.
  unsupportedAdapterOperation,
  __internals: {
    buildUrl,
    getPath,
    pathForDiagnostics,
    normalizeBaseUrl,
    normalizeObjects,
    credentialHeaders,
    readOptionsQuery,
  },
}
