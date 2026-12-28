/**
 * MO-S1 readiness where the package does not ship the plugin that reads the tenant-claim switch (attendance-only
 * on-prem): the switch is reported unmet and the report is answered. Its own file, because the loader is replaced.
 */
import { describe, expect, it, vi } from 'vitest'
import { readStrictModeReadiness } from '../../src/org/strict-mode-readiness'

const plugin = vi.hoisted(() => ({ failure: 'MODULE_NOT_FOUND' }))
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>()
  const createRequire = (from: string | URL) => {
    const real = actual.createRequire(from)
    return Object.assign((id: string) => {
      if (!id.endsWith('plugin-integration-core/lib/http-routes.cjs')) return real(id) as unknown
      throw Object.assign(new Error(`Cannot find module '${id}'`), { code: plugin.failure })
    }, real)
  }
  return { ...actual, default: { ...actual, createRequire }, createRequire }
})

const query = async (sql: string) => ({ rows: /FROM users u/.test(sql) ? [{ count: '0' }] : [] })

describe('MO-S1 readiness without the integration plugin', () => {
  it('answers unmet, not an error', async () => {
    plugin.failure = 'MODULE_NOT_FOUND'
    vi.stubEnv('MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', 'true')
    try {
      const report = await readStrictModeReadiness(query)
      expect(report.switches.find(entry => entry.key === 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED'))
        .toEqual({ key: 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', reading: 'off', requirement: 'on', met: false })
      expect(report.ready).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not hide any other failure of the plugin', async () => {
    plugin.failure = 'ERR_INTERNAL_ASSERTION'
    await expect(readStrictModeReadiness(query)).rejects.toThrow('Cannot find module')
  })
})
