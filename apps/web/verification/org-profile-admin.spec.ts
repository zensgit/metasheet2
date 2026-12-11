/**
 * Logged-in Chromium coverage for /admin/org-profile on the real Vue router.
 * The session is synthetic. Only the app origin is answered, and only the
 * calls these three flows need.
 */
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test'

const PROFILE_PATH = '/admin/org-profile'
const SAVED_NAME = '示例精密'
const EDITED_NAME = '北料示例'
const CONFIRMED_NAME = '已核对全称'
const LOADED_VERSION = 4

type ProfileMode = 'ready' | 'missing-org' | 'forbidden'
type ProfileCall = { method: string; search: string; body?: unknown }

function sessionToken(): string {
  const payload = btoa(JSON.stringify({ sub: 'synthetic-admin', tenantId: 'synthetic-org' }))
  return `eyJhbGciOiJub25lIn0.${payload}.signature`
}

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/')
}

async function installSession(context: BrowserContext): Promise<void> {
  await context.addInitScript((token) => {
    localStorage.setItem('auth_token', token)
    localStorage.setItem('tenantId', 'synthetic-org')
    localStorage.setItem('metasheet_locale', 'zh-CN')
  }, sessionToken())
}

async function openProfile(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  mode: ProfileMode,
): Promise<{ calls: ProfileCall[]; puts: string[]; offOrigin: string[] }> {
  if (!baseURL) throw new Error('playwright baseURL is required')
  const origin = new URL(baseURL).origin
  const calls: ProfileCall[] = []
  const puts: string[] = []
  const offOrigin: string[] = []

  await installSession(context)
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    // Origin before path: a remote /api URL is not treated as a local fixture.
    if (url.origin !== origin) {
      offOrigin.push(url.pathname)
      await route.abort()
      return
    }
    const api = isApiPath(url.pathname)
    if (api && request.method() === 'PUT') puts.push(url.pathname)

    if (url.pathname === '/api/auth/me') {
      await fulfill(route, {
        ok: true,
        data: {
          user: {
            id: 'synthetic-admin',
            tenantId: 'synthetic-org',
            features: { attendance: false, workflow: false, plm: false, mode: 'platform' },
          },
        },
      })
      return
    }
    if (url.pathname === '/api/admin/access-capabilities') {
      await fulfill(route, {
        ok: true,
        data: { isPlatformAdmin: true, canManageScope: false, delegableNamespaces: [] },
      })
      return
    }
    if (url.pathname === '/api/admin/org-profile') {
      const method = request.method()
      if (method === 'PUT') {
        calls.push({
          method,
          search: url.search,
          body: JSON.parse(request.postData() ?? 'null') as unknown,
        })
        await fulfill(route, {
          ok: true,
          data: {
            orgId: 'synthetic-org',
            name: CONFIRMED_NAME,
            shortName: null,
            version: LOADED_VERSION + 1,
          },
        })
        return
      }
      calls.push({ method, search: url.search })
      if (mode === 'missing-org') {
        await fulfill(route, { ok: false, error: { code: 'SESSION_ORG_REQUIRED' } }, 409)
        return
      }
      if (mode === 'forbidden') {
        await fulfill(route, { ok: false, error: { code: 'FORBIDDEN' } }, 403)
        return
      }
      await fulfill(route, {
        ok: true,
        data: {
          orgId: 'synthetic-org',
          name: SAVED_NAME,
          shortName: '简称',
          version: LOADED_VERSION,
          suggestedName: null,
        },
      })
      return
    }
    if (api) {
      await route.abort()
      return
    }
    await route.continue()
  })

  await page.goto(PROFILE_PATH)
  await expect(page.getByTestId('org-profile-page')).toBeVisible()
  return { calls, puts, offOrigin }
}

test('synthetic admin sees the saved name, saves once, and sees the confirmed result', async ({ page, context, baseURL }) => {
  const { calls, puts, offOrigin } = await openProfile(page, context, baseURL, 'ready')
  const name = page.getByTestId('org-profile-name')
  const shortName = page.getByTestId('org-profile-short-name')
  await expect(name).toHaveValue(SAVED_NAME)
  await expect(shortName).toHaveValue('简称')

  await name.fill(EDITED_NAME)
  await shortName.fill('   ')
  await page.getByTestId('org-profile-save').click()

  await expect(page.getByTestId('org-profile-saved')).toHaveText('已保存')
  await expect(name).toHaveValue(CONFIRMED_NAME)
  await expect(shortName).toHaveValue('')
  expect(calls).toEqual([
    { method: 'GET', search: '' },
    {
      method: 'PUT',
      search: '',
      body: { name: EDITED_NAME, shortName: null, expectedVersion: LOADED_VERSION },
    },
  ])
  expect(puts).toEqual(['/api/admin/org-profile'])
  expect(offOrigin).toEqual([])
})

test('missing session organization stays read-only and does not save', async ({ page, context, baseURL }) => {
  const { calls, puts, offOrigin } = await openProfile(page, context, baseURL, 'missing-org')
  await expect(page.getByTestId('org-profile-readonly')).toHaveAttribute('data-readonly', 'true')
  await expect(page.getByTestId('org-profile-session-org')).toHaveText('当前会话没有选定企业，请先在右上角选择企业')
  await expect(page.getByTestId('org-profile-form')).toHaveCount(0)
  await expect(page.getByTestId('org-profile-save')).toHaveCount(0)
  expect(calls).toEqual([{ method: 'GET', search: '' }])
  expect(puts).toEqual([])
  expect(offOrigin).toEqual([])
})

test('a forbidden profile response hides the form and does not save', async ({ page, context, baseURL }) => {
  const { calls, puts, offOrigin } = await openProfile(page, context, baseURL, 'forbidden')
  await expect(page.getByTestId('org-profile-forbidden')).toContainText('你没有查看或编辑企业信息的权限')
  await expect(page.getByTestId('org-profile-form')).toHaveCount(0)
  await expect(page.getByTestId('org-profile-readonly')).toHaveCount(0)
  await expect(page.getByTestId('org-profile-save')).toHaveCount(0)
  expect(calls).toEqual([{ method: 'GET', search: '' }])
  expect(puts).toEqual([])
  expect(offOrigin).toEqual([])
})
