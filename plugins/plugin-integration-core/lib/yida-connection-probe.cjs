'use strict'

// Owner-run YiDa 测试连接, plugin side (ADR
// docs/development/takeover-beiliao-20260821/adr-yida-connection-test-20261028.md).
// Exactly one token exchange with the fixed DingTalk OAuth endpoint, through the
// sealed exchange module. The issued token is never bound to anything that
// outlives this call; the host receives only a closed { outcome } record. No
// form write, no persistence, no send switch and no token client cache.
// probeForm() (ADR addendum 2026-11-23, its own default-OFF host switch) uses that one
// token for exactly one READ of the form's component definitions, then drops it; the
// host receives { outcome, form } with field IDs, labels, component names and, for a choice control
// whose list is certain, its option values only.

const { types: { isProxy } } = require('node:util')
const { ReadableStream, ReadableStreamDefaultReader } = require('node:stream/web')
const { createDingTalkAppTokenExchange, YidaTokenExchangeError } = require('./yida-token-exchange.cjs')

const OUTCOME_BY_EXCHANGE_CODE = Object.freeze({
  // The exchange discards the HTTP status: wrong credentials, throttling, 5xx,
  // a proxy page and schema drift are all one class. Never refined here.
  YIDA_TOKEN_EXCHANGE_RESPONSE: 'upstream_rejected',
  YIDA_TOKEN_EXCHANGE_TOO_LARGE: 'upstream_rejected',
  // DNS / TLS / connect / redirect failures.
  YIDA_TOKEN_EXCHANGE_UNAVAILABLE: 'unreachable',
})

class YidaConnectionProbeError extends Error {
  constructor(kind) {
    const fixed = kind === 'CANCELLED' ? 'CANCELLED' : 'UNAVAILABLE'
    super(`YIDA_CONNECTION_PROBE_${fixed}`)
    this.name = 'YidaConnectionProbeError'
    this.code = this.message
  }
}

function fail(kind) {
  throw new YidaConnectionProbeError(kind)
}

function closedRecord(value, keys, optional = []) {
  if (!value || typeof value !== 'object' || isProxy(value)) fail('UNAVAILABLE')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail('UNAVAILABLE')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const actual = Reflect.ownKeys(descriptors)
  if (keys.some(key => !actual.includes(key)) || actual.some(key => !keys.includes(key) && !optional.includes(key))) fail('UNAVAILABLE')
  const result = Object.create(null)
  for (const key of actual) {
    if (!Object.hasOwn(descriptors[key], 'value')) fail('UNAVAILABLE')
    result[key] = descriptors[key].value
  }
  return result
}

// Only errors this process's own exchange module constructed are classified; the
// exchange rebuilds every error it throws (no cause, no body).
function exchangeCode(error) {
  if (!error || typeof error !== 'object' || isProxy(error)
    || Object.getPrototypeOf(error) !== YidaTokenExchangeError.prototype) return undefined
  const code = Object.getOwnPropertyDescriptor(error, 'code')
  return code && Object.hasOwn(code, 'value') && typeof code.value === 'string' ? code.value : undefined
}

