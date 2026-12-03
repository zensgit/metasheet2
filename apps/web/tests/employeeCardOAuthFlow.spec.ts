import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import ElementPlus from 'element-plus'
import receivedMessage from '../../../tests/fixtures/approval-employee-work-notice.json'
import type { ApprovalCardSummary } from '../src/approvals/cardDecision'
import { useAuth } from '../src/composables/useAuth'
import { useLocale } from '../src/composables/useLocale'
import { appRoutes } from '../src/router/appRoutes'
import { CARD_EN } from '../src/views/approval/approvalCardDecisionLabels'

const deliveryId = '00000000-0000-4000-8000-000000000052'
const cardToken = '2c7d67250b5aa32d1badeeacfa6ef4ea'
const employee = { id: 'synthetic-employee', role: 'user', roles: ['user'], permissions: [] }
const issuedSession = 'synthetic-employee-session'
const authorizationCode = 'fixture-code'
const oauthState = 'fixture-state'
const cardPath = '/m/approval-decision'
const callbackPath = '/login/dingtalk/callback'
const cta = new URL(receivedMessage.action_card.single_url)
const deliveredPath = cta.pathname + cta.search
const deliveryApi = '/api/approval-card-deliveries/' + deliveryId
const title = 'Synthetic employee approval'

function summary(acted: boolean): ApprovalCardSummary {
  return {
    deliveryId,
    cardState: acted ? 'acted' : 'sent',
    sendStatus: 'sent',
    nodeKey: 'review',
    recipientUserId: employee.id,
    viewerIsRecipient: true,
    actionable: !acted,
    approval: {
      instanceId: 'synthetic-request', title, requestNo: 'TEST-52',
      status: acted ? 'approved' : 'pending', currentNodeKey: acted ? null : 'review', rejectCommentRequired: true,
    },
    actedAction: acted ? 'approve' : null,
    actedAt: acted ? '2000-01-01T00:00:00Z' : null,
  }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

function installSyntheticServices() {
  let redirect: string | null = null
  let sessionIssued = false
  let approved = false
  const events: string[] = []
  const unexpected: string[] = []
  function rejected(reason: string, status: number) {
    unexpected.push(reason)
    return json({}, status)
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    const method = init?.method ?? 'GET'
    const bearer = new Headers(init?.headers).get('authorization')
    if (method === 'GET' && url.pathname === '/api/auth/dingtalk/launch') {
      const target = url.searchParams.get('redirect')
      if (target !== deliveredPath || bearer || sessionIssued) return rejected('invalid launch', 400)
      redirect = target
      events.push('launch')
      // A same-document fragment stands in for the provider redirect, without leaving jsdom.
      return json({ success: true, data: { url: '#state=' + oauthState } })
    }
    if (method === 'POST' && url.pathname === '/api/auth/dingtalk/callback') {
      const body = JSON.parse(String(init?.body))
      if (!redirect || body.code !== authorizationCode || body.state !== oauthState || bearer || sessionIssued) {
        return rejected('invalid callback', 403)
      }
      events.push('callback')
      sessionIssued = true
      return json({ success: true, data: {
        mode: 'login', token: issuedSession, user: employee, features: { mode: 'platform' }, redirectPath: redirect,
      } })
    }
    if (url.pathname === deliveryApi || url.pathname === deliveryApi + '/actions') {
      if (!sessionIssued || bearer !== 'Bearer ' + issuedSession) return rejected('wrong employee session', 403)
      if (method === 'GET' && url.pathname === deliveryApi && url.searchParams.get('t') === cardToken) {
        events.push(approved ? 'read-acted' : 'read-pending')
        return json({ ok: true, data: summary(approved) })
      }
      if (method === 'POST' && url.pathname === deliveryApi + '/actions') {
        events.push('submit')
        const body = JSON.parse(String(init?.body))
        if (approved || body.t !== cardToken || body.decision !== 'approve') return rejected('invalid decision', 409)
        approved = true
        return json({ ok: true, data: summary(approved) })
      }
    }
    if (method === 'GET' && url.pathname === '/api/plugins') return json({ data: [] })
    if (method === 'GET' && url.pathname === '/api/auth/me' && sessionIssued && bearer === 'Bearer ' + issuedSession) {
      return json({ success: true, data: { user: employee, features: { mode: 'platform' } } })
    }
    return rejected(method + ' ' + url.pathname, 404)
  }))
  return { events, unexpected }
}

