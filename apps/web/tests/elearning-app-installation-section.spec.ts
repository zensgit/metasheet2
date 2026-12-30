import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import Section from '../src/views/ElearningAppInstallationSection.vue'
import { getAuthPrincipalKey, notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { elearningSessionOrgPage } from '../src/composables/useElearningSessionOrg'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'

const mocks = vi.hoisted(() => ({ get: vi.fn(), install: vi.fn(), update: vi.fn(), changed: vi.fn() }))
const OFF = { assignment: false, reminder: false, retake: false, completion: false, overdue: false, exception: false }
const VERSION = 'a'.repeat(64)
const NEXT_VERSION = 'b'.repeat(64)
const INACTIVE = { status: 'inactive', notificationsEnabled: false, canManage: true, configurationVersion: VERSION }
const ACTIVE = { ...INACTIVE, status: 'active', notificationsEnabled: true }
vi.mock('../src/services/elearningApp', () => ({
  getElearningAppInstallation: mocks.get,
  installElearningApp: mocks.install,
  updateElearningAppInstallation: mocks.update,
}))

// Session-org fake: the real composable is covered by useSessionOrg.spec.ts; here only the
// e-learning page's use of it (visibility, switch, reload-after-switch) is under test.
const sessionOrgFake = vi.hoisted(() => ({
  orgs: [] as string[],
  currentOrgId: null as string | null,
  load: vi.fn(),
  switch: vi.fn(),
}))

vi.mock('../src/composables/useSessionOrg', async () => {
  const { computed, ref } = await import('vue')
  return {
    useSessionOrg: () => {
      const orgs = ref<string[]>([...sessionOrgFake.orgs])
      const currentOrgId = ref<string | null>(sessionOrgFake.currentOrgId)
      return {
        loading: ref(false),
        switching: ref(false),
        errorMessage: ref(''),
        orgs,
        currentOrgId,
        selectedOrgId: computed(() => currentOrgId.value ?? ''),
        hasMultipleOrgs: computed(() => orgs.value.length > 1),
        loadSessionOrgs: sessionOrgFake.load,
        switchSessionOrg: sessionOrgFake.switch,
      }
    },
  }
})
let app: App
let root: HTMLDivElement
async function flush() { for (let i = 0; i < 6; i++) { await Promise.resolve(); await nextTick() } }
function button(text: string) { return Array.from(root.querySelectorAll('button')).find((node) => node.textContent?.trim() === text)! }
function choice(key: keyof typeof OFF) { return root.querySelector<HTMLInputElement>(`input[name="${key}"]`)! }
function choices() {
  return Object.fromEntries(Array.from(root.querySelectorAll<HTMLInputElement>('input[name]'), box => [box.name, box.checked]))
}
async function mount(props: { notificationsAvailable?: boolean } = {}) {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(Section, { onChanged: mocks.changed, ...props })
  app.mount(root)
  await flush()
}
beforeEach(() => { localStorage.clear(); Object.values(mocks).forEach((mock) => mock.mockReset()) })
afterEach(() => { app?.unmount(); root?.remove(); localStorage.clear(); useLocale().setLocale('en') })

// The panel cannot see ELEARNING_NOTIFICATIONS_ENABLED, so the line never claims the deployment
// state, only that this panel does not offer the setting.
const NOT_OFFERED_EN = 'Notification settings: not offered here (decided by operations through the deployment flag)'
const STATUS_LABELS = {
  'not-installed': { en: 'Not installed', zh: '未安装' },
  inactive: { en: 'Installed, not enabled', zh: '已安装未启用' },
  active: { en: 'Enabled', zh: '已启用' },
} as const
function statusText(): string | undefined {
  return root.querySelector('[data-testid="elearning-installation-status"]')?.textContent?.trim()
}
function notificationsText(): string | undefined {
  return root.querySelector('[data-testid="elearning-installation-notifications"]')?.textContent?.trim()
}

function token(org: string): string {
  return `header.${btoa(JSON.stringify({ sub: 'same-user', tenantId: org }))}.signature`
}

describe('installation section', () => {
  it.each(['not-installed', 'inactive', 'active'] as const)('keeps %s state readonly for learners', async (status) => {
    mocks.get.mockResolvedValue({ status, notificationsEnabled: false, canManage: false })
    await mount()
    // F12: a status word, never the raw API token.
    expect(statusText()).toBe(STATUS_LABELS[status].en)
    expect(notificationsText()).toBe(NOT_OFFERED_EN)
    expect(root.querySelectorAll('button, input')).toHaveLength(0)
    expect(mocks.install).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it.each(['Install', 'Enable', 'Save notifications'])('freezes stale %s intent across same-sub token switches before the storage event', async (action) => {
    localStorage.setItem('auth_token', token('org-a'))
    const principal = getAuthPrincipalKey()
    const status = action === 'Install' ? 'not-installed' : action === 'Enable' ? 'inactive' : 'active'
    mocks.get.mockResolvedValueOnce(status === 'not-installed'
      ? { status, notificationsEnabled: false, canManage: true }
      : { ...INACTIVE, status })
    await mount({ notificationsAvailable: true })
    if (action === 'Save notifications') {
      root.querySelector('input')!.click(); await flush()
      choice('overdue').click(); await flush()
    }
    localStorage.setItem('auth_token', token('org-b'))
    expect(getAuthPrincipalKey()).toBe(principal)
    // The storage event may not yet have arrived: the write itself must recheck.
    expect(button(action).disabled).toBe(false)
    button(action).click(); await flush()
    expect(mocks.install).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(button(action).disabled).toBe(true)
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(root.querySelector('.elearning-installation')?.hasAttribute('inert')).toBe(true)
    if (action === 'Save notifications') expect(choice('overdue').checked).toBe(true)
  })

  it('never silently loads a new organization behind the old project on a cross-tab storage event', async () => {
    localStorage.setItem('auth_token', token('org-a'))
    mocks.get.mockResolvedValueOnce(ACTIVE).mockResolvedValueOnce(INACTIVE)
    await mount({ notificationsAvailable: true })
    localStorage.setItem('auth_token', token('org-b'))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    notifyAuthPrincipalChange()
    await flush()
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(root.querySelector('.elearning-installation')?.hasAttribute('inert')).toBe(true)
    expect(root.querySelector('fieldset')?.disabled).toBe(true)
    expect(button('Disable').disabled).toBe(true)
    button('Disable').dispatchEvent(new Event('click')); await flush()
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('freezes on an explicit switch epoch change even when the token text is unchanged', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const claims = { sub: 'same-user', tenantId: 'org-a', exp }
    const same = `header.${btoa(JSON.stringify(claims))}.signature`
    const marker = { state: 'ready', token: same, actor: claims.sub, tenantId: claims.tenantId, exp }
    localStorage.setItem('auth_token', same)
    localStorage.setItem('jwt', same)
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ ...marker, epoch: 'first' }))
    mocks.get.mockResolvedValue(INACTIVE)
    await mount()
    expect(button('Enable').disabled).toBe(false)
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ ...marker, epoch: 'returned' }))
    window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
    await flush()
    expect(button('Enable').disabled).toBe(true)
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it.each(['load', 'write', 'error'])('discards stale async %s results without rebinding after same-sub token changes', async (operation) => {
    localStorage.setItem('auth_token', token('org-a'))
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const deferred = new Promise((done, fail) => { resolve = done; reject = fail })
    mocks.get.mockResolvedValueOnce(INACTIVE)
    if (operation === 'load') mocks.get.mockReset().mockReturnValueOnce(deferred)
    await mount()
    if (operation !== 'load') {
      mocks.update.mockReturnValueOnce(deferred)
      button('Enable').click(); await flush()
    }
    localStorage.setItem('auth_token', token('org-b'))
    if (operation === 'error') reject(Object.assign(new Error('sensitive'), { status: 409 }))
    else resolve(ACTIVE)
    await flush()
    expect(mocks.changed).not.toHaveBeenCalled()
    expect(statusText()).toBe(operation === 'load' ? undefined : 'Installed, not enabled')
    expect(root.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(root.querySelector('.elearning-installation [role="alert"]')).toBeNull()
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenCalledTimes(operation === 'load' ? 0 : 1)
  })
  it('loads without writes, installs inactive, enables with notifications off, opts in and disables', async () => {
    mocks.get.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: true })
    mocks.install.mockResolvedValue(INACTIVE)
    await mount({ notificationsAvailable: true })
    expect(mocks.install).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
    button('Install').click(); await flush()
    expect(statusText()).toBe('Installed, not enabled')
    expect(root.querySelector('input')?.checked).toBe(false)
    mocks.update.mockResolvedValueOnce({ ...ACTIVE, notificationsEnabled: false, configurationVersion: NEXT_VERSION })
    button('Enable').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(true, false, expect.any(Function), undefined, VERSION)
    root.querySelector('input')!.click(); await flush()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    mocks.update.mockResolvedValueOnce({ ...ACTIVE, configurationVersion: 'c'.repeat(64) })
    button('Save notifications').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(true, true, expect.any(Function), undefined, NEXT_VERSION)
    mocks.update.mockResolvedValueOnce({ ...INACTIVE, notificationsEnabled: true })
    button('Disable').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(false, true, expect.any(Function), undefined, 'c'.repeat(64))
    expect(mocks.changed).toHaveBeenCalledTimes(4)
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })
  it.each(['inactive', 'active'])('keeps a %s installation read-only when a manager receives no version', async (status) => {
    mocks.get.mockResolvedValue({ status, notificationsEnabled: true, canManage: true, onboardingDingTalk: OFF })
    await mount({ notificationsAvailable: true })
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Settings are read-only')
    expect(root.querySelector('input')?.disabled).toBe(true)
    expect(root.querySelector('fieldset')?.disabled).toBe(true)
    const toggle = button(status === 'active' ? 'Disable' : 'Enable')
    expect(toggle.disabled).toBe(true)
    toggle.dispatchEvent(new Event('click'))
    if (status === 'active') {
      expect(button('Save notifications').disabled).toBe(true)
      button('Save notifications').dispatchEvent(new Event('click'))
    }
    useLocale().setLocale('zh-CN'); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('未能获取设置版本，当前仅可查看')
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('blocks further writes if a successful update omits the next version', async () => {
    mocks.get.mockResolvedValue(INACTIVE)
    mocks.update.mockResolvedValueOnce({ status: 'active', notificationsEnabled: false, canManage: true })
    await mount()
    button('Enable').click(); await flush()
    expect(button('Disable').disabled).toBe(true)
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Settings are read-only')
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })
  it('reloads a conflict once and waits for reviewed changes before saving with the new version', async () => {
    const latest = { ...OFF, completion: true }
    const refreshed = { ...ACTIVE, configurationVersion: NEXT_VERSION, onboardingDingTalk: latest }
    mocks.get.mockResolvedValueOnce({ ...ACTIVE, onboardingDingTalk: OFF }).mockResolvedValueOnce(refreshed)
    mocks.update.mockRejectedValueOnce(Object.assign(new Error('sensitive'), { status: 409 }))
    await mount({ notificationsAvailable: true })
    choice('overdue').click(); await flush()
    button('Save notifications').click(); await flush()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenCalledWith(true, true, expect.any(Function), { ...OFF, overdue: true }, VERSION)
    expect(mocks.get).toHaveBeenCalledTimes(2)
    expect(mocks.changed).not.toHaveBeenCalled()
    expect(choices()).toEqual(latest)
    expect(button('Save notifications').disabled).toBe(true)
    expect(root.textContent).not.toContain('sensitive')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Review the latest settings')
    useLocale().setLocale('zh-CN'); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('设置已变更，请核对最新设置')
    const reviewed = { ...latest, reminder: true }
    mocks.update.mockResolvedValueOnce({ ...refreshed, onboardingDingTalk: reviewed })
    choice('reminder').click(); await flush()
    button('保存通知设置').click(); await flush()
    expect(mocks.update).toHaveBeenCalledTimes(2)
    expect(mocks.update).toHaveBeenLastCalledWith(true, true, expect.any(Function), reviewed, NEXT_VERSION)
    expect(mocks.changed).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[role="alert"]')).toBeNull()
  })
  it('offers a read-only retry after a failed conflict reload and never replays the toggle', async () => {
    const failure = Object.assign(new Error('sensitive'), { status: 409 })
    mocks.get.mockResolvedValueOnce(INACTIVE).mockRejectedValueOnce(failure).mockResolvedValueOnce(ACTIVE)
    mocks.update.mockRejectedValueOnce(failure)
    await mount()
    button('Enable').click(); await flush()
    expect(mocks.get).toHaveBeenCalledTimes(2)
    expect(root.textContent).not.toContain('sensitive')
    expect(statusText()).toBeUndefined()
    button('Retry').click(); await flush()
    expect(statusText()).toBe('Enabled')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Review the latest settings')
    expect(mocks.get).toHaveBeenCalledTimes(3)
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })
  it('fails closed on write errors and supports explicit retry', async () => {
    mocks.get.mockResolvedValue(INACTIVE)
    await mount()
    mocks.update.mockRejectedValue(new Error('sensitive endpoint'))
    button('Enable').click(); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('elearning_installation_request_failed')
    expect(root.textContent).not.toContain('sensitive')
    expect(root.querySelector('input')).toBeNull()
    button('Retry').click(); await flush()
    expect(button('Enable')).toBeTruthy()
  })
  it.each(['inactive', 'active'] as const)('hides the notification opt-in on a %s installation when the deployment has notifications off', async (status) => {
    mocks.get.mockResolvedValue({ ...ACTIVE, status })
    await mount()
    expect(root.querySelector('input[type="checkbox"]')).toBeNull()
    expect(root.textContent).not.toContain('Opt in to learning notifications')
    expect(root.textContent).not.toContain('Save notifications')
    expect(notificationsText()).toBe(NOT_OFFERED_EN)
    // The client sends the stored opt-in back unchanged (the server then persists
    // `enabled && notificationsEnabled`; that server rule is pre-existing and not under test here).
    mocks.update.mockResolvedValueOnce({ ...ACTIVE, status: status === 'active' ? 'inactive' : 'active' })
    button(status === 'active' ? 'Disable' : 'Enable').click(); await flush()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenLastCalledWith(status !== 'active', true, expect.any(Function), undefined, VERSION)
    expect(root.querySelector('input[type="checkbox"]')).toBeNull()
  })
  it.each(['not-installed', 'inactive', 'active'] as const)('renders the %s panel in Chinese with no English text or raw status token', async (status) => {
    useLocale().setLocale('zh-CN')
    mocks.get.mockResolvedValue({ status, notificationsEnabled: false, canManage: true })
    await mount()
    const section = root.querySelector('[data-testid="elearning-installation"]')!
    expect(section.getAttribute('aria-label')).toBe('云课堂安装')
    expect(section.querySelector('h2')?.textContent).toBe('云课堂安装')
    expect(statusText()).toBe(STATUS_LABELS[status].zh)
    expect(notificationsText()).toBe('学习通知设置：本界面不提供（由运维按部署开关决定）')
    expect(section.textContent).not.toMatch(/[A-Za-z]/)
    const labels = Array.from(section.querySelectorAll('button')).map((node) => node.textContent?.trim())
    expect(labels).toEqual(status === 'not-installed' ? ['安装'] : [status === 'active' ? '停用' : '启用'])
  })
  it('renders the opt-in in Chinese where the deployment can deliver notifications', async () => {
    useLocale().setLocale('zh-CN')
    mocks.get.mockResolvedValue({ ...ACTIVE, notificationsEnabled: false })
    await mount({ notificationsAvailable: true })
    expect(root.querySelector('label')?.textContent?.trim()).toBe('开启学习通知')
    expect(notificationsText()).toBe('学习通知：未开启')
    expect(button('保存通知设置').disabled).toBe(true)
    root.querySelector('input')!.click(); await flush()
    mocks.update.mockResolvedValueOnce(ACTIVE)
    button('保存通知设置').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(true, true, expect.any(Function), undefined, VERSION)
    expect(notificationsText()).toBe('学习通知：已开启')
  })
  it('offers six explicit choices with organization prerequisites and applies only saved changes', async () => {
    useLocale().setLocale('zh-CN')
    const original = { ...ACTIVE, notificationsEnabled: false, onboardingDingTalk: OFF }
    mocks.get.mockResolvedValue(original)
    await mount({ notificationsAvailable: true })
    expect(choices()).toEqual(OFF)
    expect(root.querySelector('fieldset')?.disabled).toBe(true)
    for (const text of ['学习通知总开关也控制普通任务指派、报名和成绩发布通知', '下方六项开关仅控制新人培训的钉钉通知',
      '新人培训钉钉通知', '本组织配置钉钉应用', '收件人绑定个人账号', '通知学员', '任务指派',
      '学习催办', '可参加补考', '通知培训负责人', '培训完成', '培训逾期', '异常待跟进']) {
      expect(root.textContent).toContain(text)
    }
    root.querySelector('input')!.click(); await flush()
    expect(root.querySelector('fieldset')?.disabled).toBe(false)
    expect(choices()).toEqual(OFF)
    choice('retake').click(); choice('overdue').click(); await flush()
    const selected = { ...OFF, retake: true, overdue: true }
    expect(choices()).toEqual(selected)
    expect(original.onboardingDingTalk.retake).toBe(false)
    expect(mocks.update).not.toHaveBeenCalled()
    mocks.update.mockResolvedValueOnce({ ...original, notificationsEnabled: true, onboardingDingTalk: selected })
    button('保存通知设置').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(true, true, expect.any(Function), selected, VERSION)
    expect(choices()).toEqual(selected)
    expect(button('保存通知设置').disabled).toBe(true)
    choice('exception').click(); await flush()
    expect(button('保存通知设置').disabled).toBe(false)
    choice('exception').click(); await flush()
    expect(button('保存通知设置').disabled).toBe(true)
    root.querySelector('input')!.click(); await flush()
    expect(root.querySelector('fieldset')?.disabled).toBe(true)
    expect(choices()).toEqual(selected)
  })
  it('shows the legacy assignment option only for organizations already opted in', async () => {
    useLocale().setLocale('zh-CN')
    mocks.get.mockResolvedValue(ACTIVE)
    await mount({ notificationsAvailable: true })
    expect(root.textContent).toContain('沿用升级前的设置')
    expect(choices()).toEqual({ ...OFF, assignment: true })
    expect(button('保存通知设置').disabled).toBe(true)
    choice('assignment').click(); await flush()
    mocks.update.mockResolvedValueOnce({ ...ACTIVE, onboardingDingTalk: OFF })
    button('保存通知设置').click(); await flush()
    expect(mocks.update).toHaveBeenLastCalledWith(true, true, expect.any(Function), OFF, VERSION)
    expect(choices()).toEqual(OFF)
    expect(root.textContent).not.toContain('沿用升级前的设置')
  })
  it('does not render organization preferences for a learner even in the settings shell', async () => {
    mocks.get.mockResolvedValue({ status: 'active', notificationsEnabled: true, canManage: false })
    await mount({ notificationsAvailable: true })
    expect(root.querySelectorAll('input, fieldset, button')).toHaveLength(0)
  })
  it('locks pending actions and ignores stale results after a session change', async () => {
    let resolve!: (value: unknown) => void
    mocks.get.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: true })
    mocks.install.mockReturnValue(new Promise((done) => { resolve = done }))
    await mount()
    button('Install').click(); await flush()
    expect(button('Install').disabled).toBe(true)
    button('Install').click()
    expect(mocks.install).toHaveBeenCalledTimes(1)
    notifyAuthPrincipalChange()
    resolve(ACTIVE); await flush()
    expect(root.querySelector('input')).toBeNull()
    expect(mocks.changed).not.toHaveBeenCalled()
  })
})

