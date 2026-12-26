/**
 * A lost database connection must not end the backend (#6217, second half). Each case runs in a child
 * process against a loopback stand-in for PostgreSQL; no database is needed. The bare-pool cases are
 * the counter-example: they prove the scenario really does kill a process without the listeners.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { PoolManager } from '../../src/integration/db/connection-pool'

const ROOT = path.resolve(__dirname, '../..')
const CHILD = path.join(__dirname, '../helpers/connection-pool-survival-child.ts')

function run(...args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'info', DATABASE_URL: 'postgresql://127.0.0.1:1/unused' },
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, output }))
  })
}

describe('a lost database connection', () => {
  it('the stock-preparation activity pool is the lock-holding kind', () => {
    const pool = new PoolManager().getStockPreparationActivityPool().getInternalPool()
    expect((pool as unknown as { options: Record<string, unknown> }).options.exitWhenBorrowedConnectionIsLost).toBe(true)
  })

  for (const when of ['idle', 'borrowed']) {
    for (const how of ['reset', 'terminated']) {
      it(`${when}, ${how}: the process survives, borrows again, and logs only the code`, async () => {
        const { code, output } = await run('ours', when, how)
        expect(output).toContain('SURVIVED')
        expect(code).toBe(0)
        expect(output.match(/Database connection lost/g)).toHaveLength(1)
        expect(output).toContain(how === 'terminated' ? '57P01' : 'none')
        expect(output).not.toMatch(/secret-host|secret-user/)
      }, 60_000)
    }

    // The borrowed connection holds a session lock other connections rely on: they must not write on.
    it(`${when}: the lock-holding pool ${when === 'idle' ? 'survives' : 'still ends the process'}`, async () => {
      const { code, output } = await run('lock-holder', when, 'terminated')
      expect(output.includes('SURVIVED')).toBe(when === 'idle')
      expect(code).toBe(when === 'idle' ? 0 : 1)
      if (when === 'idle') {
        expect(output.match(/Database connection lost/g)).toHaveLength(1)
        expect(output).not.toMatch(/secret-host|secret-user/)
      }
    }, 60_000)

    it(`${when}: a pool without the listeners does end the process`, async () => {
      const { code, output } = await run('bare', when, 'terminated')
      expect(output).not.toContain('SURVIVED')
      expect(output).toContain("Unhandled 'error' event")
      expect(code).toBe(1)
    }, 60_000)
  }
})
