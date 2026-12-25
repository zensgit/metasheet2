import { readFileSync } from 'node:fs'
import {
  COMMERCIAL_LICENSE_EDITIONS,
  commercialLicenseErrorCode,
  verifyCommercialLicense,
  type CommercialLicenseEdition,
  type CommercialLicenseLimits,
  type CommercialLicenseVerified,
} from './commercial-license'

/**
 * Runtime evaluation & entitlement gate for offline Ed25519 commercial licenses (Phase 1C).
 *
 * Default OFF (`COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED !== 'true'`):
 *   - Every commercial edition check returns `true` so existing deployments and tests remain
 *     byte-identical until an operator explicitly enables enforcement.
 *
 * When enabled (`COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED === 'true'`, exact literal only):
 *   - Fails CLOSED: missing keys, missing/unreadable token, invalid signature, expired/not-yet-valid
 *     window, or mismatched deployment/host binding yields `entitledEditions: []`.
 *   - Diagnostics never echo raw license tokens, PEM public keys, filesystem paths, or OS error text.
 */

export const COMMERCIAL_LICENSE_ENFORCEMENT_FLAG = 'COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED'

export type CommercialLicenseRuntimeStatus = 'disabled' | 'valid' | 'missing' | 'invalid'

export type CommercialLicenseRuntimeSnapshot = Readonly<{
  enforcementEnabled: boolean
  status: CommercialLicenseRuntimeStatus
  errorCode: string | null
  checkedAt: string
  entitledEditions: readonly CommercialLicenseEdition[]
  keyId: string | null
  licenseId: string | null
  customerId: string | null
  issuedAt: string | null
  notBefore: string | null
  expiresAt: string | null
  remainingMs: number | null
  limits: CommercialLicenseLimits | null
  deploymentBound: boolean
}>

export type CommercialLicenseRuntimeDependencies = Readonly<{
  env?: Readonly<Record<string, string | undefined>>
  readFile?: (filePath: string) => string
  nowMs?: number
}>

const MAX_PEM_FILE_BYTES = 16 * 1024
const MAX_TOKEN_FILE_BYTES = 64 * 1024

/** Exact literal `'true'` only — never trims or folds case. */
export function isCommercialLicenseEnforcementEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED === 'true'
}

function readBoundedFile(
  readFile: (filePath: string) => string,
  filePath: string,
  maxBytes: number,
): string | null {
  try {
    const content = readFile(filePath)
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > maxBytes) return null
    return content
  } catch {
    return null
  }
}

function loadTrustedPublicKeys(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (filePath: string) => string,
): Readonly<Record<string, string>> | null {
  const map: Record<string, string> = Object.create(null)

  const rawJson = env.COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON
  if (typeof rawJson === 'string' && rawJson.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const entries = Object.entries(parsed as Record<string, unknown>)
      if (entries.length === 0 || entries.length > 32) return null
      for (const [keyId, pem] of entries) {
        if (!keyId || typeof pem !== 'string' || !pem.trim()) return null
        map[keyId] = pem
      }
    } catch {
      return null
    }
  }

  const singleKeyId = env.COMMERCIAL_LICENSE_PUBLIC_KEY_ID?.trim()
  if (singleKeyId) {
    let pem: string | null = null
    if (typeof env.COMMERCIAL_LICENSE_PUBLIC_KEY_PEM === 'string' && env.COMMERCIAL_LICENSE_PUBLIC_KEY_PEM.trim()) {
      pem = env.COMMERCIAL_LICENSE_PUBLIC_KEY_PEM.replace(/\\n/g, '\n')
    } else if (typeof env.COMMERCIAL_LICENSE_PUBLIC_KEY_FILE === 'string' && env.COMMERCIAL_LICENSE_PUBLIC_KEY_FILE.trim()) {
      pem = readBoundedFile(readFile, env.COMMERCIAL_LICENSE_PUBLIC_KEY_FILE.trim(), MAX_PEM_FILE_BYTES)
    }
    if (!pem) return null
    map[singleKeyId] = pem
  }

  return Object.keys(map).length > 0 ? Object.freeze(map) : null
}

function loadLicenseToken(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (filePath: string) => string,
): { present: boolean; token: string | null } {
  const inlineToken = env.COMMERCIAL_LICENSE_TOKEN
  if (typeof inlineToken === 'string' && inlineToken.trim().length > 0) {
    return { present: true, token: inlineToken.trim() }
  }
  const filePath = env.COMMERCIAL_LICENSE_FILE?.trim()
  if (filePath) {
    const content = readBoundedFile(readFile, filePath, MAX_TOKEN_FILE_BYTES)
    if (content === null || content.trim().length === 0) {
      return { present: true, token: null }
    }
    return { present: true, token: content.trim() }
  }
  return { present: false, token: null }
}

