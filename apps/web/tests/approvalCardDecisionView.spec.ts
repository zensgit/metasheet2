/**
 * A-3 decision page (one-tap lock #3594 §5) — view behavior + the no-raw-/actions tripwire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as principal from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { createNetworkUnavailableError } from '../src/utils/networkErrors'
import { createApp, defineComponent, h, nextTick, shallowReactive, type App as VueApp } from 'vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const route = shallowReactive({ query: {} as Record<string, string> })
vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRoute: () => ({
      get query() { return route.query },
      params: {},
      path: '/m/approval-decision',
      get fullPath() { return `/m/approval-decision${Object.keys(route.query).length ? `?${new URLSearchParams(route.query).toString()}` : ''}` },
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
const bootstrapSession = vi.fn(async () => ({ ok: false, status: 403, payload: null }))
const clearToken = vi.fn(() => {
  mockSessionToken = null
  mockUserId = null
})
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId,
    bootstrapSession,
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
    route.query = { d: 'del_1', t: 'a'.repeat(32) }
    apiFetchMock.mockReset()
    mockUserId = 'user_a'
    sessionStorage.clear()
  })

  afterEach(() => {
    unmountView()
    restoreWindowLocation()
  })

  it('associates the comment label and required marker with the textarea', async () => {
    apiFetchMock.mockImplementationOnce(() => delayedJsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()

    const label = await waitForElement<HTMLLabelElement>('.card-decision__label')
    const textarea = await waitForElement<HTMLTextAreaElement>('textarea')
    expect(container!.querySelectorAll('textarea')).toHaveLength(1)
    expect(label.querySelector('span')).toBeTruthy()
    expect(label.htmlFor).toBe(textarea.id)
    expect(label.control).toBe(textarea)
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

  describe('same-view card changes', () => {
    const response = (title: string) => jsonResponse({
      data: summaryFixture({ deliveryId: route.query.d, approval: { ...summaryFixture().approval, title } }),
    })
    const methods = () => apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')
    const settle = () => new Promise(resolve => setTimeout(resolve, 0))

    function deferRequest() {
      let finish!: (response: Response) => void
      apiFetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
      return finish
    }

    it.each(['d', 't', 'both'])('drops the draft and blocks the old button on a change to %s', async key => {
      apiFetchMock.mockResolvedValueOnce(response('First'))
      await mountView()
      const field = await waitForElement<HTMLTextAreaElement>('textarea')
      field.value = 'Synthetic draft'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      route.query = { ...route.query, other: 'changed' }
      await settle()
      expect(container!.querySelector('textarea')?.value).toBe('Synthetic draft')
      expect(methods()).toEqual(['GET'])

      const approve = container!.querySelector<HTMLButtonElement>('[data-testid="card-decision-approve"]')!
      const finish = deferRequest()
      route.query = {
        ...route.query,
        d: key === 't' ? route.query.d : 'del_2',
        t: key === 'd' ? route.query.t : 'b'.repeat(32),
      }
      // Events from the old DOM can still arrive before Vue removes it.
      approve.click()
      field.value = 'Late input'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      expect(container!.querySelector('textarea')).toBeNull()
      expect(container!.textContent).not.toContain('First')
      await waitForUi(() => expect(methods()).toEqual(['GET', 'GET']))
      const target = `/api/approval-card-deliveries/${route.query.d}?t=${route.query.t}`
      expect(apiFetchMock.mock.calls[1][0] === target).toBe(true)
      finish(response('Second'))
      const next = await waitForElement<HTMLTextAreaElement>('textarea')
      expect(next.value).toBe('')
      expect(container!.textContent).toContain('Second')
      expect(getCurrentUserId).toHaveBeenCalledTimes(2)
    })

    it('clears the card on an invalid link without checking identity, launching or submitting', async () => {
      apiFetchMock.mockResolvedValueOnce(response('First'))
      await mountView()
      const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
      route.query = { d: route.query.d }
      approve.click()
      await settle()
      expect(methods()).toEqual(['GET'])
      expect(getCurrentUserId).toHaveBeenCalledTimes(1)
      expect(container!.querySelector('textarea')).toBeNull()
      expect(container!.textContent).toContain('链接无效')
    })

    it.each([200, 401])('ignores a late summary (%i) after A → B → A', async status => {
      const first = deferRequest()
      await mountView()
      await waitForUi(() => expect(methods()).toEqual(['GET']))
      const old = status === 200 ? response('Old') : jsonResponse({}, status)
      route.query = { ...route.query, d: 'del_2' }
      apiFetchMock.mockResolvedValueOnce(response('Middle'))
      await settle()
      expect(container!.textContent).toContain('Middle')
      route.query = { ...route.query, d: 'del_1' }
      apiFetchMock.mockResolvedValueOnce(response('New'))
      await settle()
      first(old)
      await settle()
      expect(container!.textContent).toContain('New')
      expect(methods()).toEqual(['GET', 'GET', 'GET'])
      expect(clearToken).not.toHaveBeenCalled()
    })

    async function revisitWhileSubmitting() {
      apiFetchMock.mockResolvedValueOnce(response('First'))
      const finish = deferRequest()
      await mountView()
      const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
      approve.click()
      route.query = { ...route.query, d: 'del_2' }
      apiFetchMock.mockResolvedValueOnce(response('Second'))
      await settle()
      expect(container!.textContent).toContain('Second')
      route.query = { ...route.query, d: 'del_1' }
      await settle()
      expect(methods()).toEqual(['GET', 'POST', 'GET'])
      expect(container!.querySelector('.card-decision__loading')).not.toBeNull()
      expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
      return finish
    }

    it.each([200, 409, 503])('reads a fresh summary after the original decision settles (%i)', async status => {
      const finish = await revisitWhileSubmitting()
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture({
        cardState: 'acted', actionable: false, actedAction: 'approve',
        approval: { ...summaryFixture().approval, title: 'Current', status: 'approved' },
      }) }))
      finish(status === 200 ? response('Outdated') : jsonResponse({}, status))
      await waitForUi(() => expect(container!.textContent).toContain('Current'))
      expect(container!.textContent).not.toContain('Outdated')
      expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
      expect(methods()).toEqual(['GET', 'POST', 'GET', 'GET'])
      expect(apiFetchMock.mock.calls[3][0]).toContain('/api/approval-card-deliveries/del_1?')
    })

    it('does not read the original card when leaving it during the wait', async () => {
      const finish = await revisitWhileSubmitting()
      route.query = { ...route.query, d: 'del_3' }
      apiFetchMock.mockResolvedValueOnce(response('Third'))
      await waitForUi(() => expect(container!.textContent).toContain('Third'))
      finish(response('Outdated'))
      await settle()
      expect(container!.textContent).toContain('Third')
      expect(methods()).toEqual(['GET', 'POST', 'GET', 'GET'])
    })

    it('waits for the decision before reading the same card after leaving the page', async () => {
      apiFetchMock.mockResolvedValueOnce(response('First'))
      const finish = deferRequest()
      await mountView()
      const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
      approve.click()
      unmountView()
      await mountView()
      await settle()
      expect(methods()).toEqual(['GET', 'POST'])
      expect(container!.querySelector('.card-decision__loading')).not.toBeNull()
      apiFetchMock.mockResolvedValueOnce(response('Reread'))
      finish(jsonResponse({}, 503))
      await waitForUi(() => expect(container!.textContent).toContain('Reread'))
      expect(methods()).toEqual(['GET', 'POST', 'GET'])
    })

    it('leaves the card for manual reload when the viewer changes during the wait', async () => {
      const owner = vi.spyOn(principal, 'readAuthSessionSignature').mockReturnValue('first')
      try {
        const finish = await revisitWhileSubmitting()
        owner.mockReturnValue('second')
        finish(response('Outdated'))
        await waitForUi(() => expect(container!.textContent).toContain('登录会话已更换'))
        expect(container!.textContent).not.toContain('Outdated')
        expect(methods()).toEqual(['GET', 'POST', 'GET'])
        expect(clearToken).not.toHaveBeenCalled()
      } finally {
        owner.mockRestore()
      }
    })

    it('keeps the new summary loading while the old one finishes', async () => {
      const first = deferRequest()
      const second = deferRequest()
      await mountView()
      await waitForUi(() => expect(methods()).toEqual(['GET']))
      const old = response('Old')
      route.query = { ...route.query, d: 'del_2' }
      first(old)
      await settle()
      expect(container!.querySelector('.card-decision__loading')).not.toBeNull()
      second(response('Second'))
      await waitForUi(() => expect(container!.textContent).toContain('Second'))
    })

    it.each([200, 404, 409, 503])('ignores a late decision (%i) while another card is submitting', async status => {
      apiFetchMock.mockResolvedValueOnce(response('First'))
      const finish = deferRequest()
      await mountView()
      const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
      approve.click()
      route.query = { ...route.query, d: 'del_2' }
      apiFetchMock.mockResolvedValueOnce(response('Second'))
      await settle()
      expect(container!.textContent).toContain('Second')
      const current = container!.querySelector<HTMLButtonElement>('[data-testid="card-decision-approve"]')!
      expect(current.disabled).toBe(false)
      const finishCurrent = deferRequest()
      current.click()
      const data = summaryFixture({ cardState: 'acted', actionable: false, actedAction: 'approve' })
      if (status === 404) finish(jsonResponse({ error: { code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND' } }, status))
      else finish(jsonResponse(status === 503 ? {} : { data }, status))
      await settle()
      expect(container!.textContent).toContain('Second')
      expect(current.disabled).toBe(true)
      expect(methods()).toEqual(['GET', 'POST', 'GET', 'POST'])
      finishCurrent(response('Current'))
      await waitForUi(() => expect(container!.textContent).toContain('Current'))
    })

    it('DingTalk launch lifecycle blocks repeat clicks until a failed launch settles', async () => {
      mockUserId = null
      mockSessionToken = null
      sessionStorage.setItem('approval-card-launch-attempted:del_1', '1')
      stubWindowLocation('#current')
      await mountView()
      const signIn = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      const finish = deferRequest()
      signIn.click()
      signIn.click()
      await nextTick()
      expect(signIn.disabled).toBe(true)
      expect(methods()).toEqual(['GET'])
      finish(jsonResponse({ success: false }, 503))
      await waitForUi(() => expect(signIn.disabled).toBe(false))
      expect(window.location.href).toBe('#current')
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#synthetic-scan' } }))
      signIn.click()
      await waitForUi(() => expect(window.location.href).toBe('#synthetic-scan'))
      expect(methods()).toEqual(['GET', 'GET'])
      expect(signIn.disabled).toBe(false)
    })

    it('DingTalk launch lifecycle isolates the pending button on returning to a card', async () => {
      mockUserId = null
      mockSessionToken = null
      for (const id of ['del_1', 'del_2']) sessionStorage.setItem('approval-card-launch-attempted:' + id, '1')
      stubWindowLocation('#current')
      await mountView()
      const button = () => waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      const old = deferRequest()
      const initial = await button()
      initial.click()
      route.query = { ...route.query, d: 'del_2' }
      await settle()
      expect((await button()).disabled).toBe(false)
      route.query = { ...route.query, d: 'del_1' }
      await settle()
      const current = await button()
      const finish = deferRequest()
      current.click()
      await nextTick()
      expect(current.disabled).toBe(true)
      old(jsonResponse({ success: false, error: { message: 'Earlier failure' } }, 503))
      await settle()
      expect(current.disabled).toBe(true)
      expect(container!.textContent).not.toContain('Earlier failure')
      finish(jsonResponse({ success: true, data: { url: '#current-launch' } }))
      await waitForUi(() => expect(window.location.href).toBe('#current-launch'))
      expect(methods()).toEqual(['GET', 'GET'])
    })

    it('does not navigate when an earlier card sign-in finishes after a card change', async () => {
      mockUserId = null
      mockSessionToken = null
      stubWindowLocation('#current')
      const finish = deferRequest()
      await mountView()
      await waitForUi(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
      mockUserId = 'user_a'
      mockSessionToken = 'employee-session'
      route.query = { ...route.query, d: 'del_2' }
      apiFetchMock.mockResolvedValueOnce(response('Second'))
      await settle()
      finish(jsonResponse({ success: true, data: { url: '#stale-launch' } }))
      await settle()
      expect(window.location.href).toBe('#current')
      expect(container!.textContent).toContain('Second')
      expect(methods()).toEqual(['GET', 'GET'])
    })

    it('ignores an identity lookup that finishes after a card change', async () => {
      let finish!: (id: string) => void
      getCurrentUserId.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      await mountView()
      route.query = { ...route.query, d: 'del_2' }
      apiFetchMock.mockResolvedValueOnce(response('Second'))
      await settle()
      expect(container!.textContent).toContain('Second')
      finish('user_a')
      await settle()
      expect(methods()).toEqual(['GET'])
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

  it.each([
    ['zh-CN', '该卡片已过期，无法在此处理。'],
    ['en', 'This card has expired, so it cannot be handled here.'],
  ] as const)('shows the expired card reason in %s without enabling decisions', async (locale, title) => {
    useLocale().setLocale(locale)
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: summaryFixture({ cardState: 'expired', actionable: false }),
    }))
    await mountView()
    const stale = await waitForElement('[data-testid="card-decision-stale"]')
    expect(stale.getAttribute('data-title')).toBe(title)
    expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull()
    expect(container!.querySelector('[data-testid="card-decision-reject"]')).toBeNull()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['approved', 'sent', '该审批已办结，无需处理。'],
    ['pending', 'failed', '该卡片未成功投递，无法在此处理。'],
  ])('preserves the more specific expired card reason for %s / %s', async (status, sendStatus, title) => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: summaryFixture({
        cardState: 'expired', actionable: false, sendStatus,
        approval: { ...summaryFixture().approval, status },
      }),
    }))
    await mountView()
    const stale = await waitForElement('[data-testid="card-decision-stale"]')
    expect(stale.getAttribute('data-title')).toBe(title)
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

  const attendanceOnly = 'ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED'

  it('directs the current card to attendance without offering a second decision', async () => {
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({
        error: { code: attendanceOnly, message: 'Synthetic refusal' },
        data: summaryFixture(),
      }, 409))
    await mountView()
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    const notice = await waitForElement('[data-testid="card-decision-attendance"], [data-testid="card-decision-submit-error"]')
    expect(notice.getAttribute('data-testid')).toBe('card-decision-attendance')
    expect(notice.textContent).toBe('请在考勤应用中处理这次撤销申请。')
    expect(container!.textContent).not.toContain('Synthetic refusal')
    expect(container!.querySelector('button, textarea, [data-testid="card-decision-stale"]')).toBeNull()
    useLocale().setLocale('en')
    await nextTick()
    expect(notice.textContent).toBe('Handle this cancellation in the attendance application.')
    expect(apiFetchMock).toHaveBeenCalledTimes(2)

    apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture({ deliveryId: 'del_2' }) }))
    route.query = { d: 'del_2', t: 'b'.repeat(32) }
    await waitForElement('[data-testid="card-decision-approve"]')
    expect(container!.querySelector('[data-testid="card-decision-attendance"]')).toBeNull()
    expect(apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  })

  it.each([
    [409, 'APPROVAL_COMMENT_REQUIRED'],
    [422, attendanceOnly],
  ] as const)('keeps a correctable decision editable for %s / %s', async (status, code) => {
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({ error: { code, message: 'Correct the input' }, data: summaryFixture() }, status))
    await mountView()
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    const feedback = await waitForElement('[data-testid="card-decision-submit-error"]')
    expect(feedback.textContent).toBe('Correct the input')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture({ cardState: 'acted', actionable: false }) }))
    approve.click()
    await waitForElement('[data-testid="card-decision-stale"]')
    expect(apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'POST'])
  })

  it('keeps the terminal summary authoritative even on an attendance refusal', async () => {
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({
        error: { code: attendanceOnly },
        data: summaryFixture({ cardState: 'superseded', actionable: false }),
      }, 409))
    await mountView()
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    await waitForElement('[data-testid="card-decision-stale"]')
    expect(container!.querySelector('[data-testid="card-decision-attendance"]')).toBeNull()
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
    const read = [delivery + '?t=' + route.query.t, 'GET']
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
    const read = [delivery + '?t=' + route.query.t, 'GET']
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

    apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture({ deliveryId: 'del_2' }) }))
    route.query = { d: 'del_2', t: 'b'.repeat(32) }
    await waitForUi(() => expect(container!.contains(approve)).toBe(false))
    const next = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    expect(next.disabled).toBe(false)
    expect(container!.querySelector('[data-testid="card-decision-submit-error"]')).toBeNull()
    expect(apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  })

  it.each(['approve', 'reject'])('retires the open card when the delivery disappears during %s', async decision => {
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND' } }, 404))
    await mountView()
    const field = await waitForElement<HTMLTextAreaElement>('textarea')
    field.value = '请补充附件'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const button = await waitForElement<HTMLButtonElement>(`[data-testid="card-decision-${decision}"]`)
    button.click()
    await waitForElement('[data-testid="card-decision-load-error"], [data-testid="card-decision-submit-error"]')
    const alert = container!.querySelector('[data-testid="card-decision-load-error"]')
    expect(alert?.getAttribute('data-title')).toBe('链接无效或已失效。')
    expect(container!.querySelector('textarea, button, [data-testid="card-decision-title"]')).toBeNull()
    expect(clearToken).not.toHaveBeenCalled()
    useLocale().setLocale('en')
    await nextTick()
    expect(alert?.getAttribute('data-title')).toBe('The link is invalid or has expired.')
    expect(apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST'])
  })

  it.each([
    { status: 400, code: 'ACTION_DENIED' },
    { status: 403, code: 'ACTION_DENIED' },
    { status: 404, code: undefined },
    { status: 404, code: 'APPROVAL_NOT_FOUND' },
    { status: 400, code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND' },
  ])('keeps a definitive action refusal ($status, $code) on the form without rereading', async ({ status, code }) => {
    const message = 'Synthetic decision refusal'
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      .mockResolvedValueOnce(jsonResponse({ error: { code, message } }, status))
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
    route.query = {}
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
    { status: 503, code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND', retryable: true },
    { status: 403, code: 'ACCESS_DENIED', retryable: false },
    { status: 404, code: 'APPROVAL_CARD_DELIVERY_NOT_FOUND', retryable: false },
  ])('offers manual summary retry only for recoverable responses ($status, $code)', async ({ status, code, retryable }) => {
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
    const request = ['/api/approval-card-deliveries/del_1?t=' + route.query.t, 'GET']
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
        methods.map(method => [method === 'GET' ? `${delivery}?t=${route.query.t}` : `${delivery}/actions`, method, true]),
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
      const cardPage = `/m/approval-decision?d=del_1&t=${route.query.t}`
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
    it('opens the card when only the second check gets an answer', async () => {
      mockUserId = null
      getCurrentUserId.mockResolvedValueOnce(null)
      bootstrapSession.mockImplementationOnce(async () => {
        mockUserId = 'user_a'
        return { ok: true, status: 200, payload: null }
      })
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture() }))
      await mountView()
      await waitForElement('[data-testid="card-decision-title"]')
      expect(container!.querySelector('[data-testid="card-decision-retry"]')).toBeNull()
      expect(clearToken).not.toHaveBeenCalled()
    })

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
        [`/api/approval-card-deliveries/del_1?t=${route.query.t}`, 'GET'],
      ])
    })
  })

  it.each([
    { name: 'restores a new identity from the back-forward cache', hasIdentity: true },
    { name: 'shows an available launch action when restore is cancelled', hasIdentity: false },
  ])('$name', async ({ hasIdentity }) => {
    mockUserId = null
    mockSessionToken = null
    stubWindowLocation('https://example.test/card')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#launch' } }))
    await mountView()
    await waitForUi(() => expect(window.location.href).toBe('#launch'))
    sessionStorage.clear()
    if (hasIdentity) {
      mockUserId = 'user_a'
      mockSessionToken = 'employee-session'
      bootstrapSession.mockResolvedValueOnce({ ok: true, status: 200, payload: null })
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    }
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
    await nextTick()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await vi.waitFor(() => {
      if (hasIdentity) expect(container!.querySelector('[data-testid="card-decision-title"]')?.textContent).toBe('出差报销')
      else expect(container!.querySelector<HTMLButtonElement>('[data-testid="card-decision-launch"]')?.disabled).toBe(false)
    })
    expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [expect.stringContaining('/api/auth/dingtalk/launch?redirect='), 'GET'],
      ...(hasIdentity ? [['/api/approval-card-deliveries/del_1?t=' + route.query.t, 'GET']] : []),
    ])
  })

  it('offers a retry when the server is away while a signed-in reader returns', async () => {
    mockUserId = null
    mockSessionToken = null
    stubWindowLocation('https://example.test/card')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#launch' } }))
    await mountView()
    await waitForUi(() => expect(window.location.href).toBe('#launch'))
    mockUserId = 'user_a'
    mockSessionToken = 'employee-session'
    bootstrapSession.mockResolvedValueOnce({ ok: false, status: 503, payload: null })
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    const retry = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-retry"]')
    expect(bootstrapSession).toHaveBeenLastCalledWith(true)
    expect(clearToken).not.toHaveBeenCalled()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    bootstrapSession.mockResolvedValueOnce({ ok: true, status: 200, payload: null })
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    retry.click()
    await waitForElement('[data-testid="card-decision-title"]')
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not start another login if the restored identity is no longer usable', async () => {
    mockUserId = null
    mockSessionToken = null
    stubWindowLocation('https://example.test/card')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#launch' } }))
    await mountView()
    await waitForUi(() => expect(window.location.href).toBe('#launch'))
    sessionStorage.clear()
    mockSessionToken = 'test-unavailable'
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await vi.waitFor(() => expect(container!.querySelector<HTMLButtonElement>('[data-testid="card-decision-launch"]')?.disabled).toBe(false))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not use an earlier login handoff to reload a different card or the unmounted view', async () => {
    mockUserId = null
    mockSessionToken = null
    stubWindowLocation('https://example.test/card')
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#launch' } }))
    await mountView()
    await waitForUi(() => expect(window.location.href).toBe('#launch'))
    mockUserId = 'user_a'
    mockSessionToken = 'employee-session'
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture({ deliveryId: 'del_2' }) }))
    route.query = { ...route.query, d: 'del_2' }
    await waitForElement('[data-testid="card-decision-title"]')
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await nextTick()
    unmountView()
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getCurrentUserId).toHaveBeenCalledTimes(2)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock.mock.calls[1][0]).toContain('/api/approval-card-deliveries/del_2?')
  })

  it('keeps the draft on a normal cached return and never repeats a submitted decision', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: summaryFixture() }))
    await mountView()
    const field = await waitForElement<HTMLTextAreaElement>('textarea')
    field.value = '请核对'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await nextTick()
    expect(container!.querySelector('textarea')?.value).toBe('请核对')
    let finish!: (response: Response) => void
    apiFetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    const approve = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-approve"]')
    approve.click()
    await nextTick()
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await nextTick()
    approve.click()
    expect(apiFetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST'])
    finish(jsonResponse({ ok: true, data: summaryFixture({ actionable: false, cardState: 'acted' }) }))
    await vi.waitFor(() => expect(container!.querySelector('[data-testid="card-decision-approve"]')).toBeNull())
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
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

  describe('ordinary login return', () => {
    let previousState: unknown
    const routerState = { position: 3, scroll: { left: 0, top: 42 } }

    beforeEach(() => {
      previousState = history.state
      history.replaceState(routerState, '')
      mockUserId = null
      mockSessionToken = null
      stubWindowLocation('#card')
    })

    afterEach(() => {
      vi.restoreAllMocks()
      history.replaceState(previousState, '')
    })

    it.each(['normal', 'quota', 'unreadable', 'discarded'])('allows only a manual retry after Back with %s storage', async mode => {
      if (mode === 'quota') {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError') })
      }
      if (mode === 'unreadable') {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('', 'SecurityError') })
      }
      if (mode === 'discarded') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined)
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { url: '#launch' } }))
        .mockImplementation(() => jsonResponse({ success: false }, 503))
      await mountView()
      await waitForUi(() => expect(window.location.href).toBe('#launch'))
      expect(history.state).toMatchObject(routerState)
      if (mode === 'normal') expect(history.state).toEqual(routerState)
      unmountView()

      await mountView()
      const manual = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      expect(manual.disabled).toBe(false)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      manual.click()
      await waitForUi(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
      const launch = '/api/auth/dingtalk/launch?redirect=' + encodeURIComponent('/m/approval-decision?d=del_1&t=' + route.query.t)
      expect(apiFetchMock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[launch, 'GET'], [launch, 'GET']])
    })

    it('keeps manual login available if neither storage nor the current history entry can record a launch', async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined)
      vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new DOMException('', 'SecurityError') })
      apiFetchMock.mockImplementation(() => jsonResponse({ success: false }, 503))
      await mountView()
      const manual = await waitForElement<HTMLButtonElement>('[data-testid="card-decision-launch"]')
      expect(apiFetchMock).not.toHaveBeenCalled()
      manual.click()
      await waitForUi(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    })

    it('keeps a failed-storage launch specific to its delivery and clears it once signed in', async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined)
      apiFetchMock.mockImplementation(() => jsonResponse({ success: false }, 503))
      await mountView()
      await waitForElement('[data-testid="card-decision-launch"]')
      route.query = { ...route.query, d: 'del_2' }
      await waitForUi(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
      expect(decodeURIComponent(apiFetchMock.mock.calls[1][0])).toContain('?d=del_2&')
      expect(history.state).toEqual({ ...routerState, approvalCardLaunch: 'del_2' })
      unmountView()

      mockUserId = 'user_a'
      mockSessionToken = 'employee-session'
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ data: summaryFixture({ deliveryId: 'del_2' }) }))
      await mountView()
      await waitForElement('[data-testid="card-decision-title"]')
      expect(history.state).toEqual({ ...routerState, approvalCardLaunch: null })
    })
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
    route.query = {}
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
    route.query = { d: 'del_1', t: 'a'.repeat(32) }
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
        setup: () => { route.query = {} },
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
      route.query = { d: 'del_1', t: 'a'.repeat(32) }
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
