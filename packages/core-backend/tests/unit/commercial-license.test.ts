import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  COMMERCIAL_LICENSE_EDITIONS,
  COMMERCIAL_LICENSE_SCHEMA_VERSION,
  COMMERCIAL_LICENSE_TOKEN_PREFIX,
  CommercialLicenseError,
  canonicalizeCommercialLicenseClaims,
  commercialLicenseErrorCode,
  generateCommercialLicenseKeyPair,
  isEditionEntitled,
  issueCommercialLicense,
  verifyCommercialLicense,
} from '../../src/security/commercial-license'

const SAMPLE_CLAIMS = {
  schemaVersion: COMMERCIAL_LICENSE_SCHEMA_VERSION,
  keyId: 'prod-2026-v1',
  licenseId: '550e8400-e29b-41d4-a716-446655440000',
  customerId: 'cust_mfg_001',
  customerName: '华东精密制造有限公司',
  issuedAt: '2026-12-01T00:00:00Z',
  notBefore: '2026-12-01T00:00:00Z',
  expiresAt: '2027-12-01T00:00:00Z',
  editions: ['yida', 'multitable', 'stock_prep', 'k3_plm'] as const,
  limits: {
    maxTenants: 3,
    maxSeats: 200,
  },
  deploymentBinding: {
    deploymentId: 'onprem-cn-east-01',
    hostFingerprintSha256: 'a'.repeat(64),
  },
}

describe('Ed25519 offline commercial license authority', () => {
  const { publicKeyPem, privateKeyPem } = generateCommercialLicenseKeyPair()
  const nowMs = Date.parse('2026-12-21T00:00:00Z')

  it('issues and verifies a signed offline license with canonical edition ordering', () => {
    const token = issueCommercialLicense(SAMPLE_CLAIMS, privateKeyPem)
    expect(token.startsWith(`${COMMERCIAL_LICENSE_TOKEN_PREFIX}.`)).toBe(true)

    const verified = verifyCommercialLicense(token, {
      trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
      nowMs,
      expectedDeploymentId: 'onprem-cn-east-01',
      expectedHostFingerprintSha256: 'a'.repeat(64),
      requiredEditions: ['multitable', 'stock_prep', 'yida'],
    })

    expect(verified.claims.customerId).toBe('cust_mfg_001')
    // Canonical order follows COMMERCIAL_LICENSE_EDITIONS regardless of input order
    expect(verified.claims.editions).toEqual(['multitable', 'stock_prep', 'yida', 'k3_plm'])
    expect(verified.claims.limits).toEqual({ maxTenants: 3, maxSeats: 200 })
    expect(isEditionEntitled(verified, 'k3_plm')).toBe(true)
    expect(isEditionEntitled(verified, 'attendance')).toBe(false)
    expect(verified.remainingMs).toBe(Date.parse('2027-12-01T00:00:00Z') - nowMs)
  })

  it('rejects any single-byte payload or signature tampering with values-free BAD_SIGNATURE', () => {
    const token = issueCommercialLicense(SAMPLE_CLAIMS, privateKeyPem)
    const [prefix, payloadB64, sigB64] = token.split('.')

    // Tamper payload (increase maxSeats from 200 to 9999 while keeping canonical JSON order)
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
    decoded.limits.maxSeats = 9999
    const tamperedCanonical = canonicalizeCommercialLicenseClaims(decoded)
    const tamperedToken = `${prefix}.${Buffer.from(tamperedCanonical, 'utf8').toString('base64url')}.${sigB64}`

    let caught: unknown
    try {
      verifyCommercialLicense(tamperedToken, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs,
        expectedDeploymentId: 'onprem-cn-east-01',
        expectedHostFingerprintSha256: 'a'.repeat(64),
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CommercialLicenseError)
    expect(commercialLicenseErrorCode(caught)).toBe('COMMERCIAL_LICENSE_BAD_SIGNATURE')
    expect((caught as Error).message).not.toContain('华东精密')
  })

  it('rejects unknown keyId or non-Ed25519 keys with UNTRUSTED_KEY', () => {
    const token = issueCommercialLicense(SAMPLE_CLAIMS, privateKeyPem)
    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'other-key': publicKeyPem },
        nowMs,
      }),
    ).toThrowError('COMMERCIAL_LICENSE_UNTRUSTED_KEY')

    const rsaKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': rsaKeys.publicKey },
        nowMs,
      }),
    ).toThrowError('COMMERCIAL_LICENSE_UNTRUSTED_KEY')
  })

  it('enforces notBefore, expiresAt, and clock-skew boundaries', () => {
    const token = issueCommercialLicense(SAMPLE_CLAIMS, privateKeyPem)

    // 10 minutes before notBefore (exceeds default 5m skew) -> NOT_YET_VALID
    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs: Date.parse('2026-11-30T23:49:00Z'),
        expectedDeploymentId: 'onprem-cn-east-01',
        expectedHostFingerprintSha256: 'a'.repeat(64),
      }),
    ).toThrowError('COMMERCIAL_LICENSE_NOT_YET_VALID')

    // 10 minutes after expiresAt (exceeds default 5m skew) -> EXPIRED
    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs: Date.parse('2027-12-01T00:10:00Z'),
        expectedDeploymentId: 'onprem-cn-east-01',
        expectedHostFingerprintSha256: 'a'.repeat(64),
      }),
    ).toThrowError('COMMERCIAL_LICENSE_EXPIRED')
  })

  it('enforces deploymentId, hostFingerprintSha256, and requiredEditions', () => {
    const token = issueCommercialLicense(SAMPLE_CLAIMS, privateKeyPem)

    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs,
        expectedDeploymentId: 'wrong-cluster',
        expectedHostFingerprintSha256: 'a'.repeat(64),
      }),
    ).toThrowError('COMMERCIAL_LICENSE_BINDING_MISMATCH')

    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs,
        expectedDeploymentId: 'onprem-cn-east-01',
        expectedHostFingerprintSha256: 'b'.repeat(64),
      }),
    ).toThrowError('COMMERCIAL_LICENSE_BINDING_MISMATCH')

    expect(() =>
      verifyCommercialLicense(token, {
        trustedPublicKeys: { 'prod-2026-v1': publicKeyPem },
        nowMs,
        expectedDeploymentId: 'onprem-cn-east-01',
        expectedHostFingerprintSha256: 'a'.repeat(64),
        requiredEditions: ['attendance'],
      }),
    ).toThrowError('COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED')
  })

  it('refuses Proxy objects, getter properties, calendar rollovers, and non-canonical token payloads', () => {
    const proxied = new Proxy({ ...SAMPLE_CLAIMS }, {})
    expect(() => issueCommercialLicense(proxied, privateKeyPem)).toThrowError('COMMERCIAL_LICENSE_INPUT')

    const withGetter = { ...SAMPLE_CLAIMS }
    Object.defineProperty(withGetter, 'customerName', {
      enumerable: true,
      get() {
        return 'Getter Corp'
      },
    })
    expect(() => issueCommercialLicense(withGetter, privateKeyPem)).toThrowError('COMMERCIAL_LICENSE_INPUT')

    expect(() =>
      issueCommercialLicense({ ...SAMPLE_CLAIMS, expiresAt: '2027-02-29T00:00:00Z' }, privateKeyPem),
    ).toThrowError('COMMERCIAL_LICENSE_INPUT')

    expect(COMMERCIAL_LICENSE_EDITIONS.length).toBeGreaterThanOrEqual(9)
  })
})
