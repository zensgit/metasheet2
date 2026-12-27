/**
 * A lost idle database connection must not end the backend (#6217, second half); a lost borrowed one must,
 * because it may hold a lock that guards writes on other connections. Each case runs in a child process
 * against a loopback stand-in for PostgreSQL; no database is needed. The bare pool is the counter-example.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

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
  for (const how of ['reset', 'terminated']) {
    it(`idle, ${how}: the process survives, borrows again, and logs only the code`, async () => {
      const { code, output } = await run('ours', 'idle', how)
      expect(output).toContain('SURVIVED')
      expect(code).toBe(0)
      expect(output.match(/Database connection lost/g)).toHaveLength(1)
      expect(output).toContain(how === 'terminated' ? '57P01' : 'none')
      expect(output).not.toMatch(/secret-host|secret-user|opened-the-connection/)
    }, 60_000)
  }

  for (const [pool, when] of [['ours', 'borrowed'], ['bare', 'borrowed'], ['bare', 'idle']]) {
    it(`${pool} pool, ${when}: the process ends`, async () => {
      const { code, output } = await run(pool, when, 'terminated')
      expect(output).not.toContain('SURVIVED')
      expect(output).toContain("Unhandled 'error' event")
      expect(code).toBe(1)
    }, 60_000)
  }
})
