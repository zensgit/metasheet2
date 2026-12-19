import { createHash } from 'node:crypto'
import type { CredentialStore } from './credentials.js'
import { isOrgId, type Profile, type ProfileStore } from './profile.js'
import { CliError } from './transport.js'

export interface Session {
  token: string
  userId: string
  currentOrgId: string | null
}

export function isSessionToken(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('mst_') && /^[\x21-\x7e]+$/.test(value)
}

export async function readTokenStdin(stdin: AsyncIterable<string | Uint8Array> & { isTTY?: boolean }): Promise<string> {
  const invalid = new CliError('INVALID_ARGUMENT', 'session', '请通过管道提供一行用户会话令牌。')
  if (stdin.isTTY) throw invalid
  let input = ''
  try {
    for await (const chunk of stdin) {
      input += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (input.length > 65536 || /\n./s.test(input)) throw invalid
    }
  } catch {
    throw invalid
  }
  const token = input.replace(/\r?\n$/, '')
  if (!isSessionToken(token)) throw invalid
  return token
}

function targetFor(profile: Profile): string {
  const digest = createHash('sha256').update(JSON.stringify([profile.name, profile.baseUrl])).digest('hex')
  return 'metasheet-cli-' + digest
}

async function credential<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch {
    throw new CliError('CREDENTIAL_STORE_UNAVAILABLE', 'session', '系统凭据库不可用，请检查本机配置，或用 --profile 和 --token-stdin 单次查询。')
  }
}

function requireLogin(): never {
  throw new CliError('AUTH_REQUIRED', 'session', '请先使用 auth login 登录当前环境。')
}

function staleSession(): never {
  throw new CliError('AUTH_REQUIRED', 'session', '环境或本地会话已变化，请重新登录。')
}

export class SessionStore {
  private snapshot?: { target: string, value: string | null }

  constructor(
    private readonly profiles: ProfileStore,
    private readonly credentials: CredentialStore,
  ) {}

  async checkAvailable(profile: Profile, forWrite = true): Promise<void> {
    const target = targetFor(profile)
    const value = await credential(() => this.credentials.get(target, { forWrite }))
    this.snapshot = { target, value }
  }

  async load(profile: Profile, options?: { forWrite: boolean }): Promise<Session> {
    await this.checkAvailable(profile, options?.forWrite ?? false)
    const raw = this.snapshot?.value
    if (!raw) requireLogin()
    let saved: Record<string, unknown>
    try {
      saved = JSON.parse(raw)
    } catch {
      requireLogin()
    }
    if (!saved || saved.name !== profile.name || saved.baseUrl !== profile.baseUrl ||
      saved.expectedOrgId !== profile.expectedOrgId || !isSessionToken(saved.token) ||
      !isOrgId(saved.userId) || (saved.currentOrgId !== null && !isOrgId(saved.currentOrgId))) {
      requireLogin()
    }
    return { token: saved.token, userId: saved.userId, currentOrgId: saved.currentOrgId }
  }

  async save(profile: Profile, session: Session, expectedOrgId: string | null): Promise<void> {
    const target = targetFor(profile)
    const before = this.snapshot
    if (before?.target !== target) staleSession()
    const { token, userId, currentOrgId } = session
    const next = JSON.stringify({ name: profile.name, baseUrl: profile.baseUrl, expectedOrgId, token, userId, currentOrgId })
    await this.profiles.withLock(async (config, saveConfig) => {
      const entry = config.profiles[profile.name]
      if (entry?.baseUrl !== profile.baseUrl || entry.expectedOrgId !== profile.expectedOrgId) staleSession()
      const current = await credential(() => this.credentials.get(target))
      if (current !== before.value) staleSession()
      await credential(() => this.credentials.set(target, next))
      if (entry.expectedOrgId === expectedOrgId) return
      entry.expectedOrgId = expectedOrgId
      try {
        await saveConfig()
      } catch (error) {
        // Restore the previous binding if replacing profiles.json failed.
        await credential(() => current === null
          ? this.credentials.delete(target)
          : this.credentials.set(target, current))
        throw error
      }
    })
  }

  async logout(profile: Profile): Promise<void> {
    await this.profiles.withLock(async (config) => {
      const entry = config.profiles[profile.name]
      if (entry?.baseUrl !== profile.baseUrl || entry.expectedOrgId !== profile.expectedOrgId) staleSession()
      const target = targetFor(profile)
      if (await credential(() => this.credentials.get(target)) === null) requireLogin()
      await credential(() => this.credentials.delete(target))
    })
  }
}
