import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Request, Response } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { YidaInitializationError } from '../../src/integration/yida-initialization-runtime'
import { createIntegrationYidaOwnerRouter, yidaOwnerJsonOnlyMiddleware, yidaOwnerNoStoreMiddleware,
  type YidaInitializationHttpPort, type YidaOwnerHttpPort } from '../../src/routes/integration-yida-owner'

const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const body = { commandId: randomUUID(), targetRef: randomUUID(), connectionId: randomUUID(), executor: 'synthetic-executor',
  expectedGeneration: 1, confirm: true as const }
const result = { commandId: body.commandId, targetRef: body.targetRef, credentialGeneration: 2 }
const url = '/credential-rotation'
const flag = 'INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED'
async function post(run: YidaInitializationHttpPort['rotateCredentials'], patch: Record<string, unknown> = {}) {
  const router = createIntegrationYidaOwnerRouter({} as YidaOwnerHttpPort,
    { status: vi.fn(), initialize: vi.fn(), rotateCredentials: run })
  const req = Object.assign(new EventEmitter(), { method: 'POST', url, path: url, headers: {}, query: {}, is: () => true,
    body, user: { id: actor.actorId }, authenticatedTenantId: actor.tenantId, ...patch }) as unknown as Request
  const headers: Record<string, string> = {}
  let status = 0
  const data = await new Promise<unknown>((resolve, reject) => {
    const res = Object.assign(new EventEmitter(), {
      setHeader(key: string, value: string) { headers[key.toLowerCase()] = value },
      status(value: number) { status = value; return this }, json: resolve,
    }) as unknown as Response
    yidaOwnerNoStoreMiddleware(req, res, () => yidaOwnerJsonOnlyMiddleware(req, res, () => router(req, res, reject)))
  })
  expect(headers['cache-control']).toBe('no-store')
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(JSON.stringify(data)).not.toContain(body.executor)
  return { status, data }
}

describe('YiDa credential rotation owner boundary', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it('closes the gate before session lookup and rejects non-JSON posts', async () => {
    const run = vi.fn()
    for (const value of [undefined, '', 'TRUE', ' true', 'true ', '1']) {
      vi.stubEnv(flag, value)
      expect(await post(run, { user: undefined })).toEqual({ status: 403,
        data: { ok: false, error: { code: 'YIDA_INITIALIZATION_DISABLED' } } })
    }
    vi.stubEnv(flag, 'true')
    expect((await post(run, { is: () => false })).status).toBe(415)
    expect(run).not.toHaveBeenCalled()
  })
  it('requires the trusted principal, closed input and literal confirmation', async () => {
    vi.stubEnv(flag, 'true')
    const run = vi.fn(async () => result)
    expect((await post(run, { user: undefined })).status).toBe(401)
    expect((await post(run, { authenticatedTenantId: undefined })).status).toBe(403)
    for (const patch of [{ query: { targetRef: body.targetRef } }, { headers: { 'x-tenant-id': actor.tenantId } },
      ...[{ tenantId: actor.tenantId }, { material: {} }, { confirm: 'true' }, { confirm: false }, { executor: ' padded' },
        { executor: '' }, { executor: 'x'.repeat(129) }, { executor: 'x\u200by' }, { expectedGeneration: 1.5 },
        { expectedGeneration: '1' }, { expectedGeneration: 0 }, { expectedGeneration: 2147483647 }, { targetRef: '' },
        { connectionId: null }, { commandId: 'bad' }].map(extra => ({ body: { ...body, ...extra } }))]) {
      expect((await post(run, patch)).status).toBe(400)
    }
    expect(run).not.toHaveBeenCalled()
    expect(await post(run)).toEqual({ status: 200, data: { ok: true, data: result } })
    expect(run).toHaveBeenCalledWith(actor, body, { signal: expect.any(AbortSignal) })
  })
  it('projects only the matching successor or a closed refusal', async () => {
    vi.stubEnv(flag, 'true')
    for (const patch of [{ commandId: randomUUID() }, { targetRef: randomUUID() }, { credentialGeneration: 3 },
      { executor: body.executor }, { material: {} }]) expect((await post(async () => ({ ...result, ...patch }))).status).toBe(503)
    for (const suffix of ['DISABLED', 'DENIED', 'TARGET_UNAVAILABLE', 'GENERATION_CHANGED', 'EXECUTOR_MISMATCH',
      'CONNECTION_TEST_REQUIRED', 'APP_MISMATCH', 'CONNECTION_REVOKED', 'ORGANIZATION_MISMATCH', 'SAME_CREDENTIALS',
      'SENDING_IN_PROGRESS', 'OPEN_AUTHORIZATIONS', 'COMMAND_CONFLICT']) {
      expect(await post(async () => { throw new YidaInitializationError(suffix) })).toEqual({
        status: ['DENIED', 'DISABLED'].includes(suffix) ? 403 : 409,
        data: { ok: false, error: { code: 'YIDA_INITIALIZATION_' + suffix } },
      })
    }
    expect(await post(async () => { throw { code: 'YIDA_INITIALIZATION_DENIED', message: body.executor } }))
      .toEqual({ status: 503, data: { ok: false, error: { code: 'YIDA_OWNER_HTTP_UNAVAILABLE' } } })
  })
})
