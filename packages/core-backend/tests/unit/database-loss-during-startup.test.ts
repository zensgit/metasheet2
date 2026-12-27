import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginLoader } from '../../src/core/plugin-loader'
import { pool } from '../../src/db/pg'
import { MetaSheetServer } from '../../src/index'
import * as automation from '../../src/multitable/automation-service'
import * as probe from '../../src/security/encrypted-store-probe'
import { secretManager } from '../../src/security/SecretManager'

const servers: MetaSheetServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop().catch(() => undefined)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function prepare(tables: string[], code = 'ECONNRESET', configured = true) {
  vi.stubEnv('AUTOMATION_DURABLE_DELIVERY_ENABLED', 'false')
  vi.stubEnv('DISABLE_EVENT_BUS', String(!tables.includes('event_types')))
  vi.stubEnv('SKIP_PLUGINS', 'false')
  vi.stubEnv('REDIS_URL', '')
  vi.stubEnv('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'false')
  const get = secretManager.get.bind(secretManager)
  vi.spyOn(secretManager, 'get').mockImplementation((key, options) =>
    key === 'DATABASE_URL' ? (configured ? 'configured' : undefined) : get(key, options))
  vi.spyOn(PluginLoader.prototype, 'loadPlugins').mockResolvedValue([])
  vi.spyOn(probe, 'runEncryptedStoreProbeAtStartup').mockResolvedValue(null)

  // Kysely borrows a client, while the other startup reads use pool.query directly.
  const failed: string[] = []
  const query = async (input: string | { text: string }) => {
    const sql = typeof input === 'string' ? input : input.text
    const table = tables.find(candidate => sql.includes(candidate))
    if (table) {
      failed.push(table)
      throw Object.assign(new Error('driver details'), { code })
    }
    return { rows: [], rowCount: 0 }
  }
  vi.spyOn(pool!, 'connect').mockResolvedValue({ query, release: vi.fn() } as never)
  vi.spyOn(pool!, 'query').mockImplementation(query as never)
  const end = vi.spyOn(pool!, 'end').mockResolvedValue(undefined)

  const server = new MetaSheetServer({
    port: 0, manageProcessSignals: false, multiOrg: { readLatch: async () => 'absent' },
  })
  servers.push(server)
  const internals = server as unknown as { httpServer: Server; activateLoadedPlugins(): Promise<void> }
  const activate = vi.spyOn(internals, 'activateLoadedPlugins')
  const listen = vi.spyOn(internals.httpServer, 'listen').mockImplementation((...args: unknown[]) => {
    const onListening = args.at(-1)
    if (typeof onListening !== 'function') throw new Error('Expected listen callback')
    onListening()
    return internals.httpServer
  })
  return { server, failed, listen, activate, end, stop: vi.spyOn(server, 'stop') }
}

describe('database loss after the startup latch read', () => {
  it.each([
    { tables: ['event_types', 'data_sources'], step: 'event bus' },
    { tables: ['automation_rules'], step: 'scheduled automation rules' },
    { tables: ['data_sources'], step: 'data sources' },
    { tables: ['directory_integrations'], step: 'directory sync schedules' },
    { tables: ['multitable_ai_bulk_job'], step: 'orphaned AI jobs' },
    { tables: ['plugin_registry'], step: 'disabled plugin registry' },
  ])('rolls back before listen and identifies the first lost step ($step)', async ({ tables, step }) => {
    const { server, failed, listen, activate, end, stop } = prepare(tables)
    await expect(server.start()).rejects.toMatchObject({
      message: `Database connection lost during startup (${step}). Restart required before serving requests.`,
    })
    expect(failed).toEqual(tables)
    expect(listen).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledWith('STARTUP_FAILED')
    expect(end).toHaveBeenCalledOnce()
    if (tables.includes('plugin_registry')) expect(activate).not.toHaveBeenCalled()
  }, 60_000)

  it('notices what a plugin hides that reads its settings once', async () => {
    const { server, failed, listen, activate } = prepare(['attendance_settings'])
    const { database } = (server as unknown as {
      createCoreAPI(): { database: { query(sql: string): Promise<unknown> } }
    }).createCoreAPI()
    activate.mockImplementation(async () => {
      await database.query('SELECT value FROM attendance_settings').catch(() => undefined)
    })
    await expect(server.start()).rejects.toThrow('Database connection lost during startup (plugins).')
    expect(failed).toEqual(['attendance_settings'])
    expect(listen).not.toHaveBeenCalled()
  }, 60_000)

  it.each([
    { configured: false, code: 'ECONNRESET' },
    { configured: true, code: '42P01' },
  ])('still listens after $code with configured=$configured', async ({ configured, code }) => {
    const { server, failed, listen } = prepare(['data_sources'], code, configured)
    await server.start()
    expect(failed).toEqual(['data_sources'])
    expect(listen).toHaveBeenCalledOnce()
  }, 60_000)

  it('does not count a Redis failure during automation setup', async () => {
    const { server, listen } = prepare([])
    const redis = vi.spyOn(automation, 'resolveAutomationSchedulerLeaderOptions').mockRejectedValue({ code: 'ECONNREFUSED' })
    await server.start()
    expect(redis).toHaveBeenCalledOnce()
    expect(listen).toHaveBeenCalledOnce()
  }, 60_000)
})
