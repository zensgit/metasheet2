/**
 * W3-2A approved amount-unit source.
 * Optional server-side config, not a feature flag, a database, or a write API.
 * Env `APPROVAL_ORG_AMOUNT_UNITS_JSON` is a JSON object of exact organization id → unit.
 * Unset (`undefined` or `''`) or a valid object with no own key for this organization → missing.
 * JSON that does not parse, or that parses to a non-object, → failed.
 * An own value that is not a string → failed. A string is returned as stored.
 * The amount service accepts only `^[A-Z]{3}$` and reports any other string unreadable.
 * Lookup uses the organization id exactly. It is not trimmed, cased, or inherited.
 * A config that contains `__proto__`, `constructor`, or `prototype` is failed before lookup.
 * Design lock: docs/design/approval-default-catalog-w3-2a-form-preview-design-lock-20261201.md
 */

export const APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV = 'APPROVAL_ORG_AMOUNT_UNITS_JSON'

export type ShippedOrgAmountUnitRead =
  | { outcome: 'configured'; unit: string }
  | { outcome: 'missing' }
  | { outcome: 'failed' }

const BLOCKED_ORG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function exactOrgKey(orgId: string): boolean {
  return orgId.length > 0 && orgId.trim() === orgId && !BLOCKED_ORG_KEYS.has(orgId)
}

function isDataObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function readConfigMap(raw: string | undefined):
  | { outcome: 'unset' }
  | { outcome: 'failed' }
  | { outcome: 'map'; map: ReadonlyMap<string, unknown> } {
  if (raw === undefined || raw === '') return { outcome: 'unset' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { outcome: 'failed' }
  }
  if (!isDataObject(parsed)) return { outcome: 'failed' }
  const map = new Map<string, unknown>()
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (BLOCKED_ORG_KEYS.has(key)) return { outcome: 'failed' }
    const descriptor = Object.getOwnPropertyDescriptor(parsed, key)
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      return { outcome: 'failed' }
    }
    map.set(key, descriptor.value)
  }
  return { outcome: 'map', map }
}

/** Shipped reader used by the no-argument amount-example route. */
export async function readShippedOrgAmountUnit(orgId: string): Promise<ShippedOrgAmountUnitRead> {
  try {
    if (typeof orgId !== 'string' || !exactOrgKey(orgId)) return { outcome: 'failed' }
    const loaded = readConfigMap(process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV])
    if (loaded.outcome === 'failed') return { outcome: 'failed' }
    if (loaded.outcome === 'unset') return { outcome: 'missing' }
    if (!loaded.map.has(orgId)) return { outcome: 'missing' }
    const unit = loaded.map.get(orgId)
    if (typeof unit !== 'string') return { outcome: 'failed' }
    return { outcome: 'configured', unit }
  } catch {
    return { outcome: 'failed' }
  }
}
