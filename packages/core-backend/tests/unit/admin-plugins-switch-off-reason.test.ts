import { readFileSync } from 'node:fs'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PluginLoader } from '../../src/core/plugin-loader'
import { poolManager } from '../../src/integration/db/connection-pool'
import { initAdminRoutes } from '../../src/routes/admin-routes'
import { usePinnedServer } from '../utils/pinned-server'

vi.mock('../../src/rbac/service', () => ({ isAdmin: async () => true }))
vi.mock('../../src/db/pg', () => ({ pool: null }))
vi.mock('../../src/services/SnapshotService', () => ({}))
vi.mock('../../src/audit/audit', () => ({}))
vi.mock('../../src/services/DeadLetterQueueService', () => ({ dlqService: {} }))

const pinned = usePinnedServer()
const plugin = 'plugin-elearning'
const reason = { reasonCode: 'FEATURE_SWITCH_OFF', switchName: 'ELEARNING_ENABLED' }

function mountAdmin(registryOnly = false, failures = new Map<string, string>()) {
  const loaded = new Map([plugin, 'other'].map(name => [name, { manifest: { name, version: '1' } }]))
  if (registryOnly) loaded.delete(plugin)
  const pluginLoader = {
    getPlugins: () => loaded,
    getFailedPlugins: () => failures,
    get: (name: string) => loaded.get(name),
  } as unknown as PluginLoader
  const runtime: { status: 'active' | 'inactive' | 'failed' } = { status: 'inactive' }
  const query = vi.fn(async (sql: string) => ({
    rows: sql.includes('FROM plugin_registry') ? [{ name: plugin, status: 'enabled' }] : [],
  }))
  vi.spyOn(poolManager, 'get').mockReturnValue({ query } as unknown as ReturnType<typeof poolManager.get>)
  const app = express()
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'admin-fixture' } })
    next()
  })
  app.use('/api/admin', initAdminRoutes({
    pluginLoader,
    pluginStatus: new Map([[plugin, runtime]]),
    activatePlugin: async () => runtime,
  }))
  pinned.setApp(app)
  return runtime
}

let originalSwitch: string | undefined
beforeEach(() => {
  originalSwitch = process.env.ELEARNING_ENABLED
  delete process.env.ELEARNING_ENABLED
})

afterEach(() => {
  if (originalSwitch === undefined) delete process.env.ELEARNING_ENABLED
  else process.env.ELEARNING_ENABLED = originalSwitch
  vi.restoreAllMocks()
})

it('reports the reason only for inactive e-learning with the master switch off', async () => {
  const runtime = mountAdmin()
  const api = request(pinned.url())
  for (const [value, status, explained] of [
    [undefined, 'inactive', true],
    ['false', 'inactive', true],
    ['TRUE', 'inactive', true],
    ['1', 'inactive', true],
    ['true', 'inactive', false],
    ['false', 'active', false],
    ['false', 'failed', false],
  ] as const) {
    if (value === undefined) delete process.env.ELEARNING_ENABLED
    else process.env.ELEARNING_ENABLED = value
    runtime.status = status
    const enabled = await api.post(`/api/admin/plugins/${plugin}/enable`).expect(200)
    const detail = await api.get(`/api/admin/plugins/${plugin}`).expect(200)
    const inventory = await api.get('/api/admin/plugins').expect(200)
    const list = inventory.body.list as Array<{ name: string }>
    for (const entry of [enabled.body.runtime, detail.body.plugin, list.find(item => item.name === plugin)]) {
      expect(entry).toMatchObject({ status })
      if (explained) {
        expect(entry).toMatchObject(reason)
      } else {
        expect(entry).not.toHaveProperty('reasonCode')
        expect(entry).not.toHaveProperty('switchName')
      }
    }
    const other = list.find(item => item.name === 'other')
    expect(other).toMatchObject({ status: 'inactive' })
    expect(other).not.toHaveProperty('reasonCode')
    expect(other).not.toHaveProperty('switchName')
    expect(runtime).toEqual({ status })
  }
})

it('explains registry-only inactive rows', async () => {
  mountAdmin(true)
  const inventory = await request(pinned.url()).get('/api/admin/plugins').expect(200)
  expect(inventory.body.list).toContainEqual(expect.objectContaining({ name: plugin, ...reason }))
})

it('keeps a failed Enable on a registry-only row instead of blaming the switch', async () => {
  const runtime = mountAdmin(true)
  runtime.status = 'failed'
  const api = request(pinned.url())
  await api.post(`/api/admin/plugins/${plugin}/enable`).expect(200)
  const inventory = await api.get('/api/admin/plugins').expect(200)
  const row = inventory.body.list.find((item: { name: string }) => item.name === plugin)
  expect(row).toMatchObject({ status: 'failed' })
  expect(row).not.toHaveProperty('reasonCode')
  expect(row).not.toHaveProperty('switchName')
})

it('reports loader failure in detail instead of blaming the switch', async () => {
  mountAdmin(true, new Map([[plugin, 'load failed']]))
  const detail = await request(pinned.url()).get(`/api/admin/plugins/${plugin}`).expect(200)
  expect(detail.body.plugin).toMatchObject({ status: 'failed', error: 'load failed' })
  expect(detail.body.plugin).not.toHaveProperty('reasonCode')
  expect(detail.body.plugin).not.toHaveProperty('switchName')
})

it('uses the same e-learning switch predicate as activation', () => {
  for (const file of ['index.ts', 'routes/admin-routes.ts']) {
    const source = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8')
    expect(source).toMatch(/import\s*\{[^}]*\bisElearningEnabled\b[^}]*\}\s*from ['"].*\/elearning\/feature-flags['"]/)
    expect(source).toContain('!isElearningEnabled(process.env)')
  }
})
