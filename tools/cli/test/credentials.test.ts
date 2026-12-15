import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { systemCredentialStore } from '../src/core/credentials.js'

describe('systemCredentialStore', () => {
  it('rejects targets outside the CLI namespace', async () => {
    await expect(systemCredentialStore.get('unrelated')).rejects.toThrow()
    await expect(systemCredentialStore.get('metasheet-cli-test\nother')).rejects.toThrow()
  })

  it.runIf(process.platform === 'win32')('writes, reads and removes a Windows test credential', async () => {
    const target = 'metasheet-cli-test'
    const synthetic = JSON.stringify({ userId: '合成用户', token: randomUUID(), currentOrgId: null })
    const store = systemCredentialStore
    expect(await store.get(target, { forWrite: true }) === null).toBe(true)
    try {
      await store.set(target, synthetic)
      expect(await store.get(target) === synthetic).toBe(true)
    } finally {
      await store.delete(target)
      expect(await store.get(target) === null).toBe(true)
    }
  }, 90000)
})
