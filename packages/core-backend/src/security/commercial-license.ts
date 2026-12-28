import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, KeyObject } from 'node:crypto'
import { types } from 'node:util'

/**
 * Phase 1 Offline Commercial License Authority (Ed25519).
 *
 * Designed for air-gapped on-premises and enterprise deployments:
 *   - Asymmetric Ed25519 signature verification: the runtime holds ONLY the vendor's Ed25519 SPKI public key(s);
 *     the PKCS#8 private signing key never enters the repository, container image, or customer package.
 *   - Domain-separated canonical payload (`metasheet-commercial-license-v1\n<canonical-json>`) prevents cross-protocol
 *     signature confusion and JSON key-order / prototype / Proxy malleability.
 *   - Values-free fixed error codes (`COMMERCIAL_LICENSE_*`) backed by a module-private WeakMap so HTTP/log layers
 *     classify failures without projecting customer names, deployment fingerprints, or raw token bytes.
 */

export const COMMERCIAL_LICENSE_SCHEMA_VERSION = 1
export const COMMERCIAL_LICENSE_DOMAIN_PREFIX = 'metasheet-commercial-license-v1\n'
export const COMMERCIAL_LICENSE_TOKEN_PREFIX = 'mslic_v1'
export const COMMERCIAL_LICENSE_DEFAULT_CLOCK_SKEW_MS = 5 * 60 * 1000
export const COMMERCIAL_LICENSE_MAX_TOKEN_LENGTH = 32 * 1024

export const COMMERCIAL_LICENSE_EDITIONS = Object.freeze([
  'multitable',
  'workflow',
  'attendance',
  'stock_prep',
  'yida',
  'k3_plm',
  'elearning',
  'after_sales',
  'intelligent_restore',
] as const)

export type CommercialLicenseEdition = (typeof COMMERCIAL_LICENSE_EDITIONS)[number]

export type CommercialLicenseErrorCode =
  | 'INPUT'
  | 'MALFORMED_TOKEN'
  | 'UNTRUSTED_KEY'
  | 'BAD_SIGNATURE'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'BINDING_MISMATCH'
  | 'EDITION_NOT_ENTITLED'

const ERROR_CODES = new Set<unknown>([
  'INPUT',
  'MALFORMED_TOKEN',
  'UNTRUSTED_KEY',
  'BAD_SIGNATURE',
  'NOT_YET_VALID',
  'EXPIRED',
  'BINDING_MISMATCH',
  'EDITION_NOT_ENTITLED',
])

const EDITION_SET = new Set<string>(COMMERCIAL_LICENSE_EDITIONS)
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CUSTOMER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u
const DEPLOYMENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u
const MAX_LIMIT_VALUE = 1_000_000_000

const ownErrors = new WeakMap<object, CommercialLicenseErrorCode>()

export class CommercialLicenseError extends Error {
  readonly code: string
  constructor(code: unknown) {
    const safe = (ERROR_CODES.has(code) ? code : 'INPUT') as CommercialLicenseErrorCode
    super(`COMMERCIAL_LICENSE_${safe}`)
    this.name = 'CommercialLicenseError'
    this.code = this.message
    ownErrors.set(this, safe)
  }
}

export function commercialLicenseErrorCode(error: unknown): string | undefined {
  const code = ownErrors.get(error as object)
  return code === undefined ? undefined : `COMMERCIAL_LICENSE_${code}`
}

function fail(code: CommercialLicenseErrorCode): never {
  throw new CommercialLicenseError(code)
}

export type CommercialLicenseLimits = Readonly<{
  maxTenants: number
  maxSeats: number
}>

export type CommercialLicenseDeploymentBinding = Readonly<{
  deploymentId?: string
  hostFingerprintSha256?: string
}>

export type CommercialLicenseClaims = Readonly<{
  schemaVersion: typeof COMMERCIAL_LICENSE_SCHEMA_VERSION
  keyId: string
  licenseId: string
  customerId: string
  customerName: string
  issuedAt: string
  notBefore?: string
  expiresAt: string
  editions: readonly CommercialLicenseEdition[]
  limits: CommercialLicenseLimits
  deploymentBinding?: CommercialLicenseDeploymentBinding
}>

