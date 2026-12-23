'use strict'

const {
  isSafeRelativeReadPath,
  isValidContainerPath,
} = require('../read-source-config.cjs')

const CODE = 'CONNECTOR_MANIFEST_INVALID'
const AUTH_TYPES = new Set(['none', 'bearer', 'api_key', 'basic'])
const FORBIDDEN_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
// Set by the transport itself; a key sent under one of these names breaks or redirects the request.
const TRANSPORT_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'expect', 'keep-alive', 'te', 'trailer', 'upgrade'])
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function invalid(path) {
  const error = new Error(path)
  error.code = CODE
  throw error
}

function object(value, path, allowed, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) invalid(path)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const optionalKeys = new Set(optional)
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key]
    if (typeof key !== 'string' || descriptor.get || descriptor.set
      || !allowed.includes(key)) invalid(path)
  }
  for (const key of allowed) {
    if (!optionalKeys.has(key) && !hasOwn(value, key)) invalid(`${path}.${key}`)
  }
}

function array(value, path, maximum) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length < 1 || value.length > maximum) invalid(path)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const key of Reflect.ownKeys(descriptors)) {
    if (key === 'length') continue
    if (typeof key !== 'string' || String(Number(key)) !== key
      || !Number.isInteger(Number(key)) || Number(key) < 0 || Number(key) >= value.length
      || descriptors[key].get || descriptors[key].set) invalid(path)
  }
}

function string(value, path) {
  if (typeof value !== 'string' || value.trim().length === 0
    || value.includes('://') || /[{}]/.test(value)) invalid(path)
}

function label(value, path) {
  object(value, path, ['zh', 'en'])
  string(value.zh, `${path}.zh`)
  string(value.en, `${path}.en`)
}

function containerPath(value, path, nullable = false) {
  if (nullable && value === null) return
  if (typeof value !== 'string' || value !== value.trim() || !isValidContainerPath(value)) invalid(path)
}

/** `.` segments are refused too: the request would go to another path than the one written here. */
function requestPath(value, path) {
  if (typeof value !== 'string' || value !== value.trim() || !isSafeRelativeReadPath(value)
    || value.split('/').includes('.')) invalid(path)
}

function validateConnectorManifest(input) {
  object(input, 'manifest', [
    'manifestVersion', 'id', 'version', 'label', 'sample', 'connection', 'rateLimit', 'operations',
  ])
  if (input.manifestVersion !== 1) invalid('manifest.manifestVersion')
  if (typeof input.id !== 'string' || !/^[a-z][a-z0-9-]{1,47}$/.test(input.id)) invalid('manifest.id')
  if (!Number.isSafeInteger(input.version) || input.version < 1) invalid('manifest.version')
  label(input.label, 'manifest.label')
  if (typeof input.sample !== 'boolean') invalid('manifest.sample')

  object(input.connection, 'manifest.connection', ['requireHttps', 'auth', 'healthPath'], ['healthPath'])
  if (typeof input.connection.requireHttps !== 'boolean') invalid('manifest.connection.requireHttps')
  object(input.connection.auth, 'manifest.connection.auth', ['type', 'headerName'], ['headerName'])
  if (!AUTH_TYPES.has(input.connection.auth.type)) invalid('manifest.connection.auth.type')
  if (input.connection.auth.type === 'api_key') {
    if (typeof input.connection.auth.headerName !== 'string'
      || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(input.connection.auth.headerName)
      || TRANSPORT_HEADERS.has(input.connection.auth.headerName.toLowerCase())) {
      invalid('manifest.connection.auth.headerName')
    }
  } else if (hasOwn(input.connection.auth, 'headerName')) {
    invalid('manifest.connection.auth.headerName')
  }
  if (hasOwn(input.connection, 'healthPath')) {
    const value = input.connection.healthPath
    requestPath(value, 'manifest.connection.healthPath')
  }

  object(input.rateLimit, 'manifest.rateLimit', ['maxRetries', 'maxWaitMs', 'minIntervalMs'])
  for (const [key, maximum] of [['maxRetries', 2], ['maxWaitMs', 10000], ['minIntervalMs', 1000]]) {
    if (!Number.isInteger(input.rateLimit[key]) || input.rateLimit[key] < 0
      || input.rateLimit[key] > maximum) invalid(`manifest.rateLimit.${key}`)
  }

  array(input.operations, 'manifest.operations', 32)
  const operationIds = new Set()
  input.operations.forEach((operation, index) => {
    const path = `manifest.operations[${index}]`
    object(operation, path, [
      'id', 'label', 'mode', 'method', 'path', 'keyField', 'containerPath', 'completeness', 'fields',
    ])
    if (typeof operation.id !== 'string' || !/^[a-z][a-z0-9_]{1,47}$/.test(operation.id)
      || operationIds.has(operation.id)) invalid(`${path}.id`)
    operationIds.add(operation.id)
    label(operation.label, `${path}.label`)
    if (!['list_page', 'single_record'].includes(operation.mode)) invalid(`${path}.mode`)
    if (operation.method !== 'GET') invalid(`${path}.method`)
    requestPath(operation.path, `${path}.path`)
    if (operation.mode === 'single_record') {
      if (typeof operation.keyField !== 'string'
        || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(operation.keyField)
        || FORBIDDEN_NAMES.has(operation.keyField)) invalid(`${path}.keyField`)
    } else if (operation.keyField !== null) {
      invalid(`${path}.keyField`)
    }
    containerPath(operation.containerPath, `${path}.containerPath`)
    object(operation.completeness, `${path}.completeness`, ['nextCursorPath', 'donePath'])
    containerPath(operation.completeness.nextCursorPath, `${path}.completeness.nextCursorPath`, true)
    containerPath(operation.completeness.donePath, `${path}.completeness.donePath`, true)
    array(operation.fields, `${path}.fields`, 50)
    const targets = new Set()
    operation.fields.forEach((field, fieldIndex) => {
      const fieldPath = `${path}.fields[${fieldIndex}]`
      object(field, fieldPath, ['source', 'target', 'label', 'type'])
      containerPath(field.source, `${fieldPath}.source`)
      if (typeof field.target !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field.target)
        || FORBIDDEN_NAMES.has(field.target) || targets.has(field.target)) invalid(`${fieldPath}.target`)
      targets.add(field.target)
      label(field.label, `${fieldPath}.label`)
      if (field.type !== 'string') invalid(`${fieldPath}.type`)
    })
  })

  const text = JSON.stringify(input)
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024) invalid('manifest')
  return deepFreeze(JSON.parse(text))
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

module.exports = {
  validateConnectorManifest,
}
