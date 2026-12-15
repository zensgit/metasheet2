import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ProfileStore } from '../../src/core/profile.js'
import { handoff, pendingQueue, readiness } from '../stock/helpers.js'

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

  it('reads one piped session and uses the SDK from the built command outside the repo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'metasheet-entry-'))
    // Install the mock before loading the actual entry, including its SDK import.
    const mock = `
      const paths = ['/api/auth/me', '/api/auth/session-orgs']
      globalThis.fetch = async (url, init) => {
        const path = paths.shift()
        if (!path || url !== 'https://demo.invalid' + path || init.method !== 'GET' ||
            init.redirect !== 'manual' || !init.signal || !new Headers(init.headers).has('authorization')) {
          throw new Error('Unexpected request')
        }
        const data = path === '/api/auth/me'
          ? { user: { id: 'demo-user', email: 'hidden@example.invalid' } }
          : { orgs: ['demo-org'], currentOrgId: 'demo-org' }
        return Response.json({ success: true, data })
      }
    `
    const preload = 'data:text/javascript;base64,' + Buffer.from(mock).toString('base64')
    try {
      await new ProfileStore(dir).add('demo', 'https://demo.invalid', 'demo-org')
      const command = ['--import', preload, entry, 'auth', 'whoami', '--profile', 'demo', '--token-stdin', '--json']
      const runPiped = (input: string) => spawnSync(process.execPath, command, {
        cwd: dir, env: { ...process.env, XDG_CONFIG_HOME: dir }, encoding: 'utf8', input, timeout: 5000,
      })
      const result = runPiped('synthetic-session\r\n')
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.stdout.split('\n')).toHaveLength(2)
      expect(JSON.parse(result.stdout)).toEqual({
        schemaVersion: 1,
        ok: true,
        command: 'auth whoami',
        data: { userId: 'demo-user', currentOrgId: 'demo-org', needsOrgSelection: false },
      })
      const invalid = runPiped('synthetic-session\nsecond-line\n')
      expect(invalid.status).toBe(2)
      expect(JSON.parse(invalid.stdout).ok).toBe(false)
      expect(invalid.stdout + invalid.stderr).not.toMatch(/synthetic-session|second-line/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('runs stock status for DEMO-01 through the built command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'metasheet-stock-'))
    const bodies = {
      ready: readiness().json,
      queue: pendingQueue().json,
      handoff: handoff().json,
    }
    const mock = `
      const bodies = ${JSON.stringify(bodies)}
      const counts = { me: 0, orgs: 0 }
      globalThis.fetch = async (url, init) => {
        const parsed = new URL(String(url))
        const headers = new Headers(init && init.headers)
        if (parsed.origin !== 'https://demo.invalid') throw new Error('origin')
        if (!init || init.redirect !== 'manual' || headers.get('authorization') !== 'Bearer synthetic-session') {
          throw new Error('transport')
        }
        if ([...headers.keys()].some((name) => name.toLowerCase() === 'x-tenant-id')) throw new Error('tenant header')
        if ([...parsed.searchParams.keys()].some((name) => name === 'tenantId' || name === 'workspaceId')) {
          throw new Error('tenant query')
        }
        const path = parsed.pathname
        if (path === '/api/auth/me') {
          counts.me += 1
          if (counts.me !== 1) throw new Error('session reread')
          return Response.json({ success: true, data: { user: { id: 'demo-user', must_change_password: false } } })
        }
        if (path === '/api/auth/session-orgs') {
          counts.orgs += 1
          if (counts.orgs !== 1) throw new Error('session reread')
          return Response.json({ success: true, data: { orgs: ['demo-org'], currentOrgId: 'demo-org' } })
        }
        if (path === '/api/integration/stock-preparation/confirmation-decisions/readiness') {
          if (parsed.search) throw new Error('readiness query')
          return Response.json(bodies.ready)
        }
        if (path === '/api/integration/stock-preparation/confirmation-decisions') {
          if (parsed.searchParams.get('projectNo') !== 'DEMO-01' || [...parsed.searchParams.keys()].join() !== 'projectNo') {
            throw new Error('queue query')
          }
          return Response.json(bodies.queue)
        }
        if (path === '/api/integration/stock-preparation/handoff') {
          if (parsed.searchParams.get('projectNo') !== 'DEMO-01') throw new Error('handoff query')
          return Response.json(bodies.handoff)
        }
        throw new Error('unexpected ' + parsed.pathname)
      }
    `
    const preload = 'data:text/javascript;base64,' + Buffer.from(mock).toString('base64')
    try {
      await new ProfileStore(dir).add('demo', 'https://demo.invalid', 'demo-org')
      const result = spawnSync(process.execPath, [
        '--import', preload, entry,
        'stock', 'status', '--project-no', 'DEMO-01', '--profile', 'demo', '--token-stdin', '--json',
      ], {
        cwd: dir,
        env: { ...process.env, XDG_CONFIG_HOME: dir },
        encoding: 'utf8',
        input: 'synthetic-session\n',
        timeout: 15000,
      })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.stdout.split('\n')).toHaveLength(2)
      expect(JSON.parse(result.stdout).data).toMatchObject({
        pending: 2,
        parked: 1,
        handoff: {
          state: 'in_progress',
          currentStep: 'prep_entry',
          stepIndex: 0,
          isCurrentHandler: true,
        },
      })
      expect(result.stdout).not.toMatch(/synthetic-session|demo\.invalid/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20000)
})
