/**
 * Shared helpers for the multitable RC Playwright smoke specs.
 *
 * Extracted from the four sibling specs (lifecycle / public-form /
 * hierarchy / gantt) once a fifth was about to land, per the
 * "rule of three" trigger noted in the post-#1421 review.
 *
 * Public surface:
 *   - FE_BASE_URL / API_BASE_URL constants, overridable by env
 *   - Entity / ApiEnvelope / FailureResponse types
 *   - requireValue() to safely unwrap optional response fields
 *   - ensureServersReachable() / loginAsPhase0() /
 *     resolveE2EAuthToken() bootstrap
 *   - makeAuthClient() per-test bound to (request, token)
 *   - injectTokenAndGo() for browser-side auth setup
 *   - createBase / createSheet / createField / createView / createRecord
 *     primitives that each spec composes its own setup from
 *
 * The helpers deliberately do not provide a one-shot
 * `createSheetWithFieldsAndViews()` factory because the specs each
 * compose slightly different setups; flat primitives keep call sites
 * explicit and avoid a leaky god-helper.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'

function envBaseUrl(name: string, fallback: string): string {
  const value = process.env[name]?.trim()
  return (value && value.length > 0 ? value : fallback).replace(/\/+$/, '')
}

function envToken(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value && value.length > 0 ? value : undefined
}

export const FE_BASE_URL = envBaseUrl('FE_BASE_URL', 'http://127.0.0.1:8899')
export const API_BASE_URL = envBaseUrl('API_BASE_URL', 'http://localhost:7778')
export const AUTH_STORAGE_KEYS = ['auth_token', 'jwt', 'devToken', 'metasheet_token', 'token'] as const

export type Entity = { id: string }

export type ApiEnvelope<TData extends Record<string, unknown> = Record<string, unknown>> = {
  ok?: boolean
  data?: TData
  error?: { code?: string; message?: string }
}

export type FailureResponse = {
  status: number
  body: ApiEnvelope<Record<string, unknown>> | null
}

export function requireValue<T>(value: T | undefined, label: string): T {
  if (!value) throw new Error(`Expected ${label} in API response`)
  return value
}

export async function ensureServersReachable(request: APIRequestContext): Promise<void> {
  try {
    const rootHealth = await request.get(`${API_BASE_URL}/health`, { timeout: 3000 })
    if (!rootHealth.ok()) {
      const apiHealth = await request.get(`${API_BASE_URL}/api/health`, { timeout: 3000 })
      if (!apiHealth.ok()) test.skip(true, 'Metasheet backend not reachable')
    }
  } catch {
    test.skip(true, 'Metasheet backend not reachable')
  }

  try {
    const feHealth = await request.get(FE_BASE_URL, { timeout: 3000 })
    if (!feHealth.ok()) test.skip(true, 'Metasheet frontend not reachable')
  } catch {
    test.skip(true, 'Metasheet frontend not reachable')
  }
}

export async function loginAsPhase0(request: APIRequestContext): Promise<string> {
  const loginRes = await request.post(`${API_BASE_URL}/api/auth/login`, {
    data: { email: 'phase0@test.local', password: 'Phase0Test!2026' },
  })
  let body: unknown = null
  try { body = await loginRes.json() } catch {}
  const envelope = body as ApiEnvelope<{ token?: string }> | null
  const token = envelope?.data?.token
  if (typeof token !== 'string' || token.length === 0) {
    test.skip(true, 'Login failed — phase0 user may not exist')
    throw new Error('unreachable')
  }
  return token
}

export async function resolveE2EAuthToken(request: APIRequestContext): Promise<string> {
  const providedToken = envToken('AUTH_TOKEN')
  if (providedToken) return providedToken
  return loginAsPhase0(request)
}

export type AuthClient = {
  post<TData extends Record<string, unknown>>(path: string, body: unknown): Promise<ApiEnvelope<TData>>
  patch<TData extends Record<string, unknown>>(path: string, body: unknown): Promise<ApiEnvelope<TData>>
  get<TData extends Record<string, unknown>>(path: string): Promise<ApiEnvelope<TData>>
  postExpectingFailure(path: string, body: unknown): Promise<FailureResponse>
  patchExpectingFailure(path: string, body: unknown): Promise<FailureResponse>
}

export function makeAuthClient(request: APIRequestContext, token: string): AuthClient {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  async function expectOk<TData extends Record<string, unknown>>(
    method: 'post' | 'patch' | 'get',
    path: string,
    body?: unknown,
  ): Promise<ApiEnvelope<TData>> {
    const url = `${API_BASE_URL}${path}`
    const res = method === 'get'
      ? await request.get(url, { headers })
      : method === 'post'
        ? await request.post(url, { headers, data: body })
        : await request.patch(url, { headers, data: body })
    let json: unknown = null
    try { json = await res.json() } catch {}
    if (!res.ok()) {
      throw new Error(`${method.toUpperCase()} ${path} failed: ${res.status()} ${JSON.stringify(json)}`)
    }
    return json as ApiEnvelope<TData>
  }

  async function expectFailure(method: 'post' | 'patch', path: string, body: unknown): Promise<FailureResponse> {
    const url = `${API_BASE_URL}${path}`
    const res = method === 'post'
      ? await request.post(url, { headers, data: body })
      : await request.patch(url, { headers, data: body })
    let json: unknown = null
    try { json = await res.json() } catch {}
    return {
      status: res.status(),
      body: (json as ApiEnvelope<Record<string, unknown>> | null) ?? null,
    }
  }

  return {
    post: (path, body) => expectOk('post', path, body),
    patch: (path, body) => expectOk('patch', path, body),
    get: (path) => expectOk('get', path),
    postExpectingFailure: (path, body) => expectFailure('post', path, body),
    patchExpectingFailure: (path, body) => expectFailure('patch', path, body),
  }
}

export async function injectTokenAndGo(page: Page, token: string, path: string): Promise<void> {
  await page.goto(FE_BASE_URL)
  await page.evaluate(({ keys, value }: { keys: readonly string[], value: string }) => {
    for (const key of keys) localStorage.setItem(key, value)
  }, { keys: [...AUTH_STORAGE_KEYS], value: token })
  await page.goto(`${FE_BASE_URL}${path}`)
}

export function uniqueLabel(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1000)}`
}

export async function createBase(client: AuthClient, name: string): Promise<Entity> {
  return requireValue(
    (await client.post<{ base: Entity }>('/api/multitable/bases', { name })).data?.base,
    'base',
  )
}

export async function createSheet(client: AuthClient, baseId: string, name: string): Promise<Entity> {
  return requireValue(
    (await client.post<{ sheet: Entity }>('/api/multitable/sheets', { baseId, name })).data?.sheet,
    'sheet',
  )
}

export async function createField(
  client: AuthClient,
  sheetId: string,
  name: string,
  type: string,
  property?: Record<string, unknown>,
): Promise<Entity> {
  const body: Record<string, unknown> = { sheetId, name, type }
  if (property) body.property = property
  return requireValue(
    (await client.post<{ field: Entity }>('/api/multitable/fields', body)).data?.field,
    `${type} field ${name}`,
  )
}

export async function createView(
  client: AuthClient,
  sheetId: string,
  name: string,
  type?: string,
  config?: Record<string, unknown>,
): Promise<Entity> {
  const body: Record<string, unknown> = { sheetId, name }
  if (type) body.type = type
  if (config) body.config = config
  return requireValue(
    (await client.post<{ view: Entity }>('/api/multitable/views', body)).data?.view,
    `${type ?? 'grid'} view ${name}`,
  )
}

export type CreatedRecord = Entity & { data: Record<string, unknown> }

export async function createRecord(
  client: AuthClient,
  sheetId: string,
  data: Record<string, unknown>,
): Promise<CreatedRecord> {
  const env = await client.post<{ record: CreatedRecord }>('/api/multitable/records', { sheetId, data })
  return requireValue(env.data?.record, 'record')
}

export async function resolveSecondE2EAuthToken(request: APIRequestContext): Promise<string> {
  const provided = envToken('SECOND_AUTH_TOKEN')
  if (provided) return provided
  const response = await request.get(`${API_BASE_URL}/api/auth/dev-token`, {
    params: { userId: uniqueLabel('editing-user') },
  }).catch(() => null)
  const body = response?.ok() ? await response.json().catch(() => null) : null
  if (typeof body?.token === 'string' && body.token.trim()) return body.token.trim()
  test.skip(true, 'A second development identity is unavailable')
  throw new Error('Second identity required')
}

type StoredRecord = CreatedRecord & { version: number }

export async function getRecord(client: AuthClient, sheetId: string, recordId: string): Promise<StoredRecord> {
  const path = `/api/multitable/records/${encodeURIComponent(recordId)}?sheetId=${encodeURIComponent(sheetId)}`
  const { data } = await client.get<{ record: StoredRecord }>(path)
  return requireValue(data?.record, 'stored record')
}

export async function patchRecord(
  client: AuthClient, sheetId: string, recordId: string, fieldId: string, value: unknown, expectedVersion: number,
): Promise<void> {
  await client.post('/api/multitable/patch', {
    sheetId,
    changes: [{ recordId, fieldId, value, expectedVersion }],
  })
}

export async function trackRequests(page: Page, path: string, method: string) {
  let count = 0
  let onHold: (() => void) | undefined
  let release: (() => void) | undefined
  await page.route(url => url.pathname === path || url.pathname === `${path}/`, async (route) => {
    if (route.request().method() === method) {
      count++
      if (onHold) {
        const arrived = onHold
        onHold = undefined
        await new Promise<void>((resume) => {
          release = resume
          arrived()
        })
      }
    }
    await route.continue()
  })
  return {
    count: () => count,
    holdNext: () => new Promise<void>((resolve) => { onHold = resolve }),
    release: () => release?.(),
  }
}

export async function captureEditingCells(cells: Locator) {
  const path = test.info().outputPath('editing-cells.png')
  await cells.screenshot({ path, animations: 'disabled' })
  await test.info().attach('editing-cells', { path, contentType: 'image/png' })
}

export async function pinEditingLocale(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('metasheet_locale', 'en'))
}

export async function createEditingClient(request: APIRequestContext) {
  for (const base of [FE_BASE_URL, API_BASE_URL]) {
    const url = new URL(base)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.origin !== base) {
      throw new Error('Editing tests require a local origin')
    }
  }
  await ensureServersReachable(request)
  const token = await resolveE2EAuthToken(request)
  const client = makeAuthClient(request, token)
  return { token, client }
}

export async function seedEditingGrid(page: Page, request: APIRequestContext, browserRole: 'seed' | 'editor' = 'seed') {
  const { token, client } = await createEditingClient(request)
  const label = uniqueLabel('editing')
  const base = await createBase(client, label)
  const { id: sheetId } = await createSheet(client, base.id, label)
  const { id: text } = await createField(client, sheetId, 'Title', 'string')
  const { id: number } = await createField(client, sheetId, 'Amount', 'number')
  const { id: date } = await createField(client, sheetId, 'Date', 'date')
  const { id: attachment } = await createField(client, sheetId, 'Files', 'attachment')
  // A stable cell identifies the row even when its title is being edited.
  const key = await createField(client, sheetId, 'Reference', 'string')
  const view = await createView(client, sheetId, label, 'grid')
  const { id: a } = await createRecord(client, sheetId, {
    [text]: 'Alpha', [number]: 1, [date]: '2026-01-01', [key.id]: 'Row A',
  })
  const { id: b } = await createRecord(client, sheetId, {
    [text]: 'Beta', [number]: 2, [date]: '2026-01-02', [key.id]: 'Row B',
  })
  const references = { [a]: 'Row A', [b]: 'Row B' }
  const fields = { [text]: 'Title', [number]: 'Amount', [date]: 'Date', [attachment]: 'Files' }
  const row = (id: string) => page.locator('.meta-grid__row').filter({
    has: page.getByRole('gridcell', { name: 'Reference' }).filter({ hasText: references[id] }),
  })
  const cell = (id: string, field: string) => row(id).getByRole('gridcell', { name: fields[field], exact: true })

  // Only the fixture owner can change the sheet's read rules. Keep that token out of the editor page.
  let browserToken = token
  if (browserRole === 'editor') {
    const userId = uniqueLabel('editing-user')
    const perms = ['multitable:read', 'multitable:write']
    const response = await request.get(`${API_BASE_URL}/api/auth/dev-token`, {
      params: { userId, roles: 'user', perms: perms.join(',') }, maxRedirects: 0,
    })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(body.payload.roles).toEqual(['user'])
    expect(body.payload.perms).toEqual(perms)
    expect(body.payload.id === userId && typeof body.token === 'string' && !!body.token.trim()).toBe(true)
    browserToken = body.token
  }
  await pinEditingLocale(page)
  // Set storage on an inert document so the anonymous home route cannot race the grid navigation.
  await page.route(`${FE_BASE_URL}/`, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html>',
  }), { times: 1 })
  await injectTokenAndGo(page, browserToken, `/multitable/${sheetId}/${view.id}`)
  await expect(cell(a, text)).toHaveText('Alpha', { timeout: 15_000 })
  await expect(cell(b, text)).toHaveText('Beta')
  return { client, sheetId, viewId: view.id, a, b, text, number, date, attachment, token, row, cell }
}
