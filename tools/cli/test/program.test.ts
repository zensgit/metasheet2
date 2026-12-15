import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { run } from '../src/program.js'

function capture() {
  let stdout = ''
  let stderr = ''
  return {
    deps: {
      stdout: { write: (chunk: string) => { stdout += chunk } },
      stderr: { write: (chunk: string) => { stderr += chunk } },
    },
    read: () => ({ stdout, stderr }),
  }
}

const packageVersion = JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
  'utf8',
)) as { version: string }

describe('metasheet entry', () => {
  it('answers help and version without a profile', async () => {
    const help = capture()
    const version = capture()
    expect(await run(['--help'], help.deps)).toBe(0)
    expect(await run(['--version'], version.deps)).toBe(0)
    expect(help.read().stdout).toContain('metasheet')
    expect(help.read().stdout).toContain('示例')
    expect(version.read().stdout.trim()).toBe(packageVersion.version)
    expect(help.read().stdout).not.toMatch(/\u001b\[/)
  })

  it('rejects an unknown command and a password flag before any request', async () => {
    const unknown = capture()
    const password = capture()
    expect(await run(['stock'], unknown.deps)).toBe(2)
    expect(await run(['--password', 'secret'], password.deps)).toBe(2)
    expect(unknown.read().stdout).toBe('')
    expect(password.read().stdout).not.toContain('secret')
  })
})