export type CommercialLicenseVerified = Readonly<{
  claims: CommercialLicenseClaims
  issuedAtMs: number
  notBeforeMs: number
  expiresAtMs: number
  remainingMs: number
}>

export type CommercialLicenseTrustStore = Readonly<Record<string, string | KeyObject>>

export type CommercialLicenseVerifyOptions = Readonly<{
  trustedPublicKeys: CommercialLicenseTrustStore
  nowMs?: number
  maxClockSkewMs?: number
  expectedDeploymentId?: string
  expectedHostFingerprintSha256?: string
  requiredEditions?: readonly CommercialLicenseEdition[]
}>

type PlainRow = Record<string, unknown>

function plainObject(
  value: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[] = allowedKeys,
  onInvalid: CommercialLicenseErrorCode = 'INPUT',
): PlainRow {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) fail(onInvalid)
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(onInvalid)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const ownKeys = Reflect.ownKeys(descriptors)
  if (
    ownKeys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))
    || requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(descriptors, key))
  ) {
    fail(onInvalid)
  }
  const result: PlainRow = Object.create(null)
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key]
    if (!descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) fail(onInvalid)
    result[key] = descriptor.value
  }
  return result
}

function cleanDisplayText(value: unknown, maxChars: number, code: CommercialLicenseErrorCode): string {
  if (typeof value !== 'string' || !value || value.trim() !== value) fail(code)
  const chars = Array.from(value)
  if (chars.length < 1 || chars.length > maxChars) fail(code)
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) fail(code)
  return value
}

function matchToken(value: unknown, pattern: RegExp, code: CommercialLicenseErrorCode): string {
  if (typeof value !== 'string' || !pattern.test(value)) fail(code)
  return value
}

function parseStrictIsoUtc(value: unknown, code: CommercialLicenseErrorCode): { raw: string; ms: number } {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) fail(code)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) fail(code)
  // Reject calendar rollovers such as 2026-02-30T00:00:00Z by round-tripping through Date.toISOString().
  const normalized = value.includes('.') ? new Date(ms).toISOString() : new Date(ms).toISOString().replace('.000Z', 'Z')
  if (normalized !== value) fail(code)
  return { raw: value, ms }
}

function positiveLimit(value: unknown, code: CommercialLicenseErrorCode): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT_VALUE) fail(code)
  return value
}

