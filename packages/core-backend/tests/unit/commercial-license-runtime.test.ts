import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/routes/admin-directory', () => ({
  ensurePlatformAdmin: vi.fn(async () => null),
}))

import {
  COMMERCIAL_LICENSE_EDITIONS,
  COMMERCIAL_LICENSE_SCHEMA_VERSION,
  generateCommercialLicenseKeyPair,
  issueCommercialLicense,
} from '../../src/security/commercial-license'
import {
  evaluateCommercialLicenseRuntime,
  isCommercialEditionEntitledInRuntime,
  isCommercialLicenseEnforcementEnabled,
  summarizeCommercialLicenseForAdmin,
} from '../../src/security/commercial-license-runtime'
import { adminCommercialLicenseRouter } from '../../src/routes/admin-commercial-license'

const NOW_MS = Date.parse('2026-12-25T12:00:00Z')

function makeClaims(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: COMMERCIAL_LICENSE_SCHEMA_VERSION,
    keyId: 'prod-2026-v1',
    licenseId: '550e8400-e29b-41d4-a716-446655440000',
    customerId: 'cust_demo_001',
    customerName: '示范制造有限公司',
    issuedAt: '2026-12-01T00:00:00Z',
    expiresAt: '2027-12-01T00:00:00Z',
    editions: ['multitable', 'attendance'] as const,
    limits: { maxTenants: 2, maxSeats: 100 },
    ...overrides,
  }
}

function invokeRouteHandler(
  router: ReturnType<typeof adminCommercialLicenseRouter>,
  routePath: '/' | '/status',
  req: Partial<Request> = {},
) {
  const layer = (router as unknown as {
    stack: Array<{ route?: { path: string; stack: Array<{ handle: (req: Request, res: Response) => Promise<void> }> } }>
  }).stack.find((entry) => entry.route?.path === routePath)
  if (!layer?.route?.stack[0]) throw new Error(`Missing route handler for ${routePath}`)

  let statusCode = 200
  let body: unknown
  const res = {
    status(code: number) {
      statusCode = code
      return this
    },
    json(payload: unknown) {
      body = payload
      return this
    },
  } as unknown as Response

  return layer.route.stack[0].handle(req as Request, res).then(() => ({ statusCode, body }))
}

