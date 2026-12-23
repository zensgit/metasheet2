/**
 * A-3 decision page (one-tap lock #3594 §5) — view behavior + the no-raw-/actions tripwire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { createNetworkUnavailableError } from '../src/utils/networkErrors'
import { createApp, defineComponent, h, type App as VueApp } from 'vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

let routeQuery: Record<string, string> = {}
vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRoute: () => ({
      query: routeQuery,
      params: {},
      path: '/m/approval-decision',
      fullPath: `/m/approval-decision${Object.keys(routeQuery).length ? `?${new URLSearchParams(routeQuery).toString()}` : ''}`,
      meta: {},
    }),
  }
})

const apiFetchMock = vi.fn()
vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let mockUserId: string | null = 'user_a'
let mockSessionToken: string | null = 'employee-session'
const getCurrentUserId = vi.fn(async (): Promise<string | null> => mockUserId)
const clearToken = vi.fn(() => {
  mockSessionToken = null
  mockUserId = null
})
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId,
    bootstrapSession: vi.fn(async () => ({ ok: false, status: 403, payload: null })),
    getCurrentUser: () => mockUserId ? { id: mockUserId } : null,
    getToken: () => mockSessionToken,
    clearToken,
  }),
}))

import ApprovalCardDecisionView from '../src/views/approval/ApprovalCardDecisionView.vue'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

// Cross a real macrotask boundary so fixed microtask/nextTick flushes cannot pass these waits by luck.
async function delayedJsonResponse(data: unknown, status = 200): Promise<Response> {
  await new Promise((resolve) => setTimeout(resolve, 25))
  return jsonResponse(data, status)
}

function summaryFixture(overrides: Record<string, unknown> = {}) {
  return {
    deliveryId: 'del_1',
    cardState: 'sent',
    sendStatus: 'sent',
    nodeKey: 'approval_1',
    recipientUserId: 'user_a',
    viewerIsRecipient: true,
    actionable: true,
    approval: {
      instanceId: 'apv_1',
      title: '出差报销',
      requestNo: 'AP-1001',
      status: 'pending',
      currentNodeKey: 'approval_1',
      rejectCommentRequired: true,
    },
    actedAction: null,
    actedAt: null,
    ...overrides,
  }
}

const stub = (name: string, tag = 'div') => defineComponent({
  name,
  props: {
    title: { type: String, default: undefined },
    type: { type: String, default: undefined },
    modelValue: { type: String, default: undefined },
    loading: Boolean,
    disabled: Boolean,
  },
  emits: ['update:modelValue', 'click'],
  render() {
    if (name === 'ElInput') {
      return h('textarea', {
        value: this.modelValue as string,
        onInput: (e: Event) => this.$emit('update:modelValue', (e.target as HTMLTextAreaElement).value),
      })
    }
    if (name === 'ElButton') {
      return h('button', {
        disabled: this.disabled || undefined,
        onClick: (e: Event) => this.$emit('click', e),
      }, this.$slots.default?.())
    }
    return h(tag, { 'data-stub': name, 'data-title': this.title ?? '' }, [this.title ?? '', this.$slots.default?.()])
  },
})

const UI_WAIT_OPTIONS = { timeout: 5_000, interval: 10 }

// O-8 / F8-1: the approval member surfaces follow the shell locale (useLocale); this suite asserts
// their zh-CN copy, so pin zh-CN before every test (a describe that needs English sets it itself).
beforeEach(() => {
  useLocale().setLocale('zh-CN')
  mockSessionToken = 'employee-session'
  getCurrentUserId.mockReset().mockImplementation(async () => mockUserId)
  clearToken.mockClear()
})

describe('ApprovalCardDecisionView (A-3)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let savedLocation: Location | null = null

  function unmountView() {
    app?.unmount()
    container?.remove()
    app = null
    container = null
  }

  async function waitForElement<T extends Element>(selector: string): Promise<T> {
    let element: T | null = null
    await vi.waitFor(() => {
      element = container?.querySelector<T>(selector) ?? null
      expect(element).not.toBeNull()
    }, UI_WAIT_OPTIONS)
    return element!
  }

  async function waitForUi(assertion: () => void): Promise<void> {
    await vi.waitFor(assertion, UI_WAIT_OPTIONS)
  }

  function stubWindowLocation(href: string) {
    savedLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...savedLocation, href },
    })
  }

  function restoreWindowLocation() {
    if (!savedLocation) return
    Object.defineProperty(window, 'location', { configurable: true, value: savedLocation })
    savedLocation = null
  }

  async function mountView() {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ApprovalCardDecisionView)
    for (const name of ['ElAlert', 'ElInput', 'ElButton']) app.component(name, stub(name))
    app.directive('loading', { mounted() {}, updated() {} })
    app.mount(container)
  }

  beforeEach(() => {
    routeQuery = { d: 'del_1', t: 'a'.repeat(32) }
    apiFetchMock.mockReset()
    mockUserId = 'user_a'
    sessionStorage.clear()
  })

  afterEach(() => {
    unmountView()
    restoreWindowLocation()
  })

  it('renders the summary and blocks 驳回 until a comment is typed (rejectCommentRequired)', async () => {
    apiFetchMock.mockImplementationOnce(() => delayedJsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()

    const title = await waitForElement('[data-testid="card-decision-title"]')
    expect(title.textContent).toBe('出差报销')
    const reject = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-reject"]')
    expect(reject.disabled).toBe(true)
    expect(container!.querySelector('[data-testid="card-decision-reject-hint"]')).toBeTruthy()

    const commentBox = container!.querySelector('[data-testid="card-decision-comment"] textarea, textarea') as HTMLTextAreaElement
    commentBox.value = '材料不全'
    commentBox.dispatchEvent(new Event('input', { bubbles: true }))
    await waitForUi(() => {
      expect((container!.querySelector('[data-testid="card-decision-reject"]') as HTMLButtonElement).disabled).toBe(false)
    })
  })

  it('PR #4046 Phase B: an actionable outcome_unknown card renders live buttons; a non-actionable one gets 已流转 — never 未成功投递', async () => {
    // The valid deep-link token only ever existed inside the delivered card, so an
    // outcome_unknown delivery whose instance is pending stays actionable server-side.
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture({ sendStatus: 'outcome_unknown' }) }))
    await mountView()
    await waitForElement('[data-testid="card-decision-approve"]')
    expect(container!.querySelector('[data-testid="card-decision-stale"]')).toBeNull()
    unmountView()

    // Non-actionable for ANOTHER reason (superseded): the accurate message is 已流转 —
    // "未成功投递" is reserved for pending/failed sends, where non-delivery is KNOWN.
    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture({ sendStatus: 'outcome_unknown', cardState: 'superseded', actionable: false }) }))
    await mountView()
    const stale = await waitForElement('[data-testid="card-decision-stale"]')
    expect(stale?.getAttribute('data-title')).toContain('已流转')
    expect(stale?.getAttribute('data-title')).not.toContain('未成功投递')
  })

  it('approve submits to the card-delivery endpoint and renders the terminal state', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: summaryFixture({ cardState: 'acted', actionable: false, actedAction: 'approve', approval: { ...summaryFixture().approval, status: 'approved' } }),
    }))

    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    await waitForUi(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))

    const calls = apiFetchMock.mock.calls.map((c) => String(c[0]))
    expect(calls[1]).toBe('/api/approval-card-deliveries/del_1/actions')
    const init = apiFetchMock.mock.calls[1][1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({ t: 'a'.repeat(32), decision: 'approve' })
    const stale = await waitForElement('[data-testid="card-decision-stale"]')
    expect(stale.getAttribute('data-title')).toContain('已处理')
  })

  it('a 409 stale response swaps in the REAL terminal summary instead of a dead form', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      error: { code: 'APPROVAL_CARD_DELIVERY_STALE', message: 'This card is no longer actionable' },
      data: summaryFixture({ cardState: 'superseded', actionable: false }),
    }, 409))

    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    await waitForElement('[data-testid="card-decision-stale"]')
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it.each(['connection lost', 'body interrupted', 'empty envelope', 'malformed error summary'])('reconciles the recorded decision after %s', async (failure) => {
    const acted = summaryFixture({ cardState: 'acted', actionable: false, actedAction: 'reject' })
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockImplementationOnce(async () => {
        if (failure === 'connection lost') throw createNetworkUnavailableError(new TypeError('Failed to fetch'))
        if (failure === 'empty envelope') return jsonResponse({})
        if (failure === 'malformed error summary') return jsonResponse({ error: { code: 'UPSTREAM_UNAVAILABLE' }, data: {} }, 503)
        return new Response(new ReadableStream({ start: controller => controller.error(new TypeError('stream closed')) }))
      })
      .mockResolvedValueOnce(jsonResponse({ data: acted }))
    await mountView()
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(3), { timeout: 1_000 })
    const terminal = await waitForElement('[data-testid="card-decision-stale"]')
    expect(terminal.getAttribute('data-title')).toContain('驳回')
    expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
    const delivery = '/api/approval-card-deliveries/del_1'
    const read = [delivery + '?t=' + routeQuery.t, 'GET']
    expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      read, [delivery + '/actions', 'POST'], read,
    ])
  })

  it.each(['503', 'unreadable body'])('keeps an uncertain decision read-only after a failed lookup (%s)', async (readFailure) => {
    const unavailable = () => jsonResponse({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Synthetic outage' } }, 503)
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(readFailure === '503' ? unavailable() : new Response('{'))
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
    await mountView()
    const field = await waitForElement<HTMLTextAreaElement>('textarea')
    field.value = '请补充附件'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const reject = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-reject"]')
    reject.click()
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(3), { timeout: 1_000 })
    const retry = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-retry"]')
    expect(container!.textContent).toMatch(/(结果|状态).*(未确认|尚未确认|无法确认|未能确认)|无法确认.*(结果|状态)/)
    expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
    expect(container!.querySelector('[data-testid="card-decision-reject"]')).toBeNull()
    retry.click()
    const pending = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-reject"]')
    expect(pending.disabled).toBe(false)
    expect(container!.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('请补充附件')
    const delivery = '/api/approval-card-deliveries/del_1'
    const read = [delivery + '?t=' + routeQuery.t, 'GET']
    expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      read, [delivery + '/actions', 'POST'], read, read,
    ])
  })

  it('makes the central cancel-round refusal non-actionable, replaces its server message, and guards submit', async () => {
    const serverMessage = 'Synthetic central cancel-round refusal'
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({
        error: { code: 'ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED', message: serverMessage },
      }, 409))
    await mountView()
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    const reject = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-reject"]')
    approve.click()

    const error = await waitForElement('[data-testid="card-decision-submit-error"]')
    expect(error.getAttribute('data-title')).toBe('请在应用内处理')
    expect(container!.textContent).not.toContain(serverMessage)
    expect(approve.disabled).toBe(true)
    expect(reject.disabled).toBe(true)
    approve.disabled = false
    reject.disabled = false
    approve.click()
    reject.click()
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([400, 403])('keeps a definitive action refusal (%i) on the form without rereading', async (status) => {
    const message = 'Synthetic decision refusal'
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'ACTION_DENIED', message } }, status))
    await mountView()
    const field = await waitForElement<HTMLTextAreaElement>('textarea')
    field.value = 'Synthetic comment'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    const reject = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-reject"]')
    await waitForUi(() => expect(reject.disabled).toBe(false))
    approve.click()
    const error = await waitForElement('[data-testid="card-decision-submit-error"]')
    expect(error.getAttribute('data-title')).toBe(message)
    expect(approve.disabled).toBe(false)
    expect(reject.disabled).toBe(false)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it('missing d/t query renders an invalid-link error without calling the api', async () => {
    routeQuery = {}
    await mountView()
    const error = await waitForElement('[data-testid="card-decision-load-error"]')
    expect(error.getAttribute('data-title')).toContain('链接无效')
    expect(container!.querySelector('[data-testid="card-decision-retry"]')).toBeNull()
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it.each([
    { status: 408, code: 'REQUEST_TIMEOUT', retryable: true },
    { status: 429, code: 'RATE_LIMITED', retryable: true },
    { status: 503, code: 'SERVICE_UNAVAILABLE', retryable: true },
    { status: 403, code: 'ACCESS_DENIED', retryable: false },
    { status: 404, code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND', retryable: false },
  ])('offers manual summary retry only for recoverable responses ($status)', async ({ status, code, retryable }) => {
    const message = 'Synthetic delivery service response'
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ error: { code, message } }, status))
    await mountView()
    const alert = await waitForElement('[data-testid="card-decision-load-error"]')
    expect(alert.getAttribute('data-title')).toBe(status === 404 ? '链接无效或已失效。' : message)
    const retry = container!.querySelector('[data-testid="card-decision-retry"]')
    expect(Boolean(retry)).toBe(retryable)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a disconnected summary read once on demand and leaves the decision to the employee', async () => {
    apiFetchMock.mockRejectedValueOnce(createNetworkUnavailableError(new TypeError('Failed to fetch')))
    await mountView()
    await waitForElement('[data-testid="card-decision-load-error"]')
    const retry = container!.querySelector<HTMLButtonElement>('[data-testid="card-decision-retry"]')
    expect(retry?.textContent).toMatch(/重试|重新加载/)
    useLocale().setLocale('en')
    await waitForUi(() => expect(retry?.textContent).toMatch(/retry|try again|reload/i))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    apiFetchMock.mockImplementationOnce(() => delayedJsonResponse({ data: summaryFixture() }))
    retry!.click()
    retry!.click()
    const title = await waitForElement('[data-testid="card-decision-title"]')
    expect(title.textContent).toBe('出差报销')
    expect(container!.querySelector('[data-testid="card-decision-load-error"]')).toBeNull()
    const request = ['/api/approval-card-deliveries/del_1?t=' + routeQuery.t, 'GET']
    expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([request, request])
  })

  describe('employee session expires while the card is open', () => {
    const unauthorized = () => jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'Invalid token' } }, 401)

    function expiredSessionResponse() {
      // apiFetch removes the expired token before the card view receives its response.
      mockSessionToken = null
      return unauthorized()
    }

    function expectCardRequests(methods: string[]) {
      const delivery = '/api/approval-card-deliveries/del_1'
      expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.reauthenticateInPlace])).toEqual(
        methods.map(method => [method === 'GET' ? `${delivery}?t=${routeQuery.t}` : `${delivery}/actions`, method, true]),
      )
    }

    async function approveWithDraftComment() {
      const field = await waitForElement<HTMLTextAreaElement>('textarea')
      field.value = '合成审批意见'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
      approve.click()
    }

    it('offers manual DingTalk sign-in after an expired summary read and waits for another click after cancellation', async () => {
      const cardPage = `/m/approval-decision?d=del_1&t=${routeQuery.t}`
      stubWindowLocation(cardPage)
      apiFetchMock.mockImplementationOnce(expiredSessionResponse)
      await mountView()

      const signIn = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      const prompt = await waitForElement('[data-testid="card-decision-login"] p')
      expect(prompt.textContent).toBe('登录已过期，请重新登录后处理该审批待办。')
      expect(signIn.textContent).toBe('使用钉钉登录')
      useLocale().setLocale('en')
      await waitForUi(() => {
        expect(prompt.textContent).toBe('Your session has expired. Sign in again to handle this approval task.')
        expect(signIn.textContent).toBe('Sign in with DingTalk')
      })
      expect(clearToken).toHaveBeenCalledTimes(1)
      expect(window.location.href).toBe(cardPage)
      expectCardRequests(['GET'])
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#synthetic-scan' } }))
      signIn.click()
      await waitForUi(() => expect(window.location.href).toBe('#synthetic-scan'))
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
      expect(apiFetchMock.mock.calls[1][0]).toBe(`/api/auth/dingtalk/launch?redirect=${encodeURIComponent(cardPage)}`)
      expect(apiFetchMock.mock.calls[1][1].method).toBe('GET')

      unmountView()
      window.location.href = cardPage
      expect(mockSessionToken).toBeNull()
      await mountView()
      const retrySignIn = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      expect(retrySignIn.disabled).toBe(false)
      expect(container!.querySelector('[data-testid="card-decision-title"]')).toBeNull()
      expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
      expect(window.location.href).toBe(cardPage)
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
    })

    it.each(['decision', 'summary after a lost decision response'])('removes the prior card and comment on an expired %s', async phase => {
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      if (phase !== 'decision') apiFetchMock.mockRejectedValueOnce(createNetworkUnavailableError(new TypeError('Failed to fetch')))
      apiFetchMock.mockImplementationOnce(expiredSessionResponse)
      await mountView()
      await approveWithDraftComment()

      await waitForElement('[data-testid="card-decision-launch"]')
      expect(container!.textContent).not.toContain('出差报销')
      expect(container!.querySelector('textarea')).toBeNull()
      expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
      expect(clearToken).toHaveBeenCalledTimes(1)
      expectCardRequests(phase === 'decision' ? ['GET', 'POST'] : ['GET', 'POST', 'GET'])
    })

    it.each(['summary', 'decision'])('rereads only on demand when the %s receives a late 401 for a replaced session', async phase => {
      if (phase === 'decision') apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      let finishRequest!: (response: Response) => void
      const pending = new Promise<Response>(resolve => { finishRequest = resolve })
      apiFetchMock.mockReturnValueOnce(pending)
      await mountView()
      if (phase === 'decision') await approveWithDraftComment()
      const initial = phase === 'decision' ? ['GET', 'POST'] : ['GET']
      await waitForUi(() => expectCardRequests(initial))

      mockSessionToken = 'replacement-session'
      finishRequest(unauthorized())
      const retry = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-retry"]')
      expect(container!.textContent).not.toContain('出差报销')
      expect(container!.querySelector('textarea')).toBeNull()
      expect(container!.querySelector('[data-testid="card-decision-launch"]')).toBeNull()
      expectCardRequests(initial)

      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      retry.click()
      const field = await waitForElement<HTMLTextAreaElement>('textarea')
      expect(field.value).toBe('')
      expect(clearToken).not.toHaveBeenCalled()
      expect(mockSessionToken).toBe('replacement-session')
      expectCardRequests([...initial, 'GET'])
    })
  })

  describe('cold card session lookup', () => {
    async function mountWithPendingIdentity() {
      mockUserId = null
      let finish!: (id: string | null) => void
      getCurrentUserId.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      await mountView()
      expect(getCurrentUserId).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).not.toHaveBeenCalled()
      return finish
    }

    it.each([null, 'user_a'])('ignores a lookup resolving to %s after the original page unmounts', async id => {
      const finish = await mountWithPendingIdentity()
      unmountView()
      finish(id)
      await new Promise(resolve => setTimeout(resolve, 0))

      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(clearToken).not.toHaveBeenCalled()
    })

    it.each(['replacement token', 'primed session with the same token'])('waits for a manual card read after sign-in with a %s', async replacement => {
      const finish = await mountWithPendingIdentity()
      if (replacement === 'replacement token') mockSessionToken = 'new-employee-session'
      else mockUserId = 'user_a'
      finish(null)

      const retry = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-retry"]')
      expect(container!.querySelector('[data-testid="card-decision-launch"]')).toBeNull()
      expect(container!.querySelector('[data-testid="card-decision-title"]')).toBeNull()
      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(clearToken).not.toHaveBeenCalled()

      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      retry.click()
      await waitForElement('[data-testid="card-decision-title"]')
      expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
        [`/api/approval-card-deliveries/del_1?t=${routeQuery.t}`, 'GET'],
      ])
    })
  })

  it('P2: an unauthenticated deep link auto-launches DingTalk OAuth — never the generic /login', async () => {
    mockUserId = null
    mockSessionToken = null
    stubWindowLocation('http://localhost/m/approval-decision?d=del_1')
    apiFetchMock.mockImplementationOnce(() => delayedJsonResponse({ success: true, data: { url: 'https://oapi.dingtalk.com/launch/abc' } }))

    await mountView()
    await waitForUi(() => expect(window.location.href).toBe('https://oapi.dingtalk.com/launch/abc'))

    const calls = apiFetchMock.mock.calls.map((c) => String(c[0]))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/api/auth/dingtalk/launch?redirect=')
    expect(decodeURIComponent(calls[0].split('redirect=')[1])).toBe(`/m/approval-decision?d=del_1&t=${'a'.repeat(32)}`)
    expect(window.location.href).toBe('https://oapi.dingtalk.com/launch/abc')
    // no summary fetch, no /login navigation of any kind
    expect(calls.some((u) => u.includes('/api/approval-card-deliveries/'))).toBe(false)
  })

  it('P2: bounced back still unauthenticated → manual 钉钉登录 button instead of a redirect loop', async () => {
    mockUserId = null
    mockSessionToken = null
    sessionStorage.setItem('approval-card-launch-attempted:del_1', '1')
    await mountView()
    await waitForElement('[data-testid="card-decision-launch"]')
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('P2: an authenticated visit never triggers the launch flow', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()
    await waitForElement('[data-testid="card-decision-title"]')
    const calls = apiFetchMock.mock.calls.map((c) => String(c[0]))
    expect(calls.some((u) => u.includes('/api/auth/dingtalk/launch'))).toBe(false)
    expect(calls[0]).toContain('/api/approval-card-deliveries/del_1')
  })

  it('P2: a missing d/t link stays a LOCAL invalid-link error — no launch, no api call', async () => {
    mockUserId = null
    routeQuery = {}
    await mountView()
    const error = await waitForElement('[data-testid="card-decision-load-error"]')
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(error.getAttribute('data-title')).toContain('链接无效')
  })

  it('TRIPWIRE: the decision page and its api module never touch raw /api/approvals/ paths', () => {
    // Direct calls would bypass the card ledger writeback + channel attribution (lock §5 hard rule).
    const view = readFileSync(resolve(__dirname, '../src/views/approval/ApprovalCardDecisionView.vue'), 'utf8')
    const api = readFileSync(resolve(__dirname, '../src/approvals/cardDecision.ts'), 'utf8')
    for (const source of [view, api]) {
      expect(source).not.toContain("'/api/approvals/")
      expect(source).not.toContain('`/api/approvals/')
    }
    expect(api).toContain('/api/approval-card-deliveries/')
  })
})

// ---------------------------------------------------------------------------------------------
// O-8 / slice F8-1, acceptance gate 2 — English render scan of ApprovalCardDecisionView in each
// state the page can show: actionable (viewer not the recipient, comment required on reject /
// always), acted, superseded, invalid link, DingTalk sign-in unavailable, and a submit error whose
// server response carries no message (the cardDecision.ts fallback). ASCII fixtures; the whole
// container (text + every attribute value) must carry no CJK. The actionable state is also
// flipped zh-CN (Chinese appears) and back.
// ---------------------------------------------------------------------------------------------
describe('O-8 / F8-1 — ApprovalCardDecisionView English render scan', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  async function mountView() {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ApprovalCardDecisionView)
    for (const name of ['ElAlert', 'ElInput', 'ElButton']) app.component(name, stub(name))
    app.directive('loading', { mounted() {}, updated() {} })
    app.mount(container)
  }

  const asciiSummary = (overrides: Record<string, unknown> = {}) => summaryFixture({
    approval: { ...summaryFixture().approval, title: 'Travel claim' },
    ...overrides,
  })

  beforeEach(() => {
    useLocale().setLocale('en')
    routeQuery = { d: 'del_1', t: 'a'.repeat(32) }
    apiFetchMock.mockReset()
    mockUserId = 'user_a'
    sessionStorage.clear()
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    useLocale().setLocale('zh-CN')
  })

  const settle = async (selector: string) => {
    await vi.waitFor(() => expect(container?.querySelector(selector)).not.toBeNull(), UI_WAIT_OPTIONS)
  }

  it('actionable page is English only; en -> zh -> en restores', async () => {
    const { CJK, expectNoCjkOutside, renderedTextAndAttributes } = await import('./helpers/approvalLocaleScan')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: asciiSummary({ viewerIsRecipient: false }) }))
    await mountView()
    await settle('[data-testid="card-decision-reject-hint"]')
    expectNoCjkOutside(renderedTextAndAttributes(container!), [], 'card actionable (en)')

    useLocale().setLocale('zh-CN')
    await vi.waitFor(() => expect(CJK.test(renderedTextAndAttributes(container!))).toBe(true), UI_WAIT_OPTIONS)

    useLocale().setLocale('en')
    await vi.waitFor(() => expect(CJK.test(renderedTextAndAttributes(container!))).toBe(false), UI_WAIT_OPTIONS)
  })

  it('comment required always, acted, superseded, invalid link and sign-in unavailable are English only', async () => {
    const { expectNoCjkOutside, renderedTextAndAttributes } = await import('./helpers/approvalLocaleScan')
    const scenarios: Array<{ label: string; setup: () => void; ready: string }> = [
      {
        label: 'always',
        setup: () => apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: asciiSummary({ approval: { ...asciiSummary().approval, commentRequired: 'always' } }) })),
        ready: '[data-testid="card-decision-approve-hint"]',
      },
      {
        label: 'acted',
        setup: () => apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: asciiSummary({ cardState: 'acted', actionable: false, actedAction: 'approve' }) })),
        ready: '[data-testid="card-decision-stale"]',
      },
      {
        label: 'superseded',
        setup: () => apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: asciiSummary({ cardState: 'superseded', actionable: false }) })),
        ready: '[data-testid="card-decision-stale"]',
      },
      {
        label: 'invalid link',
        setup: () => { routeQuery = {} },
        ready: '[data-testid="card-decision-load-error"]',
      },
      {
        label: 'sign-in unavailable',
        setup: () => {
          mockUserId = null
          mockSessionToken = null
          apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: false }, 503))
        },
        ready: '[data-testid="card-decision-launch"]',
      },
    ]
    for (const { label, setup, ready } of scenarios) {
      routeQuery = { d: 'del_1', t: 'a'.repeat(32) }
      mockUserId = 'user_a'
      mockSessionToken = 'employee-session'
      sessionStorage.clear()
      apiFetchMock.mockReset()
      setup()
      await mountView()
      await settle(ready)
      expectNoCjkOutside(renderedTextAndAttributes(container!), [], `card ${label} (en)`)
      app?.unmount()
      container?.remove()
      app = null
      container = null
    }
  })

  it('a submit error without a server message shows the English fallback', async () => {
    const { expectNoCjkOutside, renderedTextAndAttributes } = await import('./helpers/approvalLocaleScan')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: asciiSummary() }))
    await mountView()
    await settle('[data-testid="card-decision-approve"]')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({}, 400))
    ;(container!.querySelector('[data-testid="card-decision-approve"]') as HTMLButtonElement).click()
    await settle('[data-testid="card-decision-submit-error"]')
    expect(container!.querySelector('[data-testid="card-decision-submit-error"]')?.getAttribute('data-title')).toContain('Request failed (400)')
    expectNoCjkOutside(renderedTextAndAttributes(container!), [], 'card submit error (en)')
  })
})
