import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export type Account = 'member_a' | 'member_b' | 'role_only' | 'no_role'
  | 'paging' | 'decision_chromium' | 'decision_firefox' | 'decision_webkit'
  | 'handler_chromium' | 'handler_firefox' | 'handler_webkit'
  | 'signin_chromium' | 'signin_firefox' | 'signin_webkit'

type Identity = { id: string; email: string }
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'
const output = new URL('../verification-output/_tasks-fullstack/', import.meta.url)
export const tokenKey = 'auth_token'

// Playwright also imports the specs for --list, before there is a fixture or a running server.
export function account(name: Account | 'admin'): Identity {
  const fixture = JSON.parse(readFileSync(new URL('fixture.json', output), 'utf8'))
  const identity = fixture.accounts?.[name]
  if (!identity?.id || !identity.email) throw new Error('Missing task test account')
  return identity
}

export function statePath(name: Account): string {
  return fileURLToPath(new URL(`private/${name}.json`, output))
}

export function localOrigin(value: string | undefined): string {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected a loopback HTTP origin for the tasks walk')
  }
  return url.origin
}

export async function request<T>(method: Method, path: string, body?: unknown, token?: string): Promise<T> {
  const origin = localOrigin(process.env.TASKS_TEST_API_URL)
  if (!path.startsWith('/api/')) throw new Error('Expected an API path')
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('Task API unavailable') })
  if (!response.ok) throw new Error(`Task API HTTP ${response.status}`)
  if (response.status === 204) return undefined as T
  const payload = await response.json().catch(() => { throw new Error('Invalid task API response') })
  return (payload?.success === true || payload?.ok === true) && 'data' in payload ? payload.data : payload
}

export async function login(name: Account | 'admin'): Promise<string> {
  const password = process.env.TASKS_TEST_PASSWORD
  if (!password) throw new Error('Missing TASKS_TEST_PASSWORD')
  const { email, id } = account(name)
  const result = await request<{ token: string; user: Identity; passwordChangeRequired: boolean }>(
    'POST', '/api/auth/login', { email, password },
  )
  if (!result?.token || result.user?.id !== id || result.passwordChangeRequired) throw new Error('Task sign-in failed')
  return result.token
}

export async function apiAs<T = unknown>(name: Account, method: Method, path: string, body?: unknown): Promise<T> {
  let token: string
  try {
    const state = JSON.parse(readFileSync(statePath(name), 'utf8'))
    token = state.origins[0].localStorage.find((entry: { name: string }) => entry.name === tokenKey).value
  } catch {
    throw new Error('Invalid task browser state')
  }
  if (!token) throw new Error('Missing task browser session')
  return request<T>(method, path, body, token)
}