let app: App | null = null
let host: HTMLDivElement | null = null
function closePage() {
  app?.unmount()
  host?.remove()
  app = null
  host = null
}

async function openReceivedCard() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: appRoutes.filter((route) => route.path === cardPath || route.path === callbackPath),
  })
  await router.push(deliveredPath)
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(RouterView) })
  app.use(ElementPlus)
  app.use(router)
  app.mount(host)
  await router.isReady()
  return { router, page: host }
}

beforeEach(() => {
  vi.stubEnv('DEV', false)
  vi.stubEnv('PROD', true)
})

afterEach(() => {
  closePage()
  useAuth().clearToken()
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState({}, '', '/')
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('returns an employee to the received card after QR login and shows the approved outcome on reopen', async () => {
  localStorage.clear()
  sessionStorage.clear()
  useLocale().setLocale('en')
  expect(receivedMessage.msgtype).toBe('action_card')
  expect(cta.pathname).toBe(cardPath)
  expect([...cta.searchParams]).toEqual([['d', deliveryId], ['t', cardToken]])
  const service = installSyntheticServices()
  const { router, page } = await openReceivedCard()
  await vi.waitFor(() => expect(window.location.hash).toBe('#state=' + oauthState))
  expect(service.events).toEqual(['launch'])
  expect(useAuth().getToken()).toBeNull()

  // This is the sole provider simulation. The application handles code exchange and navigation.
  const state = new URLSearchParams(window.location.hash.slice(1)).get('state')
  await router.push({ path: callbackPath, query: { code: authorizationCode, state } })
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-title"]')?.textContent).toBe(title))
  expect(router.currentRoute.value.fullPath).toBe(deliveredPath)
  expect(useAuth().getToken()).toBe(issuedSession)
  expect(await useAuth().getCurrentUserId()).toBe(employee.id)
  expect(service.events).toEqual(['launch', 'callback', 'read-pending'])

  const approve = page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!
  expect(approve.disabled).toBe(false)
  approve.click()
  const terminal = 'This task has already been handled (Approve).'
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-stale"]')?.textContent).toContain(terminal))
  expect(page.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
  expect(service.events).toEqual(['launch', 'callback', 'read-pending', 'submit'])

  closePage()
  const reopened = await openReceivedCard()
  await vi.waitFor(() => expect(reopened.page.querySelector('[data-testid="card-decision-stale"]')?.textContent).toContain(terminal))
  expect(reopened.page.querySelector('[data-testid="card-decision-title"]')?.textContent).toBe(title)
  expect(reopened.page.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
  expect(reopened.page.querySelector('[data-testid="card-decision-reject"]')).toBeNull()
  expect(service.events).toEqual(['launch', 'callback', 'read-pending', 'submit', 'read-acted'])
  expect(service.unexpected).toEqual([])
}, 30_000)

it('clears the cached employee when the received card rejects their session', async () => {
  const auth = useAuth()
  auth.setToken(issuedSession)
  auth.primeSession({ data: { user: employee } })
  expect(auth.getCurrentUser()?.id).toBe(employee.id)
  expect(await auth.getCurrentUserId()).toBe(employee.id)

  const requests: [string, string, string | null][] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    requests.push([init?.method ?? 'GET', url.pathname + url.search, new Headers(init?.headers).get('authorization')])
    return json({ ok: false, error: { code: 'UNAUTHORIZED' } }, 401)
  }))

  const { router, page } = await openReceivedCard()
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-launch"]')).not.toBeNull())
  expect(auth.getToken()).toBeNull()
  expect(auth.getCurrentUser()).toBeNull()
  expect(await auth.getCurrentUserId()).toBeNull()
  expect(router.currentRoute.value.fullPath).toBe(deliveredPath)
  expect(requests).toEqual([['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession]])
})

it.each(['offline', 503, 408, 429] as const)('keeps a cold-cache employee session during %s and verifies it after retry', async failure => {
  const auth = useAuth()
  auth.clearToken()
  localStorage.clear()
  sessionStorage.clear()
  auth.setToken(issuedSession)
  useLocale().setLocale('en')
  const requests: string[] = []
  let available = false
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    const method = init?.method ?? 'GET'
    requests.push(method + ' ' + url.pathname)
    if (url.pathname === '/api/auth/me') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + issuedSession)
      if (!available && failure === 'offline') throw new TypeError('offline')
      if (!available && typeof failure === 'number') return json({}, failure)
      return json({ success: true, data: { user: employee } })
    }
    if (url.pathname === deliveryApi && method === 'GET') return json({ success: true, data: summary(false) })
    return json({}, 503)
  }))
  expect(auth.getCurrentUser()).toBeNull()
  const { page, router } = await openReceivedCard()
  await vi.waitFor(() => expect(page.querySelector('button[data-testid="card-decision-retry"]')).not.toBeNull(), { timeout: 2500 })
  expect(auth.getToken()).toBe(issuedSession)
  expect(page.querySelector('[data-testid="card-decision-load-error"]')).not.toBeNull()
  expect(page.querySelector('[data-testid="card-decision-launch"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
  expect(requests).toEqual(['GET /api/auth/me'])
  available = true
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-title"]')?.textContent).toBe(title), { timeout: 2500 })
  expect(router.currentRoute.value.fullPath).toBe(deliveredPath)
  expect(await auth.getCurrentUserId()).toBe(employee.id)
  expect(page.querySelector('button[data-testid="card-decision-approve"]')).not.toBeNull()
  expect(requests).toEqual(['GET /api/auth/me', 'GET /api/auth/me', 'GET ' + deliveryApi])
}, 20000)

it('starts DingTalk sign-in on the first cold-cache identity lookup returning 403', async () => {
  const auth = useAuth()
  auth.clearToken()
  localStorage.clear()
  sessionStorage.clear()
  auth.setToken(issuedSession)
  expect(auth.getCurrentUser()).toBeNull()
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    requests.push(url.pathname)
    if (url.pathname === '/api/auth/me') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + issuedSession)
      return json({}, 403)
    }
    if (url.pathname === '/api/auth/dingtalk/launch') {
      expect(url.searchParams.get('redirect')).toBe(deliveredPath)
      return json({ success: true, data: { url: '#state=' + oauthState } })
    }
    throw new Error('Unexpected request: ' + url.pathname)
  }))

  const { page } = await openReceivedCard()
  await vi.waitFor(() => expect(window.location.hash).toBe('#state=' + oauthState))
  await nextTick()
  expect(page.querySelector('[data-testid="card-decision-load-error"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-retry"]')).toBeNull()
  expect(requests).toEqual(['/api/auth/me', '/api/auth/dingtalk/launch'])
})

