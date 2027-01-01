import { execFileSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { commercialLicenseRouter } from '../../src/middleware/commercial-license'
import { adminCommercialLicenseRouter } from '../../src/routes/admin-commercial-license'
import { createElearningMediaPlaybackRouter } from '../../src/routes/elearning-media-playback'
import {
  COMMERCIAL_LICENSE_SCHEMA_VERSION,
  generateCommercialLicenseKeyPair,
  issueCommercialLicense,
  type CommercialLicenseEdition,
} from '../../src/security/commercial-license'
import { parseElearningMediaHttpByteRange } from '../../src/services/elearning-media-playback'
import { usePinnedServer } from '../utils/pinned-server'

const auth = vi.hoisted(() => ({ verifyToken: vi.fn() }))
vi.mock('../../src/auth/AuthService', () => ({ authService: auth }))

const pinned = usePinnedServer()
const keys = generateCommercialLicenseKeyPair()
const denied = {
  ok: false,
  error: { code: 'COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED', message: 'Module not licensed' },
}
const admin = {
  id: 'admin-1', email: 'admin@example.test', name: 'Admin', role: 'admin',
  permissions: ['*:*'], tenantId: 'org-a', created_at: new Date(), updated_at: new Date(),
}

function issue(editions: CommercialLicenseEdition[], expired = false) {
  const now = Date.now()
  return issueCommercialLicense({
    schemaVersion: COMMERCIAL_LICENSE_SCHEMA_VERSION,
    keyId: 'http-test',
    licenseId: '550e8400-e29b-41d4-a716-446655440000',
    customerId: 'test-org',
    customerName: 'Test',
    issuedAt: new Date(now - 86_400_000).toISOString(),
    expiresAt: new Date(now + (expired ? -3_600_000 : 3_600_000)).toISOString(),
    editions,
    limits: { maxTenants: 1, maxSeats: 5 },
  }, keys.privateKeyPem)
}

beforeEach(() => {
  vi.stubEnv('COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED', 'true')
  vi.stubEnv('COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON', JSON.stringify({ 'http-test': keys.publicKeyPem }))
  for (const name of ['PUBLIC_KEY_ID', 'PUBLIC_KEY_PEM', 'PUBLIC_KEY_FILE', 'TOKEN', 'FILE', 'DEPLOYMENT_ID', 'HOST_FINGERPRINT_SHA256']) {
    vi.stubEnv('COMMERCIAL_LICENSE_' + name, '')
  }
  auth.verifyToken.mockResolvedValue(admin)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('commercial editions on HTTP routes', () => {
  it('uses whole Express path segments for every alias and leaves unrelated traffic alone', async () => {
    const app = express()
    app.use(commercialLicenseRouter())
    app.use((_req, res) => { res.sendStatus(204) })
    pinned.setApp(app)
    const paths = {
      k3_plm: ['/api/plm', '/api/plm-embed', '/api/plm-workbench', '/api/federation/plm', '/api/federation/import/plm'],
      workflow: ['/api/workflow', '/api/workflow-designer', '/api/workflow-mock'],
      attendance: ['/api/attendance', '/api/attendance-admin'],
    } as const
    for (const edition of Object.keys(paths) as Array<keyof typeof paths>) {
      vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', issue([edition]))
      for (const [other, prefixes] of Object.entries(paths)) {
        for (const prefix of prefixes) {
          const expected = other === edition ? 204 : 403
          const response = await request(pinned.url()).get(prefix)
          expect(response.status, prefix).toBe(expected)
          if (expected === 403) {
            expect(response.body).toEqual(denied)
            expect(response.headers['cache-control']).toBe('no-store')
          }
          const write = await request(pinned.url()).post(prefix.toUpperCase() + '/child?key=value')
          expect(write.status, prefix).toBe(expected)
        }
      }
    }
    for (const path of ['/api/health', '/api/admin/license', '/api/auth/session', '/api/workflow-other', '/api/federation/systems']) {
      expect((await request(pinned.url()).get(path)).status, path).toBe(204)
    }
  })

  it('re-evaluates each request and never substitutes a license for the module permission guard', async () => {
    const app = express()
    app.use(commercialLicenseRouter())
    const permissionCheck = vi.fn()
    app.use('/api/plm-workbench', (_req, res) => {
      permissionCheck()
      res.status(403).json({ error: 'permission_required' })
    })
    pinned.setApp(app)
    const call = () => request(pinned.url()).get('/api/plm-workbench/items')
    for (const token of ['', 'unreadable', issue(['k3_plm'], true), issue(['attendance'])]) {
      vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', token)
      expect((await call()).body).toEqual(denied)
    }
    expect(permissionCheck).not.toHaveBeenCalled()
    vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', issue(['k3_plm']))
    expect((await call()).body).toEqual({ error: 'permission_required' })
    vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', '')
    expect((await call()).body).toEqual(denied)
    vi.stubEnv('COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED', 'false')
    expect((await call()).body).toEqual({ error: 'permission_required' })
    expect(permissionCheck).toHaveBeenCalledTimes(2)
  })

  it('uses files from the operator CLI and picks up a replacement without restarting HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'license-http-'))
    const cli = fileURLToPath(new URL('../../../../scripts/ops/commercial-license-tool.mjs', import.meta.url))
    const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { stdio: 'pipe' })
    const claims = join(dir, 'claims.json')
    const token = join(dir, 'demo.lic')
    const publicKey = join(dir, 'demo.public.pem')
    try {
      run('keygen', '--out-dir', dir, '--key-id', 'demo')
      vi.stubEnv('COMMERCIAL_LICENSE_PUBLIC_KEYS_JSON', '')
      vi.stubEnv('COMMERCIAL_LICENSE_PUBLIC_KEY_ID', 'demo')
      vi.stubEnv('COMMERCIAL_LICENSE_PUBLIC_KEY_FILE', publicKey)
      vi.stubEnv('COMMERCIAL_LICENSE_FILE', token)
      vi.stubEnv('COMMERCIAL_LICENSE_DEPLOYMENT_ID', 'demo-site')
      const app = express()
      app.use(commercialLicenseRouter())
      app.use('/api/admin/license', adminCommercialLicenseRouter({ ensureAdmin: async () => 'admin-1' }))
      app.use((_req, res) => { res.sendStatus(204) })
      pinned.setApp(app)
      const get = (path: string) => request(pinned.url()).get(path)
      expect((await get('/api/attendance/groups')).status).toBe(403)
      for (const edition of ['attendance', 'workflow']) {
        writeFileSync(claims, JSON.stringify({
          keyId: 'demo', customerId: 'demo', customerName: '示例单位',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          editions: [edition], limits: { maxTenants: 1, maxSeats: 5 },
          deploymentBinding: { deploymentId: 'demo-site' },
        }))
        run('issue', '--private-key', join(dir, 'demo.private.pem'), '--claims', claims, '--out', token + '.next')
        run('verify', '--public-key', publicKey, '--key-id', 'demo', '--token-file', token + '.next',
          '--deployment-id', 'demo-site', '--require-edition', edition)
        renameSync(token + '.next', token)
        const status = await get('/api/admin/license/status')
        expect(status.body.data).toMatchObject({ status: 'valid', deploymentBound: true, entitledEditions: [edition] })
        expect(status.text).not.toMatch(/mslic_v1|BEGIN PUBLIC KEY|demo\.lic|\.pem/)
        expect((await get('/api/attendance/groups')).status).toBe(edition === 'attendance' ? 204 : 403)
        expect((await get('/api/workflow')).status).toBe(edition === 'workflow' ? 204 : 403)
      }
      vi.stubEnv('COMMERCIAL_LICENSE_DEPLOYMENT_ID', 'different-site')
      expect((await get('/api/workflow')).body).toEqual(denied)
      expect((await get('/api/admin/license/status')).body.data.status).toBe('invalid')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('enforces the same entitlements as the session in the real server, including pre-JWT learning routes', async () => {
    vi.stubEnv('ELEARNING_ENABLED', 'true')
    vi.stubEnv('ELEARNING_CONTENT_ENABLED', 'false')
    vi.stubEnv('ENABLE_PLM', 'true')
    vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', issue(['multitable']))
    const { MetaSheetServer } = await import('../../src/index')
    const { buildFeaturePayload } = await import('../../src/routes/auth')
    const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    pinned.setApp((server as unknown as { app: Parameters<typeof pinned.setApp>[0] }).app)
    const headers = { Authorization: 'Bearer test-session' }
    expect(buildFeaturePayload({} as never, admin)).toMatchObject({
      attendance: false, attendanceAdmin: false, workflow: false, plm: false, elearning: false,
    })
    const getPool = vi.spyOn(poolManager, 'get')
    for (const path of ['/api/elearning-app/installation', '/api/elearning/me/courses']) {
      expect((await request(pinned.url()).get(path)).status).toBe(401)
      const result = await request(pinned.url()).get(path).set(headers)
      expect([result.status, result.body], path).toEqual([403, denied])
    }
    expect(getPool).not.toHaveBeenCalled()
    for (const path of ['/api/plm-workbench/items', '/api/plm/products', '/api/workflow-mock/status',
      '/api/attendance-admin/setup-readiness', '/api/attendance/groups']) {
      expect((await request(pinned.url()).get(path)).status, path).toBe(401)
      const result = await request(pinned.url()).get(path).set(headers)
      expect([result.status, result.body], path).toEqual([403, denied])
    }
    vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', issue(['workflow', 'elearning']))
    expect((await request(pinned.url()).get('/api/workflow-mock/status').set(headers)).status).toBe(200)
    expect((await request(pinned.url()).post('/api/elearning-app/installation').set(headers).send({ bogus: true })).status).toBe(400)
    expect((await request(pinned.url()).get('/api/plm/products').set(headers)).body).toEqual(denied)
    delete process.env.COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED
    expect(buildFeaturePayload({} as never, admin)).toMatchObject({ attendance: true, attendanceAdmin: true, elearning: true })
  }, 120_000)

  it('checks signed playback after ticket verification and before database or media access', async () => {
    const verify = vi.fn(() => ({
      v: 1 as const, typ: 'elearning.media.playback' as const, org: 'org', sub: 'user',
      item: 'item', media: 'media', jti: 'ticket', iat: 1, exp: 2,
    }))
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const getStore = vi.fn(() => null)
    const authorize = vi.fn(async () => ({
      storageKey: 'sample.mp4', mimeType: 'video/mp4' as const, sizeBytes: 10,
      range: parseElearningMediaHttpByteRange(undefined, 10),
    }))
    const router = createElearningMediaPlaybackRouter({
      db: { query, transaction: handler => handler({ query }) },
      getStore,
      isElearningWatchSurfaceEnabled: () => true,
      readElearningMediaPlaybackSigningSecret: () => 'local-media-test-only',
      verifyElearningMediaPlaybackToken: verify,
      authorizeElearningMediaPlayback: authorize,
    })
    const app = express()
    app.use(router!)
    pinned.setApp(app)
    const path = '/api/elearning/media/playback'
    expect((await request(pinned.url()).get(path)).status).toBe(400)
    expect(verify).not.toHaveBeenCalled()
    const result = await request(pinned.url()).get(path + '?token=synthetic')
    expect([result.status, result.body]).toEqual([403, denied])
    expect(verify).toHaveBeenCalledTimes(1)
    expect(authorize).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(getStore).not.toHaveBeenCalled()
    vi.stubEnv('COMMERCIAL_LICENSE_TOKEN', issue(['elearning']))
    const admitted = await request(pinned.url()).get(path + '?token=synthetic')
    expect(admitted.status).toBe(503) // authorized, but our test has no backing store
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(getStore).toHaveBeenCalledTimes(1)
  })
})