function emptyFailureSnapshot(
  status: 'disabled' | 'missing' | 'invalid',
  errorCode: string | null,
  checkedAt: string,
  enforcementEnabled: boolean,
): CommercialLicenseRuntimeSnapshot {
  return Object.freeze({
    enforcementEnabled,
    status,
    errorCode,
    checkedAt,
    entitledEditions: Object.freeze(enforcementEnabled ? [] : [...COMMERCIAL_LICENSE_EDITIONS]),
    keyId: null,
    licenseId: null,
    customerId: null,
    issuedAt: null,
    notBefore: null,
    expiresAt: null,
    remainingMs: null,
    limits: null,
    deploymentBound: false,
  })
}

export function evaluateCommercialLicenseRuntime(
  deps: CommercialLicenseRuntimeDependencies = {},
): CommercialLicenseRuntimeSnapshot {
  const env = deps.env ?? process.env
  const readFile = deps.readFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'))
  const nowMs = deps.nowMs ?? Date.now()
  const checkedAt = new Date(nowMs).toISOString()

  if (!isCommercialLicenseEnforcementEnabled(env)) {
    return emptyFailureSnapshot('disabled', null, checkedAt, false)
  }

  const trustedPublicKeys = loadTrustedPublicKeys(env, readFile)
  if (!trustedPublicKeys) {
    return emptyFailureSnapshot('invalid', 'COMMERCIAL_LICENSE_UNTRUSTED_KEY', checkedAt, true)
  }

  const tokenSource = loadLicenseToken(env, readFile)
  if (!tokenSource.present) {
    return emptyFailureSnapshot('missing', 'COMMERCIAL_LICENSE_MISSING', checkedAt, true)
  }
  if (!tokenSource.token) {
    return emptyFailureSnapshot('invalid', 'COMMERCIAL_LICENSE_UNREADABLE', checkedAt, true)
  }

  const expectedDeploymentId = env.COMMERCIAL_LICENSE_DEPLOYMENT_ID?.trim() || undefined
  const expectedHostFingerprintSha256 = env.COMMERCIAL_LICENSE_HOST_FINGERPRINT_SHA256?.trim() || undefined

  let verified: CommercialLicenseVerified
  try {
    verified = verifyCommercialLicense(tokenSource.token, {
      trustedPublicKeys,
      nowMs,
      ...(expectedDeploymentId !== undefined ? { expectedDeploymentId } : {}),
      ...(expectedHostFingerprintSha256 !== undefined ? { expectedHostFingerprintSha256 } : {}),
    })
  } catch (error) {
    const code = commercialLicenseErrorCode(error) ?? 'COMMERCIAL_LICENSE_INVALID'
    return emptyFailureSnapshot('invalid', code, checkedAt, true)
  }

  return Object.freeze({
    enforcementEnabled: true,
    status: 'valid',
    errorCode: null,
    checkedAt,
    entitledEditions: verified.claims.editions,
    keyId: verified.claims.keyId,
    licenseId: verified.claims.licenseId,
    customerId: verified.claims.customerId,
    issuedAt: verified.claims.issuedAt,
    notBefore: verified.claims.notBefore ?? verified.claims.issuedAt,
    expiresAt: verified.claims.expiresAt,
    remainingMs: verified.remainingMs,
    limits: verified.claims.limits,
    deploymentBound: Boolean(verified.claims.deploymentBinding),
  })
}

export function isCommercialEditionEntitledInRuntime(
  edition: CommercialLicenseEdition,
  snapshot: CommercialLicenseRuntimeSnapshot = evaluateCommercialLicenseRuntime(),
): boolean {
  if (!snapshot.enforcementEnabled) return true
  return snapshot.status === 'valid' && snapshot.entitledEditions.includes(edition)
}

/**
 * Values-safe administrator summary (never leaks raw tokens, PEM keys, file paths, or OS errors).
 */
export function summarizeCommercialLicenseForAdmin(
  snapshot: CommercialLicenseRuntimeSnapshot,
): CommercialLicenseRuntimeSnapshot {
  return Object.freeze({
    enforcementEnabled: snapshot.enforcementEnabled,
    status: snapshot.status,
    errorCode: snapshot.errorCode,
    checkedAt: snapshot.checkedAt,
    entitledEditions: Object.freeze([...snapshot.entitledEditions]),
    keyId: snapshot.keyId,
    licenseId: snapshot.licenseId,
    customerId: snapshot.customerId,
    issuedAt: snapshot.issuedAt,
    notBefore: snapshot.notBefore,
    expiresAt: snapshot.expiresAt,
    remainingMs: snapshot.remainingMs,
    limits: snapshot.limits ? Object.freeze({ ...snapshot.limits }) : null,
    deploymentBound: snapshot.deploymentBound,
  })
}