// ── probeForm(): the same single exchange, then ONE read of the form's component definitions ──────
// Official DingTalk API 「获取表单组件定义列表」 (permission 宜搭表单数据读权限). A fixed host and path
// prefix: appType and formUuid are path segments, so both must match the closed identifier shape below.
// The access token lives only in this call frame; the host receives { outcome, form } and nothing else.
const DEFINITIONS_ENDPOINT = 'https://api.dingtalk.com/v1.0/yida/forms/definitions/'
const FORM_FIELDS_ENDPOINT = 'https://api.dingtalk.com/v1.0/yida/forms/formFields'
const FORM_MAX_BYTES = 256 * 1024
const FORM_MAX_FIELDS = 256
const PATH_ID = /^[A-Za-z0-9_-]{1,128}$/
const FIELD_ID = /^[A-Za-z0-9_-]{1,128}$/
const COMPONENT = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const TYPED_CONTROLS = new Set(['TextField', 'TextareaField', 'NumberField', 'SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])
const LOCALIZED_COMPONENTS = new Map([
  ['单行文本', 'TextField'], ['多行文本', 'TextareaField'],
  ['数值', 'NumberField'], ['数字', 'NumberField'],
  ['下拉单选', 'SelectField'], ['单选', 'RadioField'], ['下拉多选', 'MultiSelectField'], ['多选', 'CheckboxField'],
])
const CHOICE_CONTROLS = new Set(['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])
const FORM_MAX_OPTIONS = 64
// eslint-disable-next-line no-control-regex -- refuse control characters in the private query values and labels.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, 'status').get
const responseRedirected = Object.getOwnPropertyDescriptor(Response.prototype, 'redirected').get
const responseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, 'headers').get
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, 'body').get
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get
// RESPONSE: non-2xx, redirect, malformed or unexpected body. UNAVAILABLE: no answer at all.
const FORM_OUTCOME_BY_READ = Object.freeze({ RESPONSE: 'upstream_rejected', TOO_LARGE: 'upstream_rejected', UNAVAILABLE: 'unreachable' })
const readErrors = new WeakMap()
function readFail(kind, answer, parseFailure) {
  const error = new Error('YiDa form definition read failed')
  readErrors.set(error, { kind, answer, parseFailure })
  throw error
}

// Issue #7062: a rejected read keeps a closed, values-free rejection { category, httpStatus, code, subcode }, so the
// owner can tell a missing 宜搭表单数据读权限 from a wrong systemToken/userId/appType/formUuid or throttling. Only the
// DingTalk error code identifiers are kept (closed identifier shape; never the message or any other body text), and
// a code that contains one of the private values of this call is dropped.
const ERROR_BODY_MAX_BYTES = 16 * 1024
const UPSTREAM_CODES = new Set([
  'accessKeyNotMatch', '60011', 'Forbidden', 'Forbidden.AccessDenied', 'Forbidden.AccessDenied.AccessTokenPermissionDenied',
  'FORM_NOT_EXIST', 'invalidParameter.parameter.accessKeyNotMatch', 'InvalidAuthentication', 'InvalidParameter', 'InvalidParameter.SystemToken', 'MissingParameter',
  'NoPermission', 'resource.not.found', 'ServiceUnavailable', 'Throttling.Api', 'Throttling.User', 'user.invalid', 'user.no.permission',
])
const NO_CODES = Object.freeze({ code: null, subcode: null })
function upstreamCode(value) {
  const code = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return UPSTREAM_CODES.has(code) ? code : null
}
function firstCode(parsed, keys) {
  for (const key of keys) {
    if (!Object.hasOwn(parsed, key)) continue
    const code = upstreamCode(parsed[key])
    if (code !== null) return code
  }
  return null
}
function errorCodes(text) {
  if (typeof text !== 'string') return NO_CODES
  let parsed
  try { parsed = JSON.parse(text) } catch { return NO_CODES }
  if (!plainObject(parsed)) return NO_CODES
  // v1.0 OpenAPI answers { code, message, requestid }; older or business errors use errcode/errorCode and sub_code.
  return { code: firstCode(parsed, ['code', 'errorCode', 'errcode']), subcode: firstCode(parsed, ['subcode', 'sub_code', 'subCode']) }
}
function rejectionCategory(httpStatus, code, subcode) {
  if ([code, subcode].some(value => value === 'accessKeyNotMatch' || value === 'invalidParameter.parameter.accessKeyNotMatch')) return 'invalid_request'
  const codes = `${code ?? ''} ${subcode ?? ''}`
  if (/invalid[._-]?authentication|invalid[._-]?access[._-]?token|token[._-]?expired/i.test(codes) || httpStatus === 401) return 'auth_failed'
  if (/forbidden|access[._-]?denied|permission[._-]?denied|no[._-]?permission/i.test(codes) || httpStatus === 403) return 'permission_denied'
  if (/throttl|qps[._-]?limit|rate[._-]?limit|too[._-]?many[._-]?requests/i.test(codes) || httpStatus === 429) return 'throttled'
  if (/not[._-]?found|not[._-]?exist/i.test(codes) || httpStatus === 404) return 'not_found'
  if (httpStatus !== null && httpStatus >= 500) return 'server_error'
  if (/invalid|missing|illegal|param/i.test(codes) || (httpStatus !== null && httpStatus >= 400)) return 'invalid_request'
  return 'unexpected_response'
}
function rejection(answer, privateValues) {
  const status = answer ? answer.status : undefined
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
  const found = errorCodes(answer ? answer.text : undefined)
  const scrub = (code) => {
    if (code === null) return null
    const foldedCode = code.toLowerCase()
    return privateValues.some((value) => {
      if (typeof value !== 'string' || value.length === 0) return false
      const foldedValue = value.toLowerCase()
      return foldedCode === foldedValue || (foldedValue.length >= 4 && foldedCode.includes(foldedValue))
    }) ? null : code
  }
  const code = scrub(found.code)
  const subcode = scrub(found.subcode)
  return Object.freeze({ category: rejectionCategory(httpStatus, code, subcode), httpStatus, code, subcode })
}

function formTarget(value) {
  const row = closedRecord(value, ['appType', 'formUuid', 'systemToken', 'userId'])
  if (typeof row.appType !== 'string' || !PATH_ID.test(row.appType)
    || typeof row.formUuid !== 'string' || !PATH_ID.test(row.formUuid)) fail('UNAVAILABLE')
  for (const key of ['systemToken', 'userId']) {
    const text = row[key]
    if (typeof text !== 'string' || !text || text.length > (key === 'userId' ? 128 : 4096) || text.trim() !== text
      || CONTROL.test(text) || /[\p{Cf}\p{Cs}]/u.test(text)) fail('UNAVAILABLE')
  }
  return row
}
function definitionsUrl(target, typed) {
  if (typed) {
    const url = new URL(FORM_FIELDS_ENDPOINT)
    url.search = new URLSearchParams({ appType: target.appType, formUuid: target.formUuid, systemToken: target.systemToken, userId: target.userId }).toString()
    return url.href
  }
  const url = new URL(`${DEFINITIONS_ENDPOINT}${target.appType}/${target.formUuid}`)
  url.search = new URLSearchParams({ systemToken: target.systemToken, userId: target.userId, language: 'zh_CN' }).toString()
  return url.href
}
function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}
function labelOf(value, typed) {
  // A plain string, or an i18n object whose zh_CN (else en_US) is a string. Anything else is blank:
  // the page then shows the field ID. A label is display text only and never decides anything.
  // GetFieldDefByUuid also serializes the i18n label as JSON. Read language entries only.
  if (typed && typeof value === 'string' && value.trimStart().startsWith('{')) {
    if (value.length > 4096) return ''
    try { value = JSON.parse(value) } catch { return '' }
  }
  const text = typeof value === 'string' ? value
    : plainObject(value) && typeof value.zh_CN === 'string' ? value.zh_CN
      : plainObject(value) && typeof value.en_US === 'string' ? value.en_US : ''
  const trimmed = text.trim()
  return trimmed.length <= 256 && !CONTROL.test(trimmed) ? trimmed : ''
}
// Option values of one choice control (ADR addendum 2026-12-25). DingTalk types `props` as `any` and the shape has
// not been seen on a real form, so this is all or nothing: anything not understood gives undefined, never a failed
// read, and the operator types the list as before. The work is bounded by the byte cap on the whole answer.
const LIST_SOURCE = /data_?source|remote|linkage|relat|search|async|request|fetch|url/i
const OPTION_KEYS = new Set(['text', 'value', 'sid', 'defaultChecked', 'disable', 'disabled', 'hidden'])
function blank(value) {
  return value === undefined || value === null || value === false || value === ''
    || (Array.isArray(value) && value.length === 0) || (plainObject(value) && Object.keys(value).length === 0)
}
// A public form tool (github.com/openyida/openyida, lib/app/create-form.js) also writes the source settings on a list
// typed by hand: type 'custom', no address, no formula. Those settings are judged by what they hold, and a setting
// not known here must be blank. The fetch hooks do nothing without an address.
const SEARCH_KEYS = new Set(['dataType', 'type', 'beforeFetch', 'afterFetch'])
function noSearch(value) {
  return blank(value) || (plainObject(value) && value.url === '' && Object.keys(value).every(key => SEARCH_KEYS.has(key) || blank(value[key])))
}
function noFormula(value) {
  return blank(value) || (plainObject(value) && Object.keys(value).every(key => blank(value[key])
    || (key === 'event' && plainObject(value.event) && Object.values(value.event).every(blank))))
}
function sameList(value, values) {
  const own = optionValues(value)
  return own !== undefined && own.length === values.length && own.every(item => values.includes(item))
}
function customSource(value, values) {
  return blank(value) || (plainObject(value) && value.complexType === 'custom' && Object.keys(value).every((key) => {
    // The stash keeps typed options while another source type is chosen; it is not the list in use.
    if (key === 'complexType' || key === 'customStashOptions') return true
    if (key === 'options') return sameList(value.options, values)
    if (key === 'formula') return noFormula(value.formula)
    return key === 'searchConfig' ? noSearch(value.searchConfig) : blank(value[key])
  }))
}
// A list that may be loaded or replaced at run time is not the list in `dataSource`. showSearch only adds a search
// box; filterLocal: false tells the control that a server does the filtering.
function listedElsewhere(props, values) {
  return Object.keys(props).some((key) => {
    const value = props[key]
    if (key === 'dataSource' || (key === 'showSearch' && typeof value === 'boolean')) return false
    if (key === 'filterLocal') return value !== true
    if (key === 'dataSourceType') return !blank(value) && value !== 'custom'
    if (key === 'searchConfig') return !noSearch(value)
    if (key === 'defaultDataSource') return !customSource(value, values)
    return LIST_SOURCE.test(key) && !blank(value)
  })
}
function optionText(text) {
  // Like a label, the i18n object may arrive serialized as JSON.
  if (typeof text === 'string' && text.length <= 4096 && text.trimStart().startsWith('{')) {
    try { text = JSON.parse(text) } catch { return undefined }
  }
  return plainObject(text) ? text.zh_CN : text
}
function optionValue(entry) {
  if (!plainObject(entry) || Object.keys(entry).some(key => !OPTION_KEYS.has(key))) return undefined
  // Unknown whether YiDa accepts a disabled or hidden option from outside, so such a list is not offered at all.
  if (['disable', 'disabled', 'hidden'].some(key => (entry[key] ?? false) !== false)) return undefined
  const { text, value } = entry
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return undefined
  // With two different strings it is unknown which one the form stores.
  if (text !== undefined && text !== null && text !== value && optionText(text) !== value) return undefined
  return value
}
function optionValues(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > FORM_MAX_OPTIONS) return undefined
  const values = new Set()
  for (const entry of list) {
    const value = optionValue(entry)
    if (value === undefined || values.has(value)) return undefined
    values.add(value)
  }
  return [...values]
}
function optionsOf(props) {
  if (typeof props === 'string') { try { props = JSON.parse(props) } catch { return undefined } }
  if (!plainObject(props)) return undefined
  const values = optionValues(props.dataSource)
  return values === undefined || listedElsewhere(props, values) ? undefined : Object.freeze(values)
}
function componentOf(name, answer) {
  if (typeof name !== 'string' || !name || name.length > 64 || name.trim() !== name || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) {
    readFail('RESPONSE', answer, 'component_type')
  }
  if (COMPONENT.test(name)) return name
  // The definitions API can return a display name, including a generic “文本组件”.
  // Preserve its field ID for the read result; only specific control types can enter a mapping.
  return LOCALIZED_COMPONENTS.get(name) ?? 'UnsupportedComponent'
}
function tableChildIds(rows, answer) {
  const ids = new Set()
  let nodes = 0
  function visit(raw, depth) {
    if (raw == null || raw === '') return
    if (depth > 12) readFail('RESPONSE', answer, 'subtable_children')
    let children = raw
    if (typeof raw === 'string') {
      try { children = JSON.parse(raw) } catch { readFail('RESPONSE', answer, 'subtable_children') }
    }
    if (!Array.isArray(children)) readFail('RESPONSE', answer, 'subtable_children')
    nodes += children.length
    if (nodes > FORM_MAX_FIELDS) readFail('TOO_LARGE', answer, 'field_limit')
    for (const child of children) {
      if (!plainObject(child)) readFail('RESPONSE', answer, 'subtable_children')
      if (typeof child.fieldId === 'string' && FIELD_ID.test(child.fieldId)) ids.add(child.fieldId)
      else if (TYPED_CONTROLS.has(child.componentName)) readFail('RESPONSE', answer, 'subtable_children')
      visit(child.children, depth + 1)
    }
  }
  for (const row of rows) if (row?.componentName === 'TableField') visit(row.children, 1)
  return ids
}
function definitionFields(text, answer, typed) {
  let parsed
  try { parsed = JSON.parse(text) } catch { readFail('RESPONSE', answer, 'invalid_json') }
  if (!plainObject(parsed)) readFail('RESPONSE', answer, 'result_missing')
  if (typed && parsed.success !== true) readFail('RESPONSE', answer, parsed.success === false ? 'upstream_unsuccessful' : 'success_type')
  if (!Object.hasOwn(parsed, 'result')) readFail('RESPONSE', answer, 'result_missing')
  if (!Array.isArray(parsed.result)) readFail('RESPONSE', answer, 'result_type')
  if (parsed.result.length > FORM_MAX_FIELDS) readFail('TOO_LARGE', answer, 'field_limit')
  const childIds = typed ? tableChildIds(parsed.result, answer) : null
  const seen = new Set()
  const fields = []
  for (const item of parsed.result) {
    if (!plainObject(item)) readFail('RESPONSE', answer, 'entry_type')
    // The definitions list includes non-addressable components. Only its documented fieldId can identify a field.
    if (item.fieldId === undefined || item.fieldId === null || item.fieldId === '') continue
    if (typeof item.fieldId !== 'string' || !FIELD_ID.test(item.fieldId)) readFail('RESPONSE', answer, 'field_id_invalid')
    if (childIds?.has(item.fieldId)) continue
    if (seen.has(item.fieldId)) readFail('RESPONSE', answer, 'duplicate_field_id')
    seen.add(item.fieldId)
    const parentId = item.parentId === '' ? null : item.parentId ?? null
    if (parentId !== null && typeof parentId !== 'string') readFail('RESPONSE', answer, 'parent_type')
    // A child of a container whose ID we cannot represent must never become a top-level mapping.
    if (parentId !== null && !FIELD_ID.test(parentId)) continue
    let componentName = componentOf(item.componentName, answer)
    // This endpoint declares a machine type and behavior. Never infer an editable control from its label or ID.
    // Nested IDs can exclude a flattened child from the main form, never add a target.
    if (typed) {
      if (!TYPED_CONTROLS.has(item.componentName)) componentName = 'UnsupportedComponent'
      else if (item.behavior == null || item.behavior === '') componentName = 'MissingBehaviorComponent'
      else if (item.behavior !== 'NORMAL') componentName = 'NonEditableComponent'
    }
    const options = typed && parentId === null && CHOICE_CONTROLS.has(componentName) ? optionsOf(item.props) : undefined
    // Retain affirmative typed evidence only. Absence does not establish that a control is optional.
    fields.push(Object.freeze({ fieldId: item.fieldId, label: labelOf(item.label, typed), componentName, parentId,
      ...(typed && item.required === true ? { required: true } : {}), ...(options ? { options } : {}) }))
  }
  if (parsed.result.length && fields.length === 0) readFail('RESPONSE', answer, seen.size === 0 ? 'field_id_missing' : 'parent_type')
  return Object.freeze(fields)
}
function releaseBody(response, reader) {
  try {
    if (reader) Promise.resolve(ReadableStreamDefaultReader.prototype.cancel.call(reader)).catch(() => {})
    else if (response && typeof response === 'object' && !isProxy(response) && Object.getPrototypeOf(response) === Response.prototype) {
      const body = responseBody.call(response)
      if (body) Promise.resolve(ReadableStream.prototype.cancel.call(body)).catch(() => {})
    }
  } catch { /* Best effort only, not a physical socket termination guarantee. */ }
}
// Reads the whole body, at most maxBytes; any failure is readFail(kind) with no answer attached.
async function readBody(reader, signal, maxBytes) {
  const chunks = []
  let byteLength = 0
  for (let reads = 0; ; reads += 1) {
    if (reads > maxBytes) readFail('TOO_LARGE')
    let step
    try { step = await ReadableStreamDefaultReader.prototype.read.call(reader) } catch { readFail(signalAborted.call(signal) ? 'ABORTED' : 'UNAVAILABLE') }
    if (signalAborted.call(signal)) readFail('ABORTED')
    if (step.done) break
    if (isProxy(step.value) || !(step.value instanceof Uint8Array)) readFail('RESPONSE')
    const length = typedArrayByteLength.call(step.value)
    byteLength += length
    if (byteLength > maxBytes) readFail('TOO_LARGE')
    if (length > 0) {
      const chunk = new Uint8Array(length)
      Uint8Array.prototype.set.call(chunk, step.value)
      chunks.push(chunk)
    }
  }
  const bytes = new Uint8Array(byteLength)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { readFail('RESPONSE') }
}
async function readDefinitions(fetch, target, accessToken, signal, typed) {
  let response
  let reader
  let complete = false
  try {
    if (signalAborted.call(signal)) readFail('ABORTED')
    try {
      response = await fetch(definitionsUrl(target, typed), { method: 'GET',
        headers: { Accept: 'application/json', 'x-acs-dingtalk-access-token': accessToken }, redirect: 'error', signal })
    } catch { readFail(signalAborted.call(signal) ? 'ABORTED' : 'UNAVAILABLE') }
    if (signalAborted.call(signal)) readFail('ABORTED')
    if (!response || typeof response !== 'object' || isProxy(response) || Object.getPrototypeOf(response) !== Response.prototype) readFail('RESPONSE')
    const statusCode = responseStatus.call(response)
    // Status and (once read) body text stay inside this module; only rejection() below derives anything from them.
    const answer = { status: statusCode, text: undefined }
    if (responseRedirected.call(response)) readFail('RESPONSE', answer)
    const success = statusCode >= 200 && statusCode <= 299
    // A non-2xx answer is read only for its error code, under a much smaller cap.
    const maxBytes = success ? FORM_MAX_BYTES : ERROR_BODY_MAX_BYTES
    const declared = Headers.prototype.get.call(responseHeaders.call(response), 'content-length')
    if (declared !== null) {
      if (!/^[0-9]+$/.test(declared)) readFail('RESPONSE', answer)
      if (Number(declared) > maxBytes) readFail(success ? 'TOO_LARGE' : 'RESPONSE', answer)
    }
    const body = responseBody.call(response)
    if (body === null) readFail('RESPONSE', answer)
    reader = ReadableStream.prototype.getReader.call(body)
    let text
    try { text = await readBody(reader, signal, maxBytes) } catch (error) {
      const failed = readErrors.get(error)
      // A cancel or deadline stays a timeout, and a 2xx body that cannot be read keeps its kind. A non-2xx answer
      // whose body cannot be read is still a rejection carrying its HTTP status.
      if (!failed) throw error
      if (failed.kind === 'ABORTED' || failed.kind === 'UNAVAILABLE' || success) readFail(failed.kind, success ? answer : undefined)
      readFail('RESPONSE', answer)
    }
    complete = true
    answer.text = text
    if (!success) readFail('RESPONSE', answer)
    return definitionFields(text, answer, typed)
  } catch (error) {
    if (readErrors.has(error)) throw error
    readFail('UNAVAILABLE')
  } finally {
    if (!complete) releaseBody(response, reader)
    if (reader) { try { ReadableStreamDefaultReader.prototype.releaseLock.call(reader) } catch { /* Already released. */ } }
  }
}

