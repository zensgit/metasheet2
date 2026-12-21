import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CliError } from './transport.js'

interface ProfileEntry {
  baseUrl: string
  expectedOrgId: string | null
}

export interface Profile extends ProfileEntry {
  name: string
}

export interface Profiles {
  schemaVersion: 1
  activeProfile: string | null
  profiles: Record<string, ProfileEntry>
}

function invalidConfig(message = '环境配置无效，请检查 profiles.json。'): never {
  throw new CliError('INVALID_ARGUMENT', 'config', message)
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value)
}

export function isOrgId(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(value)
}

function instanceRoot(input: unknown): string {
  const help = '请输入 HTTPS 实例根地址，去掉 /api、账号、查询串和片段。'
  if (typeof input !== 'string' || !/^https:\/\/[^/]/i.test(input) || /[\\?#@\s]/.test(input)) {
    invalidConfig(help)
  }
  let url: URL
  let path: string
  try {
    url = new URL(input)
    path = decodeURIComponent(url.pathname)
  } catch {
    invalidConfig(help)
  }
  if (url.username || url.password || /\/api(?:\/|$)/i.test(path) || /[\\?#\s]/.test(path)) {
    invalidConfig(help)
  }
  return url.href.replace(/\/+$/, '')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseProfiles(input: unknown): Profiles {
  if (!record(input) || input.schemaVersion !== 1 || !record(input.profiles)) invalidConfig()
  const profiles: Profiles['profiles'] = Object.create(null)
  for (const [name, entry] of Object.entries(input.profiles)) {
    if (!isName(name) || !record(entry)) invalidConfig()
    const expectedOrgId = entry.expectedOrgId ?? null
    if (expectedOrgId !== null && !isOrgId(expectedOrgId)) invalidConfig()
    profiles[name] = { baseUrl: instanceRoot(entry.baseUrl), expectedOrgId }
  }
  const activeProfile = input.activeProfile
  if (activeProfile !== null && (!isName(activeProfile) || !Object.hasOwn(profiles, activeProfile))) invalidConfig()
  return { schemaVersion: 1, activeProfile, profiles }
}

function configHome() {
  return process.env.XDG_CONFIG_HOME
    || (process.platform === 'win32' && process.env.APPDATA)
    || join(homedir(), '.config')
}

export class ProfileStore {
  private readonly directory: string
  private readonly file: string

  constructor(configDir = configHome()) {
    this.directory = join(configDir, 'metasheet')
    this.file = join(this.directory, 'profiles.json')
  }

  async read(): Promise<Profiles> {
    try {
      return parseProfiles(JSON.parse(await readFile(this.file, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { schemaVersion: 1, activeProfile: null, profiles: Object.create(null) }
      }
      if (error instanceof CliError) throw error
      invalidConfig()
    }
  }

  async resolve(requested?: string): Promise<Profile> {
    const { profiles, activeProfile } = await this.read()
    const name = requested ?? activeProfile
    if (!name || !Object.hasOwn(profiles, name)) {
      throw new CliError('PROFILE_REQUIRED', 'config', '请用 --profile 指定已配置的环境，或用 config use 设置默认环境。')
    }
    return { name, ...profiles[name] }
  }

  async add(name: string, baseUrl: string, expectedOrgId: string | null = null) {
    if (!isName(name)) invalidConfig('环境名称无效。')
    if (expectedOrgId !== null && !isOrgId(expectedOrgId)) invalidConfig('组织标识无效。')
    const entry = { baseUrl: instanceRoot(baseUrl), expectedOrgId }
    await this.withLock(async (config, save) => {
      if (Object.hasOwn(config.profiles, name)) invalidConfig('同名环境已存在。')
      config.profiles[name] = entry
      await save()
    })
  }

  async use(name: string) {
    await this.withLock(async (config, save) => {
      if (!Object.hasOwn(config.profiles, name)) invalidConfig('请指定已配置的环境。')
      config.activeProfile = name
      await save()
    })
  }

  // Acquire only for a local update. The callback checks its snapshot against
  // the freshly read configuration before replacing credentials or metadata.
  async withLock(work: (config: Profiles, save: () => Promise<void>) => Promise<void>) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const lockFile = this.file + '.lock'
    const lock = await open(lockFile, 'wx', 0o600).catch(() => {
      invalidConfig('无法锁定环境配置，请检查权限或稍后重试。')
    })
    try {
      const config = await this.read()
      await work(config, () => this.write(config))
    } finally {
      await lock.close()
      await rm(lockFile)
    }
  }

  private async write(config: Profiles) {
    const temp = this.file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      await rename(temp, this.file)
    } catch {
      await rm(temp, { force: true })
      invalidConfig('无法保存环境配置，请检查配置目录权限。')
    }
  }
}
