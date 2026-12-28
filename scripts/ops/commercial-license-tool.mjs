#!/usr/bin/env node
/**
 * Phase 1 Offline Commercial License Operator CLI (Ed25519, zero external npm dependencies).
 *
 * Subcommands:
 *   keygen --out-dir <dir> [--key-id <id>]
 *   issue  --private-key <pem-file> --claims <claims.json> [--out <license.txt>]
 *   verify --public-key <pem-file> --key-id <id> --token-file <license.txt>
 *          [--deployment-id <id>] [--host-fingerprint <sha256>] [--require-edition <ed>]
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const COMMERCIAL_LICENSE_SCHEMA_VERSION = 1
export const COMMERCIAL_LICENSE_DOMAIN_PREFIX = 'metasheet-commercial-license-v1\n'
export const COMMERCIAL_LICENSE_TOKEN_PREFIX = 'mslic_v1'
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
])

const EDITION_SET = new Set(COMMERCIAL_LICENSE_EDITIONS)
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/u
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const CUSTOMER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u
const DEPLOYMENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u

function canonicalJsonValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
    return value
  }
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item))
  const out = Object.create(null)
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalJsonValue(value[key])
  }
  return out
}

function parseStrictIso(value, fieldName) {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) {
    throw new Error(`Invalid ISO-8601 UTC timestamp for ${fieldName}`)
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw new Error(`Unparseable timestamp for ${fieldName}`)
  const normalized = value.includes('.') ? new Date(ms).toISOString() : new Date(ms).toISOString().replace('.000Z', 'Z')
  if (normalized !== value) throw new Error(`Non-normalized calendar date for ${fieldName}`)
  return { raw: value, ms }
}

export function normalizeClaimsForCli(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Claims must be a JSON object')
  }
  const allowed = new Set([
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
  ])
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new Error(`Unsupported claim field: ${k}`)
  }

  const schemaVersion = raw.schemaVersion ?? COMMERCIAL_LICENSE_SCHEMA_VERSION
  if (schemaVersion !== COMMERCIAL_LICENSE_SCHEMA_VERSION) {
    throw new Error(`schemaVersion must be ${COMMERCIAL_LICENSE_SCHEMA_VERSION}`)
  }
  if (typeof raw.keyId !== 'string' || !KEY_ID_RE.test(raw.keyId)) {
    throw new Error('keyId must match /^[A-Za-z0-9._-]{1,64}$/')
  }
  const licenseId = raw.licenseId ?? randomUUID()
  if (typeof licenseId !== 'string' || !UUID_V4_RE.test(licenseId)) {
    throw new Error('licenseId must be a lowercase UUIDv4')
  }
  if (typeof raw.customerId !== 'string' || !CUSTOMER_ID_RE.test(raw.customerId)) {
    throw new Error('customerId must match /^[A-Za-z0-9._:-]{1,128}$/')
  }
  if (
    typeof raw.customerName !== 'string'
    || !raw.customerName
    || raw.customerName.trim() !== raw.customerName
    || Array.from(raw.customerName).length > 128
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(raw.customerName)
  ) {
    throw new Error('customerName must be a non-empty, trimmed, control-free string (<= 128 chars)')
  }

  const issuedAt = parseStrictIso(raw.issuedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), 'issuedAt')
  const expiresAt = parseStrictIso(raw.expiresAt, 'expiresAt')
  const notBefore = raw.notBefore !== undefined ? parseStrictIso(raw.notBefore, 'notBefore') : undefined
  const effectiveNotBefore = notBefore ? notBefore.ms : issuedAt.ms
  if (expiresAt.ms <= effectiveNotBefore || expiresAt.ms <= issuedAt.ms) {
    throw new Error('expiresAt must be strictly after issuedAt and notBefore')
  }

  if (!Array.isArray(raw.editions) || raw.editions.length < 1) {
    throw new Error('editions must be a non-empty array')
  }
  const seen = new Set()
  for (const ed of raw.editions) {
    if (typeof ed !== 'string' || !EDITION_SET.has(ed)) {
      throw new Error(`Unknown edition: ${String(ed)}`)
    }
    if (seen.has(ed)) throw new Error(`Duplicate edition: ${ed}`)
    seen.add(ed)
  }
  const sortedEditions = COMMERCIAL_LICENSE_EDITIONS.filter((ed) => seen.has(ed))

  if (!raw.limits || typeof raw.limits !== 'object' || Array.isArray(raw.limits)) {
    throw new Error('limits must be an object with maxTenants and maxSeats')
  }
  for (const k of Object.keys(raw.limits)) {
    if (k !== 'maxTenants' && k !== 'maxSeats') throw new Error(`Unsupported limits field: ${k}`)
  }
  const { maxTenants, maxSeats } = raw.limits
  if (!Number.isSafeInteger(maxTenants) || maxTenants < 1 || maxTenants > 1_000_000_000) {
    throw new Error('limits.maxTenants must be a positive safe integer')
  }
  if (!Number.isSafeInteger(maxSeats) || maxSeats < 1 || maxSeats > 1_000_000_000) {
    throw new Error('limits.maxSeats must be a positive safe integer')
  }

  let deploymentBinding
  if (raw.deploymentBinding !== undefined) {
    if (!raw.deploymentBinding || typeof raw.deploymentBinding !== 'object' || Array.isArray(raw.deploymentBinding)) {
      throw new Error('deploymentBinding must be an object')
    }
    for (const k of Object.keys(raw.deploymentBinding)) {
      if (k !== 'deploymentId' && k !== 'hostFingerprintSha256') {
        throw new Error(`Unsupported deploymentBinding field: ${k}`)
      }
    }
    const { deploymentId, hostFingerprintSha256 } = raw.deploymentBinding
    if (deploymentId === undefined && hostFingerprintSha256 === undefined) {
      throw new Error('deploymentBinding must specify deploymentId and/or hostFingerprintSha256')
    }
    if (deploymentId !== undefined && (typeof deploymentId !== 'string' || !DEPLOYMENT_ID_RE.test(deploymentId))) {
      throw new Error('deploymentBinding.deploymentId is invalid')
    }
    if (
      hostFingerprintSha256 !== undefined
      && (typeof hostFingerprintSha256 !== 'string' || !SHA256_HEX_RE.test(hostFingerprintSha256))
    ) {
      throw new Error('deploymentBinding.hostFingerprintSha256 must be 64 lower-case hex characters')
    }
    deploymentBinding = {
      ...(deploymentId !== undefined ? { deploymentId } : {}),
      ...(hostFingerprintSha256 !== undefined ? { hostFingerprintSha256 } : {}),
    }
  }

  return {
    schemaVersion: COMMERCIAL_LICENSE_SCHEMA_VERSION,
    keyId: raw.keyId,
    licenseId,
    customerId: raw.customerId,
    customerName: raw.customerName,
    issuedAt: issuedAt.raw,
    ...(notBefore ? { notBefore: notBefore.raw } : {}),
    expiresAt: expiresAt.raw,
    editions: sortedEditions,
    limits: { maxTenants, maxSeats },
    ...(deploymentBinding ? { deploymentBinding } : {}),
  }
}

export function issueTokenWithPem(claimsInput, privateKeyPem) {
  const claims = normalizeClaimsForCli(claimsInput)
  const key = createPrivateKey({ key: privateKeyPem, format: 'pem' })
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Private key must be an Ed25519 PKCS#8 PEM key')
  }
  const canonicalPayload = JSON.stringify(canonicalJsonValue(claims))
  const payloadB64 = Buffer.from(canonicalPayload, 'utf8').toString('base64url')
  const sigBytes = sign(null, Buffer.from(`${COMMERCIAL_LICENSE_DOMAIN_PREFIX}${canonicalPayload}`, 'utf8'), key)
  return { token: `${COMMERCIAL_LICENSE_TOKEN_PREFIX}.${payloadB64}.${sigBytes.toString('base64url')}`, claims }
}

export function verifyTokenWithPem(tokenString, { keyId, publicKeyPem, nowMs = Date.now(), maxClockSkewMs = 300_000, expectedDeploymentId, expectedHostFingerprintSha256, requiredEditions = [] }) {
  const trimmed = String(tokenString ?? '').trim()
  const parts = trimmed.split('.')
  if (parts.length !== 3 || parts[0] !== COMMERCIAL_LICENSE_TOKEN_PREFIX) {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  const [, payloadB64, sigB64] = parts
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  const payloadBytes = Buffer.from(payloadB64, 'base64url')
  const sigBytes = Buffer.from(sigB64, 'base64url')
  if (
    payloadBytes.toString('base64url') !== payloadB64
    || sigBytes.toString('base64url') !== sigB64
    || sigBytes.length !== 64
  ) {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  const payloadText = payloadBytes.toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(payloadText)
  } catch {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  if (!parsed || parsed.licenseId === undefined) {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  const claims = normalizeClaimsForCli(parsed)
  if (JSON.stringify(canonicalJsonValue(claims)) !== payloadText) {
    throw new Error('COMMERCIAL_LICENSE_MALFORMED_TOKEN')
  }
  if (claims.keyId !== keyId) {
    throw new Error('COMMERCIAL_LICENSE_UNTRUSTED_KEY')
  }
  const pubKey = createPublicKey({ key: publicKeyPem, format: 'pem' })
  if (pubKey.type !== 'public' || pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('COMMERCIAL_LICENSE_UNTRUSTED_KEY')
  }
  const ok = verify(null, Buffer.from(`${COMMERCIAL_LICENSE_DOMAIN_PREFIX}${payloadText}`, 'utf8'), pubKey, sigBytes)
  if (!ok) throw new Error('COMMERCIAL_LICENSE_BAD_SIGNATURE')

  const notBeforeMs = Date.parse(claims.notBefore ?? claims.issuedAt)
  const expiresAtMs = Date.parse(claims.expiresAt)
  if (nowMs + maxClockSkewMs < notBeforeMs) throw new Error('COMMERCIAL_LICENSE_NOT_YET_VALID')
  if (nowMs - maxClockSkewMs >= expiresAtMs) throw new Error('COMMERCIAL_LICENSE_EXPIRED')

  if (claims.deploymentBinding?.deploymentId !== undefined && claims.deploymentBinding.deploymentId !== expectedDeploymentId) {
    throw new Error('COMMERCIAL_LICENSE_BINDING_MISMATCH')
  }
  if (
    claims.deploymentBinding?.hostFingerprintSha256 !== undefined
    && claims.deploymentBinding.hostFingerprintSha256 !== expectedHostFingerprintSha256
  ) {
    throw new Error('COMMERCIAL_LICENSE_BINDING_MISMATCH')
  }
  for (const reqEd of requiredEditions) {
    if (!claims.editions.includes(reqEd)) {
      throw new Error('COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED')
    }
  }
  return {
    valid: true,
    keyId: claims.keyId,
    licenseId: claims.licenseId,
    editions: claims.editions,
    limits: claims.limits,
    expiresAt: claims.expiresAt,
  }
}

function parseArgs(argv) {
  const [subcommand, ...rest] = argv
  const flags = Object.create(null)
  const multiFlags = { 'require-edition': [] }
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === '--help' || token === '-h') {
      flags.help = true
      continue
    }
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`)
    const key = token.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for --${key}`)
    i += 1
    if (Object.prototype.hasOwnProperty.call(multiFlags, key)) {
      multiFlags[key].push(next)
    } else {
      flags[key] = next
    }
  }
  return { subcommand, flags, multiFlags }
}

function printHelp() {
  console.log(`Usage: node scripts/ops/commercial-license-tool.mjs <command> [options]

Commands:
  keygen  --out-dir <dir> [--key-id <id>]
          Generates an Ed25519 signing keypair (<keyId>.private.pem at 0600, <keyId>.public.pem at 0644).
          Both files must be new. For rotation choose a new key ID.

  issue   --private-key <pem-file> --claims <claims.json> [--out <license.txt>]
          Signs canonical commercial license claims into an offline mslic_v1 token.

  verify  --public-key <pem-file> --key-id <id> --token-file <license.txt>
          [--deployment-id <id>] [--host-fingerprint <sha256>] [--require-edition <edition>]
          Verifies an offline mslic_v1 token and prints values-safe entitlement metadata.

Supported editions:
  ${COMMERCIAL_LICENSE_EDITIONS.join(', ')}
`)
}

function runCli(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp()
    return 0
  }
  const { subcommand, flags, multiFlags } = parseArgs(argv)
  if (subcommand === 'keygen') {
    const outDir = flags['out-dir']
    const keyId = flags['key-id'] ?? 'prod-2026-v1'
    if (!outDir) throw new Error('keygen requires --out-dir <dir>')
    if (!KEY_ID_RE.test(keyId)) throw new Error('Invalid --key-id')
    mkdirSync(outDir, { recursive: true })
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const privPath = path.join(outDir, `${keyId}.private.pem`)
    const pubPath = path.join(outDir, `${keyId}.public.pem`)
    // Re-running keygen for an active issuer must never replace either half of
    // its key pair. Only roll back the private file created by this invocation.
    let createdPrivate = false
    try {
      writeFileSync(privPath, privateKey, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      createdPrivate = true
      chmodSync(privPath, 0o600)
      writeFileSync(pubPath, publicKey, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
    } catch (error) {
      if (createdPrivate) unlinkSync(privPath)
      if (error?.code === 'EEXIST') throw new Error('COMMERCIAL_LICENSE_KEY_ALREADY_EXISTS')
      throw error
    }
    console.log(JSON.stringify({ generated: true, keyId, publicKeyPath: pubPath, privateKeyPath: privPath }))
    return 0
  }

  if (subcommand === 'issue') {
    if (!flags['private-key'] || !flags.claims) {
      throw new Error('issue requires --private-key <pem-file> and --claims <claims.json>')
    }
    const privateKeyPem = readFileSync(flags['private-key'], 'utf8')
    const rawClaims = JSON.parse(readFileSync(flags.claims, 'utf8'))
    const { token, claims } = issueTokenWithPem(rawClaims, privateKeyPem)
    if (flags.out) {
      mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true })
      writeFileSync(flags.out, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
      console.log(JSON.stringify({ issued: true, licenseId: claims.licenseId, keyId: claims.keyId, expiresAt: claims.expiresAt, out: flags.out }))
    } else {
      process.stdout.write(`${token}\n`)
    }
    return 0
  }

  if (subcommand === 'verify') {
    if (!flags['public-key'] || !flags['key-id'] || !flags['token-file']) {
      throw new Error('verify requires --public-key <pem-file>, --key-id <id>, and --token-file <license.txt>')
    }
    const publicKeyPem = readFileSync(flags['public-key'], 'utf8')
    const tokenString = readFileSync(flags['token-file'], 'utf8')
    const nowMs = flags['now-iso'] ? parseStrictIso(flags['now-iso'], '--now-iso').ms : Date.now()
    const summary = verifyTokenWithPem(tokenString, {
      keyId: flags['key-id'],
      publicKeyPem,
      nowMs,
      expectedDeploymentId: flags['deployment-id'],
      expectedHostFingerprintSha256: flags['host-fingerprint'],
      requiredEditions: multiFlags['require-edition'],
    })
    console.log(JSON.stringify(summary))
    return 0
  }

  throw new Error(`Unknown command: ${subcommand}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runCli(process.argv.slice(2))
  } catch (error) {
    console.error(`[commercial-license-tool] ERROR: ${error instanceof Error ? error.message : 'FAILED'}`)
    process.exitCode = 1
  }
}