export function validateCommercialLicenseClaims(
  rawInput: unknown,
  onInvalid: CommercialLicenseErrorCode = 'INPUT',
): { claims: CommercialLicenseClaims; issuedAtMs: number; notBeforeMs: number; expiresAtMs: number } {
  const row = plainObject(
    rawInput,
    [
      'schemaVersion',
      'keyId',
      'licenseId',
      'customerId',
      'customerName',
      'issuedAt',
      'notBefore',
      'expiresAt',
      'editions',
      'limits',
      'deploymentBinding',
    ],
    [
      'schemaVersion',
      'keyId',
      'licenseId',
      'customerId',
      'customerName',
      'issuedAt',
      'expiresAt',
      'editions',
      'limits',
    ],
    onInvalid,
  )

  if (row.schemaVersion !== COMMERCIAL_LICENSE_SCHEMA_VERSION) fail(onInvalid)
  const keyId = matchToken(row.keyId, KEY_ID_RE, onInvalid)
  const licenseId = matchToken(row.licenseId, UUID_V4_RE, onInvalid)
  const customerId = matchToken(row.customerId, CUSTOMER_ID_RE, onInvalid)
  const customerName = cleanDisplayText(row.customerName, 128, onInvalid)

  const issuedAt = parseStrictIsoUtc(row.issuedAt, onInvalid)
  const expiresAt = parseStrictIsoUtc(row.expiresAt, onInvalid)
  const notBefore = row.notBefore !== undefined ? parseStrictIsoUtc(row.notBefore, onInvalid) : undefined
  const effectiveNotBeforeMs = notBefore ? notBefore.ms : issuedAt.ms
  if (expiresAt.ms <= effectiveNotBeforeMs || expiresAt.ms <= issuedAt.ms) fail(onInvalid)

  if (
    !Array.isArray(row.editions)
    || types.isProxy(row.editions)
    || Object.getPrototypeOf(row.editions) !== Array.prototype
    || row.editions.length < 1
    || row.editions.length > COMMERCIAL_LICENSE_EDITIONS.length
  ) {
    fail(onInvalid)
  }
  const seenEditions = new Set<CommercialLicenseEdition>()
  for (let i = 0; i < row.editions.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(row.editions, String(i))
    if (!desc || !desc.enumerable || !Object.prototype.hasOwnProperty.call(desc, 'value')) fail(onInvalid)
    const edition = desc.value
    if (typeof edition !== 'string' || !EDITION_SET.has(edition)) fail(onInvalid)
    const typed = edition as CommercialLicenseEdition
    if (seenEditions.has(typed)) fail(onInvalid)
    seenEditions.add(typed)
  }
  // Canonical deterministic edition ordering matching COMMERCIAL_LICENSE_EDITIONS.
  const sortedEditions = COMMERCIAL_LICENSE_EDITIONS.filter((edition) => seenEditions.has(edition))

  const limitsRow = plainObject(row.limits, ['maxTenants', 'maxSeats'], ['maxTenants', 'maxSeats'], onInvalid)
  const limits: CommercialLicenseLimits = Object.freeze({
    maxTenants: positiveLimit(limitsRow.maxTenants, onInvalid),
    maxSeats: positiveLimit(limitsRow.maxSeats, onInvalid),
  })

  let deploymentBinding: CommercialLicenseDeploymentBinding | undefined
  if (row.deploymentBinding !== undefined) {
    const bindingRow = plainObject(
      row.deploymentBinding,
      ['deploymentId', 'hostFingerprintSha256'],
      [],
      onInvalid,
    )
    const deploymentId = bindingRow.deploymentId !== undefined
      ? matchToken(bindingRow.deploymentId, DEPLOYMENT_ID_RE, onInvalid)
      : undefined
    const hostFingerprintSha256 = bindingRow.hostFingerprintSha256 !== undefined
      ? matchToken(bindingRow.hostFingerprintSha256, SHA256_HEX_RE, onInvalid)
      : undefined
    if (deploymentId === undefined && hostFingerprintSha256 === undefined) fail(onInvalid)
    deploymentBinding = Object.freeze({
      ...(deploymentId !== undefined ? { deploymentId } : {}),
      ...(hostFingerprintSha256 !== undefined ? { hostFingerprintSha256 } : {}),
    })
  }

  const claims: CommercialLicenseClaims = Object.freeze({
    schemaVersion: COMMERCIAL_LICENSE_SCHEMA_VERSION,
    keyId,
    licenseId,
    customerId,
    customerName,
    issuedAt: issuedAt.raw,
    ...(notBefore !== undefined ? { notBefore: notBefore.raw } : {}),
    expiresAt: expiresAt.raw,
    editions: Object.freeze(sortedEditions),
    limits,
    ...(deploymentBinding !== undefined ? { deploymentBinding } : {}),
  })

  return {
    claims,
    issuedAtMs: issuedAt.ms,
    notBeforeMs: effectiveNotBeforeMs,
    expiresAtMs: expiresAt.ms,
  }
}

function canonicalJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalJsonValue(item))
  }
  const obj = value as Record<string, unknown>
  const out: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(obj).sort()) {
    out[key] = canonicalJsonValue(obj[key])
  }
  return out
}

export function canonicalizeCommercialLicenseClaims(claims: CommercialLicenseClaims): string {
  const { claims: validated } = validateCommercialLicenseClaims(claims, 'INPUT')
  return JSON.stringify(canonicalJsonValue(validated))
}

function signingMessage(canonicalPayload: string): Buffer {
  return Buffer.from(`${COMMERCIAL_LICENSE_DOMAIN_PREFIX}${canonicalPayload}`, 'utf8')
}

function resolveEd25519PrivateKey(privateKeyPemOrObj: string | KeyObject): KeyObject {
  try {
    const keyObj = typeof privateKeyPemOrObj === 'string'
      ? createPrivateKey({ key: privateKeyPemOrObj, format: 'pem' })
      : privateKeyPemOrObj
    if (!(keyObj instanceof KeyObject) || keyObj.type !== 'private' || keyObj.asymmetricKeyType !== 'ed25519') {
      fail('INPUT')
    }
    return keyObj
  } catch (err) {
    if (ownErrors.has(err as object)) throw err
    fail('INPUT')
  }
}

