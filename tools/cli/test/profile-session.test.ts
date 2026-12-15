import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialStore } from '../src/core/credentials.js'
import { ProfileStore } from '../src/core/profile.js'
import { SessionStore } from '../src/core/session.js'

const baseUrl = 'https://demo.invalid'
const original = { token: 'first-session', userId: 'user-1', currentOrgId: 'one' }

function fakeCredentials(): CredentialStore {
  const values = new Map<string, string>()
  return {
    async get(target) { return values.get(target) ?? null },
    async set(target, value) { values.set(target, value) },
    async delete(target) { values.delete(target) },
  }
}

describe('profiles and local session bindings', () => {
  let directory: string
  let profiles: ProfileStore
  let credentials: CredentialStore
  let sessions: SessionStore

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'metasheet-cli-profiles-'))
    profiles = new ProfileStore(directory)
    credentials = fakeCredentials()
    sessions = new SessionStore(profiles, credentials)
  })
  afterEach(async () => {
    await rm(directory, { force: true, recursive: true })
  })

  async function seed() {
    await profiles.add('demo', baseUrl, 'one')
    const profile = await profiles.resolve('demo')
    await sessions.checkAvailable(profile)
    await sessions.save(profile, original, 'one')
    return profile
  }

  it('requires an explicit default and prevents replacement even with unusual aliases', async () => {
    await profiles.add('__proto__', baseUrl + '/')
    await expect(profiles.resolve()).rejects.toMatchObject({ code: 'PROFILE_REQUIRED' })
    await expect(profiles.resolve('constructor')).rejects.toMatchObject({ code: 'PROFILE_REQUIRED' })
    await expect(profiles.add('__proto__', 'https://other.invalid')).rejects.toMatchObject({ exitCode: 2 })
    await profiles.use('__proto__')
    expect(await profiles.resolve()).toEqual({ name: '__proto__', baseUrl, expectedOrgId: null })
  })

  it.each([
    'http://demo.invalid', 'https://login@demo.invalid', 'https://demo.invalid/api/',
    'https://demo.invalid/%61pi', 'https://demo.invalid/?', 'https://demo.invalid/#fragment',
    'https://demo.invalid/?value=test', 'https://demo.invalid/%xx',
  ])('rejects unsafe instance input %s before saving', async (address) => {
    await expect(profiles.add('demo', address)).rejects.toMatchObject({ exitCode: 2 })
    expect(await readdir(directory)).toEqual([])
  })

  it('isolates sessions by both origin and alias', async () => {
    const profile = await seed()
    await profiles.add('second', baseUrl)
    await expect(sessions.load(await profiles.resolve('second'))).rejects.toMatchObject({ exitCode: 3 })
    await expect(sessions.load({ ...profile, baseUrl: 'https://elsewhere.invalid' })).rejects.toMatchObject({ exitCode: 3 })
    expect(await sessions.load(profile)).toEqual(original)
    const folder = join(directory, 'metasheet')
    expect(await readdir(folder)).toEqual(['profiles.json'])
    expect(JSON.parse(await readFile(join(folder, 'profiles.json'), 'utf8'))).toEqual({
      schemaVersion: 1,
      activeProfile: null,
      profiles: { demo: { baseUrl, expectedOrgId: 'one' }, second: { baseUrl, expectedOrgId: null } },
    })
  })

  it('checks a saved session binding even if the store returns another entry', async () => {
    const profile = await seed()
    const get = vi.spyOn(credentials, 'get')
    get.mockResolvedValueOnce('malformed')
    await expect(sessions.load(profile)).rejects.toMatchObject({ exitCode: 3 })
    get.mockResolvedValueOnce(JSON.stringify({ ...profile, ...original, name: 'other' }))
    await expect(sessions.load(profile)).rejects.toMatchObject({ exitCode: 3 })
    get.mockResolvedValueOnce(JSON.stringify({ ...profile, ...original, token: 'mst_not-a-session' }))
    await expect(sessions.load(profile)).rejects.toMatchObject({ exitCode: 3 })
  })

  it.each(['one', 'two'])('rejects a late login after the session changes in org %s', async (currentOrgId) => {
    const profile = await seed()
    const concurrent = new SessionStore(new ProfileStore(directory), credentials)
    await sessions.checkAvailable(profile)
    await concurrent.load(profile)
    const next = { ...original, token: 'second-session', currentOrgId }
    await concurrent.save(profile, next, currentOrgId)
    await expect(sessions.save(profile, original, 'one')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    const latest = await profiles.resolve('demo')
    expect(latest.expectedOrgId).toBe(currentOrgId)
    expect(await sessions.load(latest)).toEqual(next)
  })

  it('does not reinstate a logged out session after a late organization switch', async () => {
    const profile = await seed()
    await sessions.load(profile)
    await new SessionStore(profiles, credentials).logout(profile)
    await expect(sessions.save(profile, { ...original, currentOrgId: 'two' }, 'two'))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(await profiles.resolve('demo')).toEqual(profile)
    await expect(sessions.load(profile)).rejects.toMatchObject({ exitCode: 3 })
  })

  it('refuses concurrent writers and releases the lock after a failed update', async () => {
    await seed()
    await expect(profiles.withLock(async () => {
      await expect(new ProfileStore(directory).use('demo')).rejects.toMatchObject({ stage: 'config' })
      throw new Error('fixture')
    })).rejects.toThrow('fixture')
    await profiles.use('demo')
    expect((await profiles.resolve()).name).toBe('demo')
  })

  it('restores credentials when saving the matching profile fails', async () => {
    const profile = await seed()
    await sessions.load(profile)
    const config = await profiles.read()
    vi.spyOn(profiles, 'withLock').mockImplementationOnce((work) => work(config, async () => {
      throw new Error('write failed')
    }))
    await expect(sessions.save(profile, { ...original, token: 'new', currentOrgId: 'two' }, 'two'))
      .rejects.toThrow('write failed')
    expect(await sessions.load(profile)).toEqual(original)
  })

  it('rejects corrupted configuration without replacing it', async () => {
    await seed()
    const file = join(directory, 'metasheet', 'profiles.json')
    await writeFile(file, '{corrupt')
    await expect(profiles.add('other', baseUrl)).rejects.toMatchObject({ exitCode: 2 })
    expect(await readFile(file, 'utf8')).toBe('{corrupt')
  })
})
