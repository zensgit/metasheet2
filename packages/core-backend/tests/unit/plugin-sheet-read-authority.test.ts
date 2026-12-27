/**
 * The host's sheet read authority: which plugin gets it, who composes it, and what it answers when a read fails.
 * Its verdicts over real sheets, grants and accounts are in tests/integration/plugin-sheet-read-authority-realdb.test.ts.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import type { PluginContext, PluginServices } from '../../src/types/plugin'

const SRC = path.resolve(__dirname, '../../src')
type ContextBuilder = { createPluginContext: (loaded: unknown) => PluginContext }
function servicesFor(name: string): PluginServices {
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1' })
  return (server as unknown as ContextBuilder)
    .createPluginContext({ manifest: { name, version: '0.0.0' }, path: `/nonexistent/${name}` }).services
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return entry.name.endsWith('.ts') ? [full] : []
  })
}

describe('host capability: services.multitableSheetReadAuthority', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('is offered to plugin-integration-core only', () => {
    expect(typeof servicesFor('plugin-integration-core').multitableSheetReadAuthority?.authorize).toBe('function')
    for (const name of ['plugin-integration-core-shadow', 'Plugin-Integration-Core', ' plugin-integration-core', 'plugin-attendance', 'plugin-some-other']) {
      expect(servicesFor(name).multitableSheetReadAuthority, name).toBeUndefined()
    }
  })

  it('a read that fails is a refusal, not an error', async () => {
    const authority = servicesFor('plugin-integration-core').multitableSheetReadAuthority
    const query = vi.spyOn(poolManager.get(), 'query').mockRejectedValue(new Error('database unavailable'))
    expect(await authority?.authorize({ userId: 'u_1', sheetId: 'sheet_1' })).toBeNull()
    expect(query).toHaveBeenCalled()
  })

  it('is composed in one place; the YiDa sheet source has its own checks and does not use it', () => {
    const users = sourceFiles(SRC)
      .filter((file) => readFileSync(file, 'utf8').includes('plugin-sheet-read-authority'))
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .filter((file) => file !== 'types/plugin.ts')
    expect(users).toEqual(['index.ts'])
  })
})