function resolveEd25519PublicKey(publicKeyPemOrObj: string | KeyObject): KeyObject {
  try {
    const keyObj = typeof publicKeyPemOrObj === 'string'
      ? createPublicKey({ key: publicKeyPemOrObj, format: 'pem' })
      : publicKeyPemOrObj
    if (!(keyObj instanceof KeyObject) || keyObj.type !== 'public' || keyObj.asymmetricKeyType !== 'ed25519') {
      fail('UNTRUSTED_KEY')
    }
    return keyObj
  } catch (err) {
    if (ownErrors.has(err as object)) throw err
    fail('UNTRUSTED_KEY')
  }
}

export function generateCommercialLicenseKeyPair(): Readonly<{ publicKeyPem: string; privateKeyPem: string }> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return Object.freeze({ publicKeyPem: publicKey, privateKeyPem: privateKey })
}

/**
 * Signs validated commercial license claims into a compact offline token:
 *   `mslic_v1.<base64url(canonical-claims-json)>.<base64url(ed25519-signature-64-bytes)>`
 */
export function issueCommercialLicense(
  claimsInput: unknown,
  privateKeyPemOrObj: string | KeyObject,
): string {
  const { claims } = validateCommercialLicenseClaims(claimsInput, 'INPUT')
  const privateKey = resolveEd25519PrivateKey(privateKeyPemOrObj)
  const canonicalPayload = JSON.stringify(canonicalJsonValue(claims))
  const payloadB64 = Buffer.from(canonicalPayload, 'utf8').toString('base64url')
  const signatureBytes = sign(null, signingMessage(canonicalPayload), privateKey)
  if (signatureBytes.length !== 64) fail('INPUT')
  const sigB64 = signatureBytes.toString('base64url')
  return `${COMMERCIAL_LICENSE_TOKEN_PREFIX}.${payloadB64}.${sigB64}`
}

/**
 * Verifies an offline commercial license token against the trusted Ed25519 public key map,
 * validity window, optional host/deployment bindings, and optional required editions.
 */
