import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileStore } from '../src/core/profile.js'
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
    expect(help.read().stdout).toContain('--token-stdin')
    expect(help.read().stdout).toContain('stock')
    expect(help.read().stdout).not.toMatch(/create|--password|--tenant-id/)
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

  it('documents the scope of logout and returns one object for offline JSON output', async () => {
    const help = capture()
    const version = capture()
    expect(await run(['auth', 'logout', '--help', '--json'], help.deps)).toBe(0)
    expect(JSON.parse(help.read().stdout).data.text).toContain('服务端会话仍然有效')
    expect(await run(['node', 'metasheet', '--version', '--json'], version.deps, { from: 'node' })).toBe(0)
    expect(JSON.parse(version.read().stdout).data.version).toBe(packageVersion.version)
  })

  it.each(['--help', '--version'])('does not consume piped credentials for %s', async (flag) => {
    const stdin = Readable.from(['unused'])
    const output = capture()
    const code = await run(['auth', 'whoami', '--profile', 'demo', '--token-stdin', flag], { ...output.deps, stdin })
    expect(code).toBe(0)
    expect(stdin.readableDidRead).toBe(false)
  })
})

describe('global options', () => {
  let configDir: string
  const credentials = { get: vi.fn(), set: vi.fn(), delete: vi.fn() }
  const fetch = vi.fn()
  const prompt = vi.fn()

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'metasheet-cli-options-'))
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await rm(configDir, { recursive: true, force: true })
  })

  async function invoke(args: string[], input = '', isTTY = false) {
    const output = capture()
    const code = await run(args, {
      ...output.deps, configDir, fetch, credentials, prompt, isTTY, stdin: Readable.from([input]),
    })
    const { stdout, stderr } = output.read()
    expect(fetch).not.toHaveBeenCalled()
    expect(credentials.get).not.toHaveBeenCalled()
    expect(credentials.set).not.toHaveBeenCalled()
    expect(credentials.delete).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(stdout + stderr).not.toContain('SYNTHETIC_SECRET')
    return { code, stdout, stderr }
  }

  it.each([
    ['auth', 'login', '--password=SYNTHETIC_SECRET'],
    ['auth', 'login', '--password=SYNTHETIC_SECRET', '--help'],
    ['--version', '--token', 'SYNTHETIC_SECRET'],
    ['-h', '--tenant-id', 'demo'],
    ['-V', '--insecure'],
    ['auth', 'whoami', '--token', 'SYNTHETIC_SECRET'],
    ['doctor', '--tenant-id', 'demo'],
    ['doctor', '--insecure'],
    ['doctor', '--skip-tls-verify'],
    ['auth', 'logout', 'extra'],
    ['config', 'use'],
    ['org', 'use'],
    ['config', 'list', '--profile', 'a', '--profile=b'],
    ['config', 'add', 'demo', '--org', 'a', '--org=b'],
    ['config', 'list', '--timeout=15000', '--timeout', '1000'],
    ['config', 'list', '--timeout=999'],
    ['config', 'list', '--timeout=120001'],
    ['config', 'list', '--timeout=1000.5'],
    ['config', 'list', '--timeout=1e3'],
    ['config', 'list', '--profile', ''],
    ['config', 'list', '--profile', '--token=SYNTHETIC_SECRET'],
    ['config', 'list', '--token-stdin', '--profile', 'demo'],
    ['auth', 'logout', '--token-stdin', '--profile', 'demo'],
    ['auth', 'login', '--token-stdin', '--profile', 'demo'],
    ['org', 'use', 'demo-org', '--token-stdin', '--profile', 'demo'],
  ])('rejects invalid arguments before input or HTTP (case %#)', async (...args) => {
    const { code, stdout, stderr } = await invoke([...args, '--json'])
    expect(code).toBe(2)
    expect(stdout).toMatch(/^[^\n]+\n$/)
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1, ok: false, error: { code: 'INVALID_ARGUMENT', retryable: false },
    })
    expect(stderr).toBe('')
  })

  it.each([1000, 120000])('accepts the inclusive timeout boundary %d', async (timeout) => {
    const { code, stdout } = await invoke(['--json', 'config', '--quiet', 'list', '--timeout', String(timeout)])
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, command: 'config list', data: { profiles: [] } })
  })

  it('disables prompts for JSON, explicit non-interactive mode or no terminal', async () => {
    const args = ['config', 'add', 'demo']
    const json = await invoke([...args, '--json'], '', true)
    expect(json.code).toBe(2)
    expect(JSON.parse(json.stdout).error.code).toBe('INTERACTION_REQUIRED')
    expect((await invoke([...args, '--no-interactive'], '', true)).code).toBe(2)
    expect((await invoke(args)).code).toBe(2)
  })

  it('requires a selected profile and an explicit one for --token-stdin', async () => {
    const profiles = new ProfileStore(configDir)
    await profiles.add('demo', 'https://demo.invalid')
    const noDefault = await invoke(['auth', 'whoami', '--json'])
    expect(noDefault.code).toBe(2)
    expect(JSON.parse(noDefault.stdout).error.code).toBe('PROFILE_REQUIRED')
    await profiles.use('demo')
    const implicit = await invoke(['org', 'list', '--token-stdin', '--json'], 'SYNTHETIC_SECRET')
    expect(implicit.code).toBe(2)
    expect(JSON.parse(implicit.stdout).error.code).toBe('PROFILE_REQUIRED')
  })

  it.each(['', '\r\n', 'first\nsecond', 'first\n\n', 'mst_SYNTHETIC_SECRET\r\n'])(
    'rejects invalid pipe input without consulting the credential store (case %#)',
    async (input) => {
      await new ProfileStore(configDir).add('demo', 'https://demo.invalid')
      const { code, stdout } = await invoke(['auth', 'whoami', '--profile', 'demo', '--token-stdin', '--json'], input)
      expect(code).toBe(2)
      expect(JSON.parse(stdout).error.code).toBe('INVALID_ARGUMENT')
    },
  )
})
