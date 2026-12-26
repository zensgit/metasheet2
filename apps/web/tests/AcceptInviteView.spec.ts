import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp } from 'vue'

const mocks = vi.hoisted(() => ({ replace: vi.fn(async () => undefined), features: vi.fn(async () => undefined), token: 'synthetic-invite' as string | undefined }))

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: { token: mocks.token } }),
  useRouter: () => ({ replace: mocks.replace, resolve: (path: string) => ({ href: path }) }),
}))
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ loadProductFeatures: mocks.features, resolveHomePath: () => '/home' }),
}))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({ setToken: vi.fn(), primeSession: vi.fn() }) }))

import AcceptInviteView from '../src/views/AcceptInviteView.vue'

const ENGLISH = /[A-Za-z]{4,}/
const PREVIEW = {
  success: true,
  data: {
    user: { id: 'u', email: 'syn@example.test', name: null, isActive: true },
    onboarding: { homePath: '/home', loginUrl: 'https://syn.example.test/login', welcomeTitle: '欢迎', checklist: [] },
  },
}
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const refused = (error: unknown, more: Record<string, unknown> = {}) => ({ success: false, error, ...more })

let app: VueApp | null = null
const fetchMock = vi.fn()
const card = () => document.querySelector('.invite-card')!
const problem = () => document.querySelector('[data-testid="invite-link-problem"]')
const shownError = () => document.querySelector('.invite-error')?.textContent ?? ''

async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise(done => { setTimeout(done, 0) })
    await nextTick()
  }
}

async function open(): Promise<void> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(AcceptInviteView)
  app.mount(host)
  await flush()
}

/** Opens a valid link and submits a password; `accept` is the server's answer to it. */
async function submit(accept: () => Promise<Response>, password = 'Synthetic1'): Promise<void> {
  fetchMock.mockResolvedValueOnce(answer(200, PREVIEW)).mockImplementationOnce(accept)
  await open()
  for (const input of document.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
    input.value = password
    input.dispatchEvent(new Event('input'))
  }
  document.querySelector('form')!.dispatchEvent(new Event('submit'))
  await flush()
}

beforeEach(() => {
  mocks.token = 'synthetic-invite'
  mocks.replace.mockClear()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  app?.unmount()
  app = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('AcceptInviteView', () => {
  it.each([
    ['used or replaced', () => Promise.resolve(answer(409, refused('Invite is no longer valid', { code: 'INVITE_NOT_PENDING' }))), '如果您用它设置过密码，请直接登录', true],
    ['expired', () => Promise.resolve(answer(400, refused('Invite token is invalid or expired'))), '已失效或不完整', true],
    ['no such account', () => Promise.resolve(answer(404, refused('Invite target not found'))), '这个账号可能已被删除', false],
    ['server trouble', () => Promise.resolve(answer(500, refused('Internal server error'))), '链接本身可能没有问题', false],
    ['a page of the proxy instead of the server', () => Promise.resolve(new Response('<html>Not Found</html>', { status: 404 })), '链接本身可能没有问题', false],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), '链接本身可能没有问题', false],
  ])('a link that cannot be used says why in plain words: %s', async (_name, response, says, signIn) => {
    fetchMock.mockImplementationOnce(response)
    await open()
    expect(problem()?.textContent).toContain(says)
    expect(card().textContent).not.toMatch(ENGLISH)
    expect(card().querySelector('a')?.getAttribute('href') ?? null).toBe(signIn ? '/login' : null)
  })

  it('an address without the code asks for the whole link and sends nothing', async () => {
    mocks.token = undefined
    await open()
    expect(problem()?.textContent).toContain('请重新复制整个链接')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['a weak password', 400, refused('Password does not meet requirements', { details: ['Password must be at least 8 characters long', 'x'], reasons: ['too_short', 'no_digit'] }), '密码不符合要求：至少 8 位；要有数字。'],
    ['the server is busy', 409, refused('busy', { code: 'USER_ACCESS_BUSY', details: { retryable: true } }), '密码还没有设置。请稍后再试一次'],
    ['a write in the way', 409, { ok: false, error: { code: 'RECOVERY_CONFLICT', message: 'busy', details: { retryable: true } } }, '密码还没有设置。请稍后再试一次'],
    ['an unknown outcome', 503, refused('unknown', { code: 'USER_ACCESS_OUTCOME_UNKNOWN', details: { retryable: false } }), '请先用新密码登录试试'],
    ['a gateway without an answer', 504, null, '请先用新密码登录试试'],
    ['an account that is not active', 403, refused('pending', { code: 'ACCOUNT_PENDING_ACTIVATION' }), '这个账号还没有启用'],
    ['a failure that may have come later', 500, refused('Internal server error'), '请先用新密码登录试试'],
    ['anything else', 409, refused('mismatch', { code: 'INVITE_TARGET_UPDATE_MISMATCH' }), '密码没有设置成功'],
  ])('says what to do when the password was not accepted: %s', async (_name, status, body, says) => {
    await submit(async () => answer(status, body))
    expect(shownError()).toContain(says)
    expect(shownError()).not.toMatch(ENGLISH)
    expect(document.querySelector('form'), 'the form stays').not.toBeNull()
    expect(document.querySelector('.invite-error a')?.getAttribute('href') ?? null).toBe(says.includes('登录试试') ? '/login' : null)
  })

  it.each([
    [409, refused('Invite token has already been used'), '不能再用了'],
    [400, refused('Invite token is invalid or expired'), '已失效或不完整'],
    [404, refused('Invite target not found'), '找不到受邀的账号'],
  ])('a link used or expired while the form was open ends the form (%i)', async (status, body, says) => {
    await submit(async () => answer(status, body))
    expect(document.querySelector('form')).toBeNull()
    expect(card().textContent).toContain(says)
    expect(card().querySelector('a')?.getAttribute('href') ?? null).toBe(status === 404 ? null : '/login')
  })

  it.each([200, 400, 404, 409, 500])('an answer that broke off (%i) does not say that the password was not set, nor blame the link', async (status) => {
    await submit(async () => new Response('{"succ', { status }))
    expect(shownError()).toContain('请先用新密码登录试试')
    expect(document.querySelector('form')).not.toBeNull()
  })

  it.each([
    ['without a session', { success: true, data: {} }, null],
    ['and the settings then fail', { success: true, data: { token: 'synthetic' } }, mocks.features],
    ['and the first page then fails', { success: true, data: { token: 'synthetic' } }, mocks.replace],
  ])('once the password is set the page asks for an ordinary sign-in: %s', async (_name, body, fails) => {
    fails?.mockRejectedValueOnce(new Error('synthetic'))
    await submit(async () => answer(200, body))
    expect(card().textContent).toContain('密码已设置')
    expect(card().textContent, 'true with and without a session').toContain('没能自动进入系统')
    expect(shownError()).toBe('')
    expect(document.querySelector('form')).toBeNull()
  })

  it('no answer to the password: it may have been set, so signing in comes first', async () => {
    await submit(async () => { throw new TypeError('Failed to fetch') })
    expect(shownError()).toContain('请先用新密码登录试试')
  })

  it.each([
    ['blanks only', '        ', '请填写并确认密码'],
    ['a blank at the end, which the server would drop', 'Synthetic1 ', '开头和结尾不能有空格'],
  ])('does not send a password with %s', async (_name, password, says) => {
    await submit(async () => answer(500, null), password)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(shownError()).toContain(says)
  })
})
