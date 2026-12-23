import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callbackUri, readDirectoryWebLogin, saveWebLoginSelection, webLoginSelection, webLoginStatus } from '../../src/auth/directory-web-login'

const mocks = vi.hoisted(() => ({ query: vi.fn(), strict: vi.fn(), decrypt: vi.fn() }))
vi.mock('../../src/db/pg', () => ({
  query: mocks.query,
  transaction: (fn: (client: { query: typeof mocks.query }) => unknown) => fn({ query: mocks.query }),
}))
vi.mock('../../src/auth/strict-login-grant-store', () => ({ readConnectionLoginScope: mocks.strict }))
vi.mock('../../src/security/encrypted-secrets', () => ({ decryptStoredSecretValue: mocks.decrypt }))

const uri = 'https://staff.example.org/login/dingtalk/callback'
const stored = { matches: true, has_secret: true, status: 'active', corp_id: 'c1', app_key: 'app', redirect_uri: uri,
  secret: 'stored-material', revision: 'r1', integration_id: 'i1' }
beforeEach(() => { vi.resetAllMocks(); mocks.decrypt.mockReturnValue('synthetic-material'); mocks.strict.mockResolvedValue({ scope: null }) })
describe('directory web login selection', () => {
  it.each(['http://staff.example.org/login/dingtalk/callback', uri + '?return=other', uri + '#hash',
    'https://name@staff.example.org/login/dingtalk/callback', uri + '/more', null])('rejects an invalid callback', value => {
    expect(() => callbackUri(value)).toThrow()
  })
  it('preserves the environment flow when there is no selection', async () => {
    mocks.query.mockResolvedValue({ rows: [] })
    const selection = await readDirectoryWebLogin()
    expect(selection).toBeNull()
    const legacy = { available: true, requireGrant: false }
    expect(webLoginStatus(legacy, selection)).toBe(legacy)
  })
  it('reports that the selected application requires a personal grant', async () => {
    mocks.query.mockResolvedValue({ rows: [stored] })
    expect(webLoginStatus({ available: false, requireGrant: false }, await readDirectoryWebLogin())).toEqual({
      configured: true, available: true, corpId: 'c1', requireGrant: true,
      autoLinkEmail: false, autoProvision: false, unavailableReason: null, missingEnv: [],
    })
  })
  it('reserves secret decryption for the code exchange', async () => {
    mocks.query.mockResolvedValue({ rows: [stored] })
    expect((await readDirectoryWebLogin())?.config.clientSecret).toBe('')
    expect(mocks.decrypt).not.toHaveBeenCalled()
    expect((await readDirectoryWebLogin(true))?.config.clientSecret).toBe('synthetic-material')
  })
  it('fails closed if the selected directory application was changed', async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...stored, matches: false }] })
    await expect(readDirectoryWebLogin(true)).rejects.toThrow()
    expect(mocks.decrypt).not.toHaveBeenCalled()
  })
  it('does not disclose another selected application or its address', async () => {
    mocks.query.mockResolvedValue({ rows: [stored] })
    expect(await webLoginSelection('i2')).toEqual({ enabled: false, otherSelected: true, redirectUri: null })
  })
  it('rejects a strict connection before persisting a selection', async () => {
    mocks.query.mockResolvedValue({ rows: [{ org_id: 'o1', corp_id: 'c1', key: 'app', secret: 'stored' }] })
    mocks.strict.mockResolvedValue({ scope: {} })
    await expect(saveWebLoginSelection('i1', uri, 'admin')).rejects.toThrow()
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })
  it('stores only the application reference, scope, callback and administrator', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ org_id: 'o1', corp_id: 'c1', key: 'app', secret: 'stored' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'i1' }] }).mockResolvedValueOnce({ rows: [{ singleton: true }] })
    await saveWebLoginSelection('i1', uri, 'admin')
    expect(mocks.query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO directory_web_login'),
      ['i1', 'o1', 'c1', 'app', uri, 'admin'])
  })
})
