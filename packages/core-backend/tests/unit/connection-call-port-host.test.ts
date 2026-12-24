/** iPaaS S1-b — the host exposes the ConnectionCallPort registration to one plugin and unbinds it on unload. */
import { afterEach, describe, expect, it } from 'vitest'

import { clearConnectionCallPortForTest, getConnectionCallPort, type ConnectionCallPort } from '../../src/core/connection-call-port'
import { MetaSheetServer } from '../../src/index'

const port = (): ConnectionCallPort => ({ describeRead: async () => ({}), callRead: async () => ({}) })

describe('ConnectionCallPort host wiring', () => {
  afterEach(() => { clearConnectionCallPortForTest() })

  it('is offered to plugin-integration-core only, and unbound when that plugin is unloaded', () => {
    const server = new MetaSheetServer({ port: 0, host: '127.0.0.1' }) as unknown as {
      createPluginContext(loaded: unknown): { services: { connectionCall?: { register(value: ConnectionCallPort): () => void } } }
      cleanupPluginRuntimeRegistrations(name: string): void
    }
    const contextFor = (name: string) => server.createPluginContext({ manifest: { name, version: '0.0.0' }, path: `/nonexistent/${name}` })
    expect(contextFor('plugin-other').services.connectionCall).toBeUndefined()
    const bound = port()
    contextFor('plugin-integration-core').services.connectionCall?.register(bound)
    server.cleanupPluginRuntimeRegistrations('plugin-other')
    expect(getConnectionCallPort()).toBe(bound)
    server.cleanupPluginRuntimeRegistrations('plugin-integration-core')
    expect(getConnectionCallPort()).toBeUndefined()
  })
})