describe('commercial license runtime evaluation & admin diagnostics (Phase 1C)', () => {
  const { publicKeyPem, privateKeyPem } = generateCommercialLicenseKeyPair()

  it('stays strictly OFF unless COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED is exact literal true', () => {
    for (const raw of [undefined, '', 'false', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
      expect(isCommercialLicenseEnforcementEnabled({ COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: raw })).toBe(false)
      const snapshot = evaluateCommercialLicenseRuntime({
        env: { COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: raw },
        nowMs: NOW_MS,
      })
      expect(snapshot.enforcementEnabled).toBe(false)
      expect(snapshot.status).toBe('disabled')
      expect(snapshot.errorCode).toBeNull()
      expect(snapshot.entitledEditions).toEqual([...COMMERCIAL_LICENSE_EDITIONS])
      expect(isCommercialEditionEntitledInRuntime('attendance', snapshot)).toBe(true)
      expect(isCommercialEditionEntitledInRuntime('k3_plm', snapshot)).toBe(true)
    }
    expect(isCommercialLicenseEnforcementEnabled({ COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true' })).toBe(true)
  })

  it('evaluates a valid Ed25519 offline license from file paths or JSON trust store and gates unentitled editions', () => {
    const token = issueCommercialLicense(
      makeClaims({
        editions: ['multitable', 'attendance'],
        deploymentBinding: { deploymentId: 'site-east-1' },
      }),
      privateKeyPem,
    )

    const fakeFiles: Record<string, string> = {
      '/opt/metasheet/license/prod-2026-v1.public.pem': publicKeyPem,
      '/opt/metasheet/license/customer.lic': `${token}\n`,
    }

    const fromFiles = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEY_ID: 'prod-2026-v1',
        COMMERCIAL_LICENSE_PUBLIC_KEY_FILE: '/opt/metasheet/license/prod-2026-v1.public.pem',
        COMMERCIAL_LICENSE_FILE: '/opt/metasheet/license/customer.lic',
        COMMERCIAL_LICENSE_DEPLOYMENT_ID: 'site-east-1',
      },
      readFile: (p) => {
        if (!(p in fakeFiles)) throw new Error(`ENOENT: ${p}`)
        return fakeFiles[p]
      },
      nowMs: NOW_MS,
    })

    expect(fromFiles.enforcementEnabled).toBe(true)
    expect(fromFiles.status).toBe('valid')
    expect(fromFiles.errorCode).toBeNull()
    expect(fromFiles.entitledEditions).toEqual(['multitable', 'attendance'])
    expect(fromFiles.deploymentBound).toBe(true)
    expect(fromFiles.limits).toEqual({ maxTenants: 2, maxSeats: 100 })
    expect(isCommercialEditionEntitledInRuntime('attendance', fromFiles)).toBe(true)
    expect(isCommercialEditionEntitledInRuntime('k3_plm', fromFiles)).toBe(false)
    expect(isCommercialEditionEntitledInRuntime('elearning', fromFiles)).toBe(false)

    // Verify admin summary never leaks token, PEM, or file path
    const summaryJson = JSON.stringify(summarizeCommercialLicenseForAdmin(fromFiles))
    expect(summaryJson).not.toContain('mslic_v1')
    expect(summaryJson).not.toContain('BEGIN PUBLIC KEY')
    expect(summaryJson).not.toContain('/opt/metasheet')

    // Also verify JSON key map + inline token
    const fromJson = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'prod-2026-v1': publicKeyPem }),
        COMMERCIAL_LICENSE_TOKEN: token,
        COMMERCIAL_LICENSE_DEPLOYMENT_ID: 'site-east-1',
      },
      nowMs: NOW_MS,
    })
    expect(fromJson.status).toBe('valid')
    expect(fromJson.entitledEditions).toEqual(['multitable', 'attendance'])
  })

  it('fails closed (zero entitled editions) on missing key, missing/unreadable token, expired license, or binding mismatch', () => {
    const token = issueCommercialLicense(
      makeClaims({
        deploymentBinding: { deploymentId: 'site-east-1' },
      }),
      privateKeyPem,
    )

    const noKey = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_TOKEN: token,
      },
      nowMs: NOW_MS,
    })
    expect(noKey.status).toBe('invalid')
    expect(noKey.errorCode).toBe('COMMERCIAL_LICENSE_UNTRUSTED_KEY')
    expect(noKey.entitledEditions).toEqual([])

    const noToken = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'prod-2026-v1': publicKeyPem }),
      },
      nowMs: NOW_MS,
    })
    expect(noToken.status).toBe('missing')
    expect(noToken.errorCode).toBe('COMMERCIAL_LICENSE_MISSING')
    expect(noToken.entitledEditions).toEqual([])

    const unreadable = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'prod-2026-v1': publicKeyPem }),
        COMMERCIAL_LICENSE_FILE: '/missing/customer.lic',
      },
      readFile: () => {
        throw new Error('EACCES: secret filesystem path')
      },
      nowMs: NOW_MS,
    })
    expect(unreadable.status).toBe('invalid')
    expect(unreadable.errorCode).toBe('COMMERCIAL_LICENSE_UNREADABLE')
    expect(unreadable.entitledEditions).toEqual([])

    const expired = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'prod-2026-v1': publicKeyPem }),
        COMMERCIAL_LICENSE_TOKEN: token,
        COMMERCIAL_LICENSE_DEPLOYMENT_ID: 'site-east-1',
      },
      nowMs: Date.parse('2028-01-01T00:00:00Z'),
    })
    expect(expired.status).toBe('invalid')
    expect(expired.errorCode).toBe('COMMERCIAL_LICENSE_EXPIRED')
    expect(expired.entitledEditions).toEqual([])

    const wrongCluster = evaluateCommercialLicenseRuntime({
      env: {
        COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'true',
        COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON: JSON.stringify({ 'prod-2026-v1': publicKeyPem }),
        COMMERCIAL_LICENSE_TOKEN: token,
        COMMERCIAL_LICENSE_DEPLOYMENT_ID: 'site-west-9',
      },
      nowMs: NOW_MS,
    })
    expect(wrongCluster.status).toBe('invalid')
    expect(wrongCluster.errorCode).toBe('COMMERCIAL_LICENSE_BINDING_MISMATCH')
    expect(wrongCluster.entitledEditions).toEqual([])
  })

  it('adminCommercialLicenseRouter enforces admin gate before evaluating and returns values-free 200 / 500 responses', async () => {
    const evaluateSpy = vi.fn(() =>
      evaluateCommercialLicenseRuntime({
        env: { COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED: 'false' },
        nowMs: NOW_MS,
      }),
    )

    // 1. Non-admin denied before evaluate() is invoked
    const deniedRouter = adminCommercialLicenseRouter({
      evaluate: evaluateSpy,
      ensureAdmin: async (_req, res) => {
        res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin access required' } })
        return null
      },
    })
    const denied = await invokeRouteHandler(deniedRouter, '/status')
    expect(denied.statusCode).toBe(403)
    expect(evaluateSpy).not.toHaveBeenCalled()

    // 2. Admin receives values-safe summary
    const okRouter = adminCommercialLicenseRouter({
      evaluate: evaluateSpy,
      ensureAdmin: async () => 'admin-1',
    })
    const ok = await invokeRouteHandler(okRouter, '/status')
    expect(ok.statusCode).toBe(200)
    expect(evaluateSpy).toHaveBeenCalledTimes(1)
    expect((ok.body as { ok: boolean; data: { status: string } }).ok).toBe(true)
    expect((ok.body as { data: { status: string } }).data.status).toBe('disabled')

    // 3. Unexpected exception returns fixed values-free 500 without leaking caught text
    const failingRouter = adminCommercialLicenseRouter({
      evaluate: () => {
        throw new Error('SECRET_INTERNAL_PATH_/etc/metasheet/private.pem')
      },
      ensureAdmin: async () => 'admin-1',
    })
    const failed = await invokeRouteHandler(failingRouter, '/')
    expect(failed.statusCode).toBe(500)
    const serialized = JSON.stringify(failed.body)
    expect(serialized).toContain('COMMERCIAL_LICENSE_DIAGNOSTIC_UNAVAILABLE')
    expect(serialized).not.toContain('SECRET_INTERNAL_PATH')
  })
})