it.each([
  { status: 401, priorLaunch: false },
  { status: 403, priorLaunch: false },
  { status: 401, priorLaunch: true },
  { status: 403, priorLaunch: true },
])('clears the temporary error on retry $status with prior DingTalk launch $priorLaunch', async ({ status, priorLaunch }) => {
  const auth = useAuth()
  auth.clearToken()
  localStorage.clear()
  sessionStorage.clear()
  useLocale().setLocale('en')
  let identityStatus = 503
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    requests.push(url.pathname)
    if (url.pathname === '/api/auth/me') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + issuedSession)
      return json({}, identityStatus)
    }
    if (url.pathname === '/api/auth/dingtalk/launch') {
      expect(url.searchParams.get('redirect')).toBe(deliveredPath)
      return json({ success: true, data: { url: '#state=' + oauthState } })
    }
    throw new Error('Unexpected request: ' + url.pathname)
  }))

  if (priorLaunch) {
    await openReceivedCard()
    await vi.waitFor(() => expect(window.location.hash).toBe('#state=' + oauthState))
    expect(requests).toEqual(['/api/auth/dingtalk/launch'])
    closePage()
    window.history.replaceState({}, '', '/')
  }
  auth.setToken(issuedSession)
  expect(auth.getCurrentUser()).toBeNull()
  const { page } = await openReceivedCard()
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-retry"]')).not.toBeNull())
  expect(page.querySelector('[data-testid="card-decision-load-error"]')).not.toBeNull()
  expect(auth.getToken()).toBe(issuedSession)
  identityStatus = status
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()

  if (priorLaunch) {
    await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-launch"]')).not.toBeNull())
    const manualLogin = page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-launch"]')!
    expect(manualLogin.textContent).toContain('DingTalk')
    expect(manualLogin.disabled).toBe(false)
    expect(window.location.hash).toBe('')
    expect(requests).toEqual(['/api/auth/dingtalk/launch', '/api/auth/me', '/api/auth/me'])
  } else {
    await vi.waitFor(() => expect(window.location.hash).toBe('#state=' + oauthState))
    expect(requests).toEqual(['/api/auth/me', '/api/auth/me', '/api/auth/dingtalk/launch'])
  }
  await nextTick()
  expect(page.querySelector('[data-testid="card-decision-load-error"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-retry"]')).toBeNull()
})

