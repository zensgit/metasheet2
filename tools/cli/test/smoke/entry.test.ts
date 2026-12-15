import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const entry = join(root, 'dist', 'index.js')
const packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }

function runCli(args: string[]) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' })
}

describe('compiled metasheet command', () => {
  it('has a built entry', () => {
    expect(existsSync(entry)).toBe(true)
  })

  it('prints help and version offline', () => {
    const help = runCli(['--help'])
    const version = runCli(['--version'])
    expect(help.status).toBe(0)
    expect(version.status).toBe(0)
    expect(help.stdout).toContain('metasheet')
    expect(version.stdout.trim()).toBe(packageVersion.version)
  })

  it('returns 2 for an unknown command', () => {
    const result = runCli(['nosuch'])
    expect(result.status).toBe(2)
  })
})