describe('installation section organization context', () => {
  const realReload = elearningSessionOrgPage.reload
  const reload = vi.fn()

  beforeEach(() => {
    elearningSessionOrgPage.reload = reload
    reload.mockReset()
    sessionOrgFake.load.mockReset()
    sessionOrgFake.switch.mockReset()
  })
  afterEach(() => {
    elearningSessionOrgPage.reload = realReload
    sessionOrgFake.orgs = []
    sessionOrgFake.currentOrgId = null
    useLocale().setLocale('en')
  })

  function orgContextFailure(status = 403) {
    return Object.assign(new Error('request_failed'), { status, code: 'ORG_CONTEXT_REQUIRED' })
  }

  it('explains the org-context 403 in Chinese instead of the English token', async () => {
    useLocale().setLocale('zh-CN')
    mocks.get.mockRejectedValue(orgContextFailure())
    await mount()
    const alert = root.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toBe('当前账号没有唯一的有效组织：没有组织请联系管理员加入组织；属于多个组织请先在上方选择组织。')
    expect(alert).not.toContain('elearning_installation_request_failed')
    expect(alert).not.toContain('ORG_CONTEXT_REQUIRED')
  })

  it('shows the closed failure as one fixed Chinese sentence for the org code on another status and for codeless failures', async () => {
    useLocale().setLocale('zh-CN')
    mocks.get.mockRejectedValueOnce(orgContextFailure(400))
    await mount()
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('云课堂安装状态请求失败，请重试。')
    mocks.get.mockRejectedValueOnce(Object.assign(new Error('request_failed'), { status: 403, code: 'request_failed' }))
    button('重试').click(); await flush()
    const alert = root.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toBe('云课堂安装状态请求失败，请重试。')
    expect(alert).not.toContain('elearning_installation_request_failed')
    expect(alert).not.toContain('request_failed')
    useLocale().setLocale('en'); await flush()
    // The closed token remains the English text (and the stored value behind both).
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('elearning_installation_request_failed')
  })

  it('offers the session-org selector to a multi-organization member only, reloading only from the stale banner', async () => {
    sessionOrgFake.orgs = ['org-a']
    sessionOrgFake.currentOrgId = 'org-a'
    mocks.get.mockResolvedValue({ status: 'active', notificationsEnabled: false, canManage: false })
    await mount()
    expect(sessionOrgFake.load).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="session-org-switcher"]')).toBeNull()
    app.unmount(); root.remove()

    sessionOrgFake.orgs = ['org-a', 'org-b']
    mocks.get.mockRejectedValue(orgContextFailure())
    await mount()
    const select = root.querySelector('[data-testid="session-org-switcher"] select') as HTMLSelectElement
    expect(select).not.toBeNull()
    sessionOrgFake.switch.mockResolvedValueOnce(true)
    select.value = 'org-b'
    select.dispatchEvent(new Event('change'))
    await flush()
    expect(sessionOrgFake.switch).toHaveBeenCalledWith('org-b')
    expect(reload).not.toHaveBeenCalled()
    const banner = root.querySelector('[data-testid="elearning-session-org-stale"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(root.querySelector('.elearning-installation')?.hasAttribute('inert')).toBe(true)
    ;(banner.querySelector('[data-testid="elearning-session-org-reload"]') as HTMLButtonElement).click()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('disables the organization selector while an installation request is pending', async () => {
    sessionOrgFake.orgs = ['org-a', 'org-b']
    sessionOrgFake.currentOrgId = 'org-a'
    mocks.get.mockReturnValue(new Promise(() => {}))
    await mount()
    const select = root.querySelector('[data-testid="session-org-switcher"] select') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.disabled).toBe(true)
  })
})