function deferredResponse() {
  let resolve!: (response: Response) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function prepareCardSession(respond: (method: string, path: string) => Response | Promise<Response>, session = issuedSession) {
  useAuth().clearToken()
  localStorage.clear()
  sessionStorage.clear()
  useLocale().setLocale('en')
  useAuth().setToken(session)
  useAuth().primeSession({ data: { user: employee } })
  const requests: [string, string, string | null][] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    const method = init?.method ?? 'GET'
    requests.push([method, url.pathname + url.search, new Headers(init?.headers).get('authorization')])
    return respond(method, url.pathname)
  }))
  return requests
}

function replaceStoredSession(session: string) {
  // Another tab writes shared storage without notifying this page's auth singleton.
  localStorage.setItem('auth_token', session)
  localStorage.setItem('jwt', session)
}

async function enterCardDraft(page: HTMLDivElement) {
  await vi.waitFor(() => expect(page.querySelector('textarea')).not.toBeNull())
  const field = page.querySelector<HTMLTextAreaElement>('textarea')!
  field.value = 'Synthetic employee draft'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

async function expectChangedSession(page: HTMLDivElement, session: string) {
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-load-error"]')?.textContent).toContain(CARD_EN.sessionChanged))
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(page.querySelector('textarea')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-title"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-reject"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-submit-error"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-stale"]')).toBeNull()
  expect(page.querySelector('[data-testid="card-decision-launch"]')).toBeNull()
  expect(page.textContent).not.toContain(CARD_EN.notRecipient)
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomeUnconfirmed)
  expect(localStorage.getItem('auth_token')).toBe(session)
  expect(localStorage.getItem('jwt')).toBe(session)
  expect(page.querySelector('button[data-testid="card-decision-retry"]')).not.toBeNull()
}

it.each([503, 'offline', 400, 200] as const)('discards a decision response after another employee signs in (%s)', async result => {
  const post = deferredResponse()
  const replacement = 'synthetic-replacement-session'
  let readCount = 0
  const requests = prepareCardSession((method, path) => {
    if (path === deliveryApi && method === 'GET') {
      readCount += 1
      return json({ data: readCount === 1 ? summary(false) : { ...summary(result === 200), viewerIsRecipient: false } })
    }
    if (path === deliveryApi + '/actions' && method === 'POST') return post.promise
    return json({}, 503)
  })
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  replaceStoredSession(replacement)
  if (result === 'offline') post.reject(new TypeError('Failed to fetch'))
  else post.resolve(json(result === 503 ? {} : { data: summary(result === 200) }, result))

  await expectChangedSession(page, replacement)
  const beforeRetry = [
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession],
    ['POST', deliveryApi + '/actions', 'Bearer ' + issuedSession],
  ]
  expect(requests).toEqual(beforeRetry)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  if (result === 200) {
    await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-stale"]')?.textContent).toContain('already been handled'))
    expect(page.querySelector('textarea')).toBeNull()
    expect(page.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
    expect(page.querySelector('[data-testid="card-decision-reject"]')).toBeNull()
  } else {
    await vi.waitFor(() => expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(''))
    expect(page.textContent).toContain(CARD_EN.notRecipient)
  }
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
  expect(page.querySelector('[data-testid="card-decision-submit-error"]')).toBeNull()
  expect(requests).toEqual([...beforeRetry, ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + replacement]])
})