export function verifyCommercialLicense(
  tokenInput: unknown,
  optionsInput: CommercialLicenseVerifyOptions,
): CommercialLicenseVerified {
  const options = plainObject(
    optionsInput,
    [
      'trustedPublicKeys',
      'nowMs',
      'maxClockSkewMs',
      'expectedDeploymentId',
      'expectedHostFingerprintSha256',
      'requiredEditions',
    ],
    ['trustedPublicKeys'],
    'INPUT',
  )

  if (
    !options.trustedPublicKeys
    || typeof options.trustedPublicKeys !== 'object'
    || types.isProxy(options.trustedPublicKeys)
    || Array.isArray(options.trustedPublicKeys)
  ) {
    fail('INPUT')
  }
  const trustProto = Object.getPrototypeOf(options.trustedPublicKeys)
  if (trustProto !== Object.prototype && trustProto !== null) fail('INPUT')
  const trustDescriptors = Object.getOwnPropertyDescriptors(options.trustedPublicKeys)

  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now()
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0) fail('INPUT')

  const maxClockSkewMs = options.maxClockSkewMs !== undefined
    ? options.maxClockSkewMs
    : COMMERCIAL_LICENSE_DEFAULT_CLOCK_SKEW_MS
  if (
    typeof maxClockSkewMs !== 'number'
    || !Number.isSafeInteger(maxClockSkewMs)
    || maxClockSkewMs < 0
    || maxClockSkewMs > 24 * 60 * 60 * 1000
  ) {
    fail('INPUT')
  }

  const expectedDeploymentId = options.expectedDeploymentId !== undefined
    ? matchToken(options.expectedDeploymentId, DEPLOYMENT_ID_RE, 'INPUT')
    : undefined
  const expectedFingerprint = options.expectedHostFingerprintSha256 !== undefined
    ? matchToken(options.expectedHostFingerprintSha256, SHA256_HEX_RE, 'INPUT')
    : undefined

  let requiredEditions: CommercialLicenseEdition[] = []
  if (options.requiredEditions !== undefined) {
    if (
      !Array.isArray(options.requiredEditions)
      || types.isProxy(options.requiredEditions)
      || Object.getPrototypeOf(options.requiredEditions) !== Array.prototype
    ) {
      fail('INPUT')
    }
    requiredEditions = options.requiredEditions.map((edition) => {
      if (typeof edition !== 'string' || !EDITION_SET.has(edition)) fail('INPUT')
      return edition as CommercialLicenseEdition
    })
  }

  if (typeof tokenInput !== 'string') fail('MALFORMED_TOKEN')
  const trimmed = tokenInput.trim()
  if (!trimmed || trimmed.length > COMMERCIAL_LICENSE_MAX_TOKEN_LENGTH) fail('MALFORMED_TOKEN')
  const parts = trimmed.split('.')
  if (parts.length !== 3 || parts[0] !== COMMERCIAL_LICENSE_TOKEN_PREFIX) fail('MALFORMED_TOKEN')
  const [, payloadB64, sigB64] = parts
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) fail('MALFORMED_TOKEN')

  const payloadBytes = Buffer.from(payloadB64, 'base64url')
  const sigBytes = Buffer.from(sigB64, 'base64url')
  if (
    payloadBytes.toString('base64url') !== payloadB64
    || sigBytes.toString('base64url') !== sigB64
    || sigBytes.length !== 64
  ) {
    fail('MALFORMED_TOKEN')
  }

  let parsedPayload: unknown
  let payloadText: string
  try {
    payloadText = payloadBytes.toString('utf8')
    parsedPayload = JSON.parse(payloadText)
  } catch {
    fail('MALFORMED_TOKEN')
  }

  const { claims, issuedAtMs, notBeforeMs, expiresAtMs } = validateCommercialLicenseClaims(
    parsedPayload,
    'MALFORMED_TOKEN',
  )

  // Refuse non-canonical payload encodings so two distinct byte strings can never represent the same claims.
  const expectedCanonical = JSON.stringify(canonicalJsonValue(claims))
  if (payloadText !== expectedCanonical) fail('MALFORMED_TOKEN')

  const keyDesc = Object.prototype.hasOwnProperty.call(trustDescriptors, claims.keyId)
    ? trustDescriptors[claims.keyId]
    : undefined
  if (!keyDesc || !keyDesc.enumerable || !Object.prototype.hasOwnProperty.call(keyDesc, 'value')) {
    fail('UNTRUSTED_KEY')
  }
  const publicKey = resolveEd25519PublicKey(keyDesc.value as string | KeyObject)

  let sigOk = false
  try {
    sigOk = verify(null, signingMessage(payloadText), publicKey, sigBytes) === true
  } catch {
    sigOk = false
  }
  if (!sigOk) fail('BAD_SIGNATURE')

  if (nowMs + maxClockSkewMs < notBeforeMs) fail('NOT_YET_VALID')
  if (nowMs - maxClockSkewMs >= expiresAtMs) fail('EXPIRED')

  if (claims.deploymentBinding?.deploymentId !== undefined) {
    if (expectedDeploymentId === undefined || claims.deploymentBinding.deploymentId !== expectedDeploymentId) {
      fail('BINDING_MISMATCH')
    }
  }
  if (claims.deploymentBinding?.hostFingerprintSha256 !== undefined) {
    if (expectedFingerprint === undefined || claims.deploymentBinding.hostFingerprintSha256 !== expectedFingerprint) {
      fail('BINDING_MISMATCH')
    }
  }

  const entitled = new Set<CommercialLicenseEdition>(claims.editions)
  for (const required of requiredEditions) {
    if (!entitled.has(required)) fail('EDITION_NOT_ENTITLED')
  }

  return Object.freeze({
    claims,
    issuedAtMs,
    notBeforeMs,
    expiresAtMs,
    remainingMs: Math.max(0, expiresAtMs - nowMs),
  })
}

export function isEditionEntitled(
  verified: CommercialLicenseVerified,
  edition: CommercialLicenseEdition,
): boolean {
  return Array.isArray(verified?.claims?.editions) && verified.claims.editions.includes(edition)
}
