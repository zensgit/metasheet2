import { afterEach, describe, expect, it, vi } from 'vitest'
import { DataSourceManager } from '../../src/data-adapters/DataSourceManager'

function managerWithRead(execute: () => Promise<unknown[]>) {
  const db = {
    selectFrom: () => db,
    selectAll: () => db,
    where: () => db,
    execute,
  }
  return new DataSourceManager({ db: db as never })
}

afterEach(() => { vi.restoreAllMocks() })

describe('DataSourceManager.loadFromDatabase', () => {
  it('passes the original connection loss to startup', async () => {
    const loss = new Error('Connection terminated unexpectedly')
    const manager = managerWithRead(async () => { throw loss })
    await expect(manager.loadFromDatabase()).rejects.toBe(loss)
  })

  it('only warns if the table is absent', async () => {
    const missing = { code: '42P01' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const manager = managerWithRead(async () => { throw missing })
    await expect(manager.loadFromDatabase()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not load from database'), missing)
  })

  it('keeps loading after unreadable credentials and an unreachable external source', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const manager = managerWithRead(async () => [
      { id: '1', type: 'http', config: { credentials: { token: 'enc:' } } },
      { id: '2', type: 'http', config: {}, auto_connect: true },
      { id: '3', type: 'http', config: {} },
    ])
    const connect = vi.spyOn(manager, 'connectDataSource').mockRejectedValue({ code: 'ECONNREFUSED' })
    await expect(manager.loadFromDatabase()).resolves.toBeUndefined()
    expect(manager.assertLoadFailedAccess('1', { platformAdmin: true }).reason).toBe('credentials_unreadable')
    expect(connect).toHaveBeenCalledWith('2', undefined)
    expect(manager.getDataSource('2')).toBeDefined()
    expect(manager.getDataSource('3')).toBeDefined()
  })
})