function createConnectionProbe(options) {
  const { fetch } = closedRecord(options, ['fetch'])
  if (typeof fetch !== 'function' || isProxy(fetch)) fail('UNAVAILABLE')
  const exchange = createDingTalkAppTokenExchange({ fetch })
  // Exactly one exchange. probe() drops the token at once; probeForm() spends it on one read.
  async function exchangeOnce(credentials, signal) {
    const { appKey, appSecret } = closedRecord(credentials, ['appKey', 'appSecret'])
    try {
      const issued = await exchange({ appKey, appSecret }, { signal })
      return { outcome: 'ok', accessToken: issued.accessToken }
    } catch (error) {
      const code = exchangeCode(error)
      if (code === 'YIDA_TOKEN_EXCHANGE_ABORTED') fail('CANCELLED')
      if (code !== undefined && Object.hasOwn(OUTCOME_BY_EXCHANGE_CODE, code)) return { outcome: OUTCOME_BY_EXCHANGE_CODE[code] }
      // INPUT (the host validates first) or anything foreign.
      fail('UNAVAILABLE')
    }
  }
  return Object.freeze({
    async probe(credentials, callOptions) {
      const { signal } = closedRecord(callOptions, ['signal'])
      // The issued token is deliberately not kept.
      const { outcome } = await exchangeOnce(credentials, signal)
      return Object.freeze({ outcome })
    },
    async probeForm(credentials, form, callOptions) {
      const target = formTarget(form)
      const options = closedRecord(callOptions, ['signal'], ['schema'])
      if (Object.hasOwn(options, 'schema') && options.schema !== 'formFields') fail('UNAVAILABLE')
      const { signal } = options
      const pair = closedRecord(credentials, ['appKey', 'appSecret'])
      const exchanged = await exchangeOnce({ appKey: pair.appKey, appSecret: pair.appSecret }, signal)
      if (exchanged.outcome !== 'ok') return Object.freeze({ outcome: exchanged.outcome, form: Object.freeze({ outcome: 'not_attempted' }) })
      let accessToken = exchanged.accessToken
      exchanged.accessToken = undefined
      try {
        const fields = await readDefinitions(fetch, target, accessToken, signal, options.schema === 'formFields')
        return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome: 'ok', fields }) })
      } catch (error) {
        const failed = readErrors.get(error)
        const kind = failed ? failed.kind : undefined
        // The deadline (or the caller) aborted the read: the pair was fine, the form answer is unknown.
        // A caller cancel is still reported as CANCELLED by the host's own checkpoint.
        if (kind === 'ABORTED') return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome: 'timeout' }) })
        if (kind !== undefined && Object.hasOwn(FORM_OUTCOME_BY_READ, kind)) {
          const outcome = FORM_OUTCOME_BY_READ[kind]
          if (outcome !== 'upstream_rejected') return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome }) })
          const privateValues = [pair.appKey, pair.appSecret, target.systemToken, target.userId,
            target.appType, target.formUuid, accessToken]
          const detail = rejection(failed.answer, privateValues)
          return Object.freeze({ outcome: 'ok', form: Object.freeze({ outcome, rejection: detail,
            ...(detail.category === 'unexpected_response' && failed.parseFailure ? { parseFailure: failed.parseFailure } : {}) }) })
        }
        fail('UNAVAILABLE')
      } finally { accessToken = undefined }
    },
  })
}

/** Host-private binding for the connection-test runtime. Never published on communication. */
function createYidaConnectionProbeBinding() {
  return Object.freeze({ createConnectionProbe })
}

module.exports = { createYidaConnectionProbeBinding, YidaConnectionProbeError }