it.each(['recovery', 'initial'] as const)('discards a %s read when its session changes before the response', async phase => {
  const read = deferredResponse()
  let readCount = 0
  const requests = prepareCardSession((method, path) => {
    if (path === deliveryApi && method === 'GET') {
      readCount += 1
      return phase === 'initial' || readCount > 1 ? read.promise : json({ data: summary(false) })
    }
    return json({}, 503)
  })
  const { page } = await openReceivedCard()
  if (phase === 'recovery') {
    await enterCardDraft(page)
    page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  }
  await vi.waitFor(() => expect(readCount).toBe(phase === 'initial' ? 1 : 2))
  const replacement = 'synthetic-replacement-session'
  replaceStoredSession(replacement)
  read.resolve(json({ data: summary(false) }))
  await expectChangedSession(page, replacement)
  const get = ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession]
  expect(requests).toEqual(phase === 'initial' ? [get] : [get, ['POST', deliveryApi + '/actions', 'Bearer ' + issuedSession], get])
})

it('discards a failed recovery read after its session changes', async () => {
  const read = deferredResponse()
  let readCount = 0
  const requests = prepareCardSession((method, path) => {
    if (path === deliveryApi && method === 'GET') {
      readCount += 1
      if (readCount === 2) return read.promise
      return json({ data: { ...summary(false), viewerIsRecipient: readCount === 1 } })
    }
    return json({}, 503)
  })
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await vi.waitFor(() => expect(readCount).toBe(2))
  const replacement = 'synthetic-replacement-session'
  replaceStoredSession(replacement)
  read.resolve(json({}, 503))

  await expectChangedSession(page, replacement)
  const beforeRetry = [
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession],
    ['POST', deliveryApi + '/actions', 'Bearer ' + issuedSession],
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession],
  ]
  expect(requests).toEqual(beforeRetry)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  await vi.waitFor(() => expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(''))
  expect(page.textContent).toContain(CARD_EN.notRecipient)
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
  expect(requests).toEqual([...beforeRetry, ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + replacement]])
})

it('requires a manual read after the same employee renews their token during a decision', async () => {
  const session = (version: number) => 'eyJhbGciOiJub25lIn0.' + btoa(JSON.stringify({ sub: employee.id, version })) + '.fixture'
  const previous = session(1)
  const renewed = session(2)
  const post = deferredResponse()
  const requests = prepareCardSession((method) => method === 'POST' ? post.promise : json({ data: summary(false) }), previous)
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  replaceStoredSession(renewed)
  post.resolve(json({}, 503))
  await expectChangedSession(page, renewed)
  const beforeRetry = [
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + previous],
    ['POST', deliveryApi + '/actions', 'Bearer ' + previous],
  ]
  expect(requests).toEqual(beforeRetry)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  await vi.waitFor(() => expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(''))
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
  expect(requests).toEqual([...beforeRetry, ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + renewed]])
})

it('reconciles an uncertain decision with the same session and keeps its draft', async () => {
  const requests = prepareCardSession((method) => method === 'POST' ? json({}, 503) : json({ data: summary(false) }))
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await vi.waitFor(() => expect(page.textContent).toContain(CARD_EN.decisionOutcomePending))
  expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Synthetic employee draft')
  expect(page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')?.disabled).toBe(false)
  expect(requests).toEqual([
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession],
    ['POST', deliveryApi + '/actions', 'Bearer ' + issuedSession],
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession],
  ])
})

it('refuses to submit a draft after the session that read the card has changed', async () => {
  const requests = prepareCardSession(() => json({ data: summary(false) }))
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  const replacement = 'synthetic-replacement-session'
  replaceStoredSession(replacement)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await expectChangedSession(page, replacement)
  const beforeRetry = [['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + issuedSession]]
  expect(requests).toEqual(beforeRetry)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  await vi.waitFor(() => expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(''))
  expect(requests).toEqual([...beforeRetry, ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + replacement]])
})

it.each([
  { name: 'X1 another employee', changed: true, renewed: false, retryFails: false },
  { name: 'X1b another employee after a failed retry', changed: true, renewed: false, retryFails: true },
  { name: 'same employee with a renewed token', changed: true, renewed: true, retryFails: false },
  { name: 'X3 the unchanged session', changed: false, renewed: false, retryFails: false },
])('binds drafts and uncertain outcomes to the session on manual retry: $name', async ({ changed, renewed, retryFails }) => {
  const session = (version: number) => 'eyJhbGciOiJub25lIn0.' + btoa(JSON.stringify({ sub: employee.id, version })) + '.fixture'
  const previous = renewed ? session(1) : issuedSession
  const replacement = renewed ? session(2) : 'synthetic-replacement-session'
  const current = changed ? replacement : previous
  const viewerIsRecipient = !changed || renewed
  prepareCardSession(() => json({}), previous)
  const requests: [string, string, string | null][] = []
  const bodies: unknown[] = []
  let readCount = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin)
    const method = init?.method ?? 'GET'
    requests.push([method, url.pathname + url.search, new Headers(init?.headers).get('authorization')])
    if (method === 'POST' && url.pathname === deliveryApi + '/actions') {
      bodies.push(JSON.parse(String(init?.body)))
      return bodies.length === 1 ? json({}, 503) : json({}, 409)
    }
    if (method === 'GET' && url.pathname === deliveryApi) {
      readCount += 1
      if (readCount === 2 || (retryFails && readCount === 3)) {
        return json({ error: { code: 'UNAVAILABLE', message: 'Synthetic lookup unavailable' } }, 503)
      }
      return json({ data: { ...summary(false), viewerIsRecipient: readCount === 1 || viewerIsRecipient } })
    }
    return json({}, 503)
  }))
  const { page } = await openReceivedCard()
  await enterCardDraft(page)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!.click()
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-load-error"]')?.textContent).toContain(CARD_EN.decisionOutcomeUnconfirmed))
  expect(page.querySelector('button[data-testid="card-decision-retry"]')).not.toBeNull()
  const beforeRetry = [
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + previous],
    ['POST', deliveryApi + '/actions', 'Bearer ' + previous],
    ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + previous],
  ]
  expect(requests).toEqual(beforeRetry)
  expect(bodies).toEqual([{ t: cardToken, decision: 'approve', comment: 'Synthetic employee draft' }])
  if (changed) replaceStoredSession(replacement)
  page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  const retryRead = ['GET', deliveryApi + '?t=' + cardToken, 'Bearer ' + current]
  if (retryFails) {
    await nextTick()
    await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-load-error"]')?.textContent).toContain('Synthetic lookup unavailable'))
    expect(page.textContent).not.toContain(CARD_EN.decisionOutcomeUnconfirmed)
    expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
    expect(requests).toEqual([...beforeRetry, retryRead])
    page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-retry"]')!.click()
  }
  await vi.waitFor(() => expect(page.querySelector('textarea')).not.toBeNull())
  expect(page.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(changed ? '' : 'Synthetic employee draft')
  expect(page.textContent).not.toContain(CARD_EN.decisionOutcomeUnconfirmed)
  if (changed) expect(page.textContent).not.toContain(CARD_EN.decisionOutcomePending)
  else expect(page.textContent).toContain(CARD_EN.decisionOutcomePending)
  if (viewerIsRecipient) expect(page.textContent).not.toContain(CARD_EN.notRecipient)
  else expect(page.textContent).toContain(CARD_EN.notRecipient)
  expect(page.querySelector('[data-testid="card-decision-submit-error"]')).toBeNull()
  const afterRetry = [...beforeRetry, retryRead, ...(retryFails ? [retryRead] : [])]
  expect(requests).toEqual(afterRetry)
  expect(bodies).toHaveLength(1)
  const approve = page.querySelector<HTMLButtonElement>('button[data-testid="card-decision-approve"]')!
  expect(approve.disabled).toBe(false)
  approve.click()
  await vi.waitFor(() => expect(page.querySelector('[data-testid="card-decision-submit-error"]')).not.toBeNull())
  expect(requests).toEqual([...afterRetry, ['POST', deliveryApi + '/actions', 'Bearer ' + current]])
  expect(bodies).toEqual([
    { t: cardToken, decision: 'approve', comment: 'Synthetic employee draft' },
    { t: cardToken, decision: 'approve', ...(changed ? {} : { comment: 'Synthetic employee draft' }) },
  ])
})
