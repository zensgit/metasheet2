import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { compileStyle, parse } from 'vue/compiler-sfc'
import { ElMessageBox } from 'element-plus'
import DirectoryConnectionDisablePanel from '../src/components/directory/DirectoryConnectionDisablePanel.vue'
import DirectoryManagementView from '../src/views/DirectoryManagementView.vue'
import DirectoryOperationResults from '../src/components/directory/DirectoryOperationResults.vue'
import { directoryManagementKey, useDirectoryManagement } from '../src/components/directory/useDirectoryManagement'
import AttendanceDingTalkMicroappHelpView from '../src/views/AttendanceDingTalkMicroappHelpView.vue'

const directoryStyleSources = import.meta.glob<string>([
  '../src/views/DirectoryManagementView.vue',
  '../src/components/directory/Directory*.vue',
  '!../src/components/directory/DirectoryDeprovisionEvidencePanel.vue',
  '!../src/components/directory/DirectoryConnectionDisablePanel.vue',
  '!../src/components/directory/DirectoryIntegrationIdentityPanel.vue',
  '!../src/components/directory/DirectoryOptionPicker.vue',
  '!../src/components/directory/DirectoryQuickSearch.vue',
], { eager: true, query: '?raw', import: 'default' })

const directoryStyleComponents: Record<string, object> = {
  '../src/views/DirectoryManagementView.vue': DirectoryManagementView,
  ...import.meta.glob<object>('../src/components/directory/Directory*.vue', { eager: true, import: 'default' }),
}

function compileDirectoryStyle(filename: string, source: string): string {
  const style = parse(source).descriptor.styles.find((entry) => entry.src?.endsWith('directory-admin.css'))
  expect(style).toBeDefined()
  expect(style?.scoped).toBe(true)
  const scopeId = Reflect.get(directoryStyleComponents[filename], '__scopeId') as string | undefined
  expect(scopeId).toMatch(/^data-v-/)
  const stylesheetUrl = new URL(style!.src!, new URL(filename, import.meta.url))
  const compiled = compileStyle({
    source: readFileSync(fileURLToPath(stylesheetUrl), 'utf8'),
    filename,
    id: scopeId!,
    scoped: style?.scoped,
  })
  expect(compiled.errors).toEqual([])
  return compiled.code
}

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function scopesSharedDirectoryStylesheet(source: string): boolean {
  return /<style\b[^>]*\sscoped\b[^>]*\bsrc=["'][^"']*directory-admin\.css["']/.test(source)
}

describe('directory component style isolation', () => {
  it('covers the view and every extracted section', () => {
    expect(Object.keys(directoryStyleSources)).toEqual(expect.arrayContaining([
      '../src/views/DirectoryManagementView.vue',
      '../src/components/directory/DirectoryAccountsSection.vue',
    ]))
  })

  it('includes every directory block that scopes the shared stylesheet', () => {
    const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const directoryDir = join(webRoot, 'src/components/directory')
    const componentSources = readdirSync(directoryDir)
      .filter((name) => name.startsWith('Directory') && name.endsWith('.vue'))
      .filter((name) => scopesSharedDirectoryStylesheet(readFileSync(join(directoryDir, name), 'utf8')))
      .map((name) => `../src/components/directory/${name}`)
    const viewSource = readFileSync(join(webRoot, 'src/views/DirectoryManagementView.vue'), 'utf8')
    const expected = [
      ...(scopesSharedDirectoryStylesheet(viewSource) ? ['../src/views/DirectoryManagementView.vue'] : []),
      ...componentSources,
    ].sort()
    expect(Object.keys(directoryStyleSources).sort()).toEqual(expected)
  })

  it.each(Object.entries(directoryStyleSources))('keeps shared styles scoped in %s', (filename, source) => {
    const stylesheet = document.createElement('style')
    const inside = document.createElement('button')
    const outside = document.createElement('button')
    stylesheet.textContent = compileDirectoryStyle(filename, source)
    inside.className = 'directory-admin__button'
    inside.setAttribute(Reflect.get(directoryStyleComponents[filename], '__scopeId'), '')
    outside.className = 'directory-admin__button'
    document.body.append(inside, outside)
    const outsideBackground = getComputedStyle(outside).backgroundColor
    document.head.append(stylesheet)
    try {
      expect(getComputedStyle(inside).backgroundColor).toBe('rgb(29, 78, 216)')
      expect(getComputedStyle(outside).backgroundColor).toBe(outsideBackground)
    } finally {
      stylesheet.remove()
      inside.remove()
      outside.remove()
    }
  })
})

async function flushUi(cycles = 6): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function createJsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

function registerRouterLink(app: App<Element>, withHref = false): void {
  app.component('RouterLink', {
    props: ['to'],
    computed: {
      resolvedHref(): string {
        return typeof this.to === 'string' ? this.to : String(this.to || '')
      },
    },
    template: withHref ? '<a :href="resolvedHref"><slot /></a>' : '<a><slot /></a>',
  })
}

function findAccountsSection(container: HTMLElement): HTMLElement {
  const section = Array.from(container.querySelectorAll('.directory-admin__section')).find((candidate) => candidate.textContent?.includes('成员账号'))
  if (!(section instanceof HTMLElement)) {
    throw new Error('Accounts section not found')
  }
  return section
}

function createIntegration(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'dingtalk',
    id: 'dir-1',
    name: 'DingTalk CN',
    corpId: 'dingcorp',
    status: 'active',
    syncEnabled: true,
    scheduleCron: null,
    defaultDeprovisionPolicy: 'mark_inactive',
    lastSyncAt: '2026-04-08T01:00:00.000Z',
    lastSuccessAt: '2026-04-08T01:00:00.000Z',
    lastError: null,
    config: {
      appKey: 'ding-app-key',
      appSecretConfigured: true,
      rootDepartmentId: '1',
      baseUrl: null,
      pageSize: 50,
      admissionMode: 'manual_only',
      admissionDepartmentIds: [],
      excludeDepartmentIds: [],
      memberGroupSyncMode: 'disabled',
      memberGroupDepartmentIds: [],
      memberGroupDefaultRoleIds: [],
      memberGroupDefaultNamespaces: [],
    },
    stats: {
      departmentCount: 12,
      accountCount: 98,
      pendingLinkCount: 4,
      linkedCount: 88,
      lastRunStatus: 'completed',
    },
    ...overrides,
  }
}

function createAccount(overrides: Record<string, unknown> = {}) {
  // Stand-in for the server's grantOpenIdAvailable when a fixture does not set it: what the server
  // answers for an account with no linked DingTalk-login openId on file (corp member ⇒ needs its
  // own openId). Tests about the linked-openId path set grantOpenIdAvailable explicitly.
  const corpId = 'corpId' in overrides ? overrides.corpId as string | null : 'dingcorp'
  const openId = 'openId' in overrides ? overrides.openId as string | null : 'open-1'
  const grantOpenIdAvailable = !(corpId && corpId.trim()) || Boolean(openId && openId.trim())
  return {
    grantOpenIdAvailable,
    id: 'account-1',
    integrationId: 'dir-1',
    provider: 'dingtalk',
    corpId: 'dingcorp',
    externalUserId: '0447654442691174',
    unionId: 'union-1',
    openId: 'open-1',
    externalKey: 'union-1',
    name: '林岚',
    email: null,
    mobile: '13900001234',
    isActive: true,
    updatedAt: '2026-04-08T01:00:00.000Z',
    linkStatus: 'unmatched',
    matchStrategy: 'none',
    reviewedBy: null,
    reviewNote: null,
    linkUpdatedAt: '2026-04-08T01:00:00.000Z',
    localUser: null,
    departmentPaths: ['DingTalk CN'],
    ...overrides,
  }
}

function createAccountListPayload(items: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      items,
      total: items.length,
      page: 1,
      pageSize: 25,
      ...overrides,
    },
  }
}

function createScheduleSnapshotPayload(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      snapshot: {
        integrationId: 'dir-1',
        syncEnabled: true,
        scheduleCron: '*/15 * * * *',
        cronValid: true,
        nextExpectedRunAt: '2026-04-08T01:15:00.000Z',
        lastRun: {
          id: 'run-1',
          status: 'completed',
          startedAt: '2026-04-08T01:00:00.000Z',
          finishedAt: '2026-04-08T01:05:00.000Z',
          stats: {},
          errorMessage: null,
          triggeredBy: 'admin-1',
          triggerSource: 'manual',
          createdAt: '2026-04-08T01:00:00.000Z',
          updatedAt: '2026-04-08T01:05:00.000Z',
        },
        lastManualRun: {
          id: 'run-1',
          status: 'completed',
          startedAt: '2026-04-08T01:00:00.000Z',
          finishedAt: '2026-04-08T01:05:00.000Z',
          stats: {},
          errorMessage: null,
          triggeredBy: 'admin-1',
          triggerSource: 'manual',
          createdAt: '2026-04-08T01:00:00.000Z',
          updatedAt: '2026-04-08T01:05:00.000Z',
        },
        lastAutomaticRun: null,
        observationStatus: 'awaiting_first_run',
        observationMessage: '已配置 cron，等待首次自动触发或尚未观察到调度执行。',
        ...overrides,
      },
    },
  }
}

function createAlertListPayload(items: Record<string, unknown>[]) {
  return {
    ok: true,
    data: {
      items,
      total: items.length,
      page: 1,
      pageSize: 20,
      filter: 'all',
    },
  }
}

function createReviewItemsPayload(items: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      items,
      total: items.length,
      page: 1,
      pageSize: 100,
      filter: 'all',
      ...overrides,
    },
  }
}

function createTestResultPayload(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      corpId: 'dingcorp',
      rootDepartmentId: '1',
      appKey: 'ding-app-key',
      departmentSampleCount: 0,
      sampledDepartments: [],
      userSampleCount: 1,
      sampledUsers: [
        { userId: '0447654442691174', name: '林岚' },
      ],
      diagnostics: {
        rootDepartmentChildCount: 0,
        rootDepartmentDirectUserCount: 1,
        rootDepartmentDirectUserHasMore: false,
        rootDepartmentDirectUserCountWithAccessLimit: 1,
        rootDepartmentDirectUserHasMoreWithAccessLimit: false,
        sampledRootDepartmentUsers: [
          { userId: '0447654442691174', name: '林岚' },
        ],
        sampledRootDepartmentUsersWithAccessLimit: [
          { userId: '0447654442691174', name: '林岚' },
        ],
      },
      summary: {
        code: 'scope_or_root_misconfigured',
        title: '通讯录范围或根部门疑似配置不当',
        nextAction: '请按预期的同步范围核对应用通讯录权限范围与根部门 ID；正常的叶子部门或小范围目录也可能出现此结果。本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。',
      },
      warnings: [
        '根部门 1 未返回任何子部门。',
        '根部门 1 当前仅返回 1 个直属成员；如果钉钉企业通讯录里实际成员更多，通常是应用通讯录接口范围未覆盖，或根部门 ID 配置不正确。',
      ],
      ...overrides,
    },
  }
}

function createApiErrorResponse(message: string) {
  return createJsonResponse({ ok: false, error: { code: 'INTERNAL_ERROR', message } }, 500)
}

// Review-queue fixtures for the batch follow-up tests: a pending row without a recommendation
// (手动 / admit), a pending row with one (推荐), and an inactive linked row (停权).
function createManualPendingReviewItem(id: string, name: string, accountOverrides: Record<string, unknown> = {}) {
  return {
    kind: 'pending_binding',
    reason: '目录成员尚未绑定本地用户。',
    account: createAccount({ id, name, externalUserId: `ext-${id}`, ...accountOverrides }),
    recommendations: [],
    recommendationStatus: {
      code: 'no_exact_match',
      message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
    },
    flags: { missingUnionId: false, missingOpenId: false },
    actionable: { canBatchUnbind: false, canConfirmRecommendation: false },
  }
}

function createRecommendedPendingReviewItem(id: string, name: string, localUser: Record<string, unknown>, accountOverrides: Record<string, unknown> = {}) {
  return {
    kind: 'pending_binding',
    reason: '目录成员尚未绑定本地用户。',
    account: createAccount({ id, name, externalUserId: `ext-${id}`, ...accountOverrides }),
    recommendations: [{
      localUser: { ...localUser, role: 'user', isActive: true },
      reasons: ['email'],
    }],
    recommendationStatus: {
      code: 'recommended',
      message: '已命中唯一精确候选，可直接确认推荐绑定。',
    },
    flags: { missingUnionId: false, missingOpenId: false },
    actionable: { canBatchUnbind: false, canConfirmRecommendation: true },
  }
}

function createInactiveLinkedReviewItem(id: string, name: string, localUser: Record<string, unknown>) {
  return {
    kind: 'inactive_linked',
    reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
    account: createAccount({
      id,
      name,
      externalUserId: `ext-${id}`,
      isActive: false,
      linkStatus: 'linked',
      matchStrategy: 'external_identity',
      localUser,
    }),
    recommendations: [],
    recommendationStatus: null,
    flags: { missingUnionId: false, missingOpenId: false },
    actionable: { canBatchUnbind: true, canConfirmRecommendation: false },
  }
}

function createLinkedAccount(id: string, name: string, localUser: Record<string, unknown>) {
  return createAccount({ id, name, externalUserId: `ext-${id}`, linkStatus: 'linked', matchStrategy: 'manual_admin', localUser })
}

function readReviewCheckboxes(container: HTMLElement) {
  return Array.from(container.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
}

function findReviewCheckbox(container: HTMLElement, name: string) {
  return readReviewCheckboxes(container).find((checkbox) => checkbox.closest('.directory-admin__review-item')?.textContent?.includes(name))
}

function setReviewChecked(container: HTMLElement, name: string, checked: boolean) {
  const checkbox = findReviewCheckbox(container, name)
  if (!checkbox) throw new Error(`Review checkbox not found: ${name}`)
  checkbox.checked = checked
  checkbox.dispatchEvent(new Event('change', { bubbles: true }))
}

function setBindingDraft(container: HTMLElement, name: string, value: string) {
  const item = Array.from(container.querySelectorAll('.directory-admin__review-item')).find((row) => row.textContent?.includes(name))
  const input = item?.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]')
  if (!(input instanceof HTMLInputElement)) throw new Error(`Binding input not found: ${name}`)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButtonByLabel(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim().startsWith(label))
}

function clickButton(container: HTMLElement, label: string) {
  const button = findButtonByLabel(container, label)
  if (!button) throw new Error(`Button not found: ${label}`)
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

// The six requests the view makes on mount with one integration selected.
function mockInitialLoad(reviewItems: Record<string, unknown>[], accounts: Record<string, unknown>[]) {
  apiFetchMock
    .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
    .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
    .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
    .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
    .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload(reviewItems)))
    .mockResolvedValueOnce(createJsonResponse(createAccountListPayload(accounts)))
}

// The three reloads a batch action issues, in request order; a string stands for a 500 with that message.
function mockBatchReload(responses: {
  integrations?: string
  reviewItems: Record<string, unknown>[] | string
  accounts: Record<string, unknown>[] | string
}) {
  apiFetchMock
    .mockResolvedValueOnce(typeof responses.integrations === 'string'
      ? createApiErrorResponse(responses.integrations)
      : createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
    .mockResolvedValueOnce(typeof responses.reviewItems === 'string'
      ? createApiErrorResponse(responses.reviewItems)
      : createJsonResponse(createReviewItemsPayload(responses.reviewItems)))
    .mockResolvedValueOnce(typeof responses.accounts === 'string'
      ? createApiErrorResponse(responses.accounts)
      : createJsonResponse(createAccountListPayload(responses.accounts)))
}

describe('DirectoryManagementView', () => {
  describe('department mirror read evidence', () => {
    const row = {
      id: 'row-scope', integrationId: 'dir-1', provider: 'dingtalk', externalDepartmentId: 'scope-a',
      parentExternalDepartmentId: null, name: 'Scope A', fullPath: 'Scope A', orderIndex: 1,
      isActive: true, lastSeenAt: '2026-05-13T00:00:00Z', updatedAt: '2026-05-13T00:00:00Z',
      accountCount: 1, linkedAccountCount: 1, childCount: 0,
    }
    const list = (items: unknown[]) => ({ ok: true, data: { items, total: items.length } })
    const url = '/api/admin/directory/integrations/dir-1/departments'

    async function mountScopedDraft(scope = 'scope-a') {
      mockInitialLoad([], [])
      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()
      const draft = container!.querySelector<HTMLInputElement>('[placeholder^="填写部门 ID"]')!
      draft.value = scope
      draft.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      const mirror = Array.from(container!.querySelectorAll<HTMLElement>('.directory-admin__section'))
        .find((section) => section.querySelector('h3')?.textContent === '组织架构镜像')!
      const picker = container!.querySelector<HTMLElement>('[data-testid="directory-admission-department-picker"]')!
      return { draft, mirror, picker }
    }

    function expectUnavailable(mirror: HTMLElement) {
      expect.soft(Array.from(mirror.querySelectorAll(':scope > .directory-admin__chips > span'), (chip) => chip.textContent?.trim())).toEqual([])
      expect.soft(mirror.querySelector('.directory-admin__reference-issues')?.textContent?.trim()).toBeUndefined()
      expect.soft(mirror.querySelector(':scope > .directory-admin__empty')?.textContent ?? '').not.toMatch(/暂无已同步部门|请先执行手动同步/)
    }

    it.each([
      ['HTTP 503', list([row]), 503],
      ['negative success flag', { ...list([row]), ok: false }, 200],
      ['absent success flag', { data: list([row]).data }, 200],
      ['absent data', { ok: true }, 200],
      ['absent items', { ok: true, data: { total: 0 } }, 200],
      ['non-array items', { ok: true, data: { items: {}, total: 0 } }, 200],
      ['absent total', { ok: true, data: { items: [row] } }, 200],
      ['incomplete total', { ok: true, data: { items: [row], total: 2 } }, 200],
      ['numeric external ID', list([{ ...row, externalDepartmentId: 2 }]), 200],
      ['blank external ID', list([{ ...row, externalDepartmentId: ' ' }]), 200],
      ['duplicate external ID', list([row, { ...row, id: 'other-row' }]), 200],
      ['absent active state', list([{ ...row, isActive: undefined }]), 200],
    ] as const)('does not diagnose scope from %s', async (_label, payload, status) => {
      const { mirror, draft, picker } = await mountScopedDraft()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(payload, status))
      clickButton(mirror, '加载组织架构')
      await flushUi()
      expectUnavailable(mirror)
      expect(mirror.querySelector('.directory-admin__status--error')?.textContent?.trim()).toBeTruthy()
      expect(picker.querySelector('.directory-picker__chip-label')?.textContent).toBe('scope-a')
      expect(draft.value).toBe('scope-a')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url]])
    })

    it('keeps a draft diff factual without mirror evidence', async () => {
      const { mirror } = await mountScopedDraft()
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false }, 503))
      clickButton(mirror, '加载组织架构')
      await flushUi()
      clickButton(mirror, '复制草稿变更报告')
      await flushUi()
      expect(writeText.mock.calls[0][0].split('\n').slice(-2)).toEqual(['added:', '- scope-a'])
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url]])
    })

    it('rejects a padded external ID rather than diagnosing or rewriting scope 1', async () => {
      const { mirror, draft } = await mountScopedDraft('1')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([{ ...row, externalDepartmentId: '1' }])))
      clickButton(mirror, '加载组织架构')
      await flushUi()
      expect(mirror.querySelector('.directory-admin__reference-issues--ok')).not.toBeNull()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([{ ...row, externalDepartmentId: ' 1 ' }])))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expectUnavailable(mirror)
      expect(mirror.querySelector('.directory-admin__status--error')?.textContent?.trim()).toBeTruthy()
      expect(draft.value).toBe('1')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url], [url]])
    })

    it.each(['empty', 'non-empty'])('cannot clean a formerly missing scope while a forced mirror refresh is pending: %s cache', async (cache) => {
      const { mirror, draft, picker } = await mountScopedDraft()
      const cached = { ...row, id: 'row-cache', externalDepartmentId: 'cache', name: 'Cache', fullPath: 'Cache' }
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list(cache === 'empty' ? [] : [cached])))
      picker.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      expect(findButtonByLabel(mirror, '清理全部异常引用')).toBeTruthy()
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      let finish!: (value: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expect(picker.querySelector('.directory-picker__option')?.getAttribute('data-value')).toBe(cache === 'empty' ? undefined : 'cache')
      expect(!!container!.querySelector('[data-testid="directory-root-department-select"]')).toBe(cache !== 'empty')
      expect(mirror.querySelector(':scope > .directory-admin__empty')?.textContent).toContain('加载中')
      expect.soft(mirror.querySelector('.directory-admin__reference-issues')?.textContent?.trim()).toBeUndefined()
      expect.soft(mirror.querySelector(':scope > .directory-admin__chips')?.textContent).not.toContain('异常引用')
      clickButton(mirror, '复制草稿变更报告')
      await flushUi()
      expect.soft(writeText.mock.calls[0][0].split('\n').at(-1)).toBe('- scope-a')
      findButtonByLabel(mirror, '清理全部异常引用')?.click()
      await flushUi()
      expect.soft(draft.value).toBe('scope-a')
      expect(draft.disabled || draft.readOnly).toBe(false)
      draft.value += '\ncache'
      draft.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      finish(createJsonResponse(list([cached, row])))
      await flushUi()
      expect.soft(draft.value.trim().split('\n')).toEqual(['scope-a', 'cache'])
      expect(mirror.querySelector('.directory-admin__reference-issues--ok')).not.toBeNull()
      expect(findButtonByLabel(mirror, '清理全部异常引用')).toBeUndefined()
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url], [url]])
    })

    it('blocks visible-scope bulk writes while a filtered inactive department is being refreshed', async () => {
      const { mirror, draft } = await mountScopedDraft()
      const openTab = async (tab: string) => {
        const button = container!.querySelector<HTMLButtonElement>(`#directory-tab-${tab}`)!
        button.click()
        await flushUi()
        expect(button.getAttribute('aria-selected')).toBe('true')
      }
      await openTab('organization')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([{ ...row, isActive: false }])))
      findButtonByLabel(mirror, '加载组织架构')!.click()
      await flushUi()
      findButtonByLabel(mirror, '只看停用部门')!.click()
      await flushUi()
      const writes = () => Array.from(mirror.querySelectorAll<HTMLButtonElement>('.directory-admin__visible-department-actions button'))
        .filter((button) => /批量加入当前可见|移除当前可见/.test(button.textContent ?? ''))
      expect(writes().filter((button) => !button.disabled)).toHaveLength(6)
      const remove = findButtonByLabel(mirror, '从准入白名单移除当前可见')!
      remove.click()
      await flushUi()
      expect(draft.value).toBe('')
      findButtonByLabel(mirror, '批量加入当前可见到准入白名单')!.click()
      await flushUi()
      expect(draft.value).toBe('scope-a')

      let finish!: (value: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      findButtonByLabel(mirror, '刷新组织架构')!.click()
      await flushUi()
      expect(mirror.querySelector(':scope > .directory-admin__empty')?.textContent).toContain('加载中')
      expect(mirror.querySelector('.directory-admin__reference-issues')).toBeNull()
      expect.soft(writes().filter((button) => !button.disabled).map((button) => button.textContent?.trim())).toEqual([])
      findButtonByLabel(mirror, '从准入白名单移除当前可见')?.click()
      await flushUi()
      expect.soft(draft.value).toBe('scope-a')
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      findButtonByLabel(mirror, '复制当前可见部门 ID')!.click()
      await flushUi()
      expect(writeText).toHaveBeenCalledWith('scope-a')

      await openTab('settings')
      const exclude = container!.querySelector<HTMLElement>('[data-testid="directory-exclude-department-picker"]')!
      exclude.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      exclude.querySelector<HTMLInputElement>('[data-value="scope-a"] input')!.click()
      await flushUi()
      expect(exclude.querySelector('.directory-picker__chip')?.getAttribute('data-value')).toBe('scope-a')
      container!.querySelector<HTMLElement>('[data-testid="directory-advanced-settings"] summary')!.click()
      const manual = container!.querySelector<HTMLTextAreaElement>('[placeholder^="填写需要投影"]')!
      expect(manual.closest('details')?.open).toBe(true)
      expect(manual.disabled || manual.readOnly).toBe(false)
      manual.value = 'manual-id'
      manual.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      await openTab('organization')
      finish(createJsonResponse(list([row])))
      await flushUi()
      expect(mirror.querySelector('.directory-admin__visible-department-actions')).toBeNull()
      findButtonByLabel(mirror, '全部部门')!.click()
      await flushUi()
      expect(mirror.querySelector('.directory-admin__department-node strong')?.textContent).toBe('Scope A')
      expect(mirror.querySelector('.directory-admin__department-node--inactive')).toBeNull()
      expect.soft(draft.value).toBe('scope-a')
      expect(container!.querySelector('[data-testid="directory-member-group-department-picker"] .directory-picker__chip')?.getAttribute('data-value')).toBe('manual-id')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url], [url]])
    })

    it('withdraws a formerly good mirror and retries through the real picker', async () => {
      const { mirror, draft, picker } = await mountScopedDraft()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([row])))
      clickButton(mirror, '加载组织架构')
      await flushUi()
      expect(mirror.querySelector('.directory-admin__reference-issues--ok')).not.toBeNull()
      expect(picker.querySelector('.directory-picker__chip-label')?.textContent).toBe('Scope A')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false }, 503))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expectUnavailable(mirror)
      expect(picker.querySelector('.directory-picker__chip-label')?.textContent).toBe('scope-a')
      expect(container!.querySelector('[data-testid="directory-root-department-select"]')).toBeNull()
      let finish!: (value: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      picker.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url], [url], [url]])
      expect(picker.querySelector('.directory-picker__panel')?.textContent?.trim()).toBe('加载中...')
      expectUnavailable(mirror)
      finish(createJsonResponse(list([])))
      await flushUi()
      expect(mirror.querySelector(':scope > .directory-admin__chips > span')?.textContent).toBe('部门 0')
      expect(mirror.textContent).toContain('暂无已同步部门')
      expect(mirror.querySelector('.directory-admin__reference-issues')?.textContent).toContain('引用不存在的部门 ID scope-a')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([row])))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expect(mirror.querySelector(':scope > .directory-admin__chips > span')?.textContent).toBe('部门 1')
      expect(mirror.querySelector('.directory-admin__reference-issues--ok')).not.toBeNull()
      expect(picker.querySelector('.directory-picker__chip-label')?.textContent).toBe('Scope A')
      expect(draft.value).toBe('scope-a')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url], [url], [url], [url]])
    })

    function mirrorRow(departmentId: string, parentId: string | null, overrides: Partial<typeof row> = {}) {
      return {
        ...row,
        id: `row-${departmentId}`,
        externalDepartmentId: departmentId,
        parentExternalDepartmentId: parentId,
        name: `Batch ${departmentId}`,
        fullPath: `Recorded path / ${departmentId}`,
        ...overrides,
      }
    }

    const treeNames = (mirror: HTMLElement) => Array.from(
      mirror.querySelectorAll('.directory-admin__department-node strong'), (node) => node.textContent,
    )
    const unexpandedList = (mirror: HTMLElement) => mirror.querySelector<HTMLElement>('[aria-label="未能展开层级的部门"]')
    const unexpandedLines = (mirror: HTMLElement) => Array.from(
      unexpandedList(mirror)?.querySelectorAll('li') ?? [],
      (line) => line.textContent?.replace(/\s+/g, ' ').trim(),
    )
    const totals = (mirror: HTMLElement) => Array.from(
      mirror.querySelectorAll(':scope > .directory-admin__chips > span'), (chip) => chip.textContent?.trim(),
    )

    async function loadMirror(items: ReturnType<typeof mirrorRow>[], scope = '') {
      const state = await mountScopedDraft(scope)
      container!.querySelector<HTMLButtonElement>('#directory-tab-organization')!.click()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list(items)))
      clickButton(state.mirror, '加载组织架构')
      await flushUi()
      const writeText = vi.fn<[string], Promise<void>>().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      const copy = async (label: string) => {
        writeText.mockClear()
        clickButton(state.mirror, label)
        await flushUi()
        expect(writeText).toHaveBeenCalledTimes(1)
        return writeText.mock.calls[0][0]
      }
      return { ...state, copy }
    }

    it.each([true, false])('counts both batches whether their retained parent edges join a loop: %s', async (mixed) => {
      const stale = mirrorRow('202', '101', {
        isActive: false, lastSeenAt: '2026-05-12T00:00:00Z', updatedAt: '2026-05-14T00:00:00Z',
        accountCount: 0, linkedAccountCount: 0,
      })
      const active = mirrorRow('101', mixed ? '202' : '1', { accountCount: 2 })
      const root = mirrorRow('1', null, { accountCount: 2 })
      const { mirror, copy } = await loadMirror([stale, active, root])

      expect(totals(mirror)).toEqual([
        '部门 3', '部门成员归属 4', '已关联本地账号的归属 2', '未关联本地账号的归属 2', '停用部门 1',
      ])
      expect(treeNames(mirror)).toEqual(mixed ? ['Batch 1'] : ['Batch 1', 'Batch 101', 'Batch 202'])
      expect(unexpandedLines(mirror)).toEqual(mixed ? [
        'Batch 202 · 部门 ID 202 · 记录父 ID 101 · 已停用',
        'Batch 101 · 部门 ID 101 · 记录父 ID 202 · 已启用',
      ] : [])
      expect(mirror.querySelector('.directory-admin__mirror-observation--warning')?.textContent).toContain(
        '有 1 个部门未出现在最新同步批次',
      )
      expect(unexpandedList(mirror)?.querySelector('button')).toBeFalsy()
      const observation = (await copy('复制同步观测报告')).split('\n')
      expect(observation.slice(2, 11)).toEqual([
        'Latest mirror batch: 2026-05-13T00:00:00Z',
        'Latest mirror update: 2026-05-14T00:00:00Z',
        `Integration last successful sync: ${createIntegration().lastSuccessAt}`,
        'Mirror department count: 3',
        'Current batch departments: 2',
        'Not seen in latest batch: 1',
        'Inactive departments: 1',
        'Unlinked department memberships: 2',
        '',
      ])
      const staleName = mixed ? 'Batch 202 · hierarchy_unexpanded · recordedParentId=101' : 'Recorded path / 202'
      expect(observation).toContain(`- 202 · ${staleName} · active=no · lastSeenAt=${stale.lastSeenAt}`)
      expect(observation.filter((line) => line.startsWith('Unexpanded departments:'))).toEqual(mixed ? ['Unexpanded departments: 2'] : [])
      const gapName = mixed ? 'Batch 101 · hierarchy_unexpanded · recordedParentId=202' : 'Recorded path / 101'
      expect((await copy('复制未绑定部门报告')).split('\n').slice(2)).toEqual([
        'Unlinked department memberships: 2', 'Departments with gaps: 2', '',
        '1. [active_department] 1 · Recorded path / 1 · members=2 · linked=1 · unlinked=1',
        `2. [active_department] 101 · ${gapName} · members=2 · linked=1 · unlinked=1`,
      ])
      expect((await copy('复制停用部门报告')).split('\n').slice(2)).toEqual([
        'Inactive department count: 1', '',
        `1. [inactive_department] 202 · ${staleName} · members=0 · linked=0 · unlinked=0`,
      ])
      expect(findButtonByLabel(mirror, '只看停用部门')?.textContent?.trim()).toBe(
        mixed ? '只看停用部门' : '只看停用部门 (1)',
      )
      clickButton(mirror, '只看停用部门')
      await flushUi()
      expect(treeNames(mirror)).toEqual(mixed ? [] : ['Batch 202'])
      expect(unexpandedLines(mirror)).toHaveLength(mixed ? 2 : 0)
      expect(!!findButtonByLabel(mirror, '批量加入当前可见')).toBe(!mixed)
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url]])
    })

    it('retains a rootless mirror including a downstream non-loop row and its draft reference', async () => {
      const { mirror, draft, picker, copy } = await loadMirror([
        mirrorRow('downstream', 'side-a', { accountCount: 3, lastSeenAt: '2026-05-14T00:00:00Z' }),
        mirrorRow('side-a', 'side-b', { lastSeenAt: '2026-05-14T00:00:00Z' }),
        mirrorRow('side-b', 'side-a', { lastSeenAt: '2026-05-14T00:00:00Z' }),
      ], 'downstream')
      expect(treeNames(mirror)).toEqual([])
      expect(unexpandedList(mirror)?.querySelector('h4')?.textContent).toBe('未能展开层级的部门（3）')
      expect(unexpandedLines(mirror)).toEqual([
        'Batch downstream · 部门 ID downstream · 记录父 ID side-a · 已启用',
        'Batch side-a · 部门 ID side-a · 记录父 ID side-b · 已启用',
        'Batch side-b · 部门 ID side-b · 记录父 ID side-a · 已启用',
      ])
      expect(mirror.textContent).toContain('没有可展开的部门树')
      expect(mirror.textContent).not.toMatch(/暂无已同步部门|请先执行手动同步|本地组织镜像批次一致/)
      expect(mirror.querySelector('.directory-admin__mirror-observation--warning')?.textContent).toContain('有 3 个部门未能展开层级')
      expect(mirror.querySelector('.directory-admin__reference-issues--ok')).not.toBeNull()
      expect(findButtonByLabel(mirror, '清理全部异常引用')).toBeUndefined()
      expect(findButtonByLabel(mirror, '批量加入当前可见')).toBeUndefined()
      expect(draft.value).toBe('downstream')
      picker.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      expect(picker.querySelector('.directory-picker__hint--empty')?.textContent).toContain('没有可在树中选择的部门')
      expect(picker.querySelector('.directory-picker__chip-label')?.textContent).toBe('Batch downstream（ID downstream，未能展开层级）')
      expect((await copy('复制同步观测报告')).split('\n')).toEqual(expect.arrayContaining([
        'Mirror department count: 3', 'Current batch departments: 3',
        'Latest mirror batch: 2026-05-14T00:00:00Z', 'Unexpanded departments: 3',
        '- downstream · Batch downstream · hierarchy_unexpanded · recordedParentId=side-a · active=yes',
      ]))
      expect(await copy('复制未绑定部门报告')).toContain('Unlinked department memberships: 2')
      const references = await copy('复制配置引用报告')
      expect(references).toContain('- downstream · active_department · Batch downstream · hierarchy_unexpanded · recordedParentId=side-a')
      expect(references).not.toContain('missing_from_mirror')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url]])
    })

    it('keeps a returned orphan and its child in normal tree order with the healthy copy unchanged', async () => {
      const { mirror, copy } = await loadMirror([
        mirrorRow('child', 'orphan', { orderIndex: 0 }),
        mirrorRow('root', null, { orderIndex: 2 }),
        mirrorRow('orphan', 'not-returned', { orderIndex: 1 }),
      ])
      expect(treeNames(mirror)).toEqual(['Batch orphan', 'Batch child', 'Batch root'])
      expect(Array.from(mirror.querySelectorAll<HTMLElement>('.directory-admin__department-node'), (node) => node.style.paddingLeft))
        .toEqual(['14px', '32px', '14px'])
      expect(mirror.querySelector('.directory-admin__department-node')?.textContent).toContain('上级：not-returned')
      expect(mirror.textContent).toContain('本地组织镜像批次一致，未发现停用或跨批次部门。')
      expect(unexpandedList(mirror)).toBeNull()
      expect(await copy('复制同步观测报告')).not.toMatch(/Unexpanded departments|hierarchy_unexpanded/)
    })

    it('keeps a large mixed mirror out of visible reports and draft bulk changes without losing whole-mirror rows', async () => {
      const reachable = Array.from({ length: 160 }, (_, index) => mirrorRow(
        `tree-${index}`, index === 0 ? null : 'tree-0', { orderIndex: index, accountCount: 2 },
      ))
      const unexpanded = Array.from({ length: 64 }, (_, index) => mirrorRow(
        `hidden-${index}`, index === 0 ? 'hidden-1' : 'hidden-0', { accountCount: 2 },
      ))
      const { mirror, draft, picker, copy } = await loadMirror([...unexpanded, ...reachable], 'hidden-0\nmissing-id')
      expect(treeNames(mirror)).toHaveLength(160)
      expect(unexpandedLines(mirror)).toHaveLength(64)
      expect(totals(mirror)).toContain('部门 224')
      expect(mirror.querySelector('.directory-admin__reference-issues')?.textContent).toContain('引用不存在的部门 ID missing-id')
      expect(mirror.querySelector('.directory-admin__reference-issues')?.textContent).not.toContain('引用不存在的部门 ID hidden-0')
      const search = mirror.querySelector<HTMLInputElement>('.directory-admin__department-search input')!
      search.value = 'Batch'
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(totals(mirror)).toContain('匹配 160')
      expect(await copy('复制当前可见部门 ID')).toBe(reachable.map((department) => department.externalDepartmentId).join('\n'))
      const visible = await copy('复制当前可见部门报告')
      expect(visible).toContain('Visible department count: 160')
      expect(visible).not.toContain('hidden-')
      const gaps = (await copy('复制未绑定部门报告')).split('\n')
      expect(gaps.slice(2, 4)).toEqual(['Unlinked department memberships: 224', 'Departments with gaps: 224'])
      expect(gaps.slice(5).map((line) => line.split(' · ')[0])).toEqual(
        [...reachable, ...unexpanded].map((department, index) => `${index + 1}. [active_department] ${department.externalDepartmentId}`),
      )
      clickButton(mirror, '批量加入当前可见到准入白名单')
      await flushUi()
      expect(draft.value.split('\n')).toEqual(['hidden-0', 'missing-id', ...reachable.map((department) => department.externalDepartmentId)])
      clickButton(mirror, '从准入白名单移除当前可见')
      await flushUi()
      expect(draft.value).toBe('hidden-0\nmissing-id')
      clickButton(mirror, '清理全部异常引用')
      await flushUi()
      expect(draft.value).toBe('hidden-0')

      search.value = 'hidden-0'
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(treeNames(mirror)).toEqual([])
      expect(unexpandedLines(mirror)).toHaveLength(64)
      expect(findButtonByLabel(mirror, '批量加入当前可见')).toBeUndefined()
      picker.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      const pickerSearch = picker.querySelector<HTMLInputElement>('.directory-picker__search')!
      pickerSearch.value = 'hidden-0'
      pickerSearch.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(picker.querySelector('.directory-picker__option')).toBeNull()
      expect(draft.value).toBe('hidden-0')
      expect(apiFetchMock.mock.calls.slice(6)).toEqual([[url]])
    })

    it('revalidates the temporary picker selection on same-integration refresh', async () => {
      const selectable = mirrorRow('A', null)
      const { mirror, draft } = await loadMirror([selectable], 'existing')
      const picker = mirror.querySelector<HTMLElement>('[data-testid="directory-manual-department-picker"]')!
      const selected = () => picker.querySelector('.directory-picker__chip')?.getAttribute('data-value')
      const buttons = Array.from(mirror.querySelectorAll<HTMLButtonElement>('.directory-admin__manual-department .directory-admin__department-actions button'))
      expect(buttons).toHaveLength(3)
      picker.querySelector<HTMLButtonElement>('.directory-picker__toggle')!.click()
      await flushUi()
      const pick = async () => {
        picker.querySelector<HTMLInputElement>('[data-value="A"] input')!.click()
        await flushUi()
        expect(selected()).toBe('A')
        expect(buttons.map((button) => button.disabled)).toEqual([false, false, false])
      }
      const refresh = async (items: ReturnType<typeof mirrorRow>[]) => {
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(list(items)))
        clickButton(mirror, '刷新组织架构')
        await flushUi()
      }
      await pick()
      let finish!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expect(buttons.map((button) => button.disabled)).toEqual([true, true, true])
      buttons.forEach((button) => button.click())
      expect(draft.value).toBe('existing')
      finish(createJsonResponse(list([selectable])))
      await flushUi()
      expect(selected()).toBe('A')
      expect(buttons.map((button) => button.disabled)).toEqual([false, false, false])
      buttons[0].click()
      await flushUi()
      expect(draft.value).toBe('existing\nA')

      for (const replacement of [
        [mirrorRow('B', 'C'), mirrorRow('C', 'B')],
        [mirrorRow('B', null), mirrorRow('A', 'C'), mirrorRow('C', 'A')],
      ]) {
        await refresh(replacement)
        expect(selected()).toBeUndefined()
        expect(buttons.map((button) => button.disabled)).toEqual([true, true, true])
        expect(draft.value).toBe('existing\nA')
        await refresh([selectable])
        await pick()
      }
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false }, 503))
      clickButton(mirror, '刷新组织架构')
      await flushUi()
      expect(buttons.map((button) => button.disabled)).toEqual([true, true, true])
      expect(draft.value).toBe('existing\nA')
      expect(draft.disabled || draft.readOnly).toBe(false)
      draft.value += '\nmanual'
      draft.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(container!.querySelector('[data-testid="directory-admission-department-picker"] [data-value="manual"]')).not.toBeNull()
    })

    async function mountMirrorLogic() {
      mockInitialLoad([], [])
      let management!: ReturnType<typeof useDirectoryManagement>
      app = createApp({
        setup() {
          management = useDirectoryManagement()
          return () => null
        },
      })
      app.mount(container!)
      await flushUi()
      return management
    }

    it('rejects out-of-tree and unverified IDs in the picked-department method', async () => {
      const management = await mountMirrorLogic()
      const fields = ['admission', 'exclude', 'memberGroup'] as const
      const scopes = () => fields.map((field) => management.readDepartmentTargetIds(field))
      const addPicked = (id: string) => {
        management.writePickedDepartment([id])
        fields.forEach((field) => management.addPickedDepartmentToTarget(field))
      }
      const items = [mirrorRow('visible', null), mirrorRow('hidden', 'hidden')]
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list(items)))
      await management.loadDepartments('dir-1')
      addPicked('absent')
      addPicked('hidden')
      expect(scopes()).toEqual([[], [], []])
      let finish!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      const pending = management.loadDepartments('dir-1', { force: true })
      addPicked('visible')
      expect(scopes()).toEqual([[], [], []])
      finish(createJsonResponse(list(items)))
      await pending
      addPicked('visible')
      expect(scopes()).toEqual([['visible'], ['visible'], ['visible']])
    })

    it('uses linear ID reads for 512 selected unexpanded department labels', async () => {
      const management = await mountMirrorLogic()
      const ids = Array.from({ length: 512 }, (_, index) => `ring-${index}`)
      let idReads = 0
      const items = ids.map((id, index) => ({
        ...mirrorRow(id, ids[(index + 1) % ids.length]),
        get externalDepartmentId() { idReads += 1; return id },
      }))
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list(items)))
      await management.loadDepartments('dir-1')
      management.writeDepartmentTargetText('admission', ids)
      const selectedIds = management.readDepartmentTargetIds('admission')
      expect(selectedIds).toEqual(ids)
      expect(management.unexpandedDepartments.value).toHaveLength(ids.length)
      idReads = 0
      for (const id of selectedIds) {
        const expected = `Batch ${id}（ID ${id}，未能展开层级）`
        expect(management.readUnknownDepartmentLabel(id)).toBe(expected)
        expect(management.readUnknownDepartmentLabel(id)).toBe(expected)
      }
      expect(idReads).toBeLessThanOrEqual(ids.length * 3)
      expect(management.readUnknownDepartmentLabel('absent')).toBe('未知部门（ID absent）')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(list([mirrorRow(ids[0], ids[0], { name: 'Renamed' })])))
      await management.loadDepartments('dir-1', { force: true })
      expect(management.readUnknownDepartmentLabel(ids[0])).toBe(`Renamed（ID ${ids[0]}，未能展开层级）`)
      expect(management.readUnknownDepartmentLabel(ids[1])).toBe(`未知部门（ID ${ids[1]}）`)
    })
  })

  it.each(['shared-linked', 'distinct-linked', 'shared-unlinked'])('department membership totals: %s', async (scenario) => {
    const sharedUnlinked = scenario === 'shared-unlinked'
    const memberships = sharedUnlinked
      ? [{ id: 'unlinked', linked: false, departments: ['1', '2'] }]
      : scenario === 'shared-linked'
        ? [{ id: 'linked', linked: true, departments: ['1', '2'] }, { id: 'unlinked', linked: false, departments: ['1'] }]
        : [{ id: 'linked-a', linked: true, departments: ['1'] }, { id: 'linked-b', linked: true, departments: ['2'] }, { id: 'unlinked', linked: false, departments: ['1'] }]
    expect(new Set(memberships.map((account) => account.id)).size).toBe(sharedUnlinked ? 1 : scenario === 'shared-linked' ? 2 : 3)
    const departments = ['1', '2'].map((externalDepartmentId, index) => {
      const accounts = memberships.filter((account) => account.departments.includes(externalDepartmentId))
      return {
        id: `dept-${externalDepartmentId}`, integrationId: 'dir-1', provider: 'dingtalk',
        externalDepartmentId, parentExternalDepartmentId: index === 0 ? null : '1',
        name: index === 0 ? '合成根部门' : '合成子部门', fullPath: index === 0 ? '合成根部门' : '合成根部门 / 合成子部门',
        orderIndex: index, isActive: index === 0, lastSeenAt: '2026-05-13T00:00:00.000Z', updatedAt: '2026-05-13T00:00:00.000Z',
        accountCount: accounts.length, linkedAccountCount: accounts.filter((account) => account.linked).length, childCount: 0,
      }
    })
    expect(departments.map(({ accountCount, linkedAccountCount }) => [accountCount, linkedAccountCount])).toEqual(sharedUnlinked ? [[1, 0], [1, 0]] : [[2, 1], [1, 1]])
    mockInitialLoad([], [])
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: departments, total: 2 } }))
    const clipboardWriteText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboardWriteText } })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const section = Array.from(container!.querySelectorAll<HTMLElement>('.directory-admin__section'))
      .find((element) => element.querySelector('h3')?.textContent === '组织架构镜像')!
    expect(section).toBeTruthy()
    const click = async (label: string) => {
      const button = Array.from(section.querySelectorAll('button')).find((element) => element.textContent?.trim() === label)
      expect(button).toBeTruthy()
      button!.click()
      await flushUi()
    }
    await click('加载组织架构')
    const totals = () => Array.from(section.querySelectorAll(':scope > .directory-admin__chips > .directory-admin__chip')).map((element) => element.textContent?.trim())
    const expected = sharedUnlinked
      ? ['部门成员归属 2', '已关联本地账号的归属 0', '未关联本地账号的归属 2']
      : ['部门成员归属 3', '已关联本地账号的归属 2', '未关联本地账号的归属 1']
    expect(totals()).toEqual(['部门 2', ...expected, '停用部门 1'])
    expect(section.querySelector(':scope > .directory-admin__hint')?.textContent?.trim()).toBe('按全部已加载部门汇总；同一账号在多个部门会重复计数，不代表组织去重人数。关联本地账号不代表已开通扫码登录。')
    const rows = Array.from(section.querySelectorAll('.directory-admin__department-node'))
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => Array.from(row.querySelectorAll('.directory-admin__chips > .directory-admin__chip')).map((element) => element.textContent?.trim()).slice(0, 2))).toEqual(sharedUnlinked ? [['成员 1', '已绑定 0'], ['成员 1', '已绑定 0']] : [['成员 2', '已绑定 1'], ['成员 1', '已绑定 1']])
    expect(rows[1].getAttribute('style')).not.toBe(rows[0].getAttribute('style'))
    for (const label of ['复制未绑定部门报告', '复制同步观测报告']) {
      await click(label)
      const report = String(clipboardWriteText.mock.calls.at(-1)![0])
      expect(report.split('\n').filter((line) => line.startsWith('Unlinked '))).toEqual([`Unlinked department memberships: ${sharedUnlinked ? 2 : 1}`])
      expect(report).not.toContain('Unlinked member count:')
      if (label === '复制未绑定部门报告') {
        expect(report.split('\n').filter((line) => /^\d+\./.test(line))).toEqual(sharedUnlinked ? [
          '1. [active_department] 1 · 合成根部门 · members=1 · linked=0 · unlinked=1',
          '2. [inactive_department] 2 · 合成根部门 / 合成子部门 · members=1 · linked=0 · unlinked=1',
        ] : ['1. [active_department] 1 · 合成根部门 · members=2 · linked=1 · unlinked=1'])
      }
    }
    const filter = Array.from(section.querySelectorAll('button')).find((element) => element.textContent?.trim() === '查看停用部门')!
    expect(filter).toBeTruthy()
    filter.click()
    await flushUi()
    expect(section.querySelectorAll('.directory-admin__department-node')).toHaveLength(1)
    expect(totals()).toEqual(['部门 2', ...expected, '停用部门 1'])
  })

  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
  let scrollIntoViewMock = vi.fn()

  beforeEach(() => {
    window.history.replaceState({}, '', '/admin/directory')
    apiFetchMock.mockReset()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    scrollIntoViewMock = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewMock,
    })
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: originalScrollIntoView,
    })
    Reflect.deleteProperty(navigator, 'clipboard')
    window.history.replaceState({}, '', '/')
    app = null
    container = null
    vi.restoreAllMocks()
  })

  it('groups the nine integration actions once by purpose without changing their enabled state', async () => {
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const groups = [
      ['directory-connection-settings', ['保存变更', '测试连通性']],
      ['directory-notification-settings', ['测试工作通知', '保存 Agent ID']],
      ['directory-approval-settings', ['生成随机密钥', '保存对外访问地址']],
      ['directory-sync-actions', ['预览同步', '手动同步', '后台同步']],
    ] as const
    for (const [testId, labels] of groups) {
      const group = container!.querySelector(`[data-testid="${testId}"]`)!
      expect(group).toBeInstanceOf(HTMLElement)
      for (const label of labels) {
        expect(Array.from(container!.querySelectorAll('button')).filter((button) => button.textContent?.trim() === label)).toHaveLength(1)
        expect(findButtonByLabel(group as HTMLElement, label)).toBeTruthy()
      }
    }
    expect(findButtonByLabel(container!, '保存 Agent ID')?.disabled).toBe(true)
    expect(findButtonByLabel(container!, '手动同步')?.disabled).toBe(false)
    expect(findButtonByLabel(container!, '生成随机密钥')?.classList.contains('directory-admin__button--danger')).toBe(true)
    expect(container!.querySelector('#directory-panel-sync [data-testid="directory-sync-actions"]')).not.toBeNull()
    expect(container!.querySelector('#directory-panel-settings [data-testid="directory-connection-settings"]')).not.toBeNull()
  })

  it('shows overview cards with explicit count scopes instead of subtracting incompatible totals', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration({
        stats: { departmentCount: 12, accountCount: 1, linkedCount: 88, pendingLinkCount: 4, lastRunStatus: 'completed' },
      })] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([
        { id: 'alert-overview', level: 'warning', code: 'TEST_ALERT', message: 'Test alert', createdAt: '2026-04-08T01:00:00Z', acknowledgedAt: null },
      ])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount(),
        createAccount({ id: 'pending', linkStatus: 'pending' }),
      ], { total: 50 })))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const cards = container!.querySelector('[data-testid="directory-overview-cards"]')!
    expect(cards.querySelectorAll('article')).toHaveLength(8)
    const numbers = Array.from(cards.querySelectorAll('strong')).map((node) => node.textContent)
    expect(numbers.slice(0, 5)).toEqual(['12', '1', '88', '4', '1'])
    expect(cards.textContent).toContain('不是全量统计')
    expect(cards.textContent).toContain('自动同步已启用')
    expect(cards.textContent).toContain('待确认 1 条')
    expect(cards.textContent).toContain('TEST_ALERT')
    expect(apiFetchMock).toHaveBeenCalledTimes(6)
  })

  it.each(['loading', 'out-of-order'])('keeps overview data bound to its current integration during %s responses', async (mode) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const slowId = mode === 'loading' ? 'dir-2' : 'dir-1'
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/directory/integrations') {
        return createJsonResponse({ ok: true, data: { items: [createIntegration({ name: 'Alpha' }), createIntegration({ id: 'dir-2', name: 'Beta' })] } })
      }
      const id = url.includes('/dir-2/') ? 'dir-2' : 'dir-1'
      if (id === slowId && /\/(accounts|alerts|schedule)[?]?/.test(url)) await pending
      if (url.includes('/accounts?')) {
        return createJsonResponse(createAccountListPayload(
          Array.from({ length: id === 'dir-1' ? 3 : 1 }, (_, index) => createAccount({ id: `${id}-${index}` })),
        ))
      }
      if (url.includes('/alerts?')) {
        return createJsonResponse(createAlertListPayload([{ id, code: id === 'dir-1' ? 'A_ONLY' : 'B_ONLY', level: 'warning', createdAt: '2026-04-08T01:00:00Z', acknowledgedAt: null }]))
      }
      if (url.includes('/schedule')) return createJsonResponse(createScheduleSnapshotPayload({ syncEnabled: id === 'dir-1', observationStatus: id === 'dir-1' ? 'awaiting_first_run' : 'disabled' }))
      return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const unmatched = () => container!.querySelector('[data-overview="unmatched"] strong')?.textContent
    const alerts = () => container!.querySelector('[data-overview="alerts"]')?.textContent
    if (mode === 'loading') expect(unmatched()).toBe('3')
    const beta = Array.from(container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item')).find((button) => button.textContent?.includes('用途：Beta'))!
    expect(beta).toBeTruthy()
    beta.click()
    await flushUi()
    if (mode === 'loading') {
      expect(unmatched()).toBe('加载中...')
      expect(alerts()).toContain('加载中...')
      expect(alerts()).not.toContain('A_ONLY')
    } else {
      expect(unmatched()).toBe('1')
      expect(alerts()).toContain('B_ONLY')
    }
    release()
    await flushUi(12)
    expect(unmatched()).toBe('1')
    expect(alerts()).toContain('B_ONLY')
    expect(alerts()).not.toContain('A_ONLY')
    expect(container!.querySelector('[data-overview="schedule"]')?.textContent).toContain('仅手动同步')
  })

  it('ignores an earlier member search when a newer search in the same integration has finished', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/directory/integrations') return createJsonResponse({ ok: true, data: { items: [createIntegration()] } })
      if (url.includes('/accounts?')) {
        if (!url.includes('q=newer')) await pending
        return createJsonResponse(createAccountListPayload([createAccount({ name: url.includes('q=newer') ? 'Newer result' : 'Stale result', linkStatus: url.includes('q=newer') ? 'linked' : 'unmatched' })]))
      }
      if (url.includes('/schedule')) return createJsonResponse(createScheduleSnapshotPayload())
      return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const search = container!.querySelector<HTMLInputElement>('input[placeholder="搜索姓名 / 邮箱 / 手机 / 钉钉 ID / 本地用户"]')!
    search.value = 'newer'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    await flushUi()
    expect(container!.querySelector('[data-overview="unmatched"] strong')?.textContent).toBe('0')
    expect(container!.querySelector('.directory-admin__account-head strong')?.textContent).toBe('Newer result')
    release()
    await flushUi()
    expect(container!.querySelector('[data-overview="unmatched"] strong')?.textContent).toBe('0')
    expect(container!.querySelector('.directory-admin__account-head strong')?.textContent).toBe('Newer result')
  })

  it.each([200, 404, 'network'] as const)('does not restore an obsolete deep-link focus after reset (result %s)', async (status) => {
    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=late-account')
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/directory/integrations') return createJsonResponse({ ok: true, data: { items: [createIntegration({ name: 'Alpha' }), createIntegration({ id: 'dir-2', name: 'Beta' })] } })
      if (url === '/api/admin/directory/accounts/late-account') {
        await pending
        if (status === 'network') throw new Error('Obsolete navigation read failed')
        return createJsonResponse({ ok: status === 200, data: { account: createAccount({ id: 'late-account', externalUserId: 'obsolete-query' }) } }, status)
      }
      if (url.includes('/schedule')) return createJsonResponse({ ok: true, data: { snapshot: null } })
      return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    clickButton(container!, '新建集成')
    await flushUi()
    release()
    await flushUi()
    expect(container!.textContent).not.toContain('Obsolete navigation read failed')
    expect(container!.querySelector('.directory-admin__focus-card')).toBeNull()
    expect(container!.querySelector('.directory-admin__route-banner')).toBeNull()
    const beta = Array.from(container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item')).find((button) => button.textContent?.includes('用途：Beta'))!
    beta.click()
    await flushUi()
    const search = container!.querySelector<HTMLInputElement>('input[placeholder="搜索姓名 / 邮箱 / 手机 / 钉钉 ID / 本地用户"]')!
    expect(search.value).toBe('')
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('q=obsolete-query'))).toBe(false)
    expect(container!.querySelector('.directory-admin__focus-card')).toBeNull()
    expect(container!.querySelector('.directory-admin__route-banner')).toBeNull()
  })

  it('recovers the created integration and loads its detail after the first list refresh fails', async () => {
    const created = createIntegration({ id: 'dir-new', name: '新建测试集成' })
    const member = createAccount({ integrationId: created.id, name: '新集成成员' })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integration: created } }))
      .mockResolvedValueOnce(createApiErrorResponse('列表暂不可用'))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration(), created] } }))
      .mockImplementation(async (url: string) => {
        if (url.includes('/accounts?')) return createJsonResponse(createAccountListPayload([member]))
        if (url.includes('/schedule')) return createJsonResponse(createScheduleSnapshotPayload({ integrationId: created.id }))
        if (url.includes('/alerts?')) return createJsonResponse(createAlertListPayload([]))
        if (url.includes('/review-items')) return createJsonResponse(createReviewItemsPayload([]))
        return createJsonResponse({ ok: true, data: { items: [] } })
      })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    clickButton(container!, '新建集成')
    await flushUi()
    for (const [placeholder, value] of [['例如 DingTalk CN', created.name], ['dingxxxx', 'corp'], ['填写企业应用 appKey', 'key'], ['创建必填，更新可留空', 'fixture']]) {
      const input = container!.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await nextTick()
    const createButton = findButtonByLabel(container!, '创建集成')!
    expect(createButton.disabled).toBe(false)
    createButton.click()
    await flushUi()
    expect(apiFetchMock.mock.calls[1]).toEqual(['/api/admin/directory/integrations', expect.objectContaining({ method: 'POST' })])
    expect(findButtonByLabel(container!, '重试加载集成')).toBeDefined()
    expect(apiFetchMock).toHaveBeenCalledTimes(3)
    clickButton(container!, '重试加载集成')
    await flushUi()
    expect(findAccountsSection(container!).textContent).toContain('新集成成员')
    expect(container!.querySelector('[data-overview="unmatched"] strong')?.textContent).toBe('1')
    expect(container!.querySelector('[data-overview="alerts"] strong')?.textContent).toBe('0')
    expect(container!.querySelector('[data-overview="schedule"] strong')?.textContent).toBe('等待首次自动触发')
    const detailUrls = apiFetchMock.mock.calls.slice(4).map(([url]) => String(url))
    expect(detailUrls).toHaveLength(5)
    expect(detailUrls.every((url) => url.startsWith('/api/admin/directory/integrations/dir-new/'))).toBe(true)
  })

  it('shows failed overview reads as unavailable rather than successful zero counts', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/directory/integrations') return createJsonResponse({ ok: true, data: { items: [createIntegration()] } })
      if (url.includes('/accounts?') || url.includes('/alerts?') || url.includes('/schedule')) return createJsonResponse({ ok: false, error: { code: 'TEST_READ_FAILED', message: 'Read failed' } }, 503)
      return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-overview="unmatched"] strong')?.textContent).toBe('加载失败')
    expect(container!.querySelector('[data-overview="alerts"] strong')?.textContent).toBe('加载失败')
    expect(container!.querySelector('[data-overview="schedule"] strong')?.textContent).toBe('加载失败')
    expect(container!.querySelector('[data-overview="alerts"] small')).toBeNull()
  })

  it('renders key regeneration in a scoped warning color rather than the base button color', async () => {
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const stylesheet = document.createElement('style')
    stylesheet.textContent = Object.entries(directoryStyleSources).map(([filename, source]) => compileDirectoryStyle(filename, source)).join('\n')
    document.head.append(stylesheet)
    try {
      const button = findButtonByLabel(container!, '生成随机密钥')!
      expect(getComputedStyle(button).color).toBe('rgb(185, 28, 28)')
      expect(getComputedStyle(button).backgroundColor).toBe('rgb(254, 242, 242)')
      expect(getComputedStyle(button).borderTopColor).toBe('rgb(185, 28, 28)')
    } finally {
      stylesheet.remove()
    }
  })

  it('filters account states on the current page without changing requests, totals or review selection', async () => {
    const items = [
      createAccount({ id: 'linked', name: 'Linked', linkStatus: 'linked', reviewNote: 'unbound by admin', localUser: { id: 'linked-user', name: 'Linked' } }),
      createAccount({ id: 'pending', name: 'Pending', linkStatus: 'pending' }),
      createAccount({ id: 'unmatched', name: 'Unmatched' }),
      createAccount({ id: 'manual', name: 'Manual', linkStatus: 'pending', reviewNote: 'unbound by admin', reviewedBy: null }),
      createAccount({ id: 'reviewed', name: 'Reviewed', reviewedBy: 'admin-1' }),
    ]
    mockInitialLoad([], items)
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const initialCalls = apiFetchMock.mock.calls.length
    const filter = container!.querySelector<HTMLSelectElement>('[aria-label="本页成员状态"]')!
    expect(Array.from(filter.options).map((option) => option.value)).toEqual(['all', 'linked', 'pending', 'unmatched', 'manual_unbound'])
    const expected = [
      ['linked', ['Linked']],
      ['pending', ['Pending', 'Manual']],
      ['unmatched', ['Unmatched', 'Reviewed']],
      ['manual_unbound', ['Manual']],
      ['all', ['Linked', 'Pending', 'Unmatched', 'Manual', 'Reviewed']],
    ] as const
    for (const [state, names] of expected) {
      filter.value = state
      filter.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
      expect(Array.from(container!.querySelectorAll('.directory-admin__account-head strong')).map((node) => node.textContent)).toEqual(names)
    }
    expect(apiFetchMock).toHaveBeenCalledTimes(initialCalls)
    expect(container!.querySelector('.directory-admin__pagination')?.textContent).toContain('/ 5')
    expect(container!.querySelector('[data-testid="directory-account-filter-scope"]')?.textContent).toContain('不改变分页总数或待处理批量选择')
    const more = container!.querySelector<HTMLDetailsElement>('.directory-admin__account-more')!
    expect(more.open).toBe(false)
    expect(more.querySelector('summary')?.textContent).toBe('更多操作')
    expect(findButtonByLabel(more, '解除绑定')).not.toBeNull()
  })

  it('distinguishes an empty current-page state match from an empty directory and resets the filter for a new draft', async () => {
    mockInitialLoad([], [createAccount()])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const filter = container!.querySelector<HTMLSelectElement>('[aria-label="本页成员状态"]')!
    filter.value = 'linked'
    filter.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('当前页没有符合状态的成员')
    expect(container!.querySelector('.directory-admin__pagination')?.textContent).toContain('/ 1')
    clickButton(container!, '新建集成')
    await flushUi()
    expect(container!.querySelector('#directory-panel-settings')?.getAttribute('style')).not.toContain('display: none')
    expect(apiFetchMock).toHaveBeenCalledTimes(6)
  })

  it('clears all three one-time credential results without persistence or requests', async () => {
    const packets = [{ userId: 'packet-user', name: 'Packet', username: 'packet', temporaryPassword: 'Test-only-password', onboarding: null }]
    const context = {
      manualAdmissionResult: ref<Record<string, unknown> | null>({ userId: 'manual-user', accountId: 'manual-account', integrationId: 'dir-1', accountName: 'Manual', username: 'manual', bound: true, temporaryPassword: 'Test-only-manual' }),
      autoAdmissionOnboardingPackets: ref([...packets]),
      batchAdmissionOnboardingPackets: ref([...packets]),
      buildUserManagementLocation: () => '/admin/users',
      clearManualAdmissionResult: () => { context.manualAdmissionResult.value = null },
      clearAutoAdmissionOnboardingPackets: () => { context.autoAdmissionOnboardingPackets.value = [] },
      clearBatchAdmissionOnboardingPackets: () => { context.batchAdmissionOnboardingPackets.value = [] },
    }
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    const locationBefore = window.location.href
    app = createApp(DirectoryOperationResults)
    app.provide(directoryManagementKey, context as unknown as ReturnType<typeof useDirectoryManagement>)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelectorAll('[data-testid="directory-operation-results"]')).toHaveLength(1)
    expect(container!.querySelectorAll('.directory-admin__progress-card')).toHaveLength(3)
    expect(container!.textContent).toContain('Test-only-password')
    clickButton(container!, '关闭全部结果')
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-operation-results"]')).toBeNull()
    expect(context.manualAdmissionResult.value).toBeNull()
    expect(context.autoAdmissionOnboardingPackets.value).toEqual([])
    expect(context.batchAdmissionOnboardingPackets.value).toEqual([])
    expect(container!.textContent).not.toContain('Test-only')
    expect(storage).not.toHaveBeenCalled()
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(window.location.href).toBe(locationBefore)
  })

  it('labels each operation result with the integration that produced it', async () => {
    const context = {
      manualAdmissionResult: ref<Record<string, unknown> | null>({
        userId: 'manual-user',
        accountId: 'manual-account',
        integrationId: 'dir-north',
        integrationName: 'North Integration',
        accountName: 'North Member',
        username: 'north',
        bound: true,
        temporaryPassword: 'North-Password',
      }),
      autoAdmissionOnboardingPackets: ref([{
        userId: 'auto-user',
        name: 'South Member',
        username: 'south',
        temporaryPassword: 'South-Password',
        integrationName: 'South Integration',
        onboarding: null,
      }]),
      batchAdmissionOnboardingPackets: ref([{
        userId: 'batch-user',
        name: 'Unlabeled Batch',
        username: 'batch',
        temporaryPassword: 'Batch-Password',
        onboarding: null,
      }]),
      buildUserManagementLocation: () => '/admin/users',
      clearManualAdmissionResult: () => { context.manualAdmissionResult.value = null },
      clearAutoAdmissionOnboardingPackets: () => { context.autoAdmissionOnboardingPackets.value = [] },
      clearBatchAdmissionOnboardingPackets: () => { context.batchAdmissionOnboardingPackets.value = [] },
    }
    app = createApp(DirectoryOperationResults)
    app.provide(directoryManagementKey, context as unknown as ReturnType<typeof useDirectoryManagement>)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-operation-result-manual-integration"]')?.textContent).toContain('所属集成：North Integration')
    expect(container!.querySelector('[data-testid="directory-operation-result-auto-integration"]')?.textContent).toContain('所属集成：South Integration')
    expect(container!.querySelector('[data-testid="directory-operation-result-batch-integration"]')).toBeNull()
    expect(container!.querySelector('[data-testid="directory-operation-result-integration"]')).toBeNull()
  })

  it('styles the mounted view and extracted sections without styling outside elements', async () => {
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const stylesheet = document.createElement('style')
    stylesheet.textContent = Object.entries(directoryStyleSources).map(([filename, source]) => compileDirectoryStyle(filename, source)).join('\n')
    const outside = document.createElement('button')
    outside.className = 'directory-admin__button'
    document.body.append(outside)
    const outsideBackground = getComputedStyle(outside).backgroundColor
    document.head.append(stylesheet)
    try {
      const pageButton = container!.querySelector<HTMLButtonElement>('header button.directory-admin__button:not(.directory-admin__button--secondary)')!
      const formInput = container!.querySelector<HTMLInputElement>('.directory-admin__form-grid .directory-admin__input')!
      const integrationDetail = container!.querySelector<HTMLElement>('.directory-admin__item small')!
      expect(getComputedStyle(pageButton).backgroundColor).toBe('rgb(29, 78, 216)')
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await nextTick()
      const syncPanel = container!.querySelector<HTMLElement>('#directory-panel-sync')!
      expect(getComputedStyle(syncPanel).display).toBe('flex')
      expect(getComputedStyle(syncPanel).gap).toBe('20px')
      expect(getComputedStyle(formInput).borderTopWidth).toBe('1px')
      expect(getComputedStyle(formInput).borderTopColor).toBe('rgb(203, 213, 225)')
      expect(getComputedStyle(integrationDetail).color).toBe('rgb(71, 85, 105)')
      expect(getComputedStyle(outside).backgroundColor).toBe(outsideBackground)
    } finally {
      stylesheet.remove()
      outside.remove()
    }
  })

  it('changes detail tabs without reloading data and restores the selected tab from the URL', async () => {
    window.history.replaceState({}, '', '/admin/directory?tab=organization&keep=one#tree')
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('#directory-tab-organization')?.getAttribute('aria-selected')).toBe('true')
    const requestCount = apiFetchMock.mock.calls.length
    const nameInput = container!.querySelector<HTMLInputElement>('.directory-admin__form-grid input')!
    nameInput.value = 'draft-name'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    for (const tab of ['accounts', 'settings', 'sync', 'organization']) {
      container!.querySelector<HTMLButtonElement>(`#directory-tab-${tab}`)!.click()
      await flushUi(2)
      expect(container!.querySelector(`#directory-tab-${tab}`)?.getAttribute('aria-selected')).toBe('true')
      expect(getComputedStyle(container!.querySelector<HTMLElement>(`#directory-panel-${tab}`)!).display).not.toBe('none')
    }
    expect(apiFetchMock).toHaveBeenCalledTimes(requestCount)
    expect(nameInput.value).toBe('draft-name')
    expect(window.location.search).toContain('tab=organization')
    expect(window.location.search).toContain('keep=one')
    expect(window.location.hash).toBe('#tree')
    app.unmount()
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('#directory-tab-organization')?.getAttribute('aria-selected')).toBe('true')
  })

  it('returns to the overview tab when the tab query is not a directory tab', async () => {
    window.history.replaceState({}, '', '/admin/directory?tab=not-a-directory-tab&keep=1')
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('#directory-tab-overview')?.getAttribute('aria-selected')).toBe('true')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-overview')!).display).not.toBe('none')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-settings')!).display).toBe('none')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-accounts')!).display).toBe('none')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-sync')!).display).toBe('none')
    expect(window.location.search).toContain('tab=not-a-directory-tab')
    expect(window.location.search).toContain('keep=1')
  })

  it('supports keyboard tab navigation and opens settings when creating an integration', async () => {
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const overview = container!.querySelector<HTMLButtonElement>('#directory-tab-overview')!
    overview.focus()
    overview.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await flushUi(2)
    expect(document.activeElement?.id).toBe('directory-tab-accounts')
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await flushUi(2)
    expect(document.activeElement?.id).toBe('directory-tab-settings')
    expect(window.location.search).toContain('tab=settings')
    clickButton(container!, '新建集成')
    await flushUi(2)
    expect(container!.querySelector('#directory-tab-settings')?.getAttribute('aria-selected')).toBe('true')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-settings')!).display).not.toBe('none')
  })

  it('keeps integration name order and selection after saving and separates paused and unknown states', async () => {
    const zeta = createIntegration({ id: 'dir-z', name: 'Zeta' })
    const alpha = createIntegration({ id: 'dir-a', name: 'Alpha' })
    const paused = createIntegration({ id: 'dir-p', name: 'Paused', status: 'paused' })
    const unknown = createIntegration({ id: 'dir-u', name: 'Unknown', status: 'inactive' })
    let items = [zeta, paused, unknown, alpha]
    apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
      if (options?.method === 'PUT') {
        items = [unknown, alpha, paused, zeta]
        return createJsonResponse({ ok: true, data: { integration: zeta } })
      }
      return createJsonResponse({ ok: true, data: { items: url === '/api/admin/directory/integrations' ? items : [] } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const readNames = () => Array.from(container!.querySelectorAll('.directory-admin__item')).map((item) => item.querySelector('span')?.textContent)
    expect(readNames()).toEqual(['用途：Alpha', '用途：Zeta', '用途：Unknown', '用途：Paused'])
    const pausedGroup = container!.querySelector<HTMLDetailsElement>('.directory-admin__integration-group:is(details)')!
    expect(pausedGroup.open).toBe(false)
    expect(pausedGroup.querySelector('[data-testid="directory-integration-status"]')?.textContent).toBe('已暂停')
    expect(container!.querySelectorAll('[data-testid="directory-integration-status"]')[2].textContent).toBe('状态未知')
    container!.querySelector<HTMLButtonElement>('#directory-tab-settings')!.click()
    clickButton(container!, '保存变更')
    await flushUi(16)
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-z', expect.objectContaining({ method: 'PUT' }))
    expect(readNames()).toEqual(['用途：Alpha', '用途：Zeta', '用途：Unknown', '用途：Paused'])
    expect(container!.querySelector('.directory-admin__item--active')?.textContent).toContain('用途：Zeta')
    pausedGroup.open = true
    pausedGroup.querySelector<HTMLButtonElement>('button')!.click()
    await flushUi()
    expect(container!.querySelector('.directory-admin__item--active')?.textContent).toContain('用途：Paused')
  })

  it('cancels a single unbind without sending a request or changing the account', async () => {
    mockInitialLoad([], [createLinkedAccount('account-1', 'linked-member', { id: 'user-1', name: 'Member', email: 'member@example.com' })])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const requests = apiFetchMock.mock.calls.length
    const accountBefore = container!.querySelector('.directory-admin__account')!.textContent
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    clickButton(container!, '解除绑定')
    await flushUi()
    expect(ElMessageBox.confirm).toHaveBeenCalledWith(
      expect.stringContaining('已登录的会话不会被结束'),
      '确认解除绑定',
      expect.objectContaining({ confirmButtonText: '确认解除绑定', cancelButtonText: '取消' }),
    )
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
    expect(container!.querySelector('.directory-admin__account')?.textContent).toBe(accountBefore)
  })

  it('shows Chinese when unbind reports the account is busy', async () => {
    mockInitialLoad([], [createLinkedAccount('account-1', 'linked-member', { id: 'user-1', name: 'Member', email: 'member@example.com' })])
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: false,
      error: {
        code: 'USER_ACCESS_BUSY',
        message: 'The account is handling another change',
      },
    }, 409))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    clickButton(container!, '解除绑定')
    await flushUi(12)
    const status = container!.querySelector('.directory-admin__status')
    expect(status?.textContent?.trim()).toBe('相关账号正在处理另一项变更，请稍后重试。')
    expect(status?.textContent).not.toContain('The account is handling another change')
  })

  it('explains a second unbind while the first request is pending', async () => {
    const local = { id: 'user-a', name: 'Member', email: 'member@example.com' }
    mockInitialLoad([], [
      createLinkedAccount('account-a', 'first member', local),
      createLinkedAccount('account-b', 'second member', { ...local, id: 'user-b' }),
    ])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    let finish!: (response: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const [first, second] = Array.from(findAccountsSection(container!).querySelectorAll<HTMLElement>('.directory-admin__account'))
    clickButton(first, '解除绑定')
    await flushUi()
    clickButton(second, '解除绑定')
    await flushUi()
    expect(container!.textContent).toContain('已有解绑操作正在处理，请稍后再试')
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith('/unbind')).map(([url]) => url)).toEqual([
      '/api/admin/directory/accounts/account-a/unbind',
    ])
    finish(createApiErrorResponse('操作结束'))
    await flushUi()
  })

  it('explains a review-queue deprovision while another unbind is still pending', async () => {
    const local = { id: 'user-a', name: 'Member', email: 'member@example.com' }
    mockInitialLoad(
      [createInactiveLinkedReviewItem('account-review', 'review member', { ...local, id: 'user-review' })],
      [createLinkedAccount('account-a', 'first member', local)],
    )
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    let finish!: (response: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    clickButton(findAccountsSection(container!), '解除绑定')
    await flushUi()
    clickButton(container!, '停权处理')
    await flushUi()
    expect(container!.textContent).toContain('已有解绑操作正在处理，请稍后再试')
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith('/unbind')).map(([url]) => url)).toEqual([
      '/api/admin/directory/accounts/account-a/unbind',
    ])
    finish(createApiErrorResponse('操作结束'))
    await flushUi()
  })

  it('cancels a batch unbind without sending a request or clearing the selection', async () => {
    const item = createInactiveLinkedReviewItem('account-1', 'inactive-member', { id: 'user-1', name: 'Member', email: 'member@example.com' })
    mockInitialLoad([item], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const checkbox = readReviewCheckboxes(container!)[0]
    expect(checkbox).toBeDefined()
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    const requests = apiFetchMock.mock.calls.length
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    clickButton(container!, '批量停权处理')
    await flushUi()
    expect(ElMessageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('组织成员身份'), '确认解除绑定', expect.any(Object))
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
    expect(checkbox.checked).toBe(true)
  })

  it.each(['single', 'batch'])('does not submit a delayed %s unbind after the context changes', async (kind) => {
    const localUser = { id: 'user-1', name: 'Member', email: 'member@example.com' }
    mockInitialLoad(
      [createInactiveLinkedReviewItem('account-1', 'inactive-member', localUser)],
      [createLinkedAccount('account-1', 'linked-member', localUser)],
    )
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    if (kind === 'batch') {
      const checkbox = readReviewCheckboxes(container!)[0]
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
    }
    let confirm!: (value: never) => void
    vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
    const requests = apiFetchMock.mock.calls.length
    clickButton(container!, kind === 'single' ? '解除绑定' : '批量停权处理')
    await flushUi(2)
    clickButton(container!, '新建集成')
    confirm('confirm' as never)
    await flushUi()
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
    expect(container!.textContent).toContain('页面上下文已变化')
  })

  it.each(['single', 'batch'])('does not submit a delayed %s unbind after unmounting', async (kind) => {
    const localUser = { id: 'user-1', name: 'Member', email: 'member@example.com' }
    mockInitialLoad(
      [createInactiveLinkedReviewItem('account-1', 'inactive-member', localUser)],
      [createLinkedAccount('account-1', 'linked-member', localUser)],
    )
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    if (kind === 'batch') {
      const checkbox = readReviewCheckboxes(container!)[0]
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
    }
    let confirm!: (value: never) => void
    vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
    const requests = apiFetchMock.mock.calls.length
    clickButton(container!, kind === 'single' ? '解除绑定' : '批量停权处理')
    await flushUi(2)
    app.unmount()
    app = null
    confirm('confirm' as never)
    await flushUi()
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
  })

  it('freezes batch targets and the grant option before asking for confirmation', async () => {
    const localUser = { id: 'user-1', name: 'Member', email: 'member@example.com' }
    mockInitialLoad([createInactiveLinkedReviewItem('account-1', 'inactive-member', localUser)], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const checkbox = readReviewCheckboxes(container!)[0]
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    let confirm!: (value: never) => void
    vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
    clickButton(container!, '批量停权处理')
    await flushUi(2)
    const grantOption = Array.from(container!.querySelectorAll('label')).find((label) => label.textContent?.includes('停权时同时关闭钉钉登录'))!.querySelector<HTMLInputElement>('input')!
    grantOption.checked = false
    grantOption.dispatchEvent(new Event('change', { bubbles: true }))
    checkbox.checked = false
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [], updatedCount: 1, failedCount: 0 } }))
    mockBatchReload({ reviewItems: [], accounts: [] })
    confirm('confirm' as never)
    await flushUi(12)
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/batch-unbind', {
      method: 'POST',
      body: JSON.stringify({ accountIds: ['account-1'], disableDingTalkGrant: true }),
    })
  })

  it('shows member deep links even when an incoming URL requests another tab', async () => {
    const account = createAccount()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/directory/integrations') return createJsonResponse({ ok: true, data: { items: [createIntegration()] } })
      if (url === '/api/admin/directory/accounts/account-1') return createJsonResponse({ ok: true, data: { account } })
      if (url.includes('/accounts?')) return createJsonResponse(createAccountListPayload([account]))
      if (url.includes('/review-items')) return createJsonResponse(createReviewItemsPayload([]))
      return createJsonResponse({ ok: true, data: { items: [] } })
    })
    window.history.replaceState({}, '', '/admin/directory?tab=review&integrationId=dir-1&accountId=account-1')
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(12)
    expect(container!.querySelector('#directory-tab-accounts')?.getAttribute('aria-selected')).toBe('true')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-accounts')!).display).not.toBe('none')
    container!.querySelector<HTMLButtonElement>('#directory-tab-review')!.click()
    await flushUi(2)
    expect(new URL(window.location.href).searchParams.has('accountId')).toBe(false)
    expect(container!.querySelector('#directory-tab-review')?.getAttribute('aria-selected')).toBe('true')
    window.history.pushState({}, '', '/admin/directory?tab=settings&integrationId=dir-1&accountId=account-1')
    await flushUi(12)
    expect(container!.querySelector('#directory-tab-accounts')?.getAttribute('aria-selected')).toBe('true')
    expect(getComputedStyle(container!.querySelector<HTMLElement>('#directory-panel-accounts')!).display).not.toBe('none')
    const requests = apiFetchMock.mock.calls.length
    window.history.replaceState({}, '', '/admin/directory?tab=review&integrationId=dir-1&accountId=account-1')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await flushUi(2)
    expect(new URL(window.location.href).searchParams.get('tab')).toBe('accounts')
    expect(container!.querySelector('#directory-tab-accounts')?.getAttribute('aria-selected')).toBe('true')
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
  })

  it('distinguishes loading, list failure and confirmed empty, and allows a read-only retry', async () => {
    let finish!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.textContent).toContain('正在加载目录集成')
    expect(container!.textContent).not.toContain('暂无目录集成')

    finish(createJsonResponse({ error: { code: 'DIRECTORY_LIST_FAILED', message: 'Failed to load directory integrations' } }, 500))
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')?.textContent).toContain('无法确认当前集成')
    expect(container!.textContent).not.toContain('暂无目录集成')
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
    container!.querySelector<HTMLButtonElement>('[data-testid="directory-list-error"] button')!.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')).toBeNull()
    expect(container!.textContent).toContain('暂无目录集成')
    expect(apiFetchMock.mock.calls).toEqual([
      ['/api/admin/directory/integrations'],
      ['/api/admin/directory/integrations'],
    ])
  })

  it.each(['network', 'malformed'])('does not interpret a %s failure as an empty integration list', async (kind) => {
    if (kind === 'network') apiFetchMock.mockRejectedValue(new Error('network failed'))
    else apiFetchMock.mockResolvedValue(createJsonResponse({ ok: true, data: {} }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')).not.toBeNull()
    expect(container!.textContent).not.toContain('暂无目录集成')
  })

  it.each([null, '合成企业'])('labels the enterprise name, Corp ID and local organization separately (%s)', async (corpName) => {
    const integration = createIntegration({ orgId: 'synthetic-org' })
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations'
        ? [{ ...integration, config: { ...integration.config, corpName } }] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const item = container!.querySelector('.directory-admin__item')!
    expect(item.textContent).toContain(`钉钉 · ${corpName || '企业名称未提供'}`)
    expect(item.textContent).toContain('应用名称未提供')
    expect(item.textContent).toContain('身份：未核验')
    expect(item.textContent).toContain('Corp ID：dingcorp')
    expect(item.textContent).toContain('本地组织：synthetic-org')
    expect(container!.querySelector<HTMLInputElement>('input[placeholder="填写已确认的企业名称"]')?.value).toBe(corpName || '')
    expect(apiFetchMock.mock.calls.every((call) => call.length === 1)).toBe(true)
  })

  it.each(['verified', 'mismatch', 'unverified'])('shows enterprise, application and independent identity status (%s)', async (identityStatus) => {
    const base = createIntegration({ syncEnabled: false })
    const integration = { ...base, config: { ...base.config, corpName: '合成企业', appName: '合成应用', identityStatus,
      identityVerification: identityStatus === 'unverified' ? null : { appCorpId: 'other-synthetic-corp', appCorpName: '应用所属企业', checkedAt: '2026-10-30T00:00:00Z' },
    } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: { items: url === '/api/admin/directory/integrations' ? [integration] : [] } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const item = container!.querySelector('.directory-admin__item')!
    expect(item.querySelector('strong')?.textContent).toContain('合成企业')
    expect(item.textContent).toContain('应用：合成应用')
    expect(item.textContent).toContain('用途：DingTalk CN')
    expect(item.textContent).toContain('自动同步：关闭')
    expect(item.querySelector('[data-testid="directory-identity-status"]')?.textContent).toContain(identityStatus === 'verified' ? '管理员已核验' : identityStatus === 'mismatch' ? '企业与应用归属不一致' : '未核验')
    expect(item.querySelector('[role="alert"]') !== null).toBe(identityStatus === 'mismatch')
    expect(apiFetchMock.mock.calls.every((call) => call.length === 1)).toBe(true)
  })

  it.each([null, '合成企业'])('omits an unchanged enterprise name on unrelated saves (%s)', async (corpName) => {
    const base = createIntegration()
    const integration = { ...base, config: { ...base.config, corpName } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations' ? [integration] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === '保存变更')!.click()
    await flushUi()
    const writes = apiFetchMock.mock.calls.filter((call) => call[1]?.method)
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0][1].body)).not.toHaveProperty('corpName')
  })

  it.each([' 新企业 ', ''])('sends enterprise name changes only on explicit form save (%s)', async (name) => {
    const base = createIntegration()
    const integration = { ...base, config: { ...base.config, corpName: '原企业' } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations' ? [integration] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const nameInput = container!.querySelector<HTMLInputElement>('input[placeholder="填写已确认的企业名称"]')!
    nameInput.value = name
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(apiFetchMock.mock.calls.every((call) => call.length === 1)).toBe(true)
    Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === '保存变更')!.click()
    await flushUi()
    const writes = apiFetchMock.mock.calls.filter((call) => call[1]?.method)
    expect(writes).toHaveLength(1)
    expect(writes[0][0]).toBe('/api/admin/directory/integrations/dir-1')
    expect(writes[0][1].method).toBe('PUT')
    expect(JSON.parse(writes[0][1].body)).toMatchObject({ corpName: name.trim(), corpId: integration.corpId, syncEnabled: integration.syncEnabled })
  })

  it('distinguishes loading, list failure and confirmed empty, and allows a read-only retry', async () => {
    let finish!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.textContent).toContain('正在加载目录集成')
    expect(container!.textContent).not.toContain('暂无目录集成')

    finish(createJsonResponse({ error: { code: 'DIRECTORY_LIST_FAILED', message: 'Failed to load directory integrations' } }, 500))
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')?.textContent).toContain('无法确认当前集成')
    expect(container!.textContent).not.toContain('暂无目录集成')
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
    container!.querySelector<HTMLButtonElement>('[data-testid="directory-list-error"] button')!.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')).toBeNull()
    expect(container!.textContent).toContain('暂无目录集成')
    expect(apiFetchMock.mock.calls).toEqual([
      ['/api/admin/directory/integrations'],
      ['/api/admin/directory/integrations'],
    ])
  })

  it.each(['network', 'malformed'])('does not interpret a %s failure as an empty integration list', async (kind) => {
    if (kind === 'network') apiFetchMock.mockRejectedValue(new Error('network failed'))
    else apiFetchMock.mockResolvedValue(createJsonResponse({ ok: true, data: {} }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-list-error"]')).not.toBeNull()
    expect(container!.textContent).not.toContain('暂无目录集成')
  })

  it('shows enterprise metadata while a stopped connection keeps sync controls disabled', async () => {
    const base = createIntegration()
    const integration = { ...base, syncEnabled: false, config: { ...base.config, corpName: 'Synthetic enterprise', connectionDisabled: true } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations' ? [integration] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('.directory-admin__item')?.textContent).toContain('钉钉 · Synthetic enterprise')
    expect(container!.querySelector('.directory-admin__item')?.textContent).toContain('连接已停用（成员权限保留）')
    for (const label of ['手动同步', '预览同步', '后台同步', '测试连通性', '测试工作通知']) {
      const button = Array.from(container!.querySelectorAll('button')).find((candidate) => candidate.textContent?.trim() === label)!
      expect(button.disabled).toBe(true)
    }
    expect(apiFetchMock.mock.calls.every((call) => call.length === 1)).toBe(true)
  })

  it.each([null, '合成企业'])('omits an unchanged enterprise name on unrelated saves (%s)', async (corpName) => {
    const base = createIntegration()
    const integration = { ...base, config: { ...base.config, corpName } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations' ? [integration] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === '保存变更')!.click()
    await flushUi()
    const writes = apiFetchMock.mock.calls.filter((call) => call[1]?.method)
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0][1].body)).not.toHaveProperty('corpName')
  })

  it.each([' 新企业 ', ''])('sends enterprise name changes only on explicit form save (%s)', async (name) => {
    const base = createIntegration()
    const integration = { ...base, config: { ...base.config, corpName: '原企业' } }
    apiFetchMock.mockImplementation(async (url: string) => createJsonResponse({ ok: true, data: {
      items: url === '/api/admin/directory/integrations' ? [integration] : [],
    } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    const nameInput = container!.querySelector<HTMLInputElement>('input[placeholder="填写已确认的企业名称"]')!
    nameInput.value = name
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(apiFetchMock.mock.calls.every((call) => call.length === 1)).toBe(true)
    Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === '保存变更')!.click()
    await flushUi()
    const writes = apiFetchMock.mock.calls.filter((call) => call[1]?.method)
    expect(writes).toHaveLength(1)
    expect(writes[0][0]).toBe('/api/admin/directory/integrations/dir-1')
    expect(writes[0][1].method).toBe('PUT')
    expect(JSON.parse(writes[0][1].body)).toMatchObject({ corpName: name.trim(), corpId: integration.corpId, syncEnabled: integration.syncEnabled })
  })

  it('offers server OAuth configuration guidance before a directory integration exists', async () => {
    apiFetchMock.mockResolvedValue(createJsonResponse({ ok: true, data: { items: [] } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    const hint = container!.querySelector('[data-testid="dingtalk-login-config-hint"]')
    expect(hint?.textContent).toContain('不会自动开通登录')
    expect(hint?.textContent).toContain('单独开通网页扫码登录')
    expect(hint?.querySelector('a')?.getAttribute('href')).toBe('/help/attendance/dingtalk-microapp#server-login')
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations')
  })

  it('describes explicit web login activation without exposing credentials', async () => {
    apiFetchMock.mockResolvedValue(createJsonResponse({ ok: true, data: { items: [] } }))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    const hint = container!.querySelector('[data-testid="dingtalk-login-config-hint"]')!
    const text = hint.textContent!.replace(/\s+/g, ' ')
    expect(text).toContain('单独开通网页扫码登录')
    expect(hint.querySelector('[data-testid="dingtalk-login-probe-status"]')).toBeNull()
    // Opening the page does not probe; only the integrations list is fetched.
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'available',
      { success: true, data: { available: true, unavailableReason: null, missingEnv: [] } },
      '登录配置检查：配置检查通过，尚未验证实际扫码、身份关联及账号授权。',
    ],
    [
      'several missing',
      {
        success: true,
        data: {
          available: false,
          unavailableReason: 'missing_client_id',
          missingEnv: ['DINGTALK_CLIENT_ID|DINGTALK_APP_KEY', 'private-secret-value', 'DINGTALK_REDIRECT_URI'],
        },
      },
      '登录配置检查：未通过，缺少服务端环境变量 DINGTALK_CLIENT_ID（或 DINGTALK_APP_KEY）、DINGTALK_REDIRECT_URI；DINGTALK_REDIRECT_URI 须与钉钉开放平台的登录回调地址一致。',
    ],
    [
      'older backend without missingEnv',
      { success: true, data: { available: false, unavailableReason: 'missing_client_secret' } },
      '登录配置检查：未通过，缺少服务端环境变量 DINGTALK_CLIENT_SECRET（或 DINGTALK_APP_SECRET）。',
    ],
    [
      'corp not allowed',
      { success: true, data: { available: false, unavailableReason: 'corp_not_allowed', missingEnv: [], corpId: 'private-corp-value' } },
      '登录配置检查：未通过，企业白名单未放行，请检查 DINGTALK_CORP_ID 与 DINGTALK_ALLOWED_CORP_IDS。',
    ],
    [
      'unknown reason',
      { success: true, data: { available: false, unavailableReason: 'unexpected-private-value' } },
      '登录配置检查：未通过，服务端钉钉登录当前不可用。',
    ],
    [
      'probe failure',
      { success: false, error: 'private-error-value' },
      '登录配置检查：无法获取检查结果，请稍后重试。',
    ],
  ])('#6467 login probe button reports %s', async (_label, probePayload, expected) => {
    apiFetchMock.mockImplementation(async (url: string) => (
      url === '/api/auth/dingtalk/launch?probe=1'
        ? createJsonResponse(probePayload)
        : createJsonResponse({ ok: true, data: { items: [] } })
    ))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-testid="dingtalk-login-probe-button"]')!.click()
    await flushUi()

    const statusNode = container!.querySelector('[data-testid="dingtalk-login-probe-status"]')
    expect(statusNode?.textContent).toBe(expected)
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/auth/dingtalk/launch?probe=1',
      expect.objectContaining({ method: 'GET' }),
    )
    for (const value of ['private-secret-value', 'private-corp-value', 'private-error-value', 'unexpected-private-value']) {
      expect(container!.textContent).not.toContain(value)
    }
  })

  it('names the login probe a configuration check, shows a loading state, and words a pass as configuration-only', async () => {
    let resolveProbe: (value: unknown) => void = () => undefined
    apiFetchMock.mockImplementation((url: string) => (
      url === '/api/auth/dingtalk/launch?probe=1'
        ? new Promise((resolve) => { resolveProbe = resolve })
        : Promise.resolve(createJsonResponse({ ok: true, data: { items: [] } }))
    ))
    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    const button = container!.querySelector<HTMLButtonElement>('[data-testid="dingtalk-login-probe-button"]')!
    expect(button.textContent?.trim()).toBe('登录配置检查')
    expect(button.disabled).toBe(false)
    // Mounting the page sent no probe request.
    expect(apiFetchMock.mock.calls.filter(([url]) => url === '/api/auth/dingtalk/launch?probe=1')).toHaveLength(0)

    button.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="dingtalk-login-probe-status"]')?.textContent).toBe('正在进行登录配置检查…')
    expect(button.disabled).toBe(true)
    button.click()
    await flushUi()
    // A second click while busy does not send another request.
    expect(apiFetchMock.mock.calls.filter(([url]) => url === '/api/auth/dingtalk/launch?probe=1')).toHaveLength(1)

    resolveProbe(createJsonResponse({ success: true, data: { available: true, unavailableReason: null, missingEnv: [] } }))
    await flushUi()
    const text = container!.querySelector('[data-testid="dingtalk-login-probe-status"]')?.textContent ?? ''
    expect(text).toBe('登录配置检查：配置检查通过，尚未验证实际扫码、身份关联及账号授权。')
    expect(container!.textContent).not.toContain('登录：可用')
    expect(button.disabled).toBe(false)
    // Only the configuration probe ran: no sign-in, callback or other login request.
    expect(apiFetchMock.mock.calls.map(([url]) => url).filter((url) => String(url).startsWith('/api/auth/'))).toEqual([
      '/api/auth/dingtalk/launch?probe=1',
    ])
  })

  it('reports a failed configuration check when the probe request itself fails', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/dingtalk/launch?probe=1') throw new TypeError('private-network-detail')
      return createJsonResponse({ ok: true, data: { items: [] } })
    })
    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-testid="dingtalk-login-probe-button"]')!.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="dingtalk-login-probe-status"]')?.textContent).toBe('登录配置检查：无法获取检查结果，请稍后重试。')
    expect(container!.textContent).not.toContain('private-network-detail')
    expect(container!.querySelector<HTMLButtonElement>('[data-testid="dingtalk-login-probe-button"]')!.disabled).toBe(false)
  })

  it('renders the linked OAuth help without fetching or editing credentials', async () => {
    app = createApp(AttendanceDingTalkMicroappHelpView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    const section = container!.querySelector('#server-login')
    expect(section).not.toBeNull()
    expect(Array.from(section!.querySelectorAll('code'), (node) => node.textContent)).toEqual([
      'docker/app.env',
      'DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY',
      'DINGTALK_CLIENT_SECRET', 'DINGTALK_APP_SECRET',
      'DINGTALK_REDIRECT_URI', '/login/dingtalk/callback',
      'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS',
    ])
    expect(section!.textContent).toContain('未选择目录应用时，网页登录沿用下列服务端配置')
    expect(section!.textContent).toContain('不要通过清空白名单绕过限制')
    expect(section!.querySelector('input, textarea, form')).toBeNull()
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('loads integrations and recent runs on mount', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'run-1',
              status: 'completed',
              startedAt: '2026-04-08T01:00:00.000Z',
              finishedAt: '2026-04-08T01:05:00.000Z',
              stats: {
                departmentsSynced: 12,
                accountsSynced: 98,
                pendingCount: 4,
                linkedCount: 88,
              },
              errorMessage: null,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([
          {
            id: 'alert-1',
            integrationId: 'dir-1',
            runId: 'run-1',
            level: 'warning',
            code: 'root_department_sparse',
            message: '根部门直属成员过少',
            details: {},
            createdAt: '2026-04-08T01:06:00.000Z',
            acknowledgedAt: null,
            acknowledgedBy: null,
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount(),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()], { total: 60 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(apiFetchMock).toHaveBeenNthCalledWith(1, '/api/admin/directory/integrations')
    expect(apiFetchMock).toHaveBeenNthCalledWith(2, '/api/admin/directory/integrations/dir-1/runs?page=1&pageSize=10')
    expect(apiFetchMock).toHaveBeenNthCalledWith(3, '/api/admin/directory/integrations/dir-1/schedule')
    expect(apiFetchMock).toHaveBeenNthCalledWith(4, '/api/admin/directory/integrations/dir-1/alerts?page=1&pageSize=20&filter=all')
    expect(apiFetchMock).toHaveBeenNthCalledWith(5, '/api/admin/directory/integrations/dir-1/review-items?page=1&pageSize=100&filter=all')
    expect(apiFetchMock).toHaveBeenNthCalledWith(6, '/api/admin/directory/integrations/dir-1/accounts?page=1&pageSize=25')
    expect(container?.textContent).toContain('DingTalk CN')
    expect(container?.textContent).toContain('账号 98')
    expect(container?.textContent).toContain('completed')
    expect(container?.textContent).toContain('待处理队列')
    expect(container?.textContent).toContain('自动同步观测')
    expect(container?.textContent).toContain('最近告警')
    expect(container?.textContent).toContain('Union ID')
    expect(container?.textContent).toContain('0447654442691174')
    expect(container?.textContent).toContain('最近目录同步')
    expect(container?.textContent).toContain('第 1 / 3 页')
  })

  it('loads the DingTalk organization tree on demand', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'dept-row-1',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '1',
              parentExternalDepartmentId: null,
              name: '信息化团队',
              fullPath: '信息化团队',
              orderIndex: 1,
              isActive: true,
              lastSeenAt: '2026-05-13T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 3,
              linkedAccountCount: 2,
              childCount: 1,
            },
            {
              id: 'dept-row-2',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '2',
              parentExternalDepartmentId: '1',
              name: '项目组',
              fullPath: '信息化团队 / 项目组',
              orderIndex: 2,
              isActive: false,
              lastSeenAt: '2026-05-12T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 1,
              linkedAccountCount: 1,
              childCount: 0,
            },
          ],
          total: 2,
        },
      }))

    const clipboardWriteText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('组织架构镜像')
    expect(container?.textContent).toContain('点击“加载组织架构”')

    const loadButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('加载组织架构'))
    expect(loadButton).toBeTruthy()

    loadButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/departments')
    expect(container?.textContent).toContain('信息化团队')
    expect(container?.textContent).toContain('项目组')
    expect(container?.textContent).toContain('部门 ID 1')
    const mirrorSection = Array.from(container!.querySelectorAll('.directory-admin__section'))
      .find((section) => section.querySelector('h3')?.textContent === '组织架构镜像')!
    const mirrorTotals = Array.from(mirrorSection.querySelectorAll(':scope > .directory-admin__chips > .directory-admin__chip'))
      .map((chip) => chip.textContent?.trim())
    expect(mirrorTotals).toContain('部门成员归属 4')
    expect(mirrorTotals).toContain('已关联本地账号的归属 3')
    expect(mirrorTotals).toContain('未关联本地账号的归属 1')
    expect(container?.textContent).toContain('组织镜像同步观测')
    expect(container?.textContent).toContain('批次部门 1')
    expect(container?.textContent).toContain('未在最新批次出现 1')

    const copyMirrorObservationReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制同步观测报告'))
    expect(copyMirrorObservationReportButton).toBeTruthy()
    copyMirrorObservationReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('DingTalk organization mirror observation report'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Current batch departments: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Not seen in latest batch: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('[not_seen_in_latest_batch]'))
    expect(container?.textContent).toContain('已复制 2 个部门的同步观测报告')

    const focusStaleBatchButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('查看非最新批次'))
    expect(focusStaleBatchButton).toBeTruthy()
    focusStaleBatchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).toContain('非最新批次')
    expect(container?.textContent).not.toContain('部门 ID 1')

    const focusInactiveButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('查看停用部门'))
    expect(focusInactiveButton).toBeTruthy()
    const focusUnlinkedButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('查看未绑定部门'))
    expect(focusUnlinkedButton).toBeTruthy()

    const allDepartmentsButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '全部部门')
    expect(allDepartmentsButton).toBeTruthy()
    allDepartmentsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')

    const staleBatchScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看非最新批次'))
    expect(staleBatchScopeButton?.textContent).toContain('(1)')
    staleBatchScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).toContain('非最新批次')
    expect(container?.textContent).not.toContain('部门 ID 1')

    const copyVisibleDepartmentReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制当前可见部门报告'))
    expect(copyVisibleDepartmentReportButton).toBeTruthy()
    copyVisibleDepartmentReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('DingTalk organization visible department report'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Scope filter: 只看非最新批次'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Visible department count: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('[inactive_department; not_latest_batch] 2'))
    expect(container?.textContent).toContain('已复制 1 个当前可见部门报告')

    allDepartmentsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')

    const copyBindingGapReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制未绑定部门报告'))
    expect(copyBindingGapReportButton).toBeTruthy()
    copyBindingGapReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Unlinked department memberships: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Departments with gaps: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('members=3 · linked=2 · unlinked=1'))
    expect(container?.textContent).toContain('已复制 1 个未全绑定部门报告')

    const unlinkedScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看未全绑定'))
    expect(unlinkedScopeButton?.textContent).toContain('(1)')
    unlinkedScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).not.toContain('部门 ID 2')

    allDepartmentsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')

    const copyInactiveDepartmentReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制停用部门报告'))
    expect(copyInactiveDepartmentReportButton).toBeTruthy()
    copyInactiveDepartmentReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Inactive department count: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('[inactive_department] 2'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('members=1 · linked=1 · unlinked=0'))
    expect(container?.textContent).toContain('已复制 1 个停用部门报告')

    const inactiveScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看停用部门'))
    expect(inactiveScopeButton?.textContent).toContain('(1)')
    inactiveScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).toContain('已停用')
    expect(container?.textContent).not.toContain('部门 ID 1')

    allDepartmentsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')

    const departmentSearch = Array.from(container!.querySelectorAll('input'))
      .find((input) => input.getAttribute('placeholder')?.includes('部门名')) as HTMLInputElement | undefined
    expect(departmentSearch).toBeTruthy()
    departmentSearch!.value = '2'
    departmentSearch!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('匹配 1')
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).toContain('当前可见 1 个部门')
    const visibleDepartmentPreview = container!.querySelector('.directory-admin__visible-department-preview') as HTMLTextAreaElement | null
    expect(visibleDepartmentPreview?.value).toBe('项目组 · 信息化团队 / 项目组')

    const copyVisibleDepartmentIdsButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制当前可见部门 ID'))
    expect(copyVisibleDepartmentIdsButton).toBeTruthy()
    copyVisibleDepartmentIdsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith('2')
    expect(container?.textContent).toContain('已复制 1 个当前可见部门 ID')

    const bulkMemberGroupButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('批量加入当前可见到成员组同步'))
    expect(bulkMemberGroupButton).toBeTruthy()
    bulkMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    const textareas = Array.from(container!.querySelectorAll('textarea')) as HTMLTextAreaElement[]
    expect(textareas[2].value).toBe('2')
    expect(container?.textContent).toContain('已将 1 个当前可见部门加入成员组同步部门')
    expect(container?.textContent).toContain('部门范围草稿变更')
    expect(container?.textContent).toContain('成员组同步部门')
    expect(container?.textContent).toContain('新增 2')

    const copyDraftScopeChangeReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制草稿变更报告'))
    expect(copyDraftScopeChangeReportButton).toBeTruthy()
    copyDraftScopeChangeReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('DingTalk organization draft scope change report'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Added department references: 1'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('[成员组同步部门]'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('- 2 · inactive_department · 信息化团队 / 项目组'))
    expect(container?.textContent).toContain('已复制 1 个部门范围草稿变更报告')

    const restoreSingleScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('还原此范围'))
    expect(restoreSingleScopeButton).toBeTruthy()
    restoreSingleScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('')
    expect(container?.textContent).toContain('已还原成员组同步部门为已保存配置')
    expect(container?.textContent).not.toContain('部门范围草稿变更')

    bulkMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('2')
    expect(container?.textContent).toContain('已将 1 个当前可见部门加入成员组同步部门')

    const restoreSavedScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('还原已保存范围'))
    expect(restoreSavedScopeButton).toBeTruthy()
    restoreSavedScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('')
    expect(container?.textContent).toContain('已还原部门范围草稿为已保存配置')
    expect(container?.textContent).not.toContain('部门范围草稿变更')

    bulkMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('2')
    expect(container?.textContent).toContain('已将 1 个当前可见部门加入成员组同步部门')

    bulkMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('2')
    expect(container?.textContent).toContain('当前可见部门均已在成员组同步部门中')

    const removeVisibleMemberGroupButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('从成员组同步移除当前可见'))
    expect(removeVisibleMemberGroupButton).toBeTruthy()
    removeVisibleMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('')
    expect(container?.textContent).toContain('已从成员组同步部门移除 1 个当前可见部门')

    removeVisibleMemberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[2].value).toBe('')
    expect(container?.textContent).toContain('当前可见部门不在成员组同步部门中')

    departmentSearch!.value = 'no-match'
    departmentSearch!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('没有匹配“no-match”的部门')

    const clearDepartmentFilterButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('清空部门筛选'))
    expect(clearDepartmentFilterButton).toBeTruthy()
    clearDepartmentFilterButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(departmentSearch!.value).toBe('')
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).not.toContain('当前可见 1 个部门')

    const copyDepartmentIdButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '复制部门 ID')
    expect(copyDepartmentIdButton).toBeTruthy()
    copyDepartmentIdButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith('1')
    expect(container?.textContent).toContain('已复制部门 信息化团队 (1) 的 ID')

    const admissionButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '加入准入白名单')
    const excludeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '加入排除部门')
    const memberGroupButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '加入成员组同步')
    expect(admissionButton).toBeTruthy()
    expect(excludeButton).toBeTruthy()
    expect(memberGroupButton).toBeTruthy()

    admissionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[0].value).toBe('1')
    expect(container?.textContent).toContain('加入准入白名单')

    admissionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[0].value).toBe('1')
    expect(container?.textContent).toContain('已在准入白名单中')

    excludeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    memberGroupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[1].value).toBe('1')
    expect(textareas[2].value).toBe('1')

    const manualDepartmentIdInput = Array.from(container!.querySelectorAll('input'))
      .find((input) => input.getAttribute('placeholder') === '例如 123456') as HTMLInputElement | undefined
    const manualDepartmentNameInput = Array.from(container!.querySelectorAll('input'))
      .find((input) => input.getAttribute('placeholder') === '例如 财务共享中心') as HTMLInputElement | undefined
    expect(manualDepartmentIdInput).toBeTruthy()
    expect(manualDepartmentNameInput).toBeTruthy()

    manualDepartmentIdInput!.value = 'manual-42'
    manualDepartmentIdInput!.dispatchEvent(new Event('input', { bubbles: true }))
    manualDepartmentNameInput!.value = '外部协作组'
    manualDepartmentNameInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const manualAdmissionButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('手动加入准入白名单'))
    expect(manualAdmissionButton).toBeTruthy()
    expect(manualAdmissionButton).not.toHaveProperty('disabled', true)

    manualAdmissionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[0].value).toBe('1\nmanual-42')
    expect(container?.textContent).toContain('已将手动部门 外部协作组 (manual-42) 加入准入白名单')
    expect(container?.textContent).toContain('未同步')
    expect(container?.textContent).toContain('准入白名单引用不存在的部门 ID manual-42')

    manualAdmissionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[0].value).toBe('1\nmanual-42')
    expect(container?.textContent).toContain('外部协作组 (manual-42) 已在准入白名单中')
    expect(container?.textContent).toContain('已配置 2')
    expect(container?.textContent).toContain('异常引用 1')

    const configuredScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看已配置'))
    expect(configuredScopeButton?.textContent).toContain('(1)')
    configuredScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).not.toContain('部门 ID 2')

    const issueScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看异常'))
    expect(issueScopeButton).toBeTruthy()
    issueScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('当前没有可在组织架构镜像中展示的异常部门')
  })

  it('flags stale department references in DingTalk organization scope drafts', async () => {
    const scopedIntegration = createIntegration({
      config: {
        ...createIntegration().config,
        admissionDepartmentIds: ['missing-dept'],
        excludeDepartmentIds: ['2'],
        memberGroupDepartmentIds: ['1'],
      },
    })

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [scopedIntegration],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'dept-row-1',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '1',
              parentExternalDepartmentId: null,
              name: '信息化团队',
              fullPath: '信息化团队',
              orderIndex: 1,
              isActive: true,
              lastSeenAt: '2026-05-13T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 3,
              linkedAccountCount: 2,
              childCount: 1,
            },
            {
              id: 'dept-row-2',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '2',
              parentExternalDepartmentId: '1',
              name: '项目组',
              fullPath: '信息化团队 / 项目组',
              orderIndex: 2,
              isActive: false,
              lastSeenAt: '2026-05-13T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 1,
              linkedAccountCount: 1,
              childCount: 0,
            },
          ],
          total: 2,
        },
      }))

    const clipboardWriteText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const loadButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('加载组织架构'))
    expect(loadButton).toBeTruthy()

    loadButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    expect(container?.textContent).toContain('配置引用检查')
    expect(container?.textContent).toContain('准入白名单引用不存在的部门 ID missing-dept')
    expect(container?.textContent).toContain('排除部门引用已停用部门 项目组 (2)')
    expect(container?.textContent).toContain('成员组同步')
    expect(container?.textContent).toContain('准入白名单')
    expect(container?.textContent).toContain('排除部门')
    expect(container?.textContent).toContain('清理全部异常引用')
    expect(container?.textContent).toContain('已配置 3')
    expect(container?.textContent).toContain('异常引用 2')

    const copyConfigReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制配置引用报告'))
    expect(copyConfigReportButton).toBeTruthy()
    copyConfigReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Configured unique department IDs: 3'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('[准入白名单]'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('missing_from_mirror'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('inactive_department'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('active_department'))
    expect(container?.textContent).toContain('已复制 3 个配置部门引用报告')

    const copyIssueReportButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('复制异常引用报告'))
    expect(copyIssueReportButton).toBeTruthy()
    copyIssueReportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('Issue count: 2'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('missing-dept'))
    expect(clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining('inactive_department'))
    expect(container?.textContent).toContain('已复制 2 条异常引用报告')

    const issueScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看异常'))
    expect(issueScopeButton?.textContent).toContain('(1)')
    issueScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).not.toContain('部门 ID 1')

    const configuredScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看已配置'))
    expect(configuredScopeButton?.textContent).toContain('(2)')
    configuredScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).toContain('部门 ID 2')

    const excludeScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看排除'))
    expect(excludeScopeButton?.textContent).toContain('(1)')
    excludeScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 2')
    expect(container?.textContent).not.toContain('部门 ID 1')

    const memberGroupScopeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('只看成员组同步'))
    expect(memberGroupScopeButton?.textContent).toContain('(1)')
    memberGroupScopeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(container?.textContent).toContain('部门 ID 1')
    expect(container?.textContent).not.toContain('部门 ID 2')

    const textareas = Array.from(container!.querySelectorAll('textarea')) as HTMLTextAreaElement[]
    const removeAdmissionButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '从准入白名单移除')
    const removeExcludeButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '从排除部门移除')
    expect(removeAdmissionButton).toBeTruthy()
    expect(removeExcludeButton).toBeTruthy()

    removeAdmissionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[0].value).toBe('')
    expect(container?.textContent).not.toContain('准入白名单引用不存在的部门 ID missing-dept')

    removeExcludeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(textareas[1].value).toBe('')
    expect(container?.textContent).toContain('当前准入、排除和成员组同步配置中的部门 ID 均能匹配已同步的有效部门')
  })

  it('cleans all stale department references from DingTalk organization scope drafts', async () => {
    const scopedIntegration = createIntegration({
      config: {
        ...createIntegration().config,
        admissionDepartmentIds: ['missing-dept', '1'],
        excludeDepartmentIds: ['2'],
        memberGroupDepartmentIds: ['1'],
      },
    })

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [scopedIntegration],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'dept-row-1',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '1',
              parentExternalDepartmentId: null,
              name: '信息化团队',
              fullPath: '信息化团队',
              orderIndex: 1,
              isActive: true,
              lastSeenAt: '2026-05-13T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 3,
              linkedAccountCount: 2,
              childCount: 1,
            },
            {
              id: 'dept-row-2',
              integrationId: 'dir-1',
              provider: 'dingtalk',
              externalDepartmentId: '2',
              parentExternalDepartmentId: '1',
              name: '项目组',
              fullPath: '信息化团队 / 项目组',
              orderIndex: 2,
              isActive: false,
              lastSeenAt: '2026-05-13T00:00:00.000Z',
              updatedAt: '2026-05-13T00:00:00.000Z',
              accountCount: 1,
              linkedAccountCount: 1,
              childCount: 0,
            },
          ],
          total: 2,
        },
      }))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const loadButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('加载组织架构'))
    expect(loadButton).toBeTruthy()

    loadButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    const cleanupButton = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('清理全部异常引用'))
    expect(cleanupButton).toBeTruthy()

    cleanupButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    const textareas = Array.from(container!.querySelectorAll('textarea')) as HTMLTextAreaElement[]
    expect(textareas[0].value).toBe('1')
    expect(textareas[1].value).toBe('')
    expect(textareas[2].value).toBe('1')
    expect(container?.textContent).toContain('已清理 2 个异常部门引用')
    expect(container?.textContent).toContain('当前准入、排除和成员组同步配置中的部门 ID 均能匹配已同步的有效部门')
  })

  it('warns and disables DingTalk grant toggles when a directory account is missing openId', async () => {
    const missingOpenIdAccount = createAccount({
      openId: null,
      localUser: {
        id: 'user-1',
        email: 'alpha@example.com',
        username: 'alpha',
        name: 'Alpha',
      },
    })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: missingOpenIdAccount,
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([missingOpenIdAccount]),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('暂时拿不到该成员的 openId（成员完成绑定或激活后用钉钉扫码登录一次才会补齐）')
    expect(container?.textContent).toContain('修复建议：先不勾选开通，完成绑定或激活 → 让成员用钉钉扫码登录一次 → 刷新当前成员后再开通（或到用户管理开通）。')
    // field item 3: a bound member who logged in before the upgrade rescans once; the admin refreshes
    // and grants on this page (user management is not equivalent for these members)
    const rescanHints = Array.from(container!.querySelectorAll('p.directory-admin__hint'))
      .filter((hint) => hint.textContent?.includes('已绑定、升级前用钉钉登录过的成员：升级后请让成员再用钉钉扫码登录一次，点「刷新当前成员」后在本页开通（这类成员不要到用户管理开通）。'))
    expect(rescanHints.length).toBeGreaterThanOrEqual(2)
    expect(container?.textContent).not.toContain('检查钉钉目录同步返回值')
    const refreshButtons = Array.from(container!.querySelectorAll('button')).filter((button) => button.textContent?.includes('刷新当前成员'))
    expect(refreshButtons.length).toBeGreaterThanOrEqual(2)
    const userLinks = Array.from(container!.querySelectorAll('a')).filter((link) => link.textContent?.includes('前往用户管理'))
    expect(userLinks.length).toBeGreaterThanOrEqual(1)
    expect(userLinks[0]?.getAttribute('href')).toBe('/admin/users?userId=user-1&source=directory-sync&integrationId=dir-1&accountId=account-1&filter=dingtalk-openid-missing')
    const grantLabels = Array.from(container!.querySelectorAll('label.directory-admin__toggle'))
      .filter((label) => label.textContent?.includes('绑定后同时开通钉钉登录'))
    expect(grantLabels.length).toBeGreaterThanOrEqual(2)
    for (const label of grantLabels) {
      const input = label.querySelector('input[type="checkbox"]') as HTMLInputElement | null
      expect(input?.disabled).toBe(true)
      expect(input?.checked).toBe(false)
    }
  })


  describe('member refresh from the grant controls', () => {
    const memberName = '待开通成员'
    const apiPath = '/api/admin/directory/accounts/member-a'
    const entries = [
      { row: '.directory-admin__account', endpoint: apiPath },
      { row: '.directory-admin__review-item', endpoint: apiPath + '/review-item' },
    ]

    function reviewMember(id: string, name: string, integrationId: string, grantOpenIdAvailable = false) {
      return createManualPendingReviewItem(id, name, { integrationId, openId: null, grantOpenIdAvailable })
    }

    function queuePanels(id: string, name: string, integrationId: string, failRuns = false) {
      const item = reviewMember(id, name, integrationId)
      apiFetchMock
        .mockResolvedValueOnce(createJsonResponse({ ok: !failRuns, data: { items: [] } }, failRuns ? 503 : 200))
        .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId })))
        .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([item])))
        .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([item.account])))
    }

    async function mountMembers(failRuns = false) {
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({
        ok: true, data: { items: [createIntegration(), createIntegration({ id: 'dir-2', name: '第二个目录' })] },
      }))
      queuePanels('member-a', memberName, 'dir-1', failRuns)
      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()
      apiFetchMock.mockClear()
    }

    function rowElement(selector: string) {
      const row = container!.querySelector<HTMLElement>(selector)
      expect(row?.textContent).toContain(memberName)
      return row!
    }

    function clickRefresh(row: HTMLElement) {
      const button = Array.from(row.querySelectorAll('button')).find((entry) => entry.textContent?.trim() === '刷新当前成员')
      expect(button?.disabled).toBe(false)
      button!.click()
      return button!
    }

    function grantCheckbox(row: HTMLElement) {
      const label = Array.from(row.querySelectorAll('label')).find((entry) => entry.textContent?.includes('绑定后同时开通钉钉登录'))
      return label!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    }

    function refreshedMember(endpoint: string) {
      const item = reviewMember('member-a', memberName, 'dir-1', true)
      return createJsonResponse({ ok: true, data: endpoint === apiPath ? { account: item.account } : { item } })
    }

    it.each(entries)('shows a local error and retries only the $endpoint GET before enabling the grant', async ({ row, endpoint }) => {
      await mountMembers(true)
      const current = rowElement(row)
      const otherRow = rowElement(entries.find((entry) => entry.row !== row)!.row)
      expect(grantCheckbox(current).disabled).toBe(true)
      expect(container!.textContent).toContain('加载同步记录失败')

      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false }, 503))
      clickRefresh(current)
      await flushUi()
      const refreshError = /刷新.{0,12}失败/
      expect(current.textContent).toMatch(refreshError)
      expect(otherRow.textContent).not.toMatch(refreshError)
      expect(grantCheckbox(current).disabled).toBe(true)
      expect(container!.textContent).toContain('加载同步记录失败')

      apiFetchMock.mockResolvedValueOnce(refreshedMember(endpoint))
      clickRefresh(current)
      await flushUi()
      expect(current.textContent).not.toMatch(refreshError)
      expect(grantCheckbox(current).disabled).toBe(false)
      expect(container!.textContent).toContain('加载同步记录失败')
      expect(apiFetchMock.mock.calls.map(([url, options]) => [url, options?.method ?? 'GET'])).toEqual([
        [endpoint, 'GET'], [endpoint, 'GET'],
      ])
    })


    it.each(entries)('keeps the grant disabled on missing or mismatched data from $endpoint', async ({ row, endpoint }) => {
      await mountMembers()
      const current = rowElement(row)
      const wrongMember = reviewMember('different-member', '另一个成员', 'dir-1', true)
      const wrongData = endpoint === apiPath ? { account: wrongMember.account } : { item: wrongMember }
      for (const data of [{}, wrongData]) {
        apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data }))
        clickRefresh(current)
        await flushUi()
        expect(current.textContent).toMatch(/刷新.{0,12}失败/)
        expect(grantCheckbox(current).disabled).toBe(true)
        expect(current.textContent).toContain(memberName)
        expect(current.textContent).not.toContain('另一个成员')
      }
      expect(apiFetchMock.mock.calls.map(([url, options]) => [url, options?.method ?? 'GET'])).toEqual([
        [endpoint, 'GET'], [endpoint, 'GET'],
      ])
    })

    it('keeps a new refresh pending when an older request completes after A → B → A', async () => {
      await mountMembers()
      const endpoint = apiPath + '/review-item'
      let settleOld!: (response: ReturnType<typeof createJsonResponse>) => void
      let settleNew!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { settleOld = resolve }))
      clickRefresh(rowElement('.directory-admin__review-item'))
      for (const [integrationId, name, accountId, accountName] of [
        ['dir-2', '第二个目录', 'member-b', '第二个目录的成员'],
        ['dir-1', 'DingTalk CN', 'member-a', memberName],
      ]) {
        queuePanels(accountId, accountName, integrationId)
        Array.from(container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item'))
          .find((entry) => entry.textContent?.includes(name))!.click()
        await flushUi()
      }
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { settleNew = resolve }))
      const current = rowElement('.directory-admin__review-item')
      const button = clickRefresh(current)
      await flushUi()
      expect(button.disabled).toBe(true)
      settleOld(refreshedMember(endpoint))
      await flushUi()
      expect(button.disabled).toBe(true)
      expect(grantCheckbox(current).disabled).toBe(true)
      expect(current.textContent).not.toMatch(/刷新.{0,12}失败/)

      settleNew(refreshedMember(endpoint))
      await flushUi()
      expect(grantCheckbox(current).disabled).toBe(false)
      expect(apiFetchMock.mock.calls.filter(([url]) => url === endpoint)).toEqual([[endpoint], [endpoint]])
    })

    it('preserves the reloaded account and disabled grant when an old refresh completes after A → B → A', async () => {
      await mountMembers()
      const original = rowElement('.directory-admin__account')
      expect(grantCheckbox(original).disabled).toBe(true)
      let finish!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { finish = resolve }))
      const button = clickRefresh(original)
      await flushUi()
      expect(button.disabled).toBe(true)
      expect(apiFetchMock.mock.calls).toEqual([[apiPath]])

      const reloadedName = memberName + '-新列表'
      for (const [integrationId, name, accountId, accountName] of [
        ['dir-2', '第二个目录', 'member-b', '第二个目录的成员'],
        ['dir-1', 'DingTalk CN', 'member-a', reloadedName],
      ]) {
        queuePanels(accountId, accountName, integrationId)
        Array.from(container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item'))
          .find((entry) => entry.textContent?.includes(name))!.click()
        await flushUi()
        expect(container!.querySelector('.directory-admin__account')?.textContent).toContain(accountName)
      }
      const current = rowElement('.directory-admin__account')
      expect(current.textContent).toContain(reloadedName)
      expect(grantCheckbox(current).disabled).toBe(true)
      expect(grantCheckbox(current).checked).toBe(false)
      const callCount = apiFetchMock.mock.calls.length
      const staleAccount = reviewMember('member-a', '旧回包', 'dir-1', true).account
      finish(createJsonResponse({ ok: true, data: { account: staleAccount } }))
      await flushUi()

      const afterRefresh = container!.querySelector<HTMLElement>('.directory-admin__account')!
      expect.soft(afterRefresh.textContent).toContain(reloadedName)
      expect.soft(afterRefresh.textContent).not.toContain('旧回包')
      expect.soft(grantCheckbox(afterRefresh).disabled).toBe(true)
      expect.soft(grantCheckbox(afterRefresh).checked).toBe(false)
      expect(apiFetchMock.mock.calls).toHaveLength(callCount)
      expect(apiFetchMock.mock.calls.filter(([url]) => url === apiPath)).toEqual([[apiPath]])
    })

    it.each(['success', 'failure'])('ignores a late member review refresh %s after switching directories', async (result) => {
      await mountMembers()
      let finish!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { finish = resolve }))
      clickRefresh(rowElement('.directory-admin__review-item'))
      expect(apiFetchMock.mock.calls).toEqual([[apiPath + '/review-item']])

      queuePanels('member-b', '第二个目录的成员', 'dir-2')
      const otherDirectory = Array.from(container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item'))
        .find((entry) => entry.textContent?.includes('第二个目录'))
      otherDirectory!.click()
      await flushUi()
      expect(container!.textContent).toContain('第二个目录的成员')
      const callCount = apiFetchMock.mock.calls.length
      finish(result === 'success' ? refreshedMember(apiPath + '/review-item') : createJsonResponse({ ok: false }, 503))
      await flushUi()
      expect(container!.textContent).not.toContain(memberName)
      expect(container!.textContent).not.toMatch(/刷新.{0,12}失败/)
      expect(apiFetchMock.mock.calls).toHaveLength(callCount)
    })
  })

  it('follows the server verdict: a member whose openId is known only from their DingTalk login can be bound WITH the grant', async () => {
    // directory row has no openId (通讯录 never returns one) but the member already scanned in, so
    // the server's grant predicate says the grant is available — the page must not block it.
    const scannedInAccount = createAccount({ openId: null, grantOpenIdAvailable: true })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([scannedInAccount])))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            openId: null,
            grantOpenIdAvailable: true,
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([createAccount({
        openId: null,
        grantOpenIdAvailable: true,
        linkStatus: 'linked',
        matchStrategy: 'manual_admin',
        localUser: { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' },
      })])))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const accountsSection = findAccountsSection(container!)
    expect(accountsSection.textContent).not.toContain('暂时拿不到该成员的 openId')
    const grantInput = Array.from(accountsSection.querySelectorAll('label.directory-admin__toggle'))
      .find((label) => label.textContent?.includes('绑定后同时开通钉钉登录'))
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement | null
    expect(grantInput?.disabled).toBe(false)
    expect(grantInput?.checked).toBe(true)

    const bindInput = accountsSection.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]') as HTMLInputElement | null
    bindInput!.value = 'alpha@example.com'
    bindInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)
    Array.from(accountsSection.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('绑定用户'))
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(10)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-1/bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ localUserRef: 'alpha@example.com', enableDingTalkGrant: true }),
      }),
    )
  })

  it('a server verdict of false blocks the grant even when the row carries an openId', async () => {
    const blockedAccount = createAccount({ grantOpenIdAvailable: false })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([blockedAccount])))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const accountsSection = findAccountsSection(container!)
    const grantInput = Array.from(accountsSection.querySelectorAll('label.directory-admin__toggle'))
      .find((label) => label.textContent?.includes('绑定后同时开通钉钉登录'))
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement | null
    expect(grantInput?.disabled).toBe(true)
    expect(accountsSection.textContent).toContain('暂时拿不到该成员的 openId')
    // the field-item-3 rescan hint is for members who are already bound; this account is not
    expect(accountsSection.textContent).not.toContain('已绑定、升级前用钉钉登录过的成员')
  })

  it('binds an openId-missing account without enabling DingTalk grant', async () => {
    const missingOpenIdAccount = createAccount({ openId: null })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([missingOpenIdAccount]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            openId: null,
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [createIntegration()] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          openId: null,
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
          },
        })]),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const accountsSection = findAccountsSection(container!)
    const bindInput = accountsSection.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]') as HTMLInputElement | null
    expect(bindInput).toBeTruthy()
    bindInput!.value = 'alpha@example.com'
    bindInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const bindButton = Array.from(accountsSection.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('绑定用户'))
    expect(bindButton).toBeTruthy()
    bindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(10)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-1/bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          localUserRef: 'alpha@example.com',
          enableDingTalkGrant: false,
        }),
      }),
    )
  })

  it('posts manual sync and refreshes the selected integration', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              isActive: false,
              linkStatus: 'linked',
              matchStrategy: 'external_identity',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
              },
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()], { total: 98 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          integration: { id: 'dir-1' },
          run: {
            id: 'run-2',
            status: 'completed',
            stats: {
              autoAdmittedCount: 2,
              autoAdmittedNoEmailCount: 1,
              autoAdmissionExcludedCount: 1,
              memberGroupsSyncedCount: 2,
              memberGroupsCreatedCount: 1,
              memberGroupGovernedUserCount: 3,
              memberGroupDefaultRoleAssignmentsCount: 4,
              memberGroupDefaultNamespaceAdmissionsCount: 6,
            },
          },
          autoAdmissionOnboardingPackets: [
            {
              userId: 'user-no-email-1',
              name: '林岚',
              email: null,
              username: 'dt_linlan_12345678',
              mobile: '13900001234',
              temporaryPassword: 'Tmp-NoEmail-123',
              onboarding: {
                accountLabel: 'dt_linlan_12345678',
                acceptInviteUrl: '',
                inviteMessage: '账号：dt_linlan_12345678\n临时密码：Tmp-NoEmail-123',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            lastSyncAt: '2026-04-08T02:00:00.000Z',
            lastSuccessAt: '2026-04-08T02:00:00.000Z',
            stats: {
              departmentCount: 13,
              accountCount: 99,
              pendingLinkCount: 3,
              linkedCount: 89,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'run-2',
              status: 'completed',
              startedAt: '2026-04-08T02:00:00.000Z',
              finishedAt: '2026-04-08T02:05:00.000Z',
              stats: {
                departmentsSynced: 13,
                accountsSynced: 99,
                pendingCount: 3,
                linkedCount: 89,
                autoAdmittedCount: 2,
                autoAdmittedNoEmailCount: 1,
                autoAdmissionExcludedCount: 1,
                memberGroupsSyncedCount: 2,
                memberGroupsCreatedCount: 1,
                memberGroupGovernedUserCount: 3,
                memberGroupDefaultRoleAssignmentsCount: 4,
                memberGroupDefaultNamespaceAdmissionsCount: 6,
              },
              errorMessage: null,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload({
          nextExpectedRunAt: '2026-04-08T02:15:00.000Z',
          lastRun: {
            id: 'run-2',
            status: 'completed',
            startedAt: '2026-04-08T02:00:00.000Z',
            finishedAt: '2026-04-08T02:05:00.000Z',
            stats: {},
            errorMessage: null,
            triggeredBy: 'system:directory-sync-scheduler',
            triggerSource: 'scheduler',
            createdAt: '2026-04-08T02:00:00.000Z',
            updatedAt: '2026-04-08T02:05:00.000Z',
          },
          lastAutomaticRun: {
            id: 'run-2',
            status: 'completed',
            startedAt: '2026-04-08T02:00:00.000Z',
            finishedAt: '2026-04-08T02:05:00.000Z',
            stats: {},
            errorMessage: null,
            triggeredBy: 'system:directory-sync-scheduler',
            triggerSource: 'scheduler',
            createdAt: '2026-04-08T02:00:00.000Z',
            updatedAt: '2026-04-08T02:05:00.000Z',
          },
          observationStatus: 'scheduler_observed',
          observationMessage: '已观察到调度器触发的自动同步。',
        }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([
          {
            id: 'alert-1',
            integrationId: 'dir-1',
            runId: 'run-2',
            level: 'warning',
            code: 'root_department_sparse',
            message: '根部门直属成员过少',
            details: {},
            createdAt: '2026-04-08T02:06:00.000Z',
            acknowledgedAt: null,
            acknowledgedBy: null,
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            matchStrategy: 'external_identity',
            linkStatus: 'linked',
          }),
        ], { total: 99 }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const buttons = Array.from(container!.querySelectorAll('button'))
    const syncButton = buttons.find((button) => button.textContent?.includes('手动同步'))
    expect(syncButton).toBeTruthy()

    syncButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/integrations/dir-1/sync',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/schedule')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/alerts?page=1&pageSize=20&filter=all')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/review-items?page=1&pageSize=100&filter=all')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/accounts?page=1&pageSize=25')
    expect(container?.textContent).toContain('目录同步已完成，自动准入 2 位成员，其中 1 位成员无邮箱，已生成平台登录账号和临时密码，1 位成员命中排除部门，未自动创建，同步 2 个成员组（新建 1 个），为 3 位成员补齐默认治理（角色新增 4 项，插件开通新增 6 项）')
    expect(container?.textContent).toContain('本次自动准入临时凭据')
    expect(container?.textContent).toContain('dt_linlan_12345678')
    expect(container?.textContent).toContain('Tmp-NoEmail-123')
    expect(container?.textContent).toContain('该账号未生成邀请链接，请直接分发登录账号和临时密码。')
    expect(container?.textContent).toContain('账号 99')
  })

  it('paginates directory accounts', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()], { total: 60 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            unionId: 'union-2',
            name: '次页成员',
          }),
        ], { total: 60, page: 2 }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const nextPageButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('下一页'))
    expect(nextPageButton).toBeTruthy()
    nextPageButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)

    expect(apiFetchMock).toHaveBeenLastCalledWith('/api/admin/directory/integrations/dir-1/accounts?page=2&pageSize=25')
    expect(container?.textContent).toContain('第 2 / 3 页')
    expect(container?.textContent).toContain('次页成员')
  })

  it('quick-binds a pending review item via batch-bind', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount(),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
              role: 'user',
              is_active: true,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 3,
              linkedCount: 89,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const bindInput = container!.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]') as HTMLInputElement | null
    expect(bindInput).toBeTruthy()
    bindInput!.value = 'alpha@example.com'
    bindInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const searchButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('搜索本地用户'))
    expect(searchButton).toBeTruthy()
    searchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/users?page=1&pageSize=8&q=alpha%40example.com',
    )

    const searchResult = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('alpha@example.com'))
    expect(searchResult).toBeTruthy()
    searchResult?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const bindButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('快速绑定'))
    expect(bindButton).toBeTruthy()
    bindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('已完成快速绑定')
    expect(container?.textContent).toContain('alpha@example.com')
  })

  it('creates a local user from a pending review item and binds it immediately', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual-create',
              name: '李青',
              email: null,
              mobile: '13900001234',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未匹配到本地用户',
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-manual-create',
          name: '李青',
          email: null,
          mobile: '13900001234',
        })], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          user: {
            id: 'user-created',
            email: 'liqing@example.com',
            name: '李青',
            mobile: null,
            role: 'user',
            is_active: true,
          },
          roles: [],
          permissions: [],
          isAdmin: false,
          temporaryPassword: 'Temp#123456',
          onboarding: {
            acceptInviteUrl: 'https://example.com/invite/abc',
            inviteMessage: '请使用邀请链接加入平台',
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-manual-create',
          name: '李青',
          email: 'liqing@example.com',
          mobile: '13900001234',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-created',
            email: 'liqing@example.com',
            name: '李青',
          },
        })], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const toggleButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('手动创建用户'))
    expect(toggleButton).toBeTruthy()
    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const emailInput = Array.from(container!.querySelectorAll('input')).find((input) => input.getAttribute('type') === 'email') as HTMLInputElement | undefined
    expect(emailInput).toBeTruthy()
    emailInput!.value = 'liqing@example.com'
    emailInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createAndBindButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('创建用户并绑定'))
    expect(createAndBindButton).toBeTruthy()
    createAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-manual-create/admit-user',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: '李青',
          email: 'liqing@example.com',
          mobile: '13900001234',
          enableDingTalkGrant: true,
        }),
      }),
    )
    expect(container?.textContent).toContain('最近创建并绑定结果')
    expect(container?.textContent).toContain('新用户临时密码：Temp#123456')
    expect(container?.textContent).toContain('https://example.com/invite/abc')
    expect(container?.textContent).toContain('请使用邀请链接加入平台')
    expect(container?.textContent).toContain('已创建本地用户并完成绑定')
    expect(container!.querySelector('[data-testid="directory-operation-results"]')).not.toBeNull()
    app.unmount()
    mockInitialLoad([], [])
    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-testid="directory-operation-results"]')).toBeNull()
    expect(container!.textContent).not.toContain('Temp#123456')
    expect(container!.textContent).not.toContain('https://example.com/invite/abc')
  })

  it('supports no-email manual admission with username/mobile and shows temporary-password onboarding', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual-no-email',
              name: '林岚',
              email: null,
              mobile: '13900004567',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未匹配到本地用户',
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-manual-no-email',
          name: '林岚',
          email: null,
          mobile: '13900004567',
        })], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          user: {
            id: 'user-created-no-email',
            email: null,
            username: 'linlan',
            name: '林岚',
            mobile: '13900004567',
            role: 'user',
            is_active: true,
          },
          roles: [],
          permissions: [],
          isAdmin: false,
          temporaryPassword: 'Temp#654321',
          onboarding: {
            accountLabel: 'linlan',
            acceptInviteUrl: '',
            inviteMessage: '账号：linlan',
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-manual-no-email',
          name: '林岚',
          email: null,
          mobile: '13900004567',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-created-no-email',
            email: null,
            username: 'linlan',
            name: '林岚',
          },
        })], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const toggleButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('手动创建用户'))
    expect(toggleButton).toBeTruthy()
    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const inputs = Array.from(container!.querySelectorAll('.directory-admin__review-item input'))
    const usernameInput = inputs.find((input) => input.getAttribute('placeholder') === '例如 liqing') as HTMLInputElement | undefined
    if (!usernameInput) throw new Error('Username input not found')
    usernameInput.value = 'linlan'
    usernameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createAndBindButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('创建用户并绑定'))
    expect(createAndBindButton).toBeTruthy()
    createAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-manual-no-email/admit-user',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: '林岚',
          username: 'linlan',
          mobile: '13900004567',
          enableDingTalkGrant: true,
        }),
      }),
    )
    expect(container?.textContent).toContain('最近创建并绑定结果')
    expect(container?.textContent).toContain('新用户临时密码：Temp#654321')
    expect(container?.textContent).toContain('账号：linlan')
    expect(container?.textContent).toContain('登录账号')
    expect(container?.textContent).toContain('linlan')
    expect(container?.textContent).not.toContain('https://example.com/invite/abc')
  })

  it('creates and binds a no-email local user from the account list', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-list-no-email',
          name: '王武',
          email: null,
          mobile: '13900008888',
        })], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          user: {
            id: 'user-created-list-no-email',
            email: null,
            username: 'wangwu',
            name: '王武',
            mobile: '13900008888',
            role: 'user',
            is_active: true,
          },
          temporaryPassword: 'Temp#888888',
          onboarding: {
            accountLabel: 'wangwu',
            acceptInviteUrl: '',
            inviteMessage: '账号：wangwu',
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-list-no-email',
          name: '王武',
          email: null,
          mobile: '13900008888',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-created-list-no-email',
            email: null,
            username: 'wangwu',
            name: '王武',
          },
        })], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const accountsSection = findAccountsSection(container!)
    const accountCard = accountsSection.querySelector('.directory-admin__account') as HTMLElement
    expect(accountCard).toBeTruthy()
    const toggleButton = Array.from(accountCard.querySelectorAll('button')).find((button) => button.textContent?.includes('手动创建用户'))
    expect(toggleButton).toBeTruthy()
    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const usernameInput = Array.from(accountCard.querySelectorAll('input')).find((input) => input.getAttribute('placeholder') === '例如 liqing') as HTMLInputElement | undefined
    expect(usernameInput).toBeTruthy()
    usernameInput!.value = 'wangwu'
    usernameInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createAndBindButton = Array.from(accountCard.querySelectorAll('button')).find((button) => button.textContent?.includes('创建用户并绑定'))
    expect(createAndBindButton).toBeTruthy()
    createAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-list-no-email/admit-user',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: '王武',
          username: 'wangwu',
          mobile: '13900008888',
          enableDingTalkGrant: true,
        }),
      }),
    )
    expect(container?.textContent).toContain('最近创建并绑定结果')
    expect(container?.textContent).toContain('新用户临时密码：Temp#888888')
    expect(container?.textContent).toContain('账号：wangwu')
    expect(container?.textContent).toContain('目录成员 王武 已创建本地用户并完成绑定')
  })

  // #6259: the admit-user route answers a login-name rule failure with 400 INVALID_USERNAME +
  // details.rule (it used to be a 500 with the English sentence). Both create-and-bind forms label
  // the field 登录名 like the create-user form, state the rule up front, and show Chinese copy for
  // that code; anything without the rule code keeps the server message.
  const LOGIN_NAME_RULE_ZH = '登录名只能用小写字母、数字和 . _ -，3–64 位且至少一个字母；中文姓名请填「姓名」栏'
  const LOGIN_NAME_HINT_ZH = '登录名：只能用小写字母、数字和 . _ -，3–64 位且至少一个字母；中文姓名请填「姓名」栏。'
  const LOGIN_NAME_RULE_EN = 'Username must be 3-64 characters and include at least one letter. Only lowercase letters, numbers, dot, underscore, and dash are allowed'

  function mockDirectoryLoadWithPendingAccount(accountId: string, withReviewItem: boolean) {
    const account = createAccount({ id: accountId, name: '测试员', email: null, mobile: '13900000000' })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload(withReviewItem
        ? [{
          kind: 'pending_binding',
          reason: '目录成员尚未绑定本地用户。',
          account,
          flags: { missingUnionId: false, missingOpenId: false },
          actionable: { canBatchUnbind: false, canConfirmRecommendation: false },
          recommendations: [],
          recommendationStatus: { code: 'no_exact_match', message: '未匹配到本地用户' },
        }]
        : [])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([account], { total: 1 })))
  }

  it('labels both create-and-bind forms 登录名 with the rule hint and shows Chinese copy for INVALID_USERNAME (#6259)', async () => {
    mockDirectoryLoadWithPendingAccount('account-zh-login', true)
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: false,
      error: {
        code: 'INVALID_USERNAME',
        message: LOGIN_NAME_RULE_EN,
        details: { rule: 'login_name_ascii' },
      },
    }, 400))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const toggleButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('手动创建用户'))
    expect(toggleButton).toBeTruthy()
    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const bindingInputs = container!.querySelectorAll<HTMLInputElement>('input[placeholder="例如 user-123 或 alpha@example.com"]')
    expect(bindingInputs).toHaveLength(2)
    for (const input of bindingInputs) {
      expect(input.labels?.[0]?.textContent?.trim()).toBe('绑定到本地用户 ID / 邮箱 / 登录名 / 手机号')
    }

    // Same account expanded => the review-queue form AND the account-list form are both rendered.
    const forms = Array.from(container!.querySelectorAll('.directory-admin__review-admission'))
      .filter((form) => form.textContent?.includes('创建本地用户') || form.querySelector('input[placeholder="例如 liqing"]'))
    expect(forms).toHaveLength(2)
    for (const form of forms) {
      const labels = Array.from(form.querySelectorAll('.directory-admin__field > span')).map((span) => span.textContent?.trim())
      expect(labels).toContain('登录名（可选）')
      expect(labels).not.toContain('用户名（可选）')
      const hint = form.querySelector('[data-directory-admission-rule="login-name"]')
      expect(hint?.textContent?.trim()).toBe(LOGIN_NAME_HINT_ZH)
      expect(form.textContent).toContain('邮箱、登录名、手机号至少填写一项')
      expect(form.textContent).not.toContain('用户名')
    }

    const usernameInput = forms[0].querySelector('input[placeholder="例如 liqing"]') as HTMLInputElement | null
    expect(usernameInput).toBeTruthy()
    usernameInput!.value = '测试员'
    usernameInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createAndBindButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('创建用户并绑定'))
    expect(createAndBindButton).toBeTruthy()
    createAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-zh-login/admit-user',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: '测试员',
          username: '测试员',
          mobile: '13900000000',
          enableDingTalkGrant: true,
        }),
      }),
    )
    const status = container!.querySelector('.directory-admin__status.directory-admin__status--error')
    expect(status?.textContent?.trim()).toBe(LOGIN_NAME_RULE_ZH)
    expect(container?.textContent).not.toContain('Username must be')
    expect(container?.textContent).not.toContain('最近创建并绑定结果')
  })

  it.each([
    {
      scenario: 'keeps the server message without a login-name rule code',
      username: 'li qing',
      error: { code: 'INVALID_USERNAME', message: LOGIN_NAME_RULE_EN },
      expected: LOGIN_NAME_RULE_EN,
    },
    {
      scenario: 'shows the password rules in Chinese for a password-policy error',
      username: 'liqing',
      error: {
        code: 'PASSWORD_POLICY_FAILED',
        message: 'Password must be at least 8 characters long',
        details: {
          details: ['Password must be at least 8 characters long', 'Password must contain at least one number'],
          reasons: ['too_short', 'no_digit'],
        },
      },
      expected: '密码不符合要求：至少 8 位；要有数字',
    },
  ])('$scenario on directory admission (#6259)', async ({ username, error, expected }) => {
    mockDirectoryLoadWithPendingAccount('account-rule-error', false)
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false, error }, 400))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const accountCard = findAccountsSection(container!).querySelector('.directory-admin__account') as HTMLElement
    expect(accountCard).toBeTruthy()
    const toggleButton = Array.from(accountCard.querySelectorAll('button')).find((button) => button.textContent?.includes('手动创建用户'))
    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const usernameInput = accountCard.querySelector('input[placeholder="例如 liqing"]') as HTMLInputElement | null
    expect(usernameInput).toBeTruthy()
    usernameInput!.value = username
    usernameInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const createAndBindButton = Array.from(accountCard.querySelectorAll('button')).find((button) => button.textContent?.includes('创建用户并绑定'))
    createAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-rule-error/admit-user',
      expect.objectContaining({ method: 'POST' }),
    )
    const status = container!.querySelector('.directory-admin__status.directory-admin__status--error')
    expect(status?.textContent?.trim()).toBe(expected)
    expect(container?.textContent).not.toContain(LOGIN_NAME_RULE_ZH)
  })

  it.each([false, true])('focuses a reviewed account and quick-binds it with visible grant=%s', async (enableGrant) => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-focus',
              name: '定位成员',
              externalUserId: '0447654442691199',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-other',
            name: '其他成员',
            externalUserId: '0447654442691188',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
          }),
        ], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 3,
              linkedCount: 89,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const reviewBindInput = container!.querySelector('.directory-admin__review-item input[placeholder="例如 user-123 或 alpha@example.com"]') as HTMLInputElement | null
    expect(reviewBindInput).toBeTruthy()
    reviewBindInput!.value = 'alpha@example.com'
    reviewBindInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const focusButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('定位到成员'))
    expect(focusButton).toBeTruthy()
    focusButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/accounts?page=1&pageSize=25&q=0447654442691199')
    expect(scrollIntoViewMock).toHaveBeenCalledWith(expect.objectContaining({
      behavior: 'smooth',
      block: 'start',
    }))
    const focusCard = container!.querySelector('.directory-admin__focus-card')
    expect(focusCard?.textContent).toContain('当前定位成员：定位成员')
    expect(focusCard?.textContent).toContain('已在当前成员结果中高亮显示，可直接继续绑定、解绑或复核。')
    const focusedAccount = container!.querySelector('.directory-admin__account--focused')
    expect(focusedAccount?.textContent).toContain('定位成员')
    expect(focusedAccount?.textContent).toContain('已定位')
    const focusedAccountBindInput = focusedAccount?.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]') as HTMLInputElement | null
    expect(focusedAccountBindInput?.value).toBe('alpha@example.com')

    const focusedRow = container!.querySelector('.directory-admin__account--focused')!
    const quickBindButton = focusedRow.querySelector<HTMLButtonElement>('[data-testid="directory-focused-bind"]')!
    const targetInput = focusedRow.querySelector('input[placeholder="例如 user-123 或 alpha@example.com"]')!
    const grantInput = focusedRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(targetInput.closest('details')).toBeNull()
    expect(grantInput.closest('details')).toBeNull()
    expect(quickBindButton.closest('.directory-admin__form-grid')).toBe(targetInput.closest('.directory-admin__form-grid'))
    expect(quickBindButton.closest('.directory-admin__form-grid')).toBe(grantInput.closest('.directory-admin__form-grid'))
    expect(focusCard?.querySelector('[data-testid="directory-focused-bind"]')).toBeNull()
    expect(grantInput.checked).toBe(true)
    grantInput.checked = enableGrant
    grantInput.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(quickBindButton).toBeTruthy()
    quickBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-focus/bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          localUserRef: 'alpha@example.com',
          enableDingTalkGrant: enableGrant,
        }),
      }),
    )
    expect(container?.textContent).toContain('目录成员 定位成员 已绑定到本地用户')
    expect(container?.textContent).toContain('alpha@example.com')
  })

  it('can auto-focus a directory member from user-management query params and expose a link back to user management', async () => {
    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-focus&source=user-management&userId=user-1')

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-focus')
    expect(container?.textContent).toContain('已从用户管理定位到目录成员 定位成员')
    expect(container?.textContent).toContain('当前定位成员：定位成员')

    const userLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('前往用户管理'))
    expect(userLink?.getAttribute('href')).toBe('/admin/users?userId=user-1&source=directory-sync&integrationId=dir-1&accountId=account-focus')
    const destination = userLink!.getAttribute('href')!
    const requests = apiFetchMock.mock.calls.length
    window.history.pushState({}, '', destination)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await flushUi()
    expect(window.location.pathname + window.location.search).toBe(destination)
    expect(apiFetchMock).toHaveBeenCalledTimes(requests)
  })

  it('clears stale focus and shows a specific error when query targets a missing integration', async () => {
    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-focus&source=user-management&userId=user-1')

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-other',
            name: '恢复成员列表',
            externalUserId: '0447654442691200',
            linkStatus: 'unmatched',
            matchStrategy: 'none',
            localUser: null,
          }),
        ], { total: 2 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    expect(container?.textContent).toContain('当前定位成员：定位成员')

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-missing&accountId=account-missing&source=user-management&userId=user-2')
    await flushUi(12)

    const accountsSection = findAccountsSection(container!)
    const routeBanner = accountsSection.querySelector('.directory-admin__route-banner')
    expect(routeBanner).toBeInstanceOf(HTMLElement)
    expect(routeBanner?.textContent).toContain('定位未完成')
    expect(routeBanner?.textContent).toContain('未找到目录集成 dir-missing')
    expect(routeBanner?.textContent).toContain('目标集成：dir-missing')
    expect(routeBanner?.textContent).toContain('目标成员：account-missing')
    expect(routeBanner?.textContent).toContain('当前仍停留在 DingTalk CN')
    const returnUserLink = Array.from(accountsSection.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('返回用户管理'))
    expect(returnUserLink?.getAttribute('href')).toBe('/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_integration&integrationId=dir-missing&accountId=account-missing')
    expect(container?.querySelector('.directory-admin__focus-card')).toBeNull()
    expect(container?.querySelector('.directory-admin__account--focused')).toBeNull()
    const accountSearch = container?.querySelector('input[placeholder="搜索姓名 / 邮箱 / 手机 / 钉钉 ID / 本地用户"]')
    expect(accountSearch).toBeInstanceOf(HTMLInputElement)
    expect((accountSearch as HTMLInputElement).value).toBe('')
    expect(container?.textContent).toContain('恢复成员列表')
    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/accounts/account-missing')).toHaveLength(0)

    const retainButton = Array.from(accountsSection.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('留在 DingTalk CN'))
    expect(retainButton).toBeTruthy()
    retainButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)
    expect(window.location.search).toBe('?integrationId=dir-1&tab=accounts')
    expect(container?.textContent).toContain('已保留当前目录上下文 DingTalk CN')
    expect(findAccountsSection(container!).querySelector('.directory-admin__route-banner')).toBeNull()
  })

  it('clears stale focus and shows a specific error when query targets a missing account', async () => {
    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-focus&source=user-management&userId=user-1')

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({ ok: false }, 404))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    expect(container?.textContent).toContain('当前定位成员：定位成员')

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-missing&source=user-management&userId=user-2')
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-missing')
    const accountsSection = findAccountsSection(container!)
    const routeBanner = accountsSection.querySelector('.directory-admin__route-banner')
    expect(routeBanner).toBeInstanceOf(HTMLElement)
    expect(routeBanner?.textContent).toContain('定位未完成')
    expect(routeBanner?.textContent).toContain('未找到目录成员 account-missing')
    expect(routeBanner?.textContent).toContain('目标集成：dir-1')
    expect(routeBanner?.textContent).toContain('目标成员：account-missing')
    expect(routeBanner?.textContent).toContain('当前仍停留在 DingTalk CN')
    const returnUserLink = Array.from(accountsSection.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('返回用户管理'))
    expect(returnUserLink?.getAttribute('href')).toBe('/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_account&integrationId=dir-1&accountId=account-missing')
    expect(container?.querySelector('.directory-admin__focus-card')).toBeNull()
    expect(container?.querySelector('.directory-admin__account--focused')).toBeNull()
    const accountSearch = container?.querySelector('input[placeholder="搜索姓名 / 邮箱 / 手机 / 钉钉 ID / 本地用户"]')
    expect(accountSearch).toBeInstanceOf(HTMLInputElement)
    expect((accountSearch as HTMLInputElement).value).toBe('')
  })

  it('can retry route navigation from the failure banner after a missing account result', async () => {
    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-focus&source=user-management&userId=user-1')

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({ ok: false }, 404))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-missing',
            name: '重试定位成员',
            externalUserId: '0447654442692299',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'bravo@example.com',
              name: 'Bravo',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-missing',
            name: '重试定位成员',
            externalUserId: '0447654442692299',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'bravo@example.com',
              name: 'Bravo',
            },
          }),
        ], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-missing&source=user-management&userId=user-2')
    await flushUi(12)

    const accountsSection = findAccountsSection(container!)
    const retryButton = Array.from(accountsSection.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('重试定位'))
    expect(retryButton).toBeTruthy()
    retryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/accounts/account-missing')).toHaveLength(2)
    expect(findAccountsSection(container!).querySelector('.directory-admin__route-banner')).toBeNull()
    expect(container?.textContent).toContain('已从用户管理定位到目录成员 重试定位成员')
    expect(container?.textContent).toContain('当前定位成员：重试定位成员')
  })

  it('can re-focus a directory member when query params change on the same mounted instance', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-initial',
          name: '初始成员',
          externalUserId: '0447654442691100',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-0',
            email: 'initial@example.com',
            name: 'Initial',
          },
        }),
      ], { total: 1 })))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-focus',
            name: '定位成员',
            externalUserId: '0447654442691199',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ], { total: 1 }),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-focus&source=user-management&userId=user-1')
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-focus')
    expect(container?.textContent).toContain('已从用户管理定位到目录成员 定位成员')

    const userLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('前往用户管理'))
    expect(userLink?.getAttribute('href')).toBe('/admin/users?userId=user-1&source=directory-sync&integrationId=dir-1&accountId=account-focus')
  })

  it('can switch to a newly refreshed integration when query params target another integration', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-1' })))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-dir-1',
          integrationId: 'dir-1',
          name: '成员一',
          externalUserId: 'dir1-user',
        }),
      ], { total: 1 })))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' }),
            createIntegration({ id: 'dir-2', name: 'DingTalk CN 2', corpId: 'dingcorp-2' }),
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-dir-2',
            integrationId: 'dir-2',
            name: '切换成员',
            externalUserId: 'dir2-user',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'bravo@example.com',
              name: 'Bravo',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-2' })))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-dir-2',
          integrationId: 'dir-2',
          name: '切换成员',
          externalUserId: 'dir2-user',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-2',
            email: 'bravo@example.com',
            name: 'Bravo',
          },
        }),
      ], { total: 1 })))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-2&accountId=account-dir-2&source=user-management&userId=user-2')
    await flushUi(16)

    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/integrations')).toHaveLength(2)
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-dir-2')
    expect(container?.textContent).toContain('已从用户管理定位到目录成员 切换成员')
    expect(container?.textContent).toContain('DingTalk CN 2')

    const userLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('前往用户管理'))
    expect(userLink?.getAttribute('href')).toBe('/admin/users?userId=user-2&source=directory-sync&integrationId=dir-2&accountId=account-dir-2')
  })

  it('keeps pending cross-integration navigation until a later refresh reveals the target integration', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-1' })))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-dir-1',
          integrationId: 'dir-1',
          name: '成员一',
          externalUserId: 'dir1-user',
        }),
      ], { total: 1 })))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-dir-1',
          integrationId: 'dir-1',
          name: '成员一',
          externalUserId: 'dir1-user',
        }),
        createAccount({
          id: 'account-dir-1b',
          integrationId: 'dir-1',
          name: '成员二',
          externalUserId: 'dir1-user-b',
        }),
      ], { total: 2 })))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' }),
            createIntegration({ id: 'dir-2', name: 'DingTalk CN 2', corpId: 'dingcorp-2' }),
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            id: 'account-dir-2-late',
            integrationId: 'dir-2',
            name: '延迟出现成员',
            externalUserId: 'dir2-late-user',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'bravo@example.com',
              name: 'Bravo',
            },
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-2' })))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
        createAccount({
          id: 'account-dir-2-late',
          integrationId: 'dir-2',
          name: '延迟出现成员',
          externalUserId: 'dir2-late-user',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-2',
            email: 'bravo@example.com',
            name: 'Bravo',
          },
        }),
      ], { total: 1 })))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            createIntegration({ id: 'dir-1', name: 'DingTalk CN 1', corpId: 'dingcorp-1' }),
            createIntegration({ id: 'dir-2', name: 'DingTalk CN 2', corpId: 'dingcorp-2' }),
          ],
        },
      }))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(12)

    window.history.replaceState({}, '', '/admin/directory?integrationId=dir-2&accountId=account-dir-2-late&source=user-management&userId=user-2')
    await flushUi(12)

    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/integrations')).toHaveLength(2)
    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/accounts/account-dir-2-late')).toHaveLength(0)
    expect(container?.textContent).not.toContain('已从用户管理定位到目录成员 延迟出现成员')
    expect(container?.textContent).toContain('成员二')

    const refreshButton = Array.from(container!.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('刷新列表'))
    expect(refreshButton).toBeTruthy()
    refreshButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(16)

    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/integrations')).toHaveLength(3)
    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/accounts/account-dir-2-late')).toHaveLength(1)
    expect(container?.textContent).toContain('已从用户管理定位到目录成员 延迟出现成员')

    refreshButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(10)

    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/integrations')).toHaveLength(4)
    expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/directory/accounts/account-dir-2-late')).toHaveLength(1)
  })

  it('confirms a recommended pending binding', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              linkStatus: 'pending',
              matchStrategy: 'email',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
              },
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['pending_link', 'email'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('邮箱精确匹配')

    const confirmButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('确认推荐'))
    expect(confirmButton).toBeTruthy()
    confirmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'user-1',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('已确认推荐绑定')
  })

  it('requires explicit confirmation before overriding an existing user mobile during recommended binding', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-mobile-bind',
              mobile: '13900001234',
              linkStatus: 'pending',
              matchStrategy: 'mobile',
              localUser: null,
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                mobile: '13600000000',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-mobile-bind',
          mobile: '13900001234',
          linkStatus: 'pending',
          matchStrategy: 'mobile',
        })]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          user: {
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
            mobile: '13900001234',
          },
          roles: ['user'],
          permissions: [],
          isAdmin: false,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-mobile-bind',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-mobile-bind',
          mobile: '13900001234',
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
          },
        })]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const backfillAndBindButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('回填手机号后绑定'))
    expect(backfillAndBindButton).toBeTruthy()
    backfillAndBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    expect(apiFetchMock).not.toHaveBeenCalledWith(
      '/api/admin/users/user-1/profile',
      expect.anything(),
    )
    expect(container?.textContent).toContain('平台手机号：13600000000')
    expect(container?.textContent).toContain('目录手机号：13900001234')
    expect(container?.textContent).toContain('存在差异，覆盖前需确认。')
    expect(container?.textContent).toContain('确认覆盖手机号并绑定')

    const confirmOverrideButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('确认覆盖手机号并绑定'))
    expect(confirmOverrideButton).toBeTruthy()
    confirmOverrideButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(10)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/users/user-1/profile',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          mobile: '13900001234',
          expectedMobile: '13600000000',
        }),
      }),
    )
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-mobile-bind',
              localUserRef: 'user-1',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('已回填手机号并完成绑定')
  })

  it('clears override confirmation and refreshes review data when mobile CAS returns conflict', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-mobile-conflict',
              mobile: '13900001234',
              linkStatus: 'pending',
              matchStrategy: 'mobile',
              localUser: null,
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                mobile: '13600000000',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-mobile-conflict',
          mobile: '13900001234',
          linkStatus: 'pending',
          matchStrategy: 'mobile',
        })]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: false,
        error: {
          code: 'PROFILE_MOBILE_CONFLICT',
          message: 'User mobile changed before update was applied',
        },
      }, 409))
      .mockResolvedValueOnce(createJsonResponse(
        {
          ok: true,
          data: {
            item: {
              kind: 'pending_binding',
              reason: '目录成员当前不是已确认绑定状态，建议复核。',
              account: createAccount({
                id: 'account-mobile-conflict',
                mobile: '13900001234',
                linkStatus: 'pending',
                matchStrategy: 'mobile',
                localUser: null,
              }),
              recommendations: [{
                localUser: {
                  id: 'user-1',
                  email: 'alpha@example.com',
                  name: 'Alpha',
                  mobile: '13700000000',
                  role: 'user',
                  isActive: true,
                },
                reasons: ['mobile'],
              }],
              flags: {
                missingUnionId: false,
                missingOpenId: false,
              },
              actionable: {
                canBatchUnbind: false,
                canConfirmRecommendation: true,
              },
            },
          },
        },
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
          id: 'account-mobile-conflict',
          mobile: '13900001234',
          linkStatus: 'pending',
          matchStrategy: 'mobile',
        }),
        },
      }))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const initialBackfillButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('回填手机号后绑定'))
    expect(initialBackfillButton).toBeTruthy()
    initialBackfillButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    const confirmOverrideButton = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).find((button) => button.textContent?.includes('确认覆盖手机号并绑定'))
    expect(confirmOverrideButton).toBeTruthy()
    confirmOverrideButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(10)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/users/user-1/profile',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          mobile: '13900001234',
          expectedMobile: '13600000000',
        }),
      }),
    )
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-mobile-conflict/review-item')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/accounts/account-mobile-conflict')
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.anything(),
    )
    expect(container?.textContent).toContain('平台手机号已被其他操作更新，请刷新后的最新差异为准')
    expect(container?.textContent).toContain('平台手机号已更新为 13700000000，请按最新差异重新确认。')
    expect(container?.textContent).not.toContain('确认覆盖手机号并绑定')
    expect(container?.textContent).toContain('按最新手机号重试')
    expect(container?.textContent).toContain('平台手机号：13700000000')
  })

  it('hides mobile backfill affordances when the directory and platform mobile already match', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-mobile-same',
              mobile: '13900001234',
              linkStatus: 'pending',
              matchStrategy: 'mobile',
              localUser: null,
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                mobile: '13900001234',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          id: 'account-mobile-same',
          mobile: '13900001234',
          linkStatus: 'pending',
          matchStrategy: 'mobile',
        })]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).not.toContain('平台手机号：13900001234')
    expect(container?.textContent).not.toContain('目录手机号：13900001234')
    expect(container?.textContent).not.toContain('回填手机号后绑定')
    expect(container?.textContent).not.toContain('确认覆盖手机号并绑定')
  })

  it('batch-binds selected pending review items', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '成员一',
              externalUserId: '0447654442691174',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            flags: {
              missingUnionId: true,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'beta@example.com',
              enableDingTalkGrant: true,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'beta@example.com',
              name: 'Beta',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const pendingInputs = Array.from(container!.querySelectorAll('.directory-admin__review-item input[placeholder="例如 user-123 或 alpha@example.com"]')) as HTMLInputElement[]
    expect(pendingInputs).toHaveLength(2)
    pendingInputs[0].value = 'alpha@example.com'
    pendingInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    pendingInputs[1].value = 'beta@example.com'
    pendingInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量绑定'))
    expect(batchButton).toBeTruthy()
    batchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'beta@example.com',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('已完成 2 个目录成员的批量绑定')
    expect(container?.textContent).toContain('暂无待处理项')
  })

  it('reports a partial-failure status when batch-bind commits some items but not all', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '成员一',
              externalUserId: '0447654442691174',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            flags: {
              missingUnionId: true,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
          ],
          updatedCount: 1,
          failedCount: 1,
          failed: [
            { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      // Realistic reload: the committed row left the queue; the failed row is unchanged.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            flags: {
              missingUnionId: true,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const pendingInputs = Array.from(container!.querySelectorAll('.directory-admin__review-item input[placeholder="例如 user-123 或 alpha@example.com"]')) as HTMLInputElement[]
    expect(pendingInputs).toHaveLength(2)
    pendingInputs[0].value = 'alpha@example.com'
    pendingInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    pendingInputs[1].value = 'beta@example.com'
    pendingInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量绑定'))
    expect(batchButton).toBeTruthy()
    batchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'beta@example.com',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    // Must NOT claim blanket success for a batch that only partially committed.
    expect(container?.textContent).not.toContain('已完成 2 个目录成员的批量绑定')
    expect(container?.textContent).toContain('已绑定 1 个目录成员，另有 1 个失败')
    expect(container?.textContent).toContain('account-2')
    expect(container?.textContent).toContain('Directory account is already linked to a local user')

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl).toBeTruthy()
    expect(statusEl?.className).toContain('directory-admin__status--error')

    // The failed row (draft kept) is re-selected for retry; it is already visible under 需人工处理,
    // so the view is not switched.
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    expect(findButtonByLabel(container!, '全部待绑定')?.className).not.toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(1)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量绑定')?.textContent).toContain('批量绑定 (1)')
  })

  it('batch-confirms recommended pending bindings', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '成员一',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
            {
              id: 'account-2',
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
            externalUserId: '0447654442691175',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'beta@example.com',
              name: 'Beta',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)

    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchConfirmButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量确认推荐'))
    expect(batchConfirmButton).toBeTruthy()
    batchConfirmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'user-1',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'user-2',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('已完成 2 个目录成员的推荐绑定确认')
    expect(container?.textContent).toContain('处理进度')
    expect(container?.textContent).toContain('推荐绑定确认')
    expect(container?.textContent).toContain('已完成')
    expect(container?.textContent).toContain('进度 2 / 2')
  })

  it('reports a partial-failure status when batch-confirming recommended pending bindings commits some items but not all', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '成员一',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
          ],
          updatedCount: 1,
          failedCount: 1,
          failed: [
            { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      // Realistic reload: the committed row left the queue; the failed row is unchanged.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              name: '成员二',
              externalUserId: '0447654442691175',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            name: '成员一',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            name: '成员二',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)

    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchConfirmButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量确认推荐'))
    expect(batchConfirmButton).toBeTruthy()
    batchConfirmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'user-1',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'user-2',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    // Must NOT claim blanket success for a batch that only partially committed.
    expect(container?.textContent).not.toContain('已完成 2 个目录成员的推荐绑定确认')
    expect(container?.textContent).toContain('已绑定 1 个目录成员，另有 1 个失败')
    expect(container?.textContent).toContain('account-2')
    expect(container?.textContent).toContain('Directory account is already linked to a local user')

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl).toBeTruthy()
    expect(statusEl?.className).toContain('directory-admin__status--error')
  })

  it('shows visible progress while batch-confirming recommended pending bindings', async () => {
    let resolveBatchBindResponse: ((value: unknown) => void) | null = null

    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-progress',
              name: '进度成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-progress',
                email: 'progress@example.com',
                name: 'Progress',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-progress',
            name: '进度成员',
          }),
        ]),
      ))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveBatchBindResponse = resolve
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-progress',
            name: '进度成员',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-progress',
              email: 'progress@example.com',
              name: 'Progress',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const batchConfirmButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量确认推荐 (1)'))
    expect(batchConfirmButton).toBeTruthy()
    batchConfirmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    expect(container?.textContent).toContain('处理进度')
    expect(container?.textContent).toContain('推荐绑定确认')
    expect(container?.textContent).toContain('提交中')
    expect(container?.textContent).toContain('进度 0 / 1')

    resolveBatchBindResponse?.(createJsonResponse({
      ok: true,
      data: {
        items: [
          {
            id: 'account-progress',
            localUser: {
              id: 'user-progress',
              email: 'progress@example.com',
            },
          },
        ],
      },
    }))
    await flushUi(8)

    expect(container?.textContent).toContain('已完成 1 个目录成员的推荐绑定确认')
    expect(container?.textContent).toContain('已完成')
    expect(container?.textContent).toContain('进度 1 / 1')
  })

  it('filters review queue by recommendation readiness and selects visible recommended items', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-recommended',
              name: '可推荐成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual',
              name: '人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              id: 'account-inactive',
              name: '停用成员',
              isActive: false,
              linkStatus: 'linked',
              matchStrategy: 'external_identity',
              localUser: {
                id: 'user-9',
                email: 'inactive@example.com',
                name: 'Inactive',
              },
            }),
            recommendations: [],
            recommendationStatus: null,
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-recommended',
            name: '可推荐成员',
          }),
          createAccount({
            id: 'account-manual',
            name: '人工成员',
            externalUserId: '0447654442691175',
          }),
          createAccount({
            id: 'account-inactive',
            name: '停用成员',
            isActive: false,
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-recommended',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual',
              name: '人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              id: 'account-inactive',
              name: '停用成员',
              isActive: false,
              linkStatus: 'linked',
              matchStrategy: 'external_identity',
              localUser: {
                id: 'user-9',
                email: 'inactive@example.com',
                name: 'Inactive',
              },
            }),
            recommendations: [],
            recommendationStatus: null,
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-recommended',
            name: '可推荐成员',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-manual',
            name: '人工成员',
            externalUserId: '0447654442691175',
          }),
          createAccount({
            id: 'account-inactive',
            name: '停用成员',
            isActive: false,
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('待绑定中：可推荐 1 · 需人工 1')

    const reviewCardsAfterDefaultLoad = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCardsAfterDefaultLoad.join(' ')).toContain('可推荐成员')
    expect(reviewCardsAfterDefaultLoad.join(' ')).toContain('已命中唯一精确候选，可直接确认推荐绑定。')
    expect(reviewCardsAfterDefaultLoad.join(' ')).not.toContain('人工成员')
    expect(reviewCardsAfterDefaultLoad.join(' ')).not.toContain('停用成员')

    const initialBatchConfirmButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量确认推荐 (1)'))
    expect(initialBatchConfirmButton).toBeTruthy()

    const clearSelectionButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('清空选择'))
    expect(clearSelectionButton).toBeTruthy()
    clearSelectionButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    expect(container?.textContent).toContain('批量确认推荐 (0)')

    const selectRecommendedButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('选择可推荐 (1)'))
    expect(selectRecommendedButton).toBeTruthy()
    selectRecommendedButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    expect(container?.textContent).toContain('批量确认推荐 (1)')

    const batchConfirmButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量确认推荐 (1)'))
    expect(batchConfirmButton).toBeTruthy()
    batchConfirmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-recommended',
              localUserRef: 'user-1',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )

    const manualFilter = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('需人工处理 (1)'))
    expect(manualFilter).toBeTruthy()
    manualFilter?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const reviewCardsAfterManualFilter = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCardsAfterManualFilter.join(' ')).toContain('人工成员')
    expect(reviewCardsAfterManualFilter.join(' ')).toContain('未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。')
    expect(reviewCardsAfterManualFilter.join(' ')).not.toContain('可推荐成员')
  })

  it('does not bulk-select a row the admin just unbound when the reload still recommends it', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad([], [createLinkedAccount('account-1', '解绑成员', alpha)])
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        account: createAccount({
          id: 'account-1',
          name: '解绑成员',
          externalUserId: 'ext-account-1',
          linkStatus: 'unmatched',
          matchStrategy: 'manual_unbound',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
        }),
      },
    }))
    // The reload proposes the same local user again for the account that was just unbound; the
    // account keeps the fixed note the server writes on an admin unbind.
    mockBatchReload({
      reviewItems: [
        createRecommendedPendingReviewItem('account-1', '解绑成员', alpha, {
          linkStatus: 'unmatched',
          matchStrategy: 'manual_unbound',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
        }),
        createRecommendedPendingReviewItem('account-2', '成员二', beta),
      ],
      accounts: [
        createAccount({ id: 'account-1', name: '解绑成员', linkStatus: 'unmatched', matchStrategy: 'manual_unbound', reviewedBy: 'admin-1', reviewNote: 'unbound by admin' }),
        createAccount({ id: 'account-2', name: '成员二' }),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    clickButton(container!, '解除绑定')
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-1/unbind',
      expect.objectContaining({ method: 'POST' }),
    )
    // Default pre-selection after the reload: only the other recommended row.
    expect(findButtonByLabel(container!, '可推荐处理')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(2)
    expect(findReviewCheckbox(container!, '解绑成员')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '选择可推荐')?.textContent).toContain('选择可推荐 (1)')
    expect(findButtonByLabel(container!, '选择当前筛选')?.textContent).toContain('选择当前筛选 (1)')
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (1)')

    // The bulk buttons do not pick it either.
    clickButton(container!, '清空选择')
    await flushUi(2)
    clickButton(container!, '选择可推荐')
    await flushUi(2)
    expect(findReviewCheckbox(container!, '解绑成员')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    clickButton(container!, '选择当前筛选')
    await flushUi(2)
    expect(findReviewCheckbox(container!, '解绑成员')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (1)')

    // The per-row checkbox still works for it.
    setReviewChecked(container!, '解绑成员', true)
    await flushUi(2)
    expect(findReviewCheckbox(container!, '解绑成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (2)')
  })

  it('keeps the default bulk selection for recommended rows that do not carry an active unbind note', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const gamma = { id: 'user-3', email: 'gamma@example.com', name: 'Gamma' }
    const delta = { id: 'user-4', email: 'delta@example.com', name: 'Delta' }
    mockInitialLoad(
      [
        // Bound by an admin (or unbound and then bound again, which clears the note), later made
        // non-linked by an identity ambiguity: the reviewer is kept, the note is empty.
        createRecommendedPendingReviewItem('account-1', '歧义成员', alpha, {
          linkStatus: 'unmatched',
          matchStrategy: 'none',
          reviewedBy: 'admin-1',
          reviewNote: null,
        }),
        // Unbound by an admin, then a sync proposed the same user again: the note is kept.
        createRecommendedPendingReviewItem('account-2', '同步成员', beta, {
          linkStatus: 'pending',
          matchStrategy: 'email',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
          localUser: beta,
        }),
        // The note alone is not enough: a row whose link is currently linked is not excluded.
        createRecommendedPendingReviewItem('account-3', '链接成员', gamma, {
          linkStatus: 'linked',
          matchStrategy: 'external_identity',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
        }),
        createRecommendedPendingReviewItem('account-4', '正常成员', delta),
      ],
      [
        createAccount({ id: 'account-1', name: '歧义成员' }),
        createAccount({ id: 'account-2', name: '同步成员' }),
        createAccount({ id: 'account-3', name: '链接成员' }),
        createAccount({ id: 'account-4', name: '正常成员' }),
      ],
    )

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(findButtonByLabel(container!, '可推荐处理')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(4)
    expect(findReviewCheckbox(container!, '歧义成员')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '同步成员')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '链接成员')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '正常成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '选择可推荐')?.textContent).toContain('选择可推荐 (3)')
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (3)')
  })

  it('does not bulk-select an inactive recommended row but still lets the admin check it by hand', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad(
      [
        createRecommendedPendingReviewItem('account-1', '停用成员', alpha, { isActive: false }),
        createRecommendedPendingReviewItem('account-2', '正常成员', beta),
      ],
      [
        createAccount({ id: 'account-1', name: '停用成员', isActive: false }),
        createAccount({ id: 'account-2', name: '正常成员' }),
      ],
    )

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(findReviewCheckbox(container!, '停用成员')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '正常成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '选择可推荐')?.textContent).toContain('选择可推荐 (1)')
    expect(findButtonByLabel(container!, '选择当前筛选')?.textContent).toContain('选择当前筛选 (1)')
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (1)')

    setReviewChecked(container!, '停用成员', true)
    await flushUi(2)
    expect(findReviewCheckbox(container!, '停用成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (2)')
  })

  it('applies the inactive and unbind exclusions to 选择当前筛选 only on pending rows, not on inactive linked rows', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const gamma = { id: 'user-3', email: 'gamma@example.com', name: 'Gamma' }
    const delta = { id: 'user-4', email: 'delta@example.com', name: 'Delta' }
    mockInitialLoad(
      [
        createRecommendedPendingReviewItem('account-1', '推荐成员', alpha),
        createRecommendedPendingReviewItem('account-2', '停用推荐', beta, { isActive: false }),
        createRecommendedPendingReviewItem('account-3', '解绑推荐', gamma, {
          linkStatus: 'unmatched',
          matchStrategy: 'manual_unbound',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
        }),
        createManualPendingReviewItem('account-4', '人工成员'),
        createManualPendingReviewItem('account-5', '解绑人工', {
          linkStatus: 'unmatched',
          matchStrategy: 'manual_unbound',
          reviewedBy: 'admin-1',
          reviewNote: 'unbound by admin',
        }),
        createInactiveLinkedReviewItem('account-6', '停权成员', delta),
      ],
      [
        createAccount({ id: 'account-1', name: '推荐成员' }),
        createAccount({ id: 'account-2', name: '停用推荐', isActive: false }),
        createAccount({ id: 'account-3', name: '解绑推荐' }),
        createAccount({ id: 'account-4', name: '人工成员' }),
        createAccount({ id: 'account-5', name: '解绑人工' }),
        createAccount({ id: 'account-6', name: '停权成员', isActive: false }),
      ],
    )

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    clickButton(container!, '全部待绑定')
    await flushUi(2)
    expect(readReviewCheckboxes(container!)).toHaveLength(6)
    expect(findButtonByLabel(container!, '选择当前筛选')?.textContent).toContain('选择当前筛选 (3)')
    expect(findButtonByLabel(container!, '选择可推荐')?.textContent).toContain('选择可推荐 (1)')

    clickButton(container!, '选择当前筛选')
    await flushUi(2)
    expect(findReviewCheckbox(container!, '推荐成员')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '停用推荐')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '解绑推荐')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '人工成员')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '解绑人工')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '停权成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量停权处理')?.textContent).toContain('批量停权处理 (1)')
  })

  it('loads additional review queue pages and resets to the first page on refresh', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-recommended',
              name: '第一页推荐成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-page-1-manual',
              name: '第一页人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ], { total: 3, page: 1, pageSize: 100 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-page-1-recommended',
            name: '第一页推荐成员',
          }),
          createAccount({
            id: 'account-page-1-manual',
            name: '第一页人工成员',
            externalUserId: '0447654442691175',
          }),
        ], { total: 3 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-2-recommended',
              name: '第二页推荐成员',
              externalUserId: '0447654442691176',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ], { total: 3, page: 2, pageSize: 100 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-recommended',
              name: '第一页推荐成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-page-1-manual',
              name: '第一页人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ], { total: 3, page: 1, pageSize: 100 }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('当前已加载 2 / 3 项')
    expect(container?.textContent).toContain('加载更多 (1)')

    let reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('第一页推荐成员')
    expect(reviewCards.join(' ')).not.toContain('第一页人工成员')

    const loadMoreButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('加载更多 (1)'))
    expect(loadMoreButton).toBeTruthy()
    loadMoreButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/review-items?page=2&pageSize=100&filter=all')
    expect(container?.textContent).toContain('当前已加载 3 / 3 项')

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('第二页推荐成员')

    const refreshQueueButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新队列'))
    expect(refreshQueueButton).toBeTruthy()
    refreshQueueButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenLastCalledWith('/api/admin/directory/integrations/dir-1/review-items?page=1&pageSize=100&filter=all')
    expect(container?.textContent).toContain('当前已加载 2 / 3 项')

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('第一页推荐成员')
    expect(reviewCards.join(' ')).not.toContain('第二页推荐成员')
  })

  it('filters manual review items by recommendationStatus reason', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-no-match',
              name: '无精确匹配成员',
              externalUserId: '0447654442691174',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-ambiguous',
              name: '精确匹配冲突成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'ambiguous_exact_match',
              message: '命中多个精确候选，请人工确认绑定目标。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-no-match',
            name: '无精确匹配成员',
            externalUserId: '0447654442691174',
          }),
          createAccount({
            id: 'account-ambiguous',
            name: '精确匹配冲突成员',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-no-match',
              name: '无精确匹配成员',
              externalUserId: '0447654442691174',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-ambiguous',
              name: '精确匹配冲突成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'ambiguous_exact_match',
              message: '命中多个精确候选，请人工确认绑定目标。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-no-match',
            name: '无精确匹配成员',
            externalUserId: '0447654442691174',
          }),
          createAccount({
            id: 'account-ambiguous',
            name: '精确匹配冲突成员',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('待绑定中：可推荐 0 · 需人工 2')
    expect(container?.textContent).toContain('全部人工')
    expect(container?.textContent).toContain('无精确匹配')
    expect(container?.textContent).toContain('冲突待复核')

    const noExactMatchFilter = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('无精确匹配'))
    expect(noExactMatchFilter).toBeTruthy()
    noExactMatchFilter?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    let reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('无精确匹配成员')
    expect(reviewCards.join(' ')).not.toContain('精确匹配冲突成员')

    const conflictFilter = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('冲突待复核'))
    expect(conflictFilter).toBeTruthy()
    conflictFilter?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('精确匹配冲突成员')
    expect(reviewCards.join(' ')).not.toContain('无精确匹配成员')

    const allManualFilter = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('全部人工'))
    expect(allManualFilter).toBeTruthy()
    allManualFilter?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('无精确匹配成员')
    expect(reviewCards.join(' ')).toContain('精确匹配冲突成员')
  })

  it('loads more review items and refreshes back to the first page', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-a',
              name: '第一页成员一',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-b',
              name: '第一页成员二',
              externalUserId: '0447654442691175',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ], { total: 3, page: 1, pageSize: 100 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-2',
              name: '第二页成员',
              externalUserId: '0447654442691176',
            }),
            recommendations: [{
              localUser: {
                id: 'user-3',
                email: 'gamma@example.com',
                name: 'Gamma',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ], { total: 3, page: 2, pageSize: 100 }),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-a',
              name: '第一页成员一',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-page-1-b',
              name: '第一页成员二',
              externalUserId: '0447654442691175',
            }),
            recommendations: [{
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
                role: 'user',
                isActive: true,
              },
              reasons: ['mobile'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ], { total: 2, page: 1, pageSize: 100 }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('当前已加载 2 / 3 项')
    expect(container?.textContent).toContain('第一页成员一')
    expect(container?.textContent).toContain('第一页成员二')
    expect(container?.textContent).not.toContain('第二页成员')

    const loadMoreButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('加载更多 (1)'))
    expect(loadMoreButton).toBeTruthy()
    loadMoreButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/review-items?page=2&pageSize=100&filter=all')
    expect(container?.textContent).toContain('当前已加载 3 / 3 项')
    expect(container?.textContent).toContain('第二页成员')
    expect(container?.textContent).not.toContain('加载更多 (1)')

    const refreshQueueButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新队列'))
    expect(refreshQueueButton).toBeTruthy()
    refreshQueueButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    expect(container?.textContent).toContain('当前已加载 2 / 2 项')
    expect(container?.textContent).not.toContain('第二页成员')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/review-items?page=1&pageSize=100&filter=all')
  })

  it('keeps the manual review view on queue refresh after the user explicitly switches to it', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-recommended',
              name: '可推荐成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual',
              name: '人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-recommended',
            name: '可推荐成员',
          }),
          createAccount({
            id: 'account-manual',
            name: '人工成员',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员当前不是已确认绑定状态，建议复核。',
            account: createAccount({
              id: 'account-recommended',
              name: '可推荐成员',
            }),
            recommendations: [{
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
                role: 'user',
                isActive: true,
              },
              reasons: ['email'],
            }],
            recommendationStatus: {
              code: 'recommended',
              message: '已命中唯一精确候选，可直接确认推荐绑定。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-manual',
              name: '人工成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('批量确认推荐 (1)')

    const manualFilter = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('需人工处理 (1)'))
    expect(manualFilter).toBeTruthy()
    manualFilter?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const reviewCardsAfterManualFilter = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCardsAfterManualFilter.join(' ')).toContain('人工成员')
    expect(reviewCardsAfterManualFilter.join(' ')).not.toContain('可推荐成员')

    const refreshQueueButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新队列'))
    expect(refreshQueueButton).toBeTruthy()
    refreshQueueButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    const reviewCardsAfterRefresh = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCardsAfterRefresh.join(' ')).toContain('人工成员')
    expect(reviewCardsAfterRefresh.join(' ')).not.toContain('可推荐成员')
    expect(container?.textContent).toContain('批量确认推荐 (0)')
  })

  it('filters manual review items by recommendation reason and falls back when the chosen reason disappears', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-no-match',
              name: '无匹配成员',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '待确认绑定与候选用户不一致，需要人工复核。',
            account: createAccount({
              id: 'account-conflict',
              name: '冲突成员',
              externalUserId: '0447654442691175',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'pending_link_conflict',
              message: '现有待确认匹配与精确候选不一致，请人工复核。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-no-match',
            name: '无匹配成员',
          }),
          createAccount({
            id: 'account-conflict',
            name: '冲突成员',
            externalUserId: '0447654442691175',
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-no-match',
              name: '无匹配成员',
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('待绑定中：可推荐 0 · 需人工 2')
    expect(container?.textContent).toContain('人工处理中：无精确匹配 1 · 冲突待复核 1')

    const allManualButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('全部人工 (2)'))
    const noMatchButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('无精确匹配 (1)'))
    const conflictButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('冲突待复核 (1)'))
    expect(allManualButton).toBeTruthy()
    expect(noMatchButton).toBeTruthy()
    expect(conflictButton).toBeTruthy()

    noMatchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    let reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('无匹配成员')
    expect(reviewCards.join(' ')).toContain('未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。')
    expect(reviewCards.join(' ')).not.toContain('冲突成员')

    conflictButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('冲突成员')
    expect(reviewCards.join(' ')).toContain('现有待确认匹配与精确候选不一致，请人工复核。')
    expect(reviewCards.join(' ')).not.toContain('无匹配成员')

    const refreshQueueButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新队列'))
    expect(refreshQueueButton).toBeTruthy()
    refreshQueueButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(4)

    reviewCards = Array.from(container!.querySelectorAll('.directory-admin__review-item'))
      .map((item) => item.textContent ?? '')
    expect(reviewCards.join(' ')).toContain('无匹配成员')
    expect(reviewCards.join(' ')).not.toContain('冲突成员')
    expect(container?.textContent).toContain('人工处理中：无精确匹配 1 · 冲突待复核 0')
  })

  it('batch-binds pending review items', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '林岚',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1' }),
          createAccount({ id: 'account-2', externalUserId: '0447654442691175', name: '次页成员' }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
              role: 'user',
              is_active: true,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'user-2',
              email: 'beta@example.com',
              name: 'Beta',
              role: 'user',
              is_active: true,
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
              },
            },
            {
              id: 'account-2',
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
              },
            },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 2,
              linkedCount: 90,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            name: '次页成员',
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              email: 'beta@example.com',
              name: 'Beta',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)

    const searchButtons = Array.from(container!.querySelectorAll('.directory-admin__review-item button')).filter((button) => button.textContent?.includes('搜索本地用户'))
    expect(searchButtons).toHaveLength(2)

    const reviewInputs = Array.from(container!.querySelectorAll('.directory-admin__review-item input[placeholder=\"例如 user-123 或 alpha@example.com\"]')) as HTMLInputElement[]
    reviewInputs[0].value = 'alpha@example.com'
    reviewInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    reviewInputs[1].value = 'beta@example.com'
    reviewInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    searchButtons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(3)
    searchButtons[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(3)

    const reviewSearchResults = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__search-result'))
    expect(reviewSearchResults.length).toBeGreaterThanOrEqual(2)
    reviewSearchResults[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)
    reviewSearchResults[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchBindButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量绑定'))
    expect(batchBindButton).toBeTruthy()
    batchBindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            {
              accountId: 'account-1',
              localUserRef: 'alpha@example.com',
              enableDingTalkGrant: true,
            },
            {
              accountId: 'account-2',
              localUserRef: 'beta@example.com',
              enableDingTalkGrant: true,
            },
          ],
        }),
      }),
    )
    expect(container?.textContent).toContain('批量绑定')
    expect(container?.textContent).toContain('处理进度')
    expect(container?.textContent).toContain('批量绑定')
    expect(container?.textContent).toContain('已完成')
    expect(container?.textContent).toContain('进度 2 / 2')
    expect(container?.textContent).toContain('暂无待处理项')
  })

  it('batch-creates local users for manual pending review items without enabling DingTalk grants', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '林岚',
              email: null,
              openId: null,
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
              email: null,
              openId: null,
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', openId: null }),
          createAccount({ id: 'account-2', externalUserId: '0447654442691175', name: '次页成员', openId: null }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                username: 'dt_0447654442691174_account',
              },
            },
            {
              id: 'account-2',
              localUser: {
                id: 'user-2',
                username: 'dt_0447654442691175_account',
              },
            },
          ],
          onboardingPackets: [
            {
              userId: 'user-1',
              name: '林岚',
              email: null,
              username: 'dt_0447654442691174_account',
              mobile: '13900001234',
              temporaryPassword: 'Temp#123456',
              onboarding: {
                inviteMessage: '账号：dt_0447654442691174_account',
              },
            },
            {
              userId: 'user-2',
              name: '次页成员',
              email: null,
              username: 'dt_0447654442691175_account',
              mobile: '13900001235',
              temporaryPassword: 'Temp#234567',
              onboarding: {
                inviteMessage: '账号：dt_0447654442691175_account',
              },
            },
          ],
          updatedCount: 2,
          failedCount: 0,
          failed: [],
          enableDingTalkGrant: false,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 0,
              linkedCount: 92,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            openId: null,
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              username: 'dt_0447654442691174_account',
              email: null,
              name: '林岚',
            },
          }),
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            name: '次页成员',
            openId: null,
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-2',
              username: 'dt_0447654442691175_account',
              email: null,
              name: '次页成员',
            },
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const manualButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('人工处理'))
    expect(manualButton).toBeTruthy()
    manualButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)
    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchAdmitButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量创建并绑定'))
    expect(batchAdmitButton?.textContent).toContain('(2)')
    batchAdmitButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-admit-users',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          accountIds: ['account-1', 'account-2'],
          enableDingTalkGrant: false,
        }),
      }),
    )
    expect(container?.textContent).toContain('批量创建临时凭据')
    expect(container?.textContent).toContain('扫码登录授权默认未开启')
    expect(container?.textContent).toContain('dt_0447654442691174_account')
    expect(container?.textContent).toContain('Temp#123456')
    expect(container?.textContent).toContain('批量创建并绑定')
    expect(container?.textContent).toContain('已完成')
    expect(container?.textContent).toContain('进度 2 / 2')
    expect(container?.textContent).toContain('暂无待处理项')
  })

  it('reports a partial-failure status when batch-admit-users commits some items but not all', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              name: '林岚',
              email: null,
              openId: null,
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
              email: null,
              openId: null,
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', openId: null }),
          createAccount({ id: 'account-2', externalUserId: '0447654442691175', name: '次页成员', openId: null }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'account-1',
              localUser: {
                id: 'user-1',
                username: 'dt_0447654442691174_account',
              },
            },
          ],
          onboardingPackets: [
            {
              userId: 'user-1',
              name: '林岚',
              email: null,
              username: 'dt_0447654442691174_account',
              mobile: '13900001234',
              temporaryPassword: 'Temp#123456',
              onboarding: {
                inviteMessage: '账号：dt_0447654442691174_account',
              },
            },
          ],
          updatedCount: 1,
          failedCount: 1,
          failed: [
            { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          ],
          enableDingTalkGrant: false,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 1,
              linkedCount: 91,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      // Realistic reload: the committed row left the queue; the failed row is unchanged.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
              email: null,
              openId: null,
            }),
            recommendations: [],
            recommendationStatus: {
              code: 'no_exact_match',
              message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
            },
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            openId: null,
            linkStatus: 'linked',
            matchStrategy: 'manual_admin',
            localUser: {
              id: 'user-1',
              username: 'dt_0447654442691174_account',
              email: null,
              name: '林岚',
            },
          }),
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            name: '次页成员',
            openId: null,
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const manualButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('人工处理'))
    expect(manualButton).toBeTruthy()
    manualButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)
    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchAdmitButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量创建并绑定'))
    expect(batchAdmitButton?.textContent).toContain('(2)')
    batchAdmitButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-admit-users',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          accountIds: ['account-1', 'account-2'],
          enableDingTalkGrant: false,
        }),
      }),
    )
    // Must NOT claim blanket success for a batch that only partially committed.
    expect(container?.textContent).not.toContain('已创建并绑定 2 个目录成员')
    expect(container?.textContent).toContain('已创建并绑定 1 个目录成员，另有 1 个失败')
    expect(container?.textContent).toContain('account-2')
    expect(container?.textContent).toContain('Directory account is already linked to a local user')

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl).toBeTruthy()
    expect(statusEl?.className).toContain('directory-admin__status--error')

    // The failed row is re-selected for retry; the user's 需人工处理 view already shows it.
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(1)
    expect(findReviewCheckbox(container!, '次页成员')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (1)')
  })

  it('tests a saved integration with diagnostics and reuses the saved secret on the backend', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createTestResultPayload(),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const includeTextarea = container!.querySelector('textarea[placeholder*="将覆盖所选部门及其子部门"]') as HTMLTextAreaElement | null
    const excludeTextarea = container!.querySelector('textarea[placeholder*="会覆盖白名单父部门"]') as HTMLTextAreaElement | null
    const roleTextarea = container!.querySelector('textarea[placeholder*="填写 role ID"]') as HTMLTextAreaElement | null
    const namespaceTextarea = container!.querySelector('textarea[placeholder*="填写命名空间"]') as HTMLTextAreaElement | null
    expect(includeTextarea).toBeTruthy()
    expect(excludeTextarea).toBeTruthy()
    expect(roleTextarea).toBeTruthy()
    expect(namespaceTextarea).toBeTruthy()
    includeTextarea!.value = 'dept-root\ndept-child'
    includeTextarea!.dispatchEvent(new Event('input', { bubbles: true }))
    excludeTextarea!.value = 'dept-private'
    excludeTextarea!.dispatchEvent(new Event('input', { bubbles: true }))
    roleTextarea!.value = 'crm_user\nsales_user'
    roleTextarea!.dispatchEvent(new Event('input', { bubbles: true }))
    namespaceTextarea!.value = 'crm\nsales'
    namespaceTextarea!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const testButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('测试连通性'))
    expect(testButton).toBeTruthy()
    testButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/integrations/test',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          integrationId: 'dir-1',
          name: 'DingTalk CN',
          corpId: 'dingcorp',
          appKey: 'ding-app-key',
          appSecret: '',
          rootDepartmentId: '1',
          baseUrl: '',
          pageSize: 50,
          admissionMode: 'manual_only',
          admissionDepartmentIds: ['dept-root', 'dept-child'],
          excludeDepartmentIds: ['dept-private'],
          memberGroupSyncMode: 'disabled',
          memberGroupDepartmentIds: [],
          memberGroupDefaultRoleIds: ['crm_user', 'sales_user'],
          memberGroupDefaultNamespaces: ['crm', 'sales'],
          status: 'active',
          scheduleCron: '',
          defaultDeprovisionPolicy: 'mark_inactive',
          syncEnabled: true,
        }),
      }),
    )
    expect(container?.textContent).toContain('根部门子部门 0')
    expect(container?.textContent).toContain('根部门直属成员 1')
    expect(container?.textContent).toContain('根部门 1 当前仅返回 1 个直属成员')
    expect(container?.querySelector('.directory-admin__diagnostic-summary')).toBeTruthy()
    expect(container?.textContent).toContain('通讯录范围或根部门疑似配置不当')
    expect(container?.textContent).toContain('请按预期的同步范围核对应用通讯录权限范围与根部门 ID；正常的叶子部门或小范围目录也可能出现此结果。本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。')
    // A non-healthy diagnosis is not reported as a pass.
    expect(container?.querySelector('.directory-admin__status')?.textContent?.trim()).toBe('目录连通性测试完成，请查看诊断结论')
    expect(container?.textContent).not.toContain('目录连通性测试通过')
  })

  it('reports only the sampled reads on a healthy test, and drops the earlier result when a later test fails', async () => {
    const healthy = createTestResultPayload({
      departmentSampleCount: 2,
      summary: {
        code: 'healthy',
        title: '部门、成员列表与一名成员详情抽样读取成功',
        nextAction: '本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。',
      },
      warnings: [],
    })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([createAccount()])))
      .mockResolvedValueOnce(createJsonResponse(healthy))
      .mockResolvedValueOnce(createJsonResponse({
        ok: false,
        error: { code: 'DIRECTORY_TEST_FAILED', message: 'Failed to test directory integration: DingTalk rejected the request (errcode 60011)' },
      }, 400))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', { props: ['to'], template: '<a><slot /></a>' })
    app.mount(container!)
    await flushUi()

    const testButton = () => Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('测试连通性'))
    testButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)
    expect(container?.querySelector('.directory-admin__status')?.textContent?.trim()).toBe('目录连通性测试：抽样接口读取成功（未验证全员范围与扫码登录）')
    expect(container?.textContent).toContain('部门、成员列表与一名成员详情抽样读取成功')
    expect(container?.querySelector('.directory-admin__diagnostic-summary')).toBeTruthy()
    expect(container?.textContent).not.toContain('目录连通性测试通过')

    testButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)
    const statusNode = container?.querySelector('.directory-admin__status')
    expect(statusNode?.textContent?.trim()).toBe('Failed to test directory integration: DingTalk rejected the request (errcode 60011)')
    expect(statusNode?.classList.contains('directory-admin__status--error')).toBe(true)
    expect(container?.querySelector('.directory-admin__diagnostic-summary')).toBeNull()
    expect(container?.textContent).not.toContain('部门、成员列表与一名成员详情抽样读取成功')
    expect(container?.textContent).not.toContain('根部门直属成员 1')
  })

  it('shows an unverified member-detail result as a diagnosis to read, not a pass', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [createIntegration()] } }))
      .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
      .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([createAccount()])))
      .mockResolvedValueOnce(createJsonResponse(createTestResultPayload({
        departmentSampleCount: 2,
        userSampleCount: 0,
        sampledUsers: [],
        summary: {
          code: 'member_detail_unverified',
          title: '成员详情权限未验证',
          nextAction: '部门与成员列表抽样读取成功，但没有普通可见成员样本可供读取详情，成员详情权限未验证；不能据此确认目录同步或扫码登录可用。本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。',
        },
        warnings: ['没有普通可见成员样本，成员详情权限未验证；不能据此确认目录同步或扫码登录可用。'],
      })))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', { props: ['to'], template: '<a><slot /></a>' })
    app.mount(container!)
    await flushUi()

    Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('测试连通性'))
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)
    expect(container?.querySelector('.directory-admin__status')?.textContent?.trim()).toBe('目录连通性测试完成，请查看诊断结论')
    expect(container?.textContent).toContain('成员详情权限未验证')
    expect(container?.textContent).toContain('没有普通可见成员样本，成员详情权限未验证；不能据此确认目录同步或扫码登录可用。')
  })

  it('renders connectivity diagnostics without a summary for legacy responses', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createTestResultPayload({ summary: undefined }),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const testButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('测试连通性'))
    expect(testButton).toBeTruthy()
    testButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)

    expect(container?.textContent).toContain('根部门子部门 0')
    expect(container?.textContent).toContain('根部门 1 当前仅返回 1 个直属成员')
    expect(container?.querySelector('.directory-admin__diagnostic-summary')).toBeNull()
    // Without a summary there is no diagnosis to vouch for a pass.
    expect(container?.querySelector('.directory-admin__status')?.textContent?.trim()).toBe('目录连通性测试完成，请查看诊断结论')
  })

  it('tests and saves DingTalk work notification Agent ID from the directory page', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          result: {
            integration: { id: 'dir-1', name: 'DingTalk CN', status: 'active' },
            agentId: { configured: true, length: 9, valuePrinted: false, persisted: false },
            accessTokenVerified: true,
            notificationSent: false,
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          result: {
            integration: { id: 'dir-1', name: 'DingTalk CN', status: 'active' },
            agentId: { configured: true, length: 9, valuePrinted: false, persisted: false },
            accessTokenVerified: true,
            notificationSent: false,
            saved: true,
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            config: {
              ...createIntegration().config,
              workNotificationAgentIdConfigured: true,
            },
          })],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([]),
      ))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    const agentInput = container!.querySelector('input[placeholder*="仅系统管理员填写"]') as HTMLInputElement | null
    expect(agentInput).toBeTruthy()
    agentInput!.value = '123456789'
    agentInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const testButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('测试工作通知'))
    expect(testButton).toBeTruthy()
    testButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/dingtalk/work-notification/test',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          integrationId: 'dir-1',
          agentId: '123456789',
          recipientUserId: '',
        }),
      }),
    )
    expect(container?.textContent).toContain('工作通知 Agent ID 基础测试通过')

    const saveButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('保存 Agent ID'))
    expect(saveButton).toBeTruthy()
    saveButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/dingtalk/work-notification',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          integrationId: 'dir-1',
          agentId: '123456789',
          recipientUserId: '',
        }),
      }),
    )
    expect(container?.textContent).toContain('Agent ID 已保存')
  })

  it('hides DingTalk work notification Agent ID inputs until an integration is selected', async () => {
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [],
      },
    }))

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(container?.textContent).toContain('请先创建并选中钉钉目录集成')
    expect(container!.querySelector('input[placeholder*="仅系统管理员填写"]')).toBeNull()
    expect(Array.from(container!.querySelectorAll('button')).some((button) => button.textContent?.includes('保存 Agent ID'))).toBe(false)
  })

  it('unbinds a linked directory account', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              linkStatus: 'linked',
              matchStrategy: 'manual_admin',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
              },
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          linkStatus: 'linked',
          matchStrategy: 'manual_admin',
          localUser: {
            id: 'user-1',
            email: 'alpha@example.com',
            name: 'Alpha',
          },
        })]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          account: createAccount({
            linkStatus: 'unmatched',
            matchStrategy: 'manual_unbound',
            localUser: null,
          }),
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              linkStatus: 'unmatched',
              matchStrategy: 'manual_unbound',
              localUser: null,
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount({
          linkStatus: 'unmatched',
          matchStrategy: 'manual_unbound',
          localUser: null,
        })]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const unbindButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('解除绑定'))
    expect(unbindButton).toBeTruthy()
    unbindButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-1/unbind',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(container?.textContent).toContain('已解除绑定')
  })

  it('batch unbinds inactive linked review items', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              id: 'account-1',
              isActive: false,
              linkStatus: 'linked',
              matchStrategy: 'external_identity',
              localUser: {
                id: 'user-1',
                email: 'alpha@example.com',
                name: 'Alpha',
              },
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
            },
          },
          {
            kind: 'inactive_linked',
            reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
              isActive: false,
              linkStatus: 'linked',
              matchStrategy: 'external_identity',
              localUser: {
                id: 'user-2',
                email: 'beta@example.com',
                name: 'Beta',
              },
            }),
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            isActive: false,
            linkStatus: 'linked',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
              name: 'Alpha',
            },
          }),
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            name: '次页成员',
            isActive: false,
            linkStatus: 'linked',
            localUser: {
              id: 'user-2',
              email: 'beta@example.com',
              name: 'Beta',
            },
          }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            { id: 'account-1' },
            { id: 'account-2' },
          ],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration({
            stats: {
              departmentCount: 12,
              accountCount: 98,
              pendingLinkCount: 6,
              linkedCount: 86,
              lastRunStatus: 'completed',
            },
          })],
        },
      }))
      // Realistic reload: committed rows keep their link row with the local user cleared, so they
      // come back as pending_binding, with the previous user recommended back.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              isActive: false,
              linkStatus: 'unmatched',
              matchStrategy: 'manual_unbound',
              localUser: null,
            }),
            recommendations: [{
              localUser: { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', isActive: true },
              reasons: ['email'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '次页成员',
              isActive: false,
              linkStatus: 'unmatched',
              matchStrategy: 'manual_unbound',
              localUser: null,
            }),
            recommendations: [{
              localUser: { id: 'user-2', email: 'beta@example.com', name: 'Beta', role: 'user', isActive: true },
              reasons: ['email'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({
            id: 'account-1',
            isActive: false,
            linkStatus: 'unmatched',
            matchStrategy: 'manual_unbound',
            localUser: null,
          }),
          createAccount({
            id: 'account-2',
            externalUserId: '0447654442691175',
            name: '次页成员',
            isActive: false,
            linkStatus: 'unmatched',
            matchStrategy: 'manual_unbound',
            localUser: null,
          }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const checkboxes = Array.from(container!.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[]
    const reviewCheckboxes = checkboxes.filter((input) => input.closest('.directory-admin__review-item'))
    expect(reviewCheckboxes).toHaveLength(2)
    reviewCheckboxes[0].checked = true
    reviewCheckboxes[0].dispatchEvent(new Event('change', { bubbles: true }))
    reviewCheckboxes[1].checked = true
    reviewCheckboxes[1].dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)

    const batchButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('批量停权处理'))
    expect(batchButton).toBeTruthy()
    batchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-unbind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          accountIds: ['account-1', 'account-2'],
          disableDingTalkGrant: true,
        }),
      }),
    )
    expect(container?.textContent).toContain('批量停权处理')
    expect(container?.textContent).toContain('处理进度')
    expect(container?.textContent).toContain('已完成')
    expect(container?.textContent).toContain('进度 2 / 2')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('已完成 2 个目录成员的批量停权处理')
    expect(statusEl?.className).not.toContain('directory-admin__status--error')

    // Full success keeps the selection state the reload produces: the recommended view is chosen,
    // but the reloaded rows are inactive directory accounts (the server rejects binding them), so
    // the default pre-selection leaves them unchecked; they stay checkable by hand.
    const findButton = (label: string) => Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim().startsWith(label))
    expect(findButton('全部待处理')?.className).toContain('directory-admin__button--active')
    expect(findButton('可推荐处理')?.className).toContain('directory-admin__button--active')
    const reloadedCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reloadedCheckboxes).toHaveLength(2)
    expect(reloadedCheckboxes.map((checkbox) => checkbox.checked)).toEqual([false, false])
    expect(findButton('选择可推荐')?.textContent).toContain('选择可推荐 (0)')
    expect(findButton('批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')
    expect(findButton('批量停权处理')?.textContent).toContain('批量停权处理 (0)')
  })

  it('reports a partial-failure status and re-selects the still-eligible failed rows when batch-unbind commits some items but not all', async () => {
    const inactiveLinkedReviewItem = (id: string, externalUserId: string, name: string, localUser: Record<string, unknown>) => ({
      kind: 'inactive_linked',
      reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
      account: createAccount({
        id,
        externalUserId,
        name,
        isActive: false,
        linkStatus: 'linked',
        matchStrategy: 'external_identity',
        localUser,
      }),
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: true,
      },
    })
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const gamma = { id: 'user-3', email: 'gamma@example.com', name: 'Gamma' }
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-1', '0447654442691174', '成员一', alpha),
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
          inactiveLinkedReviewItem('account-3', '0447654442691176', '成员三', gamma),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: alpha }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
          createAccount({ id: 'account-3', name: '成员三', isActive: false, linkStatus: 'linked', localUser: gamma }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            { id: 'account-1' },
          ],
          updatedCount: 1,
          failedCount: 2,
          failed: [
            { accountId: 'account-2', error: 'Failed to unbind directory account' },
            { accountId: 'account-3', error: 'Directory account not found' },
          ],
          disableDingTalkGrant: true,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      // Realistic reload: the committed row comes back as pending_binding (link kept, local user
      // cleared), with a recommendation; the failed row is unchanged; the missing row is gone.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-1',
              externalUserId: '0447654442691174',
              name: '成员一',
              isActive: false,
              linkStatus: 'unmatched',
              matchStrategy: 'manual_unbound',
              localUser: null,
            }),
            recommendations: [{
              localUser: { ...alpha, role: 'user', isActive: true },
              reasons: ['email'],
            }],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: true,
            },
          },
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const readReviewCheckboxes = () => Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    const findButton = (label: string) => Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim().startsWith(label))
    const reviewCheckboxes = readReviewCheckboxes()
    expect(reviewCheckboxes).toHaveLength(3)
    for (const checkbox of reviewCheckboxes) {
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flushUi(2)

    const batchButton = findButton('批量停权处理')
    expect(batchButton?.textContent).toContain('批量停权处理 (3)')
    batchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-unbind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          accountIds: ['account-1', 'account-2', 'account-3'],
          disableDingTalkGrant: true,
        }),
      }),
    )
    // Must NOT claim blanket success for a batch that only partially committed.
    expect(container?.textContent).not.toContain('已完成 3 个目录成员的批量停权处理')
    expect(container?.textContent).toContain('进度 1 / 3')

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已停权处理 1 个目录成员，另有 2 个失败：account-2: Failed to unbind directory account；account-3: Directory account not found',
    )

    // The still-eligible failed row is re-selected and shown under 停用待停权 (the reload would
    // otherwise switch to the pending-binding view and hide it).
    expect(findButton('停用待停权')?.className).toContain('directory-admin__button--active')
    const retryCheckboxes = readReviewCheckboxes()
    expect(retryCheckboxes).toHaveLength(1)
    expect(retryCheckboxes[0].closest('.directory-admin__review-item')?.textContent).toContain('成员二')
    expect(retryCheckboxes[0].checked).toBe(true)
    expect(findButton('批量停权处理')?.textContent).toContain('批量停权处理 (1)')

    // The committed row (now pending_binding with a recommendation) is not pre-selected.
    findButton('全部待处理')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)
    const pendingCheckboxes = readReviewCheckboxes()
    expect(pendingCheckboxes).toHaveLength(1)
    expect(pendingCheckboxes[0].closest('.directory-admin__review-item')?.textContent).toContain('成员一')
    expect(pendingCheckboxes[0].checked).toBe(false)
    expect(findButton('批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')

    // Nothing else is selected: neither the committed row nor the failed row missing from the queue.
    findButton('停用待停权')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)
    const retryCheckbox = readReviewCheckboxes()[0]
    retryCheckbox.checked = false
    retryCheckbox.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(2)
    expect((findButton('清空选择') as HTMLButtonElement | undefined)?.disabled).toBe(true)
  })

  it('does not re-select a committed row or a failed row that is no longer eligible after a partial batch-unbind', async () => {
    const inactiveLinkedReviewItem = (id: string, externalUserId: string, name: string, localUser: Record<string, unknown>) => ({
      kind: 'inactive_linked',
      reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
      account: createAccount({
        id,
        externalUserId,
        name,
        isActive: false,
        linkStatus: 'linked',
        matchStrategy: 'external_identity',
        localUser,
      }),
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: true,
      },
    })
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const gamma = { id: 'user-3', email: 'gamma@example.com', name: 'Gamma' }
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-1', '0447654442691174', '成员一', alpha),
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: alpha }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            { id: 'account-1' },
          ],
          updatedCount: 1,
          failedCount: 1,
          failed: [
            { accountId: 'account-2', error: 'Directory account binding changed' },
          ],
          disableDingTalkGrant: true,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      // Concurrent changes: the committed row was linked again and is still eligible; the failed
      // row was unlinked elsewhere and is now pending_binding without a recommendation.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-1', '0447654442691174', '成员一', gamma),
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount({
              id: 'account-2',
              externalUserId: '0447654442691175',
              name: '成员二',
              isActive: false,
              linkStatus: 'unmatched',
              matchStrategy: 'manual_unbound',
              localUser: null,
            }),
            recommendations: [],
            flags: {
              missingUnionId: false,
              missingOpenId: false,
            },
            actionable: {
              canBatchUnbind: false,
              canConfirmRecommendation: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: gamma }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const findButton = (label: string) => Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim().startsWith(label))
    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)
    for (const checkbox of reviewCheckboxes) {
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flushUi(2)
    findButton('批量停权处理')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已停权处理 1 个目录成员，另有 1 个失败：account-2: Directory account binding changed',
    )
    // No row is selected and the queue filter is left as the reload set it.
    expect(findButton('全部待处理')?.className).toContain('directory-admin__button--active')
    expect(findButton('停用待停权')?.className).not.toContain('directory-admin__button--active')
    expect((findButton('清空选择') as HTMLButtonElement | undefined)?.disabled).toBe(true)
    expect(findButton('批量创建并绑定')?.textContent).toContain('批量创建并绑定 (0)')
    expect(findButton('批量停权处理')?.textContent).toContain('批量停权处理 (0)')
  })

  it('keeps the queue view when the re-selected batch-unbind retry row is already visible', async () => {
    const inactiveLinkedReviewItem = (id: string, externalUserId: string, name: string, localUser: Record<string, unknown>) => ({
      kind: 'inactive_linked',
      reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
      account: createAccount({
        id,
        externalUserId,
        name,
        isActive: false,
        linkStatus: 'linked',
        matchStrategy: 'external_identity',
        localUser,
      }),
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: true,
      },
    })
    const recommendedPendingReviewItem = (id: string, externalUserId: string, name: string, localUser: Record<string, unknown>) => ({
      kind: 'pending_binding',
      reason: '目录成员尚未绑定本地用户。',
      account: createAccount({
        id,
        externalUserId,
        name,
        isActive: false,
        linkStatus: 'unmatched',
        matchStrategy: 'manual_unbound',
        localUser: null,
      }),
      recommendations: [{
        localUser: { ...localUser, role: 'user', isActive: true },
        reasons: ['email'],
      }],
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: false,
        canConfirmRecommendation: true,
      },
    })
    const zeta = { id: 'user-0', email: 'zeta@example.com', name: 'Zeta' }
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-1', '0447654442691174', '成员一', alpha),
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
          recommendedPendingReviewItem('account-0', '0447654442691173', '成员零', zeta),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-0', name: '成员零', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: alpha }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            { id: 'account-1' },
          ],
          updatedCount: 1,
          failedCount: 1,
          failed: [
            { accountId: 'account-2', error: 'Failed to unbind directory account' },
          ],
          disableDingTalkGrant: true,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      // Realistic reload: the committed row comes back as pending_binding with a recommendation; the
      // failed row is unchanged.
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
          recommendedPendingReviewItem('account-0', '0447654442691173', '成员零', zeta),
          recommendedPendingReviewItem('account-1', '0447654442691174', '成员一', alpha),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-0', name: '成员零', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const readReviewCheckboxes = () => Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    const findButton = (label: string) => Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim().startsWith(label))
    const findReviewCheckbox = (name: string) => readReviewCheckboxes().find((checkbox) => checkbox.closest('.directory-admin__review-item')?.textContent?.includes(name))

    // The user opens 全部待绑定, which shows every row, and selects the two inactive linked rows.
    findButton('全部待绑定')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)
    expect(readReviewCheckboxes()).toHaveLength(3)
    for (const name of ['成员一', '成员二']) {
      const checkbox = findReviewCheckbox(name)!
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flushUi(2)
    const batchButton = findButton('批量停权处理')
    expect(batchButton?.textContent).toContain('批量停权处理 (2)')
    batchButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已停权处理 1 个目录成员，另有 1 个失败：account-2: Failed to unbind directory account',
    )
    // The retry row is already visible in this view, so the view does not switch.
    expect(findButton('全部待处理')?.className).toContain('directory-admin__button--active')
    expect(findButton('停用待停权')?.className).not.toContain('directory-admin__button--active')
    expect(findButton('全部待绑定')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes()).toHaveLength(3)
    expect(findReviewCheckbox('成员二')?.checked).toBe(true)
    expect(findReviewCheckbox('成员一')?.checked).toBe(false)
    expect(findReviewCheckbox('成员零')?.checked).toBe(false)
    expect(findButton('批量停权处理')?.textContent).toContain('批量停权处理 (1)')
    expect(findButton('批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')
  })

  it('keeps the review reload error visible when it fails after a fully successful batch-unbind', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const inactiveLinkedReviewItem = (id: string, externalUserId: string, name: string, localUser: Record<string, unknown>) => ({
      kind: 'inactive_linked',
      reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
      account: createAccount({
        id,
        externalUserId,
        name,
        isActive: false,
        linkStatus: 'linked',
        matchStrategy: 'external_identity',
        localUser,
      }),
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: true,
      },
    })
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          inactiveLinkedReviewItem('account-1', '0447654442691174', '成员一', alpha),
          inactiveLinkedReviewItem('account-2', '0447654442691175', '成员二', beta),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: alpha }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [
            { id: 'account-1' },
            { id: 'account-2' },
          ],
          updatedCount: 2,
          failedCount: 0,
          failed: [],
          disableDingTalkGrant: true,
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to load directory review items' } },
        500,
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([
          createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
          createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'unmatched', matchStrategy: 'manual_unbound', localUser: null }),
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const reviewCheckboxes = Array.from(container!.querySelectorAll('.directory-admin__review-item .directory-admin__review-select input[type="checkbox"]')) as HTMLInputElement[]
    expect(reviewCheckboxes).toHaveLength(2)
    for (const checkbox of reviewCheckboxes) {
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flushUi(2)
    Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim().startsWith('批量停权处理'))
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-unbind',
      expect.objectContaining({ method: 'POST' }),
    )
    // The batch result is still on the progress card; the status line reports the failed reload.
    expect(container?.textContent).toContain('进度 2 / 2')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory review items')
    expect(statusEl?.className).toContain('directory-admin__status--error')
  })

  it('keeps the review reload error visible when it fails after a fully successful batch-bind', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad(
      [createManualPendingReviewItem('account-1', '成员一'), createManualPendingReviewItem('account-2', '成员二')],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }, { accountId: 'account-2' }],
        updatedCount: 2,
        failedCount: 0,
        failed: [],
      },
    }))
    mockBatchReload({
      reviewItems: 'Failed to load directory review items',
      accounts: [createLinkedAccount('account-1', '成员一', alpha), createLinkedAccount('account-2', '成员二', beta)],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    setBindingDraft(container!, '成员一', 'alpha@example.com')
    setBindingDraft(container!, '成员二', 'beta@example.com')
    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量绑定')?.textContent).toContain('批量绑定 (2)')
    clickButton(container!, '批量绑定')
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({ method: 'POST' }),
    )
    // The batch result is still on the progress card; the status line reports the failed reload.
    expect(container?.textContent).toContain('进度 2 / 2')
    expect(container?.textContent).toContain('已完成 2 个目录成员的批量绑定')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory review items')
    expect(statusEl?.className).toContain('directory-admin__status--error')
  })

  it('reports the review reload error after a partial batch-bind and selects nothing from the empty queue', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    mockInitialLoad(
      [createManualPendingReviewItem('account-1', '成员一'), createManualPendingReviewItem('account-2', '成员二')],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'account-2', error: 'Directory account is already linked to a local user' }],
      },
    }))
    mockBatchReload({
      reviewItems: 'Failed to load directory review items',
      accounts: [createLinkedAccount('account-1', '成员一', alpha), createAccount({ id: 'account-2', name: '成员二' })],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    setBindingDraft(container!, '成员一', 'alpha@example.com')
    setBindingDraft(container!, '成员二', 'beta@example.com')
    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    clickButton(container!, '批量绑定')
    await flushUi(8)

    // The partial result stays on the progress card; the status line reports the failed reload.
    expect(container?.textContent).toContain('进度 1 / 2')
    expect(container?.textContent).toContain('已绑定 1 个目录成员，另有 1 个失败：account-2: Directory account is already linked to a local user')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory review items')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    // The failed reload emptied the queue, so there is nothing to re-select.
    expect(readReviewCheckboxes(container!)).toHaveLength(0)
    expect(container?.textContent).toContain('暂无待处理项')
  })

  it('re-selects only the still-eligible failed batch-bind rows and shows them when the reload hides them', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const delta = { id: 'user-4', email: 'delta@example.com', name: 'Delta' }
    mockInitialLoad(
      [
        createManualPendingReviewItem('account-1', '成员一'),
        createManualPendingReviewItem('account-2', '成员二'),
        createManualPendingReviewItem('account-3', '成员三'),
      ],
      [
        createAccount({ id: 'account-1', name: '成员一' }),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
      ],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }],
        updatedCount: 1,
        failedCount: 2,
        failed: [
          { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          { accountId: 'account-3', error: 'Directory account is inactive and cannot be bound' },
        ],
      },
    }))
    // Realistic reload: the committed row left the queue; one failed row is unchanged, the other
    // was deactivated in the directory meanwhile; a new recommended row appeared.
    mockBatchReload({
      reviewItems: [
        createManualPendingReviewItem('account-2', '成员二'),
        createManualPendingReviewItem('account-3', '成员三', { isActive: false }),
        createRecommendedPendingReviewItem('account-4', '成员四', delta),
      ],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三', isActive: false }),
        createAccount({ id: 'account-4', name: '成员四' }),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    // Only manual rows exist, so the queue opens on 需人工处理.
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    setBindingDraft(container!, '成员一', 'alpha@example.com')
    setBindingDraft(container!, '成员二', 'beta@example.com')
    setBindingDraft(container!, '成员三', 'gamma@example.com')
    for (const name of ['成员一', '成员二', '成员三']) setReviewChecked(container!, name, true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量绑定')?.textContent).toContain('批量绑定 (3)')
    clickButton(container!, '批量绑定')
    await flushUi(8)

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已绑定 1 个目录成员，另有 2 个失败：account-2: Directory account is already linked to a local user；account-3: Directory account is inactive and cannot be bound',
    )
    // The reload would open 可推荐处理 (hiding the retry row) and pre-select the new recommended row;
    // instead the eligible failed row is re-selected and shown under 全部待绑定.
    expect(findButtonByLabel(container!, '全部待绑定')?.className).toContain('directory-admin__button--active')
    expect(findButtonByLabel(container!, '可推荐处理')?.className).not.toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(3)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '成员三')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '成员四')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量绑定')?.textContent).toContain('批量绑定 (1)')
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')
  })

  it('keeps the accounts reload error visible when it fails after a fully successful batch-confirm', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad(
      [createRecommendedPendingReviewItem('account-1', '成员一', alpha), createRecommendedPendingReviewItem('account-2', '成员二', beta)],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }, { accountId: 'account-2' }],
        updatedCount: 2,
        failedCount: 0,
        failed: [],
      },
    }))
    mockBatchReload({
      reviewItems: [],
      accounts: 'Failed to load directory accounts',
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    // Recommended rows are pre-selected on first load.
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (2)')
    clickButton(container!, '批量确认推荐')
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(container?.textContent).toContain('进度 2 / 2')
    expect(container?.textContent).toContain('已完成 2 个目录成员的推荐绑定确认')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory accounts')
    expect(statusEl?.className).toContain('directory-admin__status--error')
  })

  it('reports the review reload error after a partial batch-confirm and selects nothing from the empty queue', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad(
      [createRecommendedPendingReviewItem('account-1', '成员一', alpha), createRecommendedPendingReviewItem('account-2', '成员二', beta)],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'account-2', error: 'Directory account is already linked to a local user' }],
      },
    }))
    mockBatchReload({
      reviewItems: 'Failed to load directory review items',
      accounts: [createLinkedAccount('account-1', '成员一', alpha), createAccount({ id: 'account-2', name: '成员二' })],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    clickButton(container!, '批量确认推荐')
    await flushUi(8)

    expect(container?.textContent).toContain('进度 1 / 2')
    expect(container?.textContent).toContain('已绑定 1 个目录成员，另有 1 个失败：account-2: Directory account is already linked to a local user')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory review items')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(readReviewCheckboxes(container!)).toHaveLength(0)
    expect(container?.textContent).toContain('暂无待处理项')
  })

  it('re-selects only the still-eligible failed batch-confirm rows and drops what the reload pre-selected', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    const gamma = { id: 'user-3', email: 'gamma@example.com', name: 'Gamma' }
    const delta = { id: 'user-4', email: 'delta@example.com', name: 'Delta' }
    mockInitialLoad(
      [
        createRecommendedPendingReviewItem('account-1', '成员一', alpha),
        createRecommendedPendingReviewItem('account-2', '成员二', beta),
        createRecommendedPendingReviewItem('account-3', '成员三', gamma),
        createRecommendedPendingReviewItem('account-4', '成员四', delta),
      ],
      [
        createAccount({ id: 'account-1', name: '成员一' }),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
        createAccount({ id: 'account-4', name: '成员四' }),
      ],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ accountId: 'account-1' }],
        updatedCount: 1,
        failedCount: 2,
        failed: [
          { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          { accountId: 'account-4', error: 'Directory account is inactive and cannot be bound' },
        ],
      },
    }))
    // Realistic reload: the committed row left the queue; the row the user left out is still
    // recommended (the reload would pre-select it again); one failed row is unchanged, the other
    // was deactivated in the directory meanwhile.
    mockBatchReload({
      reviewItems: [
        createRecommendedPendingReviewItem('account-2', '成员二', beta),
        createRecommendedPendingReviewItem('account-3', '成员三', gamma),
        createRecommendedPendingReviewItem('account-4', '成员四', delta, { isActive: false }),
      ],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
        createAccount({ id: 'account-4', name: '成员四', isActive: false }),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    // All four are pre-selected on first load; the user deliberately leaves 成员三 out.
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (4)')
    setReviewChecked(container!, '成员三', false)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (3)')
    clickButton(container!, '批量确认推荐')
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/batch-bind',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          bindings: [
            { accountId: 'account-1', localUserRef: 'user-1', enableDingTalkGrant: true },
            { accountId: 'account-2', localUserRef: 'user-2', enableDingTalkGrant: true },
            { accountId: 'account-4', localUserRef: 'user-4', enableDingTalkGrant: true },
          ],
        }),
      }),
    )
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已绑定 1 个目录成员，另有 2 个失败：account-2: Directory account is already linked to a local user；account-4: Directory account is inactive and cannot be bound',
    )
    // Only the eligible failed row is selected: not the row the user left out (which the reload
    // pre-selected), not the failed row that is now inactive. The view stays on 可推荐处理.
    expect(findButtonByLabel(container!, '可推荐处理')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(3)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '成员三')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '成员四')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (1)')
  })

  it('keeps the integrations reload error visible after a successful batch-admit and restores the next outcome the stale flag would clear', async () => {
    const alpha = { id: 'user-1', username: 'dt_account-1', email: null, name: '成员一' }
    const beta = { id: 'user-2', username: 'dt_account-2', email: null, name: '成员二' }
    const gamma = { id: 'user-3', username: 'dt_account-3', email: null, name: '成员三' }
    const delta = { id: 'user-4', username: 'dt_account-4', email: null, name: '成员四' }
    const admitResponse = (entries: Array<{ id: string, localUser: Record<string, unknown> }>) => createJsonResponse({
      ok: true,
      data: {
        items: entries,
        onboardingPackets: [],
        updatedCount: entries.length,
        failedCount: 0,
        failed: [],
        enableDingTalkGrant: false,
      },
    })
    mockInitialLoad(
      [createManualPendingReviewItem('account-1', '成员一'), createManualPendingReviewItem('account-2', '成员二')],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(admitResponse([{ id: 'account-1', localUser: alpha }, { id: 'account-2', localUser: beta }]))
    mockBatchReload({
      integrations: 'Failed to load directory integrations',
      reviewItems: [createManualPendingReviewItem('account-3', '成员三'), createManualPendingReviewItem('account-4', '成员四')],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createLinkedAccount('account-2', '成员二', beta),
        createAccount({ id: 'account-3', name: '成员三' }),
        createAccount({ id: 'account-4', name: '成员四' }),
      ],
    })
    apiFetchMock.mockResolvedValueOnce(admitResponse([{ id: 'account-3', localUser: gamma }, { id: 'account-4', localUser: delta }]))
    mockBatchReload({
      reviewItems: [],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createLinkedAccount('account-2', '成员二', beta),
        createLinkedAccount('account-3', '成员三', gamma),
        createLinkedAccount('account-4', '成员四', delta),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    clickButton(container!, '批量创建并绑定')
    await flushUi(8)

    // First batch: the integrations reload failed; its error is not overwritten by the success line.
    expect(container?.textContent).toContain('进度 2 / 2')
    expect(container?.textContent).toContain('已创建并绑定 2 个目录成员')
    let statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory integrations')
    expect(statusEl?.className).toContain('directory-admin__status--error')

    // Second batch: the reload starts by clearing the status left by the failed integrations load;
    // every reload succeeds, so the outcome must be written back rather than left empty.
    setReviewChecked(container!, '成员三', true)
    setReviewChecked(container!, '成员四', true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (2)')
    clickButton(container!, '批量创建并绑定')
    await flushUi(8)

    statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('已创建并绑定 2 个目录成员')
    expect(statusEl?.className).not.toContain('directory-admin__status--error')
  })

  it('reports the accounts reload error after a partial batch-admit and still re-selects the failed row', async () => {
    const alpha = { id: 'user-1', username: 'dt_account-1', email: null, name: '成员一' }
    mockInitialLoad(
      [createManualPendingReviewItem('account-1', '成员一'), createManualPendingReviewItem('account-2', '成员二')],
      [createAccount({ id: 'account-1', name: '成员一' }), createAccount({ id: 'account-2', name: '成员二' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ id: 'account-1', localUser: alpha }],
        onboardingPackets: [],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'account-2', error: 'Directory account is already linked to a local user' }],
        enableDingTalkGrant: false,
      },
    }))
    mockBatchReload({
      reviewItems: [createManualPendingReviewItem('account-2', '成员二')],
      accounts: 'Failed to load directory accounts',
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    clickButton(container!, '批量创建并绑定')
    await flushUi(8)

    expect(container?.textContent).toContain('进度 1 / 2')
    expect(container?.textContent).toContain('已创建并绑定 1 个目录成员，另有 1 个失败：account-2: Directory account is already linked to a local user')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory accounts')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    // The queue reload succeeded, so the failed row is still re-selected.
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(1)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (1)')
  })

  it('re-selects only the still-eligible failed batch-admit rows and shows them when the reload hides them', async () => {
    const alpha = { id: 'user-1', username: 'dt_account-1', email: null, name: '成员一' }
    const delta = { id: 'user-4', email: 'delta@example.com', name: 'Delta' }
    mockInitialLoad(
      [
        createManualPendingReviewItem('account-1', '成员一'),
        createManualPendingReviewItem('account-2', '成员二'),
        createManualPendingReviewItem('account-3', '成员三'),
      ],
      [
        createAccount({ id: 'account-1', name: '成员一' }),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
      ],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ id: 'account-1', localUser: alpha }],
        onboardingPackets: [],
        updatedCount: 1,
        failedCount: 2,
        failed: [
          { accountId: 'account-2', error: 'Directory account is already linked to a local user' },
          { accountId: 'account-3', error: 'Directory account is inactive and cannot be bound' },
        ],
        enableDingTalkGrant: false,
      },
    }))
    // Realistic reload: the committed row left the queue; one failed row is unchanged, the other
    // was deactivated in the directory meanwhile; a new recommended row appeared.
    mockBatchReload({
      reviewItems: [
        createManualPendingReviewItem('account-2', '成员二'),
        createManualPendingReviewItem('account-3', '成员三', { isActive: false }),
        createRecommendedPendingReviewItem('account-4', '成员四', delta),
      ],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三', isActive: false }),
        createAccount({ id: 'account-4', name: '成员四' }),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    for (const name of ['成员一', '成员二', '成员三']) setReviewChecked(container!, name, true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (3)')
    clickButton(container!, '批量创建并绑定')
    await flushUi(8)

    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    expect(statusEl?.textContent?.trim()).toBe(
      '已创建并绑定 1 个目录成员，另有 2 个失败：account-2: Directory account is already linked to a local user；account-3: Directory account is inactive and cannot be bound',
    )
    // The reload would open 可推荐处理 (hiding the retry row) and pre-select the new recommended row;
    // instead the eligible failed row is re-selected and shown under 需人工处理.
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    expect(findButtonByLabel(container!, '可推荐处理')?.className).not.toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(2)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findReviewCheckbox(container!, '成员三')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (1)')

    // The recommended row the reload pre-selected is not kept.
    clickButton(container!, '全部待绑定')
    await flushUi(2)
    expect(findReviewCheckbox(container!, '成员四')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')
  })

  it('shows the re-selected failed batch-admit row when a manual-reason sub-filter would hide it', async () => {
    const alpha = { id: 'user-1', username: 'dt_account-1', email: null, name: '成员一' }
    const conflictStatus = { code: 'ambiguous_exact_match', message: '命中多个精确候选，请人工确认绑定目标。' }
    mockInitialLoad(
      [
        createManualPendingReviewItem('account-1', '成员一'),
        createManualPendingReviewItem('account-2', '成员二'),
        createManualPendingReviewItem('account-3', '成员三'),
        { ...createManualPendingReviewItem('account-5', '成员五'), recommendationStatus: conflictStatus },
      ],
      [
        createAccount({ id: 'account-1', name: '成员一' }),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
        createAccount({ id: 'account-5', name: '成员五' }),
      ],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ id: 'account-1', localUser: alpha }],
        onboardingPackets: [],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'account-2', error: 'Directory account binding changed' }],
        enableDingTalkGrant: false,
      },
    }))
    // Realistic reload: the committed row left the queue; the failed row now has a conflict reason,
    // so the 无精确匹配 sub-filter (still matching 成员三) would hide it.
    mockBatchReload({
      reviewItems: [
        { ...createManualPendingReviewItem('account-2', '成员二'), recommendationStatus: conflictStatus },
        createManualPendingReviewItem('account-3', '成员三'),
        { ...createManualPendingReviewItem('account-5', '成员五'), recommendationStatus: conflictStatus },
      ],
      accounts: [
        createLinkedAccount('account-1', '成员一', alpha),
        createAccount({ id: 'account-2', name: '成员二' }),
        createAccount({ id: 'account-3', name: '成员三' }),
        createAccount({ id: 'account-5', name: '成员五' }),
      ],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    clickButton(container!, '无精确匹配')
    await flushUi(2)
    expect(readReviewCheckboxes(container!)).toHaveLength(3)
    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (2)')
    clickButton(container!, '批量创建并绑定')
    await flushUi(8)

    // The failed row is re-selected and the sub-filter is cleared so it is shown under 全部人工.
    expect(readReviewCheckboxes(container!)).toHaveLength(3)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '需人工处理')?.className).toContain('directory-admin__button--active')
    expect(findButtonByLabel(container!, '全部人工')?.className).toContain('directory-admin__button--active')
    expect(findButtonByLabel(container!, '无精确匹配')?.className).not.toContain('directory-admin__button--active')
    expect(findReviewCheckbox(container!, '成员三')?.checked).toBe(false)
    expect(findReviewCheckbox(container!, '成员五')?.checked).toBe(false)
    expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent).toContain('批量创建并绑定 (1)')
  })

  it('keeps the review reload error visible after a successful single create-and-bind and still shows the created user', async () => {
    mockInitialLoad(
      [createManualPendingReviewItem('account-1', '成员一')],
      [createAccount({ id: 'account-1', name: '成员一' })],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        user: {
          id: 'user-created',
          email: null,
          name: '成员一',
          mobile: '13900001234',
          role: 'user',
          is_active: true,
        },
        temporaryPassword: 'Temp#123456',
      },
    }))
    mockBatchReload({
      reviewItems: 'Failed to load directory review items',
      accounts: [createLinkedAccount('account-1', '成员一', { id: 'user-created', email: null, name: '成员一' })],
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    // The draft is prefilled from the directory member (name and mobile), which is enough to submit.
    const reviewItem = Array.from(container!.querySelectorAll('.directory-admin__review-item')).find((row) => row.textContent?.includes('成员一'))
    const toggleButton = Array.from(reviewItem?.querySelectorAll('button') ?? []).find((button) => button.textContent?.includes('手动创建用户'))
    if (!toggleButton) throw new Error('Manual admission toggle not found')
    toggleButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(2)
    const createAndBindButton = Array.from(reviewItem?.querySelectorAll('button') ?? []).find((button) => button.textContent?.includes('创建用户并绑定'))
    if (!createAndBindButton) throw new Error('Create-and-bind button not found')
    createAndBindButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(12)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/accounts/account-1/admit-user',
      expect.objectContaining({ method: 'POST' }),
    )
    // The status line reports the failed reload instead of the success line.
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory review items')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    // The result panel still shows the created user.
    expect(container?.textContent).toContain('最近创建并绑定结果')
    expect(container?.textContent).toContain('已为目录成员 成员一 创建本地用户并完成绑定。')
    expect(container?.textContent).toContain('user-created')
    expect(container?.textContent).toContain('新用户临时密码：Temp#123456')
  })

  it('reports the accounts reload error after a partial batch-unbind and still re-selects the inactive linked failed row', async () => {
    const alpha = { id: 'user-1', email: 'alpha@example.com', name: 'Alpha' }
    const beta = { id: 'user-2', email: 'beta@example.com', name: 'Beta' }
    mockInitialLoad(
      [createInactiveLinkedReviewItem('account-1', '成员一', alpha), createInactiveLinkedReviewItem('account-2', '成员二', beta)],
      [
        createAccount({ id: 'account-1', name: '成员一', isActive: false, linkStatus: 'linked', localUser: alpha }),
        createAccount({ id: 'account-2', name: '成员二', isActive: false, linkStatus: 'linked', localUser: beta }),
      ],
    )
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({
      ok: true,
      data: {
        items: [{ id: 'account-1' }],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'account-2', error: 'Failed to unbind directory account' }],
        disableDingTalkGrant: true,
      },
    }))
    // Realistic reload: the committed row comes back as pending_binding with a recommendation (the
    // reload would open 可推荐处理 and pre-select it); the failed row is unchanged.
    mockBatchReload({
      reviewItems: [
        createRecommendedPendingReviewItem('account-1', '成员一', alpha, { isActive: false, matchStrategy: 'manual_unbound' }),
        createInactiveLinkedReviewItem('account-2', '成员二', beta),
      ],
      accounts: 'Failed to load directory accounts',
    })

    app = createApp(DirectoryManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi()

    setReviewChecked(container!, '成员一', true)
    setReviewChecked(container!, '成员二', true)
    await flushUi(2)
    expect(findButtonByLabel(container!, '批量停权处理')?.textContent).toContain('批量停权处理 (2)')
    clickButton(container!, '批量停权处理')
    await flushUi(12)

    expect(container?.textContent).toContain('进度 1 / 2')
    expect(container?.textContent).toContain('已停权处理 1 个目录成员，另有 1 个失败：account-2: Failed to unbind directory account')
    const statusEl = container!.querySelector('.directory-admin__status')
    expect(statusEl?.textContent?.trim()).toBe('Failed to load directory accounts')
    expect(statusEl?.className).toContain('directory-admin__status--error')
    // The queue reload succeeded: the inactive linked failed row is re-selected and shown.
    expect(findButtonByLabel(container!, '停用待停权')?.className).toContain('directory-admin__button--active')
    expect(readReviewCheckboxes(container!)).toHaveLength(1)
    expect(findReviewCheckbox(container!, '成员二')?.checked).toBe(true)
    expect(findButtonByLabel(container!, '批量停权处理')?.textContent).toContain('批量停权处理 (1)')
    expect(findButtonByLabel(container!, '批量确认推荐')?.textContent).toContain('批量确认推荐 (0)')
  })

  it('acknowledges a pending directory alert and refreshes the alert list', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([
          {
            id: 'alert-1',
            integrationId: 'dir-1',
            runId: 'run-1',
            level: 'warning',
            code: 'root_department_sparse',
            message: '根部门直属成员过少',
            details: {},
            createdAt: '2026-04-08T01:06:00.000Z',
            acknowledgedAt: null,
            acknowledgedBy: null,
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([
          {
            kind: 'pending_binding',
            reason: '目录成员尚未绑定本地用户。',
            account: createAccount(),
            flags: {
              missingUnionId: false,
              missingOpenId: true,
            },
            actionable: {
              canBatchUnbind: false,
            },
          },
        ]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          alert: {
            id: 'alert-1',
            acknowledgedAt: '2026-04-08T01:10:00.000Z',
            acknowledgedBy: 'admin-1',
          },
        },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([
          {
            id: 'alert-1',
            integrationId: 'dir-1',
            runId: 'run-1',
            level: 'warning',
            code: 'root_department_sparse',
            message: '根部门直属成员过少',
            details: {},
            createdAt: '2026-04-08T01:06:00.000Z',
            acknowledgedAt: '2026-04-08T01:10:00.000Z',
            acknowledgedBy: 'admin-1',
          },
        ]),
      ))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const ackButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('确认告警'))
    expect(ackButton).toBeTruthy()
    ackButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(6)

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/admin/directory/alerts/alert-1/ack',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(apiFetchMock).toHaveBeenCalledWith('/api/admin/directory/integrations/dir-1/alerts?page=1&pageSize=20&filter=all')
    expect(container?.textContent).toContain('目录告警已确认')
    expect(container?.textContent).toContain('已确认')
  })

  it('does not show the sparse root-member warning when child departments are present', async () => {
    apiFetchMock
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: {
          items: [createIntegration()],
        },
      }))
      .mockResolvedValueOnce(createJsonResponse({
        ok: true,
        data: { items: [] },
      }))
      .mockResolvedValueOnce(createJsonResponse(
        createScheduleSnapshotPayload(),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAlertListPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createReviewItemsPayload([]),
      ))
      .mockResolvedValueOnce(createJsonResponse(
        createAccountListPayload([createAccount()]),
      ))
      .mockResolvedValueOnce(createJsonResponse(createTestResultPayload({
        departmentSampleCount: 4,
        sampledDepartments: [
          { id: '1068569133', name: '产品部' },
          { id: '1068569134', name: '技术部' },
        ],
        diagnostics: {
          rootDepartmentChildCount: 4,
          rootDepartmentDirectUserCount: 1,
          rootDepartmentDirectUserHasMore: false,
          rootDepartmentDirectUserCountWithAccessLimit: 1,
          rootDepartmentDirectUserHasMoreWithAccessLimit: false,
          sampledRootDepartmentUsers: [
            { userId: '0447654442691174', name: '林岚' },
          ],
          sampledRootDepartmentUsersWithAccessLimit: [
            { userId: '0447654442691174', name: '林岚' },
          ],
        },
        warnings: [],
      })))

    app = createApp(DirectoryManagementView)
    app.component('RouterLink', {
      props: ['to'],
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi()

    const testButton = Array.from(container?.querySelectorAll('button') ?? []).find((button) => button.textContent?.includes('测试连通性'))
    expect(testButton).toBeTruthy()
    testButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    await flushUi(6)

    expect(container?.textContent).toContain('根部门子部门 4')
    expect(container?.textContent).toContain('根部门直属成员 1')
    expect(container?.textContent).not.toContain('根部门 1 当前仅返回 1 个直属成员')
  })

  describe('CFG-3 approval card config', () => {
    function mockInitialLoad(integration: Record<string, unknown>): void {
      apiFetchMock
        .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [integration] } }))
        .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
        .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
        .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
    }

    function mockSelectIntegrationRefresh(integration: Record<string, unknown>): void {
      apiFetchMock
        .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [integration] } }))
        .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
        .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
        .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
    }

    function createApprovalCardStatusPayload(overrides: Record<string, unknown> = {}) {
      return {
        ok: true,
        data: {
          status: {
            integration: { id: 'dir-1', name: 'DingTalk CN', status: 'active' },
            linkSecret: { configured: true, source: 'stored', envOverrideActive: false, valuePrinted: false },
            publicAppUrl: { storedValue: null, source: 'missing', envOverrideActive: false },
            ...overrides,
          },
        },
      }
    }

    it('renders the "未生成" chip and 生成随机密钥 label when approvalCardLinkSecretConfigured is false', async () => {
      mockInitialLoad(createIntegration())

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      expect(container?.textContent).toContain('未生成')
      expect(container?.textContent).not.toContain('密钥已生成')
      const generateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '生成随机密钥')
      expect(generateButton).toBeTruthy()
      const regenerateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '重新生成密钥')
      expect(regenerateButton).toBeFalsy()
    })

    it('renders the "密钥已生成" chip and 重新生成密钥 label, plus the saved public URL, when configured', async () => {
      mockInitialLoad(createIntegration({
        config: {
          ...createIntegration().config,
          approvalCardLinkSecretConfigured: true,
          approvalCardPublicAppUrl: 'https://cards.example.com/',
        },
      }))

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      expect(container?.textContent).toContain('密钥已生成')
      const regenerateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '重新生成密钥')
      expect(regenerateButton).toBeTruthy()
      const urlInput = Array.from(container!.querySelectorAll('input'))
        .find((input) => input.getAttribute('placeholder')?.includes('一键卡片深链的对外可达地址')) as HTMLInputElement | undefined
      expect(urlInput?.value).toBe('https://cards.example.com/')
    })

    it('requires confirmation before regenerating an already-configured secret; declining sends no request', async () => {
      mockInitialLoad(createIntegration({
        config: { ...createIntegration().config, approvalCardLinkSecretConfigured: true },
      }))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const regenerateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '重新生成密钥')
      expect(regenerateButton).toBeTruthy()
      regenerateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()

      expect(confirmSpy).toHaveBeenCalledWith(
        '重新生成将使已发出但未处理的审批卡片链接失效，确定吗？',
        '重新生成密钥',
        expect.objectContaining({ type: 'warning' }),
      )
      expect(apiFetchMock).not.toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/approval-card-config/secret/generate',
        expect.anything(),
      )

      confirmSpy.mockRestore()
    })

    it('regenerates after confirmation, calling the generate endpoint and flipping the chip after refresh', async () => {
      mockInitialLoad(createIntegration({
        config: { ...createIntegration().config, approvalCardLinkSecretConfigured: true },
      }))
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createApprovalCardStatusPayload()))
      mockSelectIntegrationRefresh(createIntegration({
        config: { ...createIntegration().config, approvalCardLinkSecretConfigured: true },
      }))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const regenerateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '重新生成密钥')
      regenerateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(10)

      expect(confirmSpy).toHaveBeenCalledWith(
        '重新生成将使已发出但未处理的审批卡片链接失效，确定吗？',
        '重新生成密钥',
        expect.objectContaining({ type: 'warning' }),
      )
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/approval-card-config/secret/generate',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(container?.textContent).toContain('已生成新的一键卡片密钥')
      expect(container?.textContent).toContain('密钥已生成')

      confirmSpy.mockRestore()
    })

    it('generates a secret with no confirmation when not yet configured, and never echoes the secret value (no-echo tripwire)', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createApprovalCardStatusPayload()))
      mockSelectIntegrationRefresh(createIntegration({
        config: { ...createIntegration().config, approvalCardLinkSecretConfigured: true },
      }))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const generateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '生成随机密钥')
      expect(generateButton).toBeTruthy()
      generateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(10)

      expect(confirmSpy).not.toHaveBeenCalled()
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/approval-card-config/secret/generate',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(container?.textContent).toContain('密钥已生成')

      // NO-ECHO TRIPWIRE: the mocked backend response and all fixtures carry only booleans/enums —
      // no secret value ever exists to bind. Assert the rendered DOM never contains anything
      // shaped like a 64-char hex secret or an encrypted-blob marker.
      expect(container?.innerHTML).not.toMatch(/[0-9a-f]{64}/)
      expect(container?.innerHTML).not.toContain('enc:')

      confirmSpy.mockRestore()
    })

    it('shows an env-override hint when the generate response reports envOverrideActive', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createApprovalCardStatusPayload({
        linkSecret: { configured: true, source: 'env', envOverrideActive: true, valuePrinted: false },
      })))
      mockSelectIntegrationRefresh(createIntegration({
        config: { ...createIntegration().config, approvalCardLinkSecretConfigured: true },
      }))

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const generateButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '生成随机密钥')
      generateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(10)

      expect(container?.textContent).toContain('部署环境变量已设置，页面生成的密钥暂不生效（环境变量优先）。')
    })

    it('saves the approval card public app URL via PUT with the entered value', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createApprovalCardStatusPayload({
        publicAppUrl: { storedValue: 'https://newcard.example.com/', source: 'stored', envOverrideActive: false },
      })))
      mockSelectIntegrationRefresh(createIntegration({
        config: { ...createIntegration().config, approvalCardPublicAppUrl: 'https://newcard.example.com/' },
      }))

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const urlInput = Array.from(container!.querySelectorAll('input'))
        .find((input) => input.getAttribute('placeholder')?.includes('一键卡片深链的对外可达地址')) as HTMLInputElement | undefined
      expect(urlInput).toBeTruthy()
      urlInput!.value = 'https://newcard.example.com/'
      urlInput!.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi(2)

      const saveButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '保存对外访问地址')
      expect(saveButton).toBeTruthy()
      saveButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(10)

      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/approval-card-config',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ publicAppUrl: 'https://newcard.example.com/' }),
        }),
      )
      expect(container?.textContent).toContain('一键卡片对外访问地址已保存')
    })

    it('surfaces the backend 400 validation message when the public app URL is rejected', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({
        ok: false,
        error: { code: 'APPROVAL_CARD_CONFIG_SAVE_FAILED', message: 'publicAppUrl must be an absolute http(s) URL' },
      }, 400))

      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi()

      const urlInput = Array.from(container!.querySelectorAll('input'))
        .find((input) => input.getAttribute('placeholder')?.includes('一键卡片深链的对外可达地址')) as HTMLInputElement | undefined
      urlInput!.value = 'not-a-url'
      urlInput!.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi(2)

      const saveButton = Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === '保存对外访问地址')
      saveButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(6)

      expect(container?.textContent).toContain('publicAppUrl must be an absolute http(s) URL')
    })
  })

  describe('cross-integration operation results', () => {
    function secondIntegration() {
      return createIntegration({
        id: 'dir-2',
        name: 'DingTalk US',
        corpId: 'dingcorp-us',
        stats: {
          departmentCount: 2,
          accountCount: 3,
          pendingLinkCount: 0,
          linkedCount: 1,
          lastRunStatus: 'completed',
        },
      })
    }

    function detailResponse(path: string, accounts: Record<string, unknown>[] = []) {
      if (path === '/api/admin/directory/integrations') {
        return createJsonResponse({ ok: true, data: { items: [createIntegration(), secondIntegration()] } })
      }
      if (path.includes('/runs')) {
        return createJsonResponse({ ok: true, data: { items: [] } })
      }
      if (path.includes('/schedule')) {
        return createJsonResponse(createScheduleSnapshotPayload({
          integrationId: path.includes('/dir-2/') ? 'dir-2' : 'dir-1',
        }))
      }
      if (path.includes('/alerts')) return createJsonResponse(createAlertListPayload([]))
      if (path.includes('/review-items')) return createJsonResponse(createReviewItemsPayload([]))
      if (path.includes('/accounts')) {
        return createJsonResponse(createAccountListPayload(path.includes('/dir-2/') ? [] : accounts))
      }
      if (path.includes('/departments')) return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: true, data: {} })
    }

    function mountDirectory() {
      app = createApp(DirectoryManagementView)
      registerRouterLink(app!)
      app!.mount(container!)
    }

    function clickIntegration(name: string) {
      const button = Array.from(container!.querySelectorAll('.directory-admin__item'))
        .find((item) => item.textContent?.includes(`用途：${name}`))
      if (!(button instanceof HTMLButtonElement)) throw new Error(`Integration button not found: ${name}`)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }

    function runRecord(id: string, accountsSynced: number) {
      return {
        id,
        status: 'completed',
        startedAt: '2026-04-08T02:00:00.000Z',
        finishedAt: '2026-04-08T02:05:00.000Z',
        stats: {
          accountsSynced,
          departmentsSynced: 1,
          pendingCount: 0,
          linkedCount: 1,
        },
        errorMessage: null,
      }
    }

    function batchAdmitMember() {
      return createManualPendingReviewItem('admit-1', 'BatchAdmitMember')
    }

    function admitPayload(userId: string, name: string, temporaryPassword: string) {
      return createJsonResponse({
        ok: true,
        data: {
          user: {
            id: userId,
            email: null,
            username: null,
            name,
            mobile: '13900001234',
            role: 'user',
            is_active: true,
          },
          temporaryPassword,
          onboarding: null,
        },
      })
    }

    function batchAdmitPayload(userId: string, name: string, temporaryPassword: string, username: string) {
      return createJsonResponse({
        ok: true,
        data: {
          updatedCount: 1,
          failedCount: 0,
          items: [],
          onboardingPackets: [{
            userId,
            name,
            username,
            temporaryPassword,
            onboarding: null,
          }],
        },
      })
    }

    it('discards a connectivity result that arrives after another integration is selected', async () => {
      let finishTest: ((value: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/test') {
          return new Promise((resolve) => { finishTest = resolve })
        }
        return detailResponse(path, [createAccount()])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '测试连通性')
      await flushUi()
      expect(typeof finishTest).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      finishTest!(createJsonResponse(createTestResultPayload({
        sampledUsers: [{ userId: 'stale-user', name: 'StaleConnectivityUser' }],
      })))
      await flushUi()
      expect(container!.textContent).not.toContain('StaleConnectivityUser')
    })

    it('discards automatic admission credentials that arrive after another integration is selected', async () => {
      let finishSync: ((value: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return new Promise((resolve) => { finishSync = resolve })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof finishSync).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      finishSync!(createJsonResponse({
        ok: true,
        data: {
          integration: { id: 'dir-1' },
          run: {
            id: 'run-stale-auto',
            status: 'completed',
            stats: { autoAdmittedCount: 1, autoAdmittedNoEmailCount: 1 },
          },
          autoAdmissionOnboardingPackets: [{
            userId: 'user-stale-auto',
            name: 'StaleAutoMember',
            email: null,
            username: 'stale_auto',
            mobile: null,
            temporaryPassword: 'Stale-Auto-Password-91',
            onboarding: null,
          }],
        },
      }))
      await flushUi(8)
      expect(container!.textContent).not.toContain('Stale-Auto-Password-91')
      expect(container!.textContent).not.toContain('StaleAutoMember')
      expect(container!.textContent).not.toContain('本次自动准入临时凭据')
      expect(container!.textContent).not.toContain('目录同步已完成，自动准入')
    })

    it('labels automatic admission credentials with the integration that produced them', async () => {
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: {
              run: {
                id: 'run-named-auto',
                status: 'completed',
                stats: { autoAdmittedNoEmailCount: 1 },
              },
              autoAdmissionOnboardingPackets: [{
                userId: 'user-named-auto',
                name: 'NamedAutoMember',
                email: null,
                username: 'named_auto',
                mobile: null,
                temporaryPassword: 'Named-Auto-Password-11',
                onboarding: null,
              }],
            },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi(8)
      expect(container!.textContent).toContain('所属集成：DingTalk CN')
      expect(container!.textContent).toContain('Named-Auto-Password-11')
    })

    it('does not attach a background sync that is accepted after another integration is selected', async () => {
      let finishSync: ((value: unknown) => void) | undefined
      let acceptStaleRuns = false
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST') {
          return new Promise((resolve) => { finishSync = resolve })
        }
        if (path.includes('/dir-1/runs') && acceptStaleRuns) {
          return createJsonResponse({ ok: true, data: { items: [runRecord('stale-bg-run', 515151)] } })
        }
        if (path.includes('/dir-2/runs')) {
          return createJsonResponse({ ok: true, data: { items: [runRecord('run-us', 7)] } })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '后台同步')
      await flushUi()
      expect(typeof finishSync).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      acceptStaleRuns = true
      finishSync!(createJsonResponse({
        ok: true,
        data: { accepted: true, runId: 'stale-bg-run', integrationId: 'dir-1' },
      }, 202))
      await flushUi(8)
      expect(container!.textContent).not.toContain('stale-bg-run')
      expect(container!.textContent).not.toContain('515151')
      expect(container!.textContent).not.toContain('后台同步已启动')
    })

    it('labels a created-user result with its integration and clears it when another integration is selected', async () => {
      const account = createAccount({ id: 'account-named-manual', name: 'NamedManualMember' })
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path.endsWith('/admit-user') && options?.method === 'POST') return admitPayload('user-named-manual', 'NamedManualMember', 'Temp-Keep-Name-42')
        return detailResponse(path, [account])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动创建用户')
      await flushUi()
      clickButton(container!, '创建用户并绑定')
      await flushUi(12)
      expect(container!.textContent).toContain('所属集成：DingTalk CN')
      expect(container!.textContent).toContain('Temp-Keep-Name-42')
      expect(container!.textContent).toContain('最近创建并绑定结果')
      clickIntegration('DingTalk US')
      await flushUi()
      expect(container!.textContent).not.toContain('最近创建并绑定结果')
      expect(container!.textContent).not.toContain('Temp-Keep-Name-42')
    })

    it('discards a created-user result that arrives after another integration is selected', async () => {
      let finishAdmit: ((value: unknown) => void) | undefined
      const account = createAccount({ id: 'account-stale-manual', name: 'StaleManualMember' })
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path.endsWith('/admit-user') && options?.method === 'POST') {
          return new Promise((resolve) => { finishAdmit = resolve })
        }
        return detailResponse(path, [account])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动创建用户')
      await flushUi()
      clickButton(container!, '创建用户并绑定')
      await flushUi()
      expect(typeof finishAdmit).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      finishAdmit!(admitPayload('user-stale-manual', 'StaleManualMember', 'Stale-Manual-Password-77'))
      await flushUi(12)
      expect(container!.textContent).not.toContain('Stale-Manual-Password-77')
      expect(container!.textContent).not.toContain('最近创建并绑定结果')
      expect(container!.textContent).not.toContain('已创建本地用户并完成绑定')
    })

    it('discards a created-user result when the integration changes before that result is shown', async () => {
      let finishAccounts: ((value: unknown) => void) | undefined
      let accountReads = 0
      const account = createAccount({ id: 'account-refresh-manual', name: 'RefreshManualMember' })
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path.endsWith('/admit-user') && options?.method === 'POST') {
          return admitPayload('user-refresh-manual', 'RefreshManualMember', 'Refresh-Manual-Password-55')
        }
        if (path.includes('/dir-1/accounts')) {
          accountReads += 1
          if (accountReads > 1) {
            return new Promise((resolve) => { finishAccounts = resolve })
          }
        }
        return detailResponse(path, [account])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动创建用户')
      await flushUi()
      clickButton(container!, '创建用户并绑定')
      await flushUi()
      expect(typeof finishAccounts).toBe('function')
      expect(container!.textContent).not.toContain('Refresh-Manual-Password-55')
      expect(container!.textContent).toContain('已创建本地用户并完成绑定')
      clickIntegration('DingTalk US')
      await flushUi()
      expect(container!.textContent).not.toContain('已创建本地用户并完成绑定')
      finishAccounts!(createJsonResponse(createAccountListPayload([account])))
      await flushUi(12)
      expect(container!.textContent).not.toContain('Refresh-Manual-Password-55')
      expect(container!.textContent).not.toContain('最近创建并绑定结果')
      expect(container!.textContent).not.toContain('已创建本地用户并完成绑定')
    })

    async function openRunsSection(): Promise<HTMLElement> {
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi()
      const heading = Array.from(container!.querySelectorAll('#directory-panel-sync h3'))
        .find((item) => item.textContent === '运行记录')
      const section = heading?.closest('section')
      if (!(section instanceof HTMLElement)) throw new Error('Run history section not found')
      return section
    }

    it('shows pending run history until the active request confirms an empty list', async () => {
      let finish!: (value: ReturnType<typeof createJsonResponse>) => void
      const response = new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { finish = resolve })
      apiFetchMock.mockImplementation((url: string) => url.includes('/dir-1/runs?') ? response : detailResponse(url))
      mountDirectory()
      await flushUi()

      const section = await openRunsSection()
      expect(section.textContent).toContain('加载')
      expect(section.textContent).not.toContain('暂无运行记录')
      expect(section.querySelector('button')?.disabled).toBe(true)

      finish(createJsonResponse({ ok: true, data: { items: [] } }))
      await flushUi()
      expect(section.textContent).toContain('暂无运行记录')
      expect(section.textContent).not.toContain('加载')
      expect(section.querySelector('button')?.disabled).toBe(false)
    })

    it.each(['runs', 'schedule'])('retries a run history failure with the last page message from %s', async (statusOwner) => {
      let finishRetry!: (value: ReturnType<typeof createJsonResponse>) => void
      const retry = new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { finishRetry = resolve })
      let reads = 0
      let failSchedule = false
      apiFetchMock.mockImplementation((url: string) => {
        if (failSchedule && url.endsWith('/schedule')) return createJsonResponse({ ok: false }, 503)
        if (!url.includes('/dir-1/runs?')) return detailResponse(url)
        reads += 1
        return reads === 1 ? createJsonResponse({ ok: false }, 503) : retry
      })
      mountDirectory()
      await flushUi()
      const section = await openRunsSection()
      expect(section.textContent).toContain('失败')
      expect(section.textContent).not.toContain('暂无运行记录')

      const pageStatus = () => container!.querySelector('.directory-admin > .directory-admin__status')?.textContent?.trim() ?? ''
      expect(pageStatus()).toBe('加载同步记录失败')
      if (statusOwner === 'schedule') {
        failSchedule = true
        clickButton(container!, '刷新观测')
        await flushUi()
        expect(pageStatus()).toBe('加载自动同步观测失败')
      }

      const refresh = section.querySelector('button')!
      expect(refresh.disabled).toBe(false)
      refresh.click()
      await flushUi()
      expect(reads).toBe(2)
      expect(section.textContent).toContain('加载')
      expect(section.textContent).not.toContain('失败')
      expect(section.textContent).not.toContain('暂无运行记录')

      finishRetry(createJsonResponse({ ok: true, data: { items: [runRecord('run-retried', 17)] } }))
      await flushUi()
      expect(pageStatus()).toBe(statusOwner === 'schedule' ? '加载自动同步观测失败' : '')
      expect(section.textContent).toContain('账号 17 /')
      expect(section.textContent).not.toContain('失败')
      expect(section.textContent).not.toContain('暂无运行记录')
    })

    it('ignores a stale run history failure after switching to an integration with no runs', async () => {
      let failOld!: (reason: Error) => void
      const oldRead = new Promise<never>((_, reject) => { failOld = reject })
      apiFetchMock.mockImplementation((url: string) => url.includes('/dir-1/runs?') ? oldRead : detailResponse(url))
      mountDirectory()
      await flushUi()
      await openRunsSection()
      clickIntegration('DingTalk US')
      await flushUi()

      const section = await openRunsSection()
      expect(section.textContent).toContain('暂无运行记录')
      failOld(new Error('obsolete run history request'))
      await flushUi()
      expect(section.textContent).toContain('暂无运行记录')
      expect(section.textContent).not.toContain('失败')
    })

    it('keeps an older integration run list from replacing the selected integration', async () => {
      let finishRuns: ((value: unknown) => void) | undefined
      let heldFirstDir1Runs = false
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/dir-1/runs?page=1&pageSize=10' && !heldFirstDir1Runs) {
          heldFirstDir1Runs = true
          return new Promise((resolve) => { finishRuns = resolve })
        }
        if (path.includes('/dir-2/runs')) {
          return createJsonResponse({ ok: true, data: { items: [runRecord('run-us', 7)] } })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(container!.textContent).toContain('用途：DingTalk US')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).toContain('账号 7 /')
      finishRuns!(createJsonResponse({ ok: true, data: { items: [runRecord('run-stale', 424242)] } }))
      await flushUi(8)
      expect(container!.textContent).not.toContain('424242')
      expect(container!.textContent).toContain('账号 7 /')
    })

    it('keeps a newer integration review queue when an older refresh arrives later', async () => {
      let finishReview: ((value: unknown) => void) | undefined
      let dir1ReviewReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-review-refresh', status: 'completed', stats: {} } },
          })
        }
        if (path.includes('/dir-1/review-items')) {
          dir1ReviewReads += 1
          if (dir1ReviewReads > 1) {
            return new Promise((resolve) => { finishReview = resolve })
          }
        }
        if (path.includes('/dir-2/review-items')) {
          return createJsonResponse(createReviewItemsPayload([
            createManualPendingReviewItem('kept-review', 'KeptReviewMember'),
          ]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof finishReview).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).toContain('KeptReviewMember')
      finishReview!(createJsonResponse(createReviewItemsPayload([
        createManualPendingReviewItem('stale-review', 'StaleReviewMember'),
      ])))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleReviewMember')
      expect(container!.textContent).toContain('KeptReviewMember')
    })

    it('does not clear the selected review queue when an older refresh fails', async () => {
      let rejectReview: ((reason: unknown) => void) | undefined
      let dir1ReviewReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-review-fail', status: 'completed', stats: {} } },
          })
        }
        if (path.includes('/dir-1/review-items')) {
          dir1ReviewReads += 1
          if (dir1ReviewReads > 1) {
            return new Promise((_resolve, reject) => { rejectReview = reject })
          }
        }
        if (path.includes('/dir-2/review-items')) {
          return createJsonResponse(createReviewItemsPayload([
            createManualPendingReviewItem('kept-review-fail', 'KeptReviewAfterFailure'),
          ]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof rejectReview).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).toContain('KeptReviewAfterFailure')
      rejectReview!(new Error('StaleReviewLoadFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleReviewLoadFailed')
      expect(container!.textContent).toContain('KeptReviewAfterFailure')
    })

    it('discards a batch admission result that arrives after another integration is selected', async () => {
      let finishBatch: ((value: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return new Promise((resolve) => { finishBatch = resolve })
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi()
      expect(typeof finishBatch).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      finishBatch!(createJsonResponse({
        ok: true,
        data: {
          updatedCount: 1,
          failedCount: 0,
          items: [],
          onboardingPackets: [{
            userId: 'user-batch-stale',
            name: 'BatchStaleMember',
            username: 'batch_stale',
            temporaryPassword: 'Batch-Stale-Password-81',
            onboarding: null,
          }],
        },
      }))
      await flushUi(12)
      expect(container!.textContent).not.toContain('Batch-Stale-Password-81')
      expect(container!.textContent).not.toContain('已创建并绑定 1 个目录成员')
    })

    it('does not show a batch admission failure after the integration changes', async () => {
      let rejectBatch: ((reason: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return new Promise((_resolve, reject) => { rejectBatch = reject })
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        if (path.includes('/dir-2/review-items')) {
          return createJsonResponse(createReviewItemsPayload([
            createManualPendingReviewItem('admit-us', 'UsBatchMember'),
          ]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi()
      expect(typeof rejectBatch).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      rejectBatch!(new Error('StaleBatchAdmitFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleBatchAdmitFailed')
      expect(findButtonByLabel(container!, '批量创建并绑定')?.textContent?.trim()).toBe('批量创建并绑定 (0)')
    })

    it('does not show completed batch admission progress when the integration changes during refresh', async () => {
      let finishAccounts: ((value: unknown) => void) | undefined
      let accountReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return createJsonResponse({
            ok: true,
            data: { updatedCount: 23, failedCount: 0, items: [], onboardingPackets: [] },
          })
        }
        if (path.includes('/dir-1/accounts')) {
          accountReads += 1
          if (accountReads > 1) {
            return new Promise((resolve) => { finishAccounts = resolve })
          }
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi()
      expect(typeof finishAccounts).toBe('function')
      expect(container!.textContent).toContain('进度 23 / 1')
      clickIntegration('DingTalk US')
      await flushUi()
      expect(container!.textContent).not.toContain('进度 23 / 1')
      finishAccounts!(createJsonResponse(createAccountListPayload([])))
      await flushUi(12)
      expect(container!.textContent).not.toContain('进度 23 / 1')
    })

    it('keeps one-time admission credentials when the same integration is selected again', async () => {
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: {
              run: { id: 'run-same-auto', status: 'completed', stats: { autoAdmittedNoEmailCount: 1 } },
              autoAdmissionOnboardingPackets: [{
                userId: 'user-same-auto',
                name: 'SameIntegrationMember',
                email: null,
                username: 'same_auto',
                mobile: null,
                temporaryPassword: 'Kept-Same-Integration-Password-64',
                onboarding: null,
              }],
            },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi(8)
      expect(container!.textContent).toContain('Kept-Same-Integration-Password-64')
      expect(container!.textContent).toContain('本次自动准入临时凭据')
      clickIntegration('DingTalk CN')
      await flushUi(8)
      expect(container!.textContent).toContain('Kept-Same-Integration-Password-64')
      expect(container!.textContent).toContain('本次自动准入临时凭据')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).not.toContain('Kept-Same-Integration-Password-64')
      expect(container!.textContent).not.toContain('本次自动准入临时凭据')
    })

    it('drops a one-shot result when the original integration is selected again after a switch', async () => {
      let finishTest: ((value: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/test') {
          return new Promise((resolve) => { finishTest = resolve })
        }
        return detailResponse(path, [createAccount()])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '测试连通性')
      await flushUi()
      expect(typeof finishTest).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      clickIntegration('DingTalk CN')
      await flushUi()
      finishTest!(createJsonResponse(createTestResultPayload({
        sampledUsers: [{ userId: 'round-trip-user', name: 'RoundTripConnectivityUser' }],
      })))
      await flushUi()
      expect(container!.textContent).not.toContain('RoundTripConnectivityUser')
    })

    it('keeps the newer run list when an older load of the same integration arrives last', async () => {
      let finishFirstRuns: ((value: unknown) => void) | undefined
      let finishSecondRuns: ((value: unknown) => void) | undefined
      let dir1RunReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/runs?page=1&pageSize=10') {
          dir1RunReads += 1
          if (dir1RunReads === 1) return new Promise((resolve) => { finishFirstRuns = resolve })
          if (dir1RunReads === 2) return new Promise((resolve) => { finishSecondRuns = resolve })
        }
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-newer', status: 'completed', stats: {} } },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(typeof finishFirstRuns).toBe('function')
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof finishSecondRuns).toBe('function')
      finishSecondRuns!(createJsonResponse({ ok: true, data: { items: [runRecord('run-newer', 11)] } }))
      await flushUi(8)
      expect(container!.textContent).toContain('账号 11 /')
      finishFirstRuns!(createJsonResponse({ ok: true, data: { items: [runRecord('run-older', 424242)] } }))
      await flushUi(8)
      expect(container!.textContent).not.toContain('424242')
      expect(container!.textContent).toContain('账号 11 /')
    })

    it('does not apply a background sync poll that finishes after a new integration draft is opened', async () => {
      let finishPoll: ((value: unknown) => void) | undefined
      let dir1RunReads = 0
      let integrationReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations') {
          integrationReads += 1
          // A late poll that still writes its summary then reloads the list. An empty reload
          // must not select an integration and wipe that summary before the assertion.
          if (integrationReads > 1) return createJsonResponse({ ok: true, data: { items: [] } })
        }
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { accepted: true, runId: 'stale-new-draft-run', integrationId: 'dir-1' },
          }, 202)
        }
        if (path.includes('/dir-1/runs')) {
          dir1RunReads += 1
          if (dir1RunReads > 1) return new Promise((resolve) => { finishPoll = resolve })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '后台同步')
      await flushUi()
      expect(typeof finishPoll).toBe('function')
      clickButton(container!, '新建集成')
      await flushUi()
      finishPoll!(createJsonResponse({
        ok: true,
        data: {
          items: [{
            id: 'stale-new-draft-run',
            status: 'completed',
            startedAt: '2026-04-08T02:00:00.000Z',
            finishedAt: '2026-04-08T02:05:00.000Z',
            stats: { accountsSynced: 616161, departmentsSynced: 1, pendingCount: 0, linkedCount: 1 },
            errorMessage: null,
          }],
        },
      }))
      await flushUi(8)
      expect(container!.textContent).not.toContain('后台同步已完成（运行 stale-new-draft-run）')
      expect(container!.textContent).not.toContain('616161')
    })

    it('does not replace the selected connectivity result when an older test fails', async () => {
      let rejectTest: ((reason: unknown) => void) | undefined
      let testReads = 0
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/test') {
          testReads += 1
          if (testReads === 1) return new Promise((_resolve, reject) => { rejectTest = reject })
          return createJsonResponse(createTestResultPayload({
            sampledUsers: [{ userId: 'kept-user', name: 'KeptConnectivityUser' }],
          }))
        }
        return detailResponse(path, [createAccount()])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '测试连通性')
      await flushUi()
      expect(typeof rejectTest).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      const testButton = findButtonByLabel(container!, '测试连通性')
      if (!(testButton instanceof HTMLButtonElement)) throw new Error('Connectivity button not found')
      testButton.disabled = false
      testButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(container!.textContent).toContain('KeptConnectivityUser')
      rejectTest!(new Error('StaleConnectivityFailed'))
      await flushUi()
      expect(container!.textContent).not.toContain('StaleConnectivityFailed')
      expect(container!.textContent).toContain('KeptConnectivityUser')
    })

    it('does not show a manual sync failure after the integration changes', async () => {
      let rejectSync: ((reason: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return new Promise((_resolve, reject) => { rejectSync = reject })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof rejectSync).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      rejectSync!(new Error('StaleSyncFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleSyncFailed')
    })

    it('does not show a background sync start failure after the integration changes', async () => {
      let rejectSync: ((reason: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && body.includes('async')) {
          return new Promise((_resolve, reject) => { rejectSync = reject })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '后台同步')
      await flushUi()
      expect(typeof rejectSync).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      rejectSync!(new Error('StaleAsyncStartFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleAsyncStartFailed')
      expect(findButtonByLabel(container!, '后台同步')?.disabled).toBe(false)
    })

    it('does not clear the selected run list when an older load fails', async () => {
      let rejectRuns: ((reason: unknown) => void) | undefined
      let heldFirstDir1Runs = false
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/dir-1/runs?page=1&pageSize=10' && !heldFirstDir1Runs) {
          heldFirstDir1Runs = true
          return new Promise((_resolve, reject) => { rejectRuns = reject })
        }
        if (path.includes('/dir-2/runs')) {
          return createJsonResponse({ ok: true, data: { items: [runRecord('run-us', 7)] } })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(typeof rejectRuns).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).toContain('账号 7 /')
      rejectRuns!(new Error('StaleRunsLoadFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleRunsLoadFailed')
      expect(container!.textContent).toContain('账号 7 /')
    })

    it('does not show a created-user failure after the integration changes', async () => {
      let rejectAdmit: ((reason: unknown) => void) | undefined
      const account = createAccount({ id: 'account-stale-fail', name: 'StaleFailMember' })
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path.endsWith('/admit-user') && options?.method === 'POST') {
          return new Promise((_resolve, reject) => { rejectAdmit = reject })
        }
        return detailResponse(path, [account])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '手动创建用户')
      await flushUi()
      clickButton(container!, '创建用户并绑定')
      await flushUi()
      expect(typeof rejectAdmit).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      rejectAdmit!(new Error('StaleCreateUserFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleCreateUserFailed')
    })

    it('does not start a background sync confirmed after the integration changes', async () => {
      const autoIntegration = createIntegration({
        config: {
          ...(createIntegration().config as Record<string, unknown>),
          admissionMode: 'auto_for_scoped_departments',
          admissionDepartmentIds: ['100'],
        },
      })
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations') {
          return createJsonResponse({ ok: true, data: { items: [autoIntegration, secondIntegration()] } })
        }
        return detailResponse(path)
      })
      let finishConfirm: ((value: never) => void) | undefined
      vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(new Promise((resolve) => { finishConfirm = resolve }))
      mountDirectory()
      await flushUi()
      clickButton(container!, '后台同步')
      await flushUi()
      expect(typeof finishConfirm).toBe('function')
      clickIntegration('DingTalk US')
      await flushUi()
      finishConfirm!('confirm' as never)
      await flushUi(8)
      const staleAsyncPosts = apiFetchMock.mock.calls.filter(([url, options]) => (
        String(url) === '/api/admin/directory/integrations/dir-1/sync'
        && String((options as { body?: string } | undefined)?.body ?? '').includes('"async":true')
      ))
      expect(staleAsyncPosts).toHaveLength(0)
      expect(container!.textContent).not.toContain('后台同步已启动')
      expect(container!.textContent).not.toContain('stale-confirm-run')
    })

    it('renders the connectivity result inside the settings tab panel', async () => {
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations/test') {
          return createJsonResponse(createTestResultPayload({
            sampledUsers: [{ userId: 'kept-user', name: 'KeptConnectivityUser' }],
          }))
        }
        return detailResponse(path, [createAccount()])
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '测试连通性')
      await flushUi()
      const panel = container!.querySelector('#directory-panel-settings')
      const heading = Array.from(panel?.querySelectorAll('h3') ?? []).find((node) => node.textContent === '连通性测试')
      expect(heading).toBeTruthy()
      expect(panel?.textContent).toContain('KeptConnectivityUser')
      const accountsTab = container!.querySelector('#directory-tab-accounts')
      if (!(accountsTab instanceof HTMLButtonElement)) throw new Error('Accounts tab not found')
      accountsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(panel ? getComputedStyle(panel).display : '').toBe('none')
    })

    it('restores background sync controls after a new draft and reselecting the polled integration', async () => {
      let finishPoll: ((value: unknown) => void) | undefined
      let dir1RunReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && body.includes('async')) {
          return createJsonResponse({ ok: true, data: { accepted: true, runId: 'draft-return-run', integrationId: 'dir-1' } }, 202)
        }
        if (path.includes('/dir-1/runs')) {
          dir1RunReads += 1
          if (dir1RunReads === 2) return new Promise((resolve) => { finishPoll = resolve })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '后台同步')
      await flushUi()
      expect(typeof finishPoll).toBe('function')
      clickButton(container!, '新建集成')
      await flushUi()
      finishPoll!(createJsonResponse({ ok: true, data: { items: [runRecord('draft-return-run', 3)] } }))
      await flushUi(12)
      clickIntegration('DingTalk CN')
      await flushUi(12)
      const button = findButtonByLabel(container!, '后台同步')
      expect(container!.textContent).not.toContain('后台同步进行中（运行 draft-return-run）')
      expect(button?.disabled).toBe(false)
      expect(button?.textContent?.trim()).toBe('后台同步')
    })

    it('recovers the load-more control when a queue refresh overtakes a load-more request', async () => {
      let finishAppend: ((value: unknown) => void) | undefined
      apiFetchMock.mockImplementation(async (url: string) => {
        const path = String(url)
        if (path.includes('/dir-1/review-items')) {
          if (path.includes('?page=2&')) return new Promise((resolve) => { finishAppend = resolve })
          return createJsonResponse(createReviewItemsPayload([
            createManualPendingReviewItem('more-1', 'MoreMemberOne'),
          ], { total: 3 }))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(findButtonByLabel(container!, '加载更多')?.textContent?.trim()).toBe('加载更多 (2)')
      clickButton(container!, '加载更多')
      await flushUi()
      expect(typeof finishAppend).toBe('function')
      clickButton(container!, '刷新队列')
      await flushUi(8)
      finishAppend!(createJsonResponse(createReviewItemsPayload([
        createManualPendingReviewItem('more-2', 'MoreMemberTwo'),
      ], { total: 3, page: 2 })))
      await flushUi(8)
      const loadButtons = Array.from(container!.querySelectorAll('button'))
        .filter((node) => /^(加载更多|加载中\.\.\.)/.test(node.textContent?.trim() ?? ''))
        .map((node) => ({ text: node.textContent?.trim(), disabled: node.disabled }))
      expect(loadButtons).toHaveLength(1)
      expect(loadButtons[0].text?.startsWith('加载更多')).toBe(true)
      expect(loadButtons[0].disabled).toBe(false)
      expect(container!.textContent).toContain('MoreMemberOne')
      expect(container!.textContent).not.toContain('MoreMemberTwo')
    })

    it('keeps the created message after creating an integration', async () => {
      const created = createIntegration({ id: 'dir-new', name: 'CreatedDraftIntegration' })
      let createdDone = false
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/integrations' && options?.method === 'POST') {
          createdDone = true
          return createJsonResponse({ ok: true, data: { integration: created } })
        }
        if (path === '/api/admin/directory/integrations') {
          return createJsonResponse({ ok: true, data: { items: createdDone ? [createIntegration(), created] : [createIntegration()] } })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      clickButton(container!, '新建集成')
      await flushUi()
      clickButton(container!, '创建集成')
      await flushUi(12)
      const statuses = Array.from(container!.querySelectorAll('.directory-admin__status')).map((node) => node.textContent?.trim())
      expect(createdDone).toBe(true)
      expect(statuses).toContain('目录集成已创建')
    })

    it('shows the missing-integration status for a deep link without a member', async () => {
      window.history.replaceState({}, '', '/admin/directory?integrationId=dir-missing')
      apiFetchMock.mockImplementation(async (url: string) => detailResponse(String(url)))
      mountDirectory()
      await flushUi(12)
      const statuses = Array.from(container!.querySelectorAll('.directory-admin__status')).map((node) => node.textContent?.trim())
      expect(statuses).toContain('未找到目录集成 dir-missing，请确认该集成仍存在或稍后刷新列表重试')
    })

    it('keeps a created-user credential when only the tab changes after a member deep link', async () => {
      window.history.replaceState({}, '', '/admin/directory?integrationId=dir-1&accountId=account-deep')
      let finishAdmit: ((value: unknown) => void) | undefined
      const account = createAccount({ id: 'account-deep', name: 'DeepLinkMember' })
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path.endsWith('/admit-user') && options?.method === 'POST') {
          return new Promise((resolve) => { finishAdmit = resolve })
        }
        if (path === '/api/admin/directory/accounts/account-deep') {
          return createJsonResponse({ ok: true, data: { account } })
        }
        return detailResponse(path, [account])
      })
      mountDirectory()
      await flushUi(12)
      clickButton(container!, '手动创建用户')
      await flushUi()
      clickButton(container!, '创建用户并绑定')
      await flushUi()
      expect(typeof finishAdmit).toBe('function')
      const overviewTab = container!.querySelector('#directory-tab-overview')
      if (!(overviewTab instanceof HTMLButtonElement)) throw new Error('Overview tab not found')
      overviewTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      finishAdmit!(admitPayload('user-deep', 'DeepLinkMember', 'Deep-Link-Password-33'))
      await flushUi(12)
      expect(container!.textContent).toContain('Deep-Link-Password-33')
      expect(container!.textContent).toContain('目录成员 DeepLinkMember 已创建本地用户并完成绑定')
    })

    it('keeps batch admission credentials when the same integration is selected again', async () => {
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return batchAdmitPayload('user-batch-kept', 'KeptBatchMember', 'Kept-Batch-Password-37', 'kept_batch')
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi(12)
      expect(container!.textContent).toContain('Kept-Batch-Password-37')
      clickIntegration('DingTalk CN')
      await flushUi(8)
      expect(container!.textContent).toContain('Kept-Batch-Password-37')
      expect(container!.textContent).toContain('批量创建临时凭据')
    })

    it('clears batch admission credentials when another integration is selected', async () => {
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return batchAdmitPayload('user-batch-switch', 'SwitchBatchMember', 'Switch-Batch-Password-38', 'switch_batch')
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi(12)
      expect(container!.textContent).toContain('Switch-Batch-Password-38')
      clickIntegration('DingTalk US')
      await flushUi(8)
      expect(container!.textContent).not.toContain('Switch-Batch-Password-38')
      expect(container!.textContent).not.toContain('批量创建临时凭据')
    })

    it('labels a batch admission result with the integration that produced it', async () => {
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
        const path = String(url)
        if (path === '/api/admin/directory/accounts/batch-admit-users' && options?.method === 'POST') {
          return batchAdmitPayload('user-batch-named', 'NamedBatchMember', 'Named-Batch-Password-55', 'named_batch')
        }
        if (path.includes('/dir-1/review-items')) {
          return createJsonResponse(createReviewItemsPayload([batchAdmitMember()]))
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      setReviewChecked(container!, 'BatchAdmitMember', true)
      await flushUi()
      clickButton(container!, '批量创建并绑定')
      await flushUi(12)
      const label = container!.querySelector('[data-testid="directory-operation-result-batch-integration"]')
      expect(label?.textContent).toContain('所属集成：DingTalk CN')
      expect(container!.textContent).toContain('Named-Batch-Password-55')
    })

    it('keeps the newer review queue when an older load of the same integration arrives last', async () => {
      let finishFirstReview: ((value: unknown) => void) | undefined
      let finishSecondReview: ((value: unknown) => void) | undefined
      let dir1ReviewReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path.includes('/dir-1/review-items')) {
          dir1ReviewReads += 1
          if (dir1ReviewReads === 1) return new Promise((resolve) => { finishFirstReview = resolve })
          if (dir1ReviewReads === 2) return new Promise((resolve) => { finishSecondReview = resolve })
        }
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-review-newer', status: 'completed', stats: {} } },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(typeof finishFirstReview).toBe('function')
      clickButton(container!, '手动同步')
      await flushUi()
      expect(typeof finishSecondReview).toBe('function')
      finishSecondReview!(createJsonResponse(createReviewItemsPayload([
        createManualPendingReviewItem('review-newer', 'NewerQueueMember'),
      ])))
      await flushUi(8)
      expect(container!.textContent).toContain('NewerQueueMember')
      finishFirstReview!(createJsonResponse(createReviewItemsPayload([
        createManualPendingReviewItem('review-older', 'OlderQueueMember'),
      ])))
      await flushUi(8)
      expect(container!.textContent).not.toContain('OlderQueueMember')
      expect(container!.textContent).toContain('NewerQueueMember')
    })

    it('does not clear the selected review queue when an older load of the same integration fails', async () => {
      let rejectFirstReview: ((reason: unknown) => void) | undefined
      let dir1ReviewReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path.includes('/dir-1/review-items')) {
          dir1ReviewReads += 1
          if (dir1ReviewReads === 1) return new Promise((_resolve, reject) => { rejectFirstReview = reject })
          return createJsonResponse(createReviewItemsPayload([
            createManualPendingReviewItem('review-same-newer', 'NewerSameIntegrationReview'),
          ]))
        }
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-review-fail-same', status: 'completed', stats: {} } },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(typeof rejectFirstReview).toBe('function')
      clickButton(container!, '手动同步')
      await flushUi(8)
      expect(container!.textContent).toContain('NewerSameIntegrationReview')
      rejectFirstReview!(new Error('StaleReviewSameIntegrationFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleReviewSameIntegrationFailed')
      expect(container!.textContent).toContain('NewerSameIntegrationReview')
    })

    it('does not clear the selected run list when an older load of the same integration fails', async () => {
      let rejectFirstRuns: ((reason: unknown) => void) | undefined
      let dir1RunReads = 0
      apiFetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
        const path = String(url)
        const body = String(options?.body ?? '')
        if (path === '/api/admin/directory/integrations/dir-1/runs?page=1&pageSize=10') {
          dir1RunReads += 1
          if (dir1RunReads === 1) return new Promise((_resolve, reject) => { rejectFirstRuns = reject })
          return createJsonResponse({ ok: true, data: { items: [runRecord('run-same-newer', 909090)] } })
        }
        if (path === '/api/admin/directory/integrations/dir-1/sync' && options?.method === 'POST' && !body.includes('async')) {
          return createJsonResponse({
            ok: true,
            data: { run: { id: 'run-same-newer', status: 'completed', stats: {} } },
          })
        }
        return detailResponse(path)
      })
      mountDirectory()
      await flushUi()
      expect(typeof rejectFirstRuns).toBe('function')
      clickButton(container!, '手动同步')
      await flushUi(8)
      expect(container!.textContent).toContain('账号 909090 /')
      rejectFirstRuns!(new Error('StaleRunsSameIntegrationFailed'))
      await flushUi(8)
      expect(container!.textContent).not.toContain('StaleRunsSameIntegrationFailed')
      expect(container!.textContent).toContain('账号 909090 /')
    })
  })

  describe('Wave 2: 预览同步 / 后台同步 polling / R5 run-card stats', () => {
    function mockIntegrationDetails(runsPayload: unknown = createRunsPayload([])): void {
      apiFetchMock
        .mockResolvedValueOnce(createJsonResponse(runsPayload))
        .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
        .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
        .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
    }

    function mockInitialLoad(integration: Record<string, unknown>, runsPayload?: unknown): void {
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [integration] } }))
      mockIntegrationDetails(runsPayload)
    }

    function mockPostSyncRefresh(runsPayload: unknown): void {
      mockInitialLoad(createIntegration(), runsPayload)
    }

    function createPreviewPayload(overrides: Record<string, unknown> = {}) {
      return {
        ok: true,
        data: {
          preview: {
            integrationId: 'dir-1',
            integrationName: 'DingTalk CN',
            departmentsSeen: 13,
            accountsSeen: 99,
            wouldCreateAccounts: 3,
            wouldDeactivateAccounts: 2,
            wouldDeactivateLinkedAccounts: 1,
            autoAdmissionMode: 'auto_for_scoped_departments',
            autoAdmissionCandidateCount: 2,
            autoAdmissionSkippedMissingEmailCount: 1,
            autoAdmissionExcludedCount: 1,
            sampledNewAccounts: [{ externalUserId: 'ext-new-1', name: '新成员甲' }],
            sampledDeactivations: [{ externalUserId: 'ext-gone-1', name: '离职乙', linked: true }],
            ...overrides,
          },
        },
      }
    }

    function createSyncInProgressResponse(activeRunId: string) {
      return createJsonResponse({
        ok: false,
        error: {
          code: 'DIRECTORY_SYNC_IN_PROGRESS',
          message: `A directory sync is already running for this integration (run ${activeRunId})`,
          details: { activeRunId },
        },
      }, 409)
    }

    function createBackgroundRun(status: string, overrides: Record<string, unknown> = {}) {
      return {
        id: 'run-bg-1',
        status,
        startedAt: '2026-07-10T01:00:00.000Z',
        finishedAt: status === 'running' ? null : '2026-07-10T01:05:00.000Z',
        stats: {},
        errorMessage: null,
        ...overrides,
      }
    }

    function createRunsPayload(items: Record<string, unknown>[]) {
      return { ok: true, data: { items } }
    }

    function mountView(): void {
      app = createApp(DirectoryManagementView)
      registerRouterLink(app!)
      app!.mount(container!)
    }

    function findButton(label: string): HTMLButtonElement | undefined {
      return Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === label) as HTMLButtonElement | undefined
    }

    // Integration-list items are multi-line buttons (name + corpId + stats) — match by substring.
    function findIntegrationButton(name: string): HTMLButtonElement | undefined {
      return Array.from(container!.querySelectorAll('.directory-admin__item'))
        .find((item) => item.textContent?.includes(name)) as HTMLButtonElement | undefined
    }

    function runsCallCount(): number {
      return apiFetchMock.mock.calls.filter(([path]) => String(path).includes('/runs')).length
    }

    function syncPreviewSection(): HTMLElement {
      const section = Array.from(container!.querySelectorAll('section')).find((node) =>
        node.querySelector('h3')?.textContent?.includes('同步预览（dry-run）'),
      )
      if (!(section instanceof HTMLElement)) throw new Error('Sync preview section not found')
      return section
    }

    function normalizedText(node: Element): string {
      return node.textContent?.replace(/\s+/g, ' ').trim() ?? ''
    }

    const autoAdmissionConfig = {
      ...createIntegration().config as Record<string, unknown>,
      admissionMode: 'auto_for_scoped_departments',
      admissionDepartmentIds: ['100'],
    }

    async function openMemberIntakePreview(overrides: Record<string, unknown> = {}, selectedMember: Record<string, unknown> = {}) {
      const integration = createIntegration({ config: { ...createIntegration().config, identityStatus: 'verified' }, ...overrides })
      const integrations = [integration, createIntegration({ id: 'dir-2', name: '其他连接' })]
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: integrations } }))
      mockIntegrationDetails()
      mountView()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({
        sampledNewAccounts: [
          { externalUserId: 'member-a', name: '同名成员', bindingState: 'unbound' },
          { externalUserId: 'member-b', name: '同名成员', bindingState: 'unbound', ...selectedMember },
        ],
      })))
      findButton('预览同步')!.click()
      await flushUi()
      return integrations
    }

    it.each(['claimed', 'already_present'])('confirms exactly one selected preview member and handles %s', async (status) => {
      const integrations = await openMemberIntakePreview({}, { departmentNames: ['演示培训部'], bindingState: 'unbound', localAccountLabel: null })
      const rows = syncPreviewSection().querySelectorAll('li')
      expect(rows).toHaveLength(2)
      const button = rows[1].querySelector('button')!
      vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
      button.click()
      await flushUi()
      const intakePath = '/api/admin/directory/integrations/dir-1/single-member-intake'
      expect(apiFetchMock.mock.calls.filter(([url]) => url === intakePath)).toHaveLength(0)
      expect(ElMessageBox.confirm).toHaveBeenCalledWith(
        expect.stringMatching(/同名成员.*member-b.*DingTalk CN[\s\S]*演示培训部[\s\S]*未绑定[\s\S]*接入后选择/), '确认接入此成员',
        expect.objectContaining({ confirmButtonText: '确认接入', cancelButtonText: '取消' }),
      )

      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { status, accountId: 'account-b' } }))
        .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: integrations } }))
        .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([
          createAccount({ id: 'account-b', externalUserId: 'member-b', name: '同名成员' }),
        ])))
        .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
      button.click()
      button.click()
      await flushUi(16)
      expect(apiFetchMock.mock.calls.filter(([url]) => url === intakePath)).toEqual([
        [intakePath, { method: 'POST', body: JSON.stringify({ externalUserId: 'member-b' }) }],
      ])
      expect(container!.textContent).toContain(status === 'claimed' ? '成员已接入' : '该成员已在目录中')
      expect(container!.querySelector('#directory-tab-accounts')?.getAttribute('aria-selected')).toBe('true')
      expect(container!.querySelector('.directory-admin__account--focused')?.textContent).toContain('member-b')
      expect(apiFetchMock.mock.calls.some(([url]) => String(url).endsWith('/accounts?page=1&pageSize=25&q=member-b'))).toBe(true)
      expect(container!.textContent).toContain('钉钉登录授权需另行核对')
      expect(findButton('接入此成员')).toBeUndefined()
    })

    it.each([
      ['linked', '演示账号乙', '已绑定'],
      ['manual_unbound', null, '管理员已解绑'],
      ['needs_review', null, '归属待核验'],
      [undefined, null, '尚无绑定核验结果'],
    ])('keeps protected identities visible for review and disables intake for %s', async (bindingState, localAccountLabel, label) => {
      await openMemberIntakePreview({}, { departmentNames: ['演示培训部'], bindingState, localAccountLabel })
      const row = syncPreviewSection().querySelectorAll('li')[1]
      expect(row.textContent).toContain(label)
      expect(row.textContent).toContain('演示培训部')
      if (localAccountLabel) expect(row.textContent).toContain(localAccountLabel)
      const button = row.querySelector('button')!
      expect(button.disabled).toBe(true)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(ElMessageBox.confirm).not.toHaveBeenCalled()
      expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('single-member-intake'))).toBe(false)
    })

    it.each(['unverified', 'mismatch', undefined])('requires verified enterprise and application identity before intake for %s', async (identityStatus) => {
      await openMemberIntakePreview({ config: { ...createIntegration().config, identityStatus } })
      const section = syncPreviewSection()
      expect(section.textContent).toContain('请先在「设置」中完成企业与应用归属核验')
      const button = section.querySelectorAll('li')[0].querySelector('button')!
      expect(button.disabled).toBe(true)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    })

    it('does not expose member intake for other providers', async () => {
      await openMemberIntakePreview({ provider: 'wecom' })
      expect(syncPreviewSection().textContent).toContain('member-a')
      expect(findButton('接入此成员')).toBeUndefined()
    })

    it('displays a safe refusal for a preview member that cannot be claimed', async () => {
      await openMemberIntakePreview()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false, error: { message: 'private remote detail' } }, 409))
      findButton('接入此成员')!.click()
      await flushUi()
      expect(container!.textContent).toContain('当前无法接入，请重新预览并核对成员的目录归属')
      expect(container!.textContent).not.toContain('private remote detail')
      expect(container!.textContent).not.toContain('成员已接入')
    })

    it.each(['confirmation', 'request'])('ignores the old integration after switching during %s', async (stage) => {
      await openMemberIntakePreview()
      let finish!: () => void
      if (stage === 'confirmation') {
        vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve('confirm') }))
      } else {
        apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(createJsonResponse({
          ok: true, data: { accountId: 'account-a', status: 'claimed' },
        })) }))
      }
      findButton('接入此成员')!.click()
      await flushUi()
      mockIntegrationDetails()
      findIntegrationButton('其他连接')!.click()
      await flushUi()
      const callsAtSwitch = apiFetchMock.mock.calls.length
      finish()
      await flushUi()
      expect(apiFetchMock.mock.calls).toHaveLength(callsAtSwitch)
      expect(container!.textContent).not.toContain('成员已接入')
    })

    it('distinguishes an existing owner from a new account and disables intake for a protected member', async () => {
      mockInitialLoad(createIntegration({ config: { ...createIntegration().config, identityStatus: 'verified' } }))
      mountView()
      await flushUi()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({
        wouldCreateAccounts: 1,
        existingOwnerAccountCount: 1,
        sampledOwnedAccounts: [{ externalUserId: 'held', name: '需核验的成员', bindingState: 'needs_review', departmentNames: ['测试部'] }],
        sampledNewAccounts: [{ externalUserId: 'new', name: '可接入的成员', bindingState: 'unbound', departmentNames: ['测试部'] }],
      })))
      findButton('预览同步')!.click()
      await flushUi()
      const card = syncPreviewSection()
      expect(card.textContent).toContain('预计新增目录账号记录 1')
      const [added, owned] = card.querySelectorAll('li')
      expect(added.textContent).toContain('可接入的成员')
      expect(added.querySelector('button')!.disabled).toBe(false)
      expect(owned.textContent).toContain('已归属其他连接')
      expect(owned.querySelector('button')!.disabled).toBe(true)
    })

    it('reports partial success and keeps a reviewed member in its original connection only after confirmation', async () => {
      const run = createBackgroundRun('completed', { stats: { accountsSynced: 1, ownershipConflictCount: 1 } })
      const conflictsPath = '/api/admin/directory/integrations/dir-1/runs/run-bg-1/ownership-conflicts'
      const member = {
        accountId: 'account-a', displayName: '测试成员甲', sourceIntegrationId: 'old-dir',
        sourceIntegrationName: '旧测试连接', retained: false,
      }
      mockInitialLoad(createIntegration(), createRunsPayload([run]))
      mountView()
      await flushUi()
      expect(container!.textContent).toContain('本次已同步 1 人，归属待核验 1 人')
      expect(container!.textContent).not.toContain('测试成员甲')
      expect(apiFetchMock).not.toHaveBeenCalledWith(conflictsPath)

      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [member] } }))
      findButton('核验成员归属')!.click()
      await flushUi()
      expect(apiFetchMock).toHaveBeenCalledWith(conflictsPath)
      expect(container!.textContent).toContain('测试成员甲')
      expect(container!.textContent).toContain('旧测试连接')

      vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
      const retainPath = conflictsPath + '/account-a/retain'
      findButton('保留原连接')!.click()
      await flushUi()
      expect(apiFetchMock.mock.calls.some(([url]) => url === retainPath)).toBe(false)

      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { retained: true } }))
      findButton('保留原连接')!.click()
      await flushUi()
      expect(ElMessageBox.confirm).toHaveBeenCalledWith(
        expect.stringMatching(/测试成员甲.*旧测试连接.*今后/), '确认保留原连接', expect.any(Object),
      )
      expect(apiFetchMock.mock.calls.filter(([url]) => url === retainPath)).toEqual([[retainPath, { method: 'POST' }]])
      expect(findButton('保留原连接')).toBeUndefined()
      expect(container!.textContent).toContain('已确认保留原连接')
    })

    it('keeps uninspectable conflicts anonymous and distinguishes already retained members on later runs', async () => {
      const stats = { accountsSynced: 2, ownershipConflictCount: 1, ownershipRetainedCount: 3 }
      mockInitialLoad(createIntegration(), createRunsPayload([createBackgroundRun('completed', { stats })]))
      mountView()
      await flushUi()
      expect(container!.textContent).toContain('按已确认的归属跳过 3 人')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [] } }))
      findButton('核验成员归属')!.click()
      await flushUi()
      expect(container!.textContent).toContain('仅可查看当前组织内的成员')
      expect(findButton('保留原连接')).toBeUndefined()
    })

    it('requires a current run and refuses a stale retention decision', async () => {
      const stats = { accountsSynced: 1, ownershipConflictCount: 1 }
      mockInitialLoad(createIntegration(), createRunsPayload([createBackgroundRun('completed', { stats })]))
      mountView()
      await flushUi()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [{
        accountId: 'account-a', displayName: '测试成员甲', sourceIntegrationId: 'old-dir',
        sourceIntegrationName: '旧测试连接', retained: false,
      }] } }))
      findButton('核验成员归属')!.click()
      await flushUi()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false, error: { code: 'DIRECTORY_OWNER_REVIEW_STALE' } }, 409))
      findButton('保留原连接')!.click()
      await flushUi()
      expect(findButton('保留原连接')).toBeUndefined()
      expect(container!.textContent).toContain('该核验记录已过期，请刷新运行记录')
      expect(container!.textContent).not.toContain('已确认保留原连接')
    })

    it.each(['手动同步', '后台同步'])('shows the pending ownership count in the %s result banner', async (label) => {
      const stats = { accountsSynced: 2, ownershipConflictCount: 3 }
      const run = createBackgroundRun('completed', { stats })
      mockInitialLoad(createIntegration())
      if (label === '后台同步') {
        apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { accepted: true, runId: run.id } }, 202))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([run])))
      } else {
        apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { run } }))
      }
      mockPostSyncRefresh(createRunsPayload([run]))
      mountView()
      await flushUi()
      findButton(label)!.click()
      await flushUi(12)
      const banner = container!.querySelector('.directory-admin > .directory-admin__status--warning')
      expect(banner?.textContent).toContain('本次已同步 2 人，归属待核验 3 人。请在运行记录中核验成员归属')
    })

    it('预览同步 POSTs the exact preview path and renders counts + sampled lists in the card', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ existingOwnerAccountCount: 1 })))

      mountView()
      await flushUi()

      const previewButton = findButton('预览同步')
      expect(previewButton).toBeTruthy()
      previewButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/sync/preview',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(container?.textContent).toContain('同步预览（dry-run）')
      expect(container?.textContent).toContain('预览会读取钉钉当前可见的部门和成员。尚未收录的成员可能已有旧连接记录，接入时将核对归属。')
      expect(container?.textContent).toContain('已归属其他连接 1 人')
      expect(container?.textContent).toContain('预计新增目录账号记录 3')
      expect(container?.textContent).toContain('预计停用目录账号记录 2')
      expect(container?.textContent).toContain('预计停用记录中，已绑定本地用户：1 条')
      expect(container?.textContent).toContain('自动准入候选（不是新增目录记录的子集）：2 人（不保证新建本地用户或开通扫码）· 缺少邮箱跳过 1 人 · 命中排除部门 1 人')
      expect(container?.textContent).toContain('可核对成员：显示 1 人')
      expect(container?.textContent).toContain('新成员甲 (ext-new-1)')
      expect(container?.textContent).toContain('离职乙 (ext-gone-1，已绑定本地用户) 等 2 人')
      expect(container?.textContent).toContain('同步预览已生成（未写入任何数据）')
      const previewText = normalizedText(syncPreviewSection())
      expect(previewText).not.toContain('将新增')
      expect(previewText).not.toContain('将停用')
      expect(previewText).not.toContain('其中已关联子集')
      expect(previewText).not.toContain('将发生的变更')
    })

    it('多条新增目录账号记录且自动准入关闭时，分列记录总数、已关联子集，且不把新增行说成候选', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({
        wouldCreateAccounts: 4,
        wouldDeactivateAccounts: 3,
        wouldDeactivateLinkedAccounts: 1,
        autoAdmissionMode: 'manual_only',
        autoAdmissionCandidateCount: 0,
        autoAdmissionSkippedMissingEmailCount: 0,
        autoAdmissionExcludedCount: 0,
      })))

      mountView()
      await flushUi()
      findButton('预览同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      const section = syncPreviewSection()
      expect(Array.from(section.querySelectorAll('.directory-admin__chip')).map(normalizedText)).toEqual([
        '部门 13',
        '账号 99',
        '预计新增目录账号记录 4',
        '预计停用目录账号记录 3',
        '预计停用记录中，已绑定本地用户：1 条',
      ])
      const hints = Array.from(section.querySelectorAll('article .directory-admin__hint')).map(normalizedText)
      expect(hints).toHaveLength(3)
      expect(hints[0]).toBe('自动准入候选（不是新增目录记录的子集）：已关闭')
      expect(hints[1]?.startsWith('可核对成员：')).toBe(true)
      expect(hints[1]).toContain('新成员甲')
      expect(hints[2]?.startsWith('预计停用目录账号记录：')).toBe(true)
      expect(hints[2]).toContain('离职乙')
      expect(hints[0]).not.toContain('4')
      expect(normalizedText(section)).not.toContain('新建本地用户')
      expect(normalizedText(section)).not.toContain('开通扫码')
    })

    it('自动准入开启时候选人数与新增目录账号记录不同，两者分列且候选不保证新建本地用户或开通扫码', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({
        wouldCreateAccounts: 5,
        wouldDeactivateAccounts: 2,
        wouldDeactivateLinkedAccounts: 0,
        autoAdmissionMode: 'auto_for_scoped_departments',
        autoAdmissionCandidateCount: 1,
        autoAdmissionSkippedMissingEmailCount: 0,
        autoAdmissionExcludedCount: 3,
        sampledDeactivations: [{ externalUserId: 'ext-gone-1', name: '离职乙', linked: false }],
      })))

      mountView()
      await flushUi()
      findButton('预览同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      const section = syncPreviewSection()
      expect(Array.from(section.querySelectorAll('.directory-admin__chip')).map(normalizedText)).toEqual([
        '部门 13',
        '账号 99',
        '预计新增目录账号记录 5',
        '预计停用目录账号记录 2',
        '预计停用记录中，已绑定本地用户：0 条',
      ])
      const hints = Array.from(section.querySelectorAll('article .directory-admin__hint')).map(normalizedText)
      expect(hints).toHaveLength(3)
      expect(hints[0]).toBe('自动准入候选（不是新增目录记录的子集）：1 人（不保证新建本地用户或开通扫码）· 缺少邮箱跳过 0 人 · 命中排除部门 3 人')
      expect(hints[1]?.startsWith('可核对成员：')).toBe(true)
      expect(hints[1]).toContain('新成员甲')
      expect(hints[2]?.startsWith('预计停用目录账号记录：')).toBe(true)
      expect(hints[2]).toContain('离职乙')
      expect(hints[2]).not.toContain('已绑定本地用户')
    })

    it('replaces the previous preview when a retry fails and displays fresh counts on the next success', async () => {
      mockInitialLoad(createIntegration())
      mountView()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      findButton('预览同步')!.click()
      await flushUi()
      expect(container!.textContent).toContain('预计新增目录账号记录 3')

      let finishRetry!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finishRetry = resolve }))
      findButton('重新预览')!.click()
      await flushUi()
      expect(container!.textContent).toContain('同步预览生成中')
      expect.soft(container!.textContent).not.toContain('同步预览已生成')
      finishRetry(createSyncInProgressResponse('run-retry'))
      await flushUi()
      expect(container!.textContent).toContain('已有同步在进行中（运行 run-retry）')
      expect(container!.textContent).not.toContain('预计新增目录账号记录 3')

      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ wouldCreateAccounts: 7 })))
      findButton('预览同步')!.click()
      await flushUi()
      expect(container!.textContent).toContain('预计新增目录账号记录 7')
      expect(container!.textContent).not.toContain('run-retry')
    })

    const savedScopeListPath = '/api/admin/directory/integrations'
    const savedScopeIntegrationPath = `${savedScopeListPath}/dir-1`
    const savedScopePreviewPath = `${savedScopeIntegrationPath}/sync/preview`

    async function openSavedScopeTab(tab: 'settings' | 'sync') {
      container!.querySelector<HTMLButtonElement>(`#directory-tab-${tab}`)!.click()
      await flushUi()
      const panel = container!.querySelector<HTMLElement>(`#directory-panel-${tab}`)!
      expect(panel.style.display).not.toBe('none')
      return panel
    }

    function editPreviewRoot(value: string) {
      const input = container!.querySelector<HTMLInputElement>('[data-testid="directory-root-department-field"] input')!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input
    }

    function holdSavedScopeResponse() {
      let resolve!: (response: ReturnType<typeof createJsonResponse>) => void
      let reject!: (error: Error) => void
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((finish, fail) => {
        resolve = finish
        reject = fail
      }))
      return { resolve, reject }
    }

    it('saved-scope: explains the saved scope before and after preview and clears the old card on PUT before a failed list refresh', async () => {
      const initial = createIntegration()
      const saved = createIntegration({ config: { ...initial.config, rootDepartmentId: '9' } })
      mockInitialLoad(initial)
      mountView()
      await flushUi()
      await openSavedScopeTab('settings')
      editPreviewRoot('9')
      const sync = await openSavedScopeTab('sync')
      const savedScopeHint = '本页尚未保存的修改不计入'
      const previewRequest = [savedScopePreviewPath, { method: 'POST' }]
      expect(sync.textContent).toContain('预览按服务端已保存配置和本次拉取估算')
      expect(sync.textContent).toContain(savedScopeHint)
      expect(sync.textContent).toContain('预览不保存数据，也不等于正式同步')
      expect(sync.textContent).not.toContain('同步预览（dry-run）')

      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      const firstPreviewIndex = apiFetchMock.mock.calls.length
      findButton('预览同步')!.click()
      await flushUi()
      expect(apiFetchMock.mock.calls.slice(firstPreviewIndex)).toEqual([previewRequest])
      const oldCard = syncPreviewSection()
      expect(oldCard.textContent).toContain('预计新增目录账号记录 3')
      expect(oldCard.textContent).toContain('预览使用服务端已保存配置')
      expect(oldCard.textContent).toContain(savedScopeHint)
      expect(oldCard.textContent).toContain('不等于正式同步')

      await openSavedScopeTab('settings')
      const put = holdSavedScopeResponse()
      const list = holdSavedScopeResponse()
      findButton('保存变更')!.click()
      await openSavedScopeTab('sync')
      expect(oldCard.isConnected).toBe(true)
      expect(apiFetchMock).toHaveBeenLastCalledWith(savedScopeIntegrationPath, expect.objectContaining({ method: 'PUT' }))
      expect(JSON.parse(apiFetchMock.mock.lastCall![1].body)).toMatchObject({ integrationId: initial.id, rootDepartmentId: '9' })

      put.resolve(createJsonResponse({ ok: true, data: { integration: saved } }))
      await flushUi()
      expect(container!.textContent).toContain('正在加载目录集成')
      expect(container!.textContent).toContain('目录集成已更新')
      expect(oldCard.isConnected).toBe(false)
      expect(apiFetchMock).toHaveBeenLastCalledWith(savedScopeListPath)
      const callCount = apiFetchMock.mock.calls.length
      list.resolve(createApiErrorResponse('合成列表刷新失败'))
      await flushUi()
      expect(container!.textContent).toContain('合成列表刷新失败')
      expect(oldCard.isConnected).toBe(false)
      expect(apiFetchMock.mock.calls).toHaveLength(callCount)

      await openSavedScopeTab('settings')
      const newerDraft = editPreviewRoot('12')
      await openSavedScopeTab('sync')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ wouldCreateAccounts: 7 })))
      findButton('预览同步')!.click()
      await flushUi()
      expect(apiFetchMock.mock.calls.slice(callCount)).toEqual([previewRequest])
      expect(syncPreviewSection().textContent).toContain('预计新增目录账号记录 7')
      expect(newerDraft.value).toBe('12')
    })

    it('saved-scope: keeps the old preview and the edited root when the PUT is refused', async () => {
      mockInitialLoad(createIntegration())
      mountView()
      await flushUi()
      await openSavedScopeTab('sync')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      findButton('预览同步')!.click()
      await flushUi()
      const oldCard = syncPreviewSection()
      expect(oldCard.textContent).toContain('预计新增目录账号记录 3')

      await openSavedScopeTab('settings')
      const root = editPreviewRoot('9')
      apiFetchMock.mockResolvedValueOnce(createApiErrorResponse('合成保存拒绝'))
      const saveIndex = apiFetchMock.mock.calls.length
      findButton('保存变更')!.click()
      await openSavedScopeTab('sync')
      expect(container!.querySelector('.directory-admin > .directory-admin__status--error')?.textContent).toContain('合成保存拒绝')
      expect(container!.textContent).not.toContain('目录集成已更新')
      expect(root.value).toBe('9')
      expect(syncPreviewSection()).toBe(oldCard)
      expect(oldCard.textContent).toContain('预计新增目录账号记录 3')
      expect(findButton('重新预览')?.disabled).toBe(false)
      expect(apiFetchMock.mock.calls.slice(saveIndex)).toEqual([
        [savedScopeIntegrationPath, expect.objectContaining({ method: 'PUT' })],
      ])
    })

    it.each(['success', 'HTTP error', 'network error'] as const)('saved-scope: ignores late preview %s after PUT without unlocking the pending pull early or auto-previewing', async (outcome) => {
      const initial = createIntegration()
      const saved = createIntegration({ config: { ...initial.config, rootDepartmentId: '9' } })
      mockInitialLoad(initial)
      mountView()
      await flushUi()
      const sync = await openSavedScopeTab('sync')
      const oldPreview = holdSavedScopeResponse()
      findButton('预览同步')!.click()
      await flushUi()

      await openSavedScopeTab('settings')
      editPreviewRoot('9')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integration: saved } }))
      mockInitialLoad(saved)
      findButton('保存变更')!.click()
      await flushUi(16)
      expect(findButton('保存变更')?.disabled).toBe(false)
      await openSavedScopeTab('sync')
      expect(container!.textContent).toContain('目录集成已更新')
      const pendingButtons = Array.from(sync.querySelectorAll('button')).filter(button => button.textContent?.trim() === '预览中...')
      expect(pendingButtons.map(button => button.disabled)).toEqual([true, true])
      expect(syncPreviewSection().querySelector('article')).toBeNull()
      const callCount = apiFetchMock.mock.calls.length
      pendingButtons.forEach(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await flushUi()
      expect(apiFetchMock.mock.calls).toHaveLength(callCount)
      expect(previewPosts()).toBe(1)

      if (outcome === 'network error') oldPreview.reject(new Error('合成旧预览失败'))
      else oldPreview.resolve(outcome === 'success'
        ? createJsonResponse(createPreviewPayload())
        : createSyncInProgressResponse('stale-preview-run'))
      await flushUi()
      expect(container!.textContent).toContain('目录集成已更新')
      expect(container!.textContent).not.toContain('合成旧预览失败')
      expect(container!.textContent).not.toContain('stale-preview-run')
      expect(container!.textContent).not.toContain('同步预览已生成')
      expect(sync.textContent).not.toContain('同步预览（dry-run）')
      expect(findButton('预览同步')?.disabled).toBe(false)
      expect(apiFetchMock.mock.calls).toHaveLength(callCount)

      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ wouldCreateAccounts: 7 })))
      findButton('预览同步')!.click()
      await flushUi()
      expect(syncPreviewSection().textContent).toContain('预计新增目录账号记录 7')
      expect(apiFetchMock.mock.calls.slice(callCount)).toEqual([[savedScopePreviewPath, { method: 'POST' }]])
    })

    it.each([
      { navigation: 'A → B', returnToSaved: false },
      { navigation: 'A → B → A', returnToSaved: true },
    ])('saved-scope: invalidates by saved integration ID after $navigation without applying stale save context', async ({ returnToSaved }) => {
      const initial = createIntegration()
      const other = createIntegration({ id: 'dir-2', name: 'Second directory' })
      const saved = createIntegration({ config: { ...initial.config, rootDepartmentId: '9' } })
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [initial, other] } }))
      mockIntegrationDetails()
      mountView()
      await flushUi()
      await openSavedScopeTab('settings')
      editPreviewRoot('9')
      const put = holdSavedScopeResponse()
      findButton('保存变更')!.click()
      await flushUi()

      mockIntegrationDetails()
      findIntegrationButton(other.name)!.click()
      await flushUi()
      if (returnToSaved) {
        mockIntegrationDetails()
        findIntegrationButton(initial.name)!.click()
        await flushUi()
      }
      const current = returnToSaved ? initial : other
      await openSavedScopeTab('settings')
      const newerDraft = editPreviewRoot('12')
      const sync = await openSavedScopeTab('sync')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({
        integrationId: current.id,
        integrationName: current.name,
        wouldCreateAccounts: 8,
      })))
      const previewButton = findButton('预览同步')!
      expect(previewButton.disabled).toBe(true)
      previewButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi()
      expect(apiFetchMock).toHaveBeenLastCalledWith(`${savedScopeListPath}/${current.id}/sync/preview`, { method: 'POST' })
      const card = syncPreviewSection()
      expect(card.textContent).toContain('预计新增目录账号记录 8')

      const callCount = apiFetchMock.mock.calls.length
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [saved, other] } }))
      put.resolve(createJsonResponse({ ok: true, data: { integration: saved } }))
      await flushUi(16)
      expect(card.isConnected).toBe(!returnToSaved)
      expect(sync.textContent?.includes('预计新增目录账号记录 8')).toBe(!returnToSaved)
      expect(findIntegrationButton(current.name)?.classList.contains('directory-admin__item--active')).toBe(true)
      expect(newerDraft.value).toBe('12')
      expect(container!.textContent).not.toContain('目录集成已更新')
      expect(apiFetchMock.mock.calls.slice(callCount)).toEqual([[savedScopeListPath]])
    })

    it.each([
      { navigation: 'switching integration', previous: 'success' },
      { navigation: 'reopening the same integration', previous: 'failure' },
      { navigation: 'switching integration', previous: 'network error' },
    ])('ignores a late preview $previous after $navigation', async ({ navigation, previous }) => {
      const initial = createIntegration()
      const other = createIntegration({ id: 'dir-2', name: 'Second directory' })
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [initial, other] } }))
      mockIntegrationDetails()
      mountView()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi()
      let finishOld!: (response: ReturnType<typeof createJsonResponse>) => void
      let rejectOld!: (error: Error) => void
      apiFetchMock.mockReturnValueOnce(new Promise((resolve, reject) => {
        finishOld = resolve
        rejectOld = reject
      }))
      findButton('预览同步')!.click()
      await flushUi()
      const next = navigation === 'switching integration' ? other : initial
      if (next === initial) {
        findButton('新建集成')!.click()
        await flushUi()
      }
      mockIntegrationDetails()
      findIntegrationButton(next.name)!.click()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi()

      let finishCurrent!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finishCurrent = resolve }))
      expect(findButton('预览同步')?.disabled).toBe(false)
      findButton('预览同步')!.click()
      await flushUi()
      if (previous === 'network error') rejectOld(new Error('先前预览失败'))
      else finishOld(previous === 'success' ? createJsonResponse(createPreviewPayload()) : createApiErrorResponse('先前预览失败'))
      await flushUi()
      expect(container!.textContent).toContain('同步预览生成中')
      expect(container!.textContent).not.toContain('先前预览失败')
      expect(container!.textContent).not.toContain('同步预览已生成')
      finishCurrent(createJsonResponse(createPreviewPayload({ integrationId: next.id, integrationName: next.name, wouldCreateAccounts: 8 })))
      await flushUi()
      expect(container!.textContent).toContain('预计新增目录账号记录 8')
    })

    it('preview 409 (DIRECTORY_SYNC_IN_PROGRESS, #4049) shows 已有同步在进行中 with the active runId, not the raw error', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createSyncInProgressResponse('run-lease-9'))

      mountView()
      await flushUi()

      findButton('预览同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(container?.textContent).toContain('已有同步在进行中（运行 run-lease-9）')
      expect(container?.textContent).not.toContain('A directory sync is already running')
    })

    it('后台同步 POSTs {async:true} (exact body), skips the confirm for manual_only, and enters the polling state', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(
        { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
        202,
      ))
      apiFetchMock.mockResolvedValue(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

      mountView()
      await flushUi()

      findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(confirmSpy).not.toHaveBeenCalled()
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/sync',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ async: true }) }),
      )
      expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')
      // Both sync triggers lock while a background run is being tracked.
      expect(findButton('手动同步')?.disabled).toBe(true)
      expect(findButton('后台同步中...')?.disabled).toBe(true)

      confirmSpy.mockRestore()
    })

    it('async 409 (DIRECTORY_SYNC_IN_PROGRESS) shows 已有同步在进行中 with the active runId and does NOT start polling', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createSyncInProgressResponse('run-lease-2'))

      mountView()
      await flushUi()

      findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(container?.textContent).toContain('已有同步在进行中（运行 run-lease-2）')
      expect(container?.textContent).not.toContain('A directory sync is already running')
      expect(container?.textContent).not.toContain('后台同步进行中')
    })

    it('手动同步 409 (DirectorySyncInProgressError) shows 已有同步在进行中 with the active runId, not a generic 目录同步失败', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createSyncInProgressResponse('run-lease-7'))

      mountView()
      await flushUi()

      findButton('手动同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(container?.textContent).toContain('已有同步在进行中（运行 run-lease-7）')
      expect(container?.textContent).not.toContain('A directory sync is already running')
      expect(container?.textContent).not.toContain('目录同步失败')
      // busy resets on the benign-lease-refusal path, so the trigger is re-enabled (not a dead form).
      expect(findButton('手动同步')?.disabled).toBe(false)
    })

    it('shows Chinese when a manual directory sync exceeds the account batch capacity', async () => {
      mockInitialLoad(createIntegration())
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({
        ok: false,
        error: {
          code: 'USER_ACCESS_BATCH_CAPACITY_EXCEEDED',
          message: 'This batch is over the account limit',
        },
      }, 409))
      mountView()
      await flushUi()
      findButton('手动同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)
      const status = container!.querySelector('.directory-admin__status')
      expect(status?.textContent?.trim()).toBe('这次操作涉及的账号数超过单次允许的上限，重试不会成功。请拆分成较小的批次，或联系系统管理员。')
      expect(status?.textContent).toContain('重试不会成功')
      expect(status?.textContent).not.toContain('This batch is over the account limit')
    })

    it('auto-admission FAIL-SAFE: warns that async discards one-time temp-password packets; declining sends no request', async () => {
      mockInitialLoad(createIntegration({ config: autoAdmissionConfig }))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))

      mountView()
      await flushUi()

      findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(confirmSpy).toHaveBeenCalledWith(
        expect.stringMatching(/一次性临时密码.*丢弃.*手动同步/),
        '后台同步将丢弃临时凭据',
        expect.objectContaining({ type: 'warning' }),
      )
      expect(apiFetchMock).not.toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/sync',
        expect.anything(),
      )

      confirmSpy.mockRestore()
    })

    it('auto-admission FAIL-SAFE: confirming proceeds with the async POST', async () => {
      mockInitialLoad(createIntegration({ config: autoAdmissionConfig }))
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(
        { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
        202,
      ))
      apiFetchMock.mockResolvedValue(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
      const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

      mountView()
      await flushUi()

      findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)

      expect(confirmSpy).toHaveBeenCalled()
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/admin/directory/integrations/dir-1/sync',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ async: true }) }),
      )
      expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')

      confirmSpy.mockRestore()
    })

    it('continues polling the accepted run after saving the same integration', async () => {
      vi.useFakeTimers()
      try {
        const integrationsPath = '/api/admin/directory/integrations'
        const runsPath = `${integrationsPath}/dir-1/runs?page=1&pageSize=10`
        const integration = createIntegration()
        const saved = createIntegration({ name: 'Updated directory' })
        const running = createRunsPayload([createBackgroundRun('running')])
        const completed = createRunsPayload([createBackgroundRun('completed')])
        mockInitialLoad(integration)
        apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: integration.id } }, 202))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(running))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integration: saved } }))
        mockInitialLoad(saved, running)
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(completed))
        mockInitialLoad(saved, completed)

        mountView()
        await flushUi()
        container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
        await flushUi()
        findButton('后台同步')!.click()
        await flushUi()
        expect(container!.textContent).toContain('后台同步进行中（运行 run-bg-1）')

        container!.querySelector<HTMLButtonElement>('#directory-tab-settings')!.click()
        await flushUi()
        const input = container!.querySelector<HTMLInputElement>('input[placeholder="例如 DingTalk CN"]')!
        input.value = saved.name
        input.dispatchEvent(new Event('input', { bubbles: true }))
        const saveIndex = apiFetchMock.mock.calls.length
        findButton('保存变更')!.click()
        await flushUi(16)
        expect(apiFetchMock.mock.calls.slice(saveIndex, saveIndex + 3)).toEqual([
          [`${integrationsPath}/dir-1`, expect.objectContaining({ method: 'PUT' })],
          [integrationsPath],
          [runsPath],
        ])
        expect(findIntegrationButton(saved.name)?.classList.contains('directory-admin__item--active')).toBe(true)
        container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
        await flushUi()
        expect(container!.textContent).toContain('后台同步进行中（运行 run-bg-1）')
        const nextPoll = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(8)
        expect(apiFetchMock.mock.calls[nextPoll]).toEqual([runsPath])
        expect(container!.textContent).toContain('后台同步已完成（运行 run-bg-1）')
      } finally {
        vi.useRealTimers()
      }
    })

    it('polls every 5s while running, stops at terminal completed, renders the summary, refreshes panels, and leaks no timer', async () => {
      vi.useFakeTimers()
      try {
        const completedStats = {
          accountsSynced: 99,
          departmentsSynced: 13,
          pendingCount: 3,
          linkedCount: 89,
          accountsCreatedCount: 4,
          accountsUpdatedCount: 95,
          accountsDeactivatedCount: 2,
          autoAdmittedCount: 2,
        }
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([
          createBackgroundRun('completed', { stats: completedStats }),
        ])))
        mockPostSyncRefresh(createRunsPayload([createBackgroundRun('completed', { stats: completedStats })]))

        mountView()
        await flushUi()
        expect(runsCallCount()).toBe(1) // initial loadRuns only

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(runsCallCount()).toBe(2) // first poll fires immediately after the 202
        expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')

        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(4)
        expect(runsCallCount()).toBe(3) // still running → kept polling
        expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')

        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(8)
        // terminal poll + the post-sync refresh's loadRuns
        expect(runsCallCount()).toBe(5)
        expect(container?.textContent).toContain('后台同步已完成（运行 run-bg-1）')
        const status = container!.querySelector('.directory-admin > .directory-admin__status')?.textContent
        expect(status).toContain('目录账号记录：新增 4 · 同步已有 95（含资料未变） · 转为停用 2')
        expect(status).toContain('自动准入 2 位成员（后台同步不返回一次性临时凭据）')
        // Post-terminal refresh hit the surrounding panels too (integrations reloaded).
        expect(
          apiFetchMock.mock.calls.filter(([path]) => path === '/api/admin/directory/integrations').length,
        ).toBe(2)
        expect(container?.textContent).not.toContain('后台同步进行中')

        // TIMER-LEAK TRIPWIRE: after terminal, NO further fetch of any kind may happen.
        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    it('stops polling at terminal failed and surfaces the run errorMessage', async () => {
      vi.useFakeTimers()
      try {
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([
          createBackgroundRun('failed', { errorMessage: '钉钉接口超时' }),
        ])))
        mockPostSyncRefresh(createRunsPayload([createBackgroundRun('failed', { errorMessage: '钉钉接口超时' })]))

        mountView()
        await flushUi()

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)

        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(8)

        expect(container?.textContent).toContain('后台同步失败（运行 run-bg-1）：钉钉接口超时')

        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    // B1 rework (owner P2 on #4498): the backend now ends a freeze-aborted run as
    // status='aborted' with error_message NULL. The old terminal branch was a BLOCKLIST
    // ("not running, not failed, no errorMessage ⇒ 后台同步已完成"), so this deliberate
    // abort — nothing synced, the source is frozen by an active org transfer — was shown
    // to the admin as SUCCESS. Nobody retries a success, and the message never self-corrects.
    it('stops polling at terminal aborted and says the sync was ABORTED by an active org transfer — never the success line', async () => {
      vi.useFakeTimers()
      try {
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        // Exactly what markSyncAbortedByFreeze leaves behind: 'aborted', errorMessage NULL,
        // no stats (the apply rolled back). The abortReason/transferId live in the run's
        // `meta`, which the /runs payload this view reads does not carry.
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([
          createBackgroundRun('aborted'),
        ])))
        mockPostSyncRefresh(createRunsPayload([createBackgroundRun('aborted')]))

        mountView()
        await flushUi()

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)

        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(8)

        // The surfaced message tells the operator (a) it was aborted, (b) why — an active org
        // transfer froze the source, (c) that nothing was written, (d) the resolution.
        expect(container?.textContent).toContain('后台同步已中止（运行 run-bg-1）')
        expect(container?.textContent).toContain('正被进行中的组织迁移冻结')
        expect(container?.textContent).toContain('未写入任何数据')
        expect(container?.textContent).toContain('请先完成或取消该迁移')
        // THE REGRESSION ITSELF: an aborted run must never render as a completed one.
        expect(container?.textContent).not.toContain('后台同步已完成')

        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    // B1 rework fail-safe: the success branch is an ALLOWLIST on 'completed'. Any terminal
    // status this build does not recognise — a future backend state, a typo, a replayed old
    // row — must fall through to the "cannot confirm" line, never to 后台同步已完成.
    it('an UNRECOGNISED terminal status must not take the success branch (fail-safe default)', async () => {
      vi.useFakeTimers()
      try {
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        // Deliberately a status no branch knows about, carrying the exact shape the old
        // blocklist treated as success: not running, not failed, errorMessage NULL.
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([
          createBackgroundRun('quarantined_by_future_backend'),
        ])))
        mockPostSyncRefresh(createRunsPayload([createBackgroundRun('quarantined_by_future_backend')]))

        mountView()
        await flushUi()

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)

        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(8)

        // Non-vacuous: assert the fail-safe line is actually surfaced, not merely that the
        // success line is absent (an empty status would satisfy absence alone).
        expect(container?.textContent).toContain('后台同步以未识别的终态结束（运行 run-bg-1，状态 quarantined_by_future_backend）')
        expect(container?.textContent).toContain('无法确认是否成功')
        expect(container?.textContent).not.toContain('后台同步已完成')

        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    it('clears the poll timer on unmount — no fetch ever fires after the view is gone', async () => {
      vi.useFakeTimers()
      try {
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValue(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))

        mountView()
        await flushUi()

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(runsCallCount()).toBe(2) // initial + immediate first poll

        app!.unmount()
        app = null

        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    // Gate P2-1 (adversarial review of #4069): the existing unmount test above settles the poll's
    // /runs GET BEFORE unmounting, so it never exercises the race the `runPollToken` check exists
    // for — a GET that is still in flight when the poll is torn down. Deleting
    // `if (token !== runPollToken) return` in pollAsyncRun leaves all other tests green; this one
    // pins the exact zombie-continuation failure mode described in the review.
    it('a poll GET still in flight when switching integration must not resurrect the loop for the OLD integration (kills a deleted runPollToken check)', async () => {
      vi.useFakeTimers()
      try {
        const integrationA = createIntegration()
        const integrationB = createIntegration({ id: 'dir-2', name: 'DingTalk CN 2', corpId: 'dingcorp-2' })

        apiFetchMock
          .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [integrationA, integrationB] } }))
          .mockResolvedValueOnce(createJsonResponse(createRunsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
          .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))

        mountView()
        await flushUi()

        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        // The poll's first /runs GET is deliberately left unresolved — it is still "in flight"
        // when we switch integration below.
        let resolveStalePoll: (value: unknown) => void = () => {}
        const stalePoll = new Promise((resolve) => { resolveStalePoll = resolve })
        apiFetchMock.mockImplementationOnce(() => stalePoll)

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')

        // Switch to a second integration WHILE the poll GET above is still pending.
        apiFetchMock
          .mockResolvedValueOnce(createJsonResponse(createRunsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-2' })))
          .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
        findIntegrationButton('DingTalk CN 2')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(container?.textContent).not.toContain('后台同步进行中')

        const callCountBeforeStaleResolve = apiFetchMock.mock.calls.length

        // NOW the stale GET resolves — with a TERMINAL run belonging to the OLD integration A.
        resolveStalePoll(createJsonResponse(createRunsPayload([
          createBackgroundRun('completed', { stats: { accountsSynced: 777 } }),
        ])))
        await flushUi(8)

        // Must NOT write A's stale runs into the (now-B) panel.
        expect(container?.textContent).not.toContain('777')
        // Must NOT call refreshAfterDirectorySync(A) — that would fire ~6 more fetches.
        expect(apiFetchMock.mock.calls.length).toBe(callCountBeforeStaleResolve)

        // Must NOT re-arm the timer either (terminal branch shouldn't, but pin it explicitly).
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(callCountBeforeStaleResolve)
      } finally {
        vi.useRealTimers()
      }
    })

    // Gate P2-2 (adversarial review of #4069): both integration-switch hygiene lines added at the
    // top of selectIntegration (stop the OLD poll, clear the OLD preview) are individually
    // deletable with the rest of the suite green. One test, two independent assertions — either
    // deleted line turns a different assertion below RED.
    async function openPreviewAndStartRunning() {
      mockInitialLoad(createIntegration())
      mountView()
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi(4)
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      findButton('预览同步')!.click()
      await flushUi(8)
      expect(findButton('重新预览')?.disabled).toBe(false)
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(
        { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } }, 202))
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
      findButton('后台同步')!.click()
      await flushUi(8)
      expect(container!.textContent).toContain('后台同步进行中（运行 run-bg-1）')
      expect(findButton('预览同步')?.disabled).toBe(true)
    }

    function previewPosts() {
      return apiFetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/directory/integrations/dir-1/sync/preview' && init?.method === 'POST').length
    }

    async function holdLaunchBeforeReceipt() {
      mockInitialLoad(createIntegration())
      mountView()
      await flushUi(8)
      container!.querySelector<HTMLButtonElement>('#directory-tab-sync')!.click()
      await flushUi(4)
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      findButton('预览同步')!.click()
      await flushUi(8)
      let settle!: (response: ReturnType<typeof createJsonResponse>) => void
      apiFetchMock.mockReturnValueOnce(new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { settle = resolve }))
      findButton('后台同步')!.click()
      await flushUi(8)
      expect(findButton('启动中...')?.disabled).toBe(true)
      return settle
    }

    it('locks both preview controls only after issuing a background sync request and unlocks on refusal', async () => {
      const settle = await holdLaunchBeforeReceipt()
      const primary = findButton('预览同步')!
      const card = findButton('重新预览')!
      const during = [primary.disabled, card.disabled]
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      card.click()
      await flushUi(8)
      const previewCountBeforeReply = previewPosts()
      settle(createJsonResponse({ ok: false, error: { code: 'TEMPORARY', message: '测试：尚未受理' } }, 503))
      await flushUi(8)
      expect(container!.textContent).toContain('测试：尚未受理')
      expect([findButton('预览同步')!.disabled, findButton('重新预览')!.disabled]).toEqual([false, false])
      expect({ during, previewCountBeforeReply }).toEqual({ during: [true, true], previewCountBeforeReply: 1 })
    })

    it('ignores a delivered preview event during a background launch before its accepted run id exists', async () => {
      const settle = await holdLaunchBeforeReceipt()
      apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload()))
      findButton('重新预览')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushUi(8)
      const previewCountBeforeReply = previewPosts()
      settle(createJsonResponse({ ok: false, error: { code: 'TEMPORARY', message: '测试：尚未受理' } }, 503))
      await flushUi(8)
      expect(findButton('重新预览')).toBeTruthy()
      expect(previewCountBeforeReply).toBe(1)
    })


    it('known running sync keeps the card preview disabled and sends no extra POST on an ordinary click', async () => {
      vi.useFakeTimers()
      try {
        await openPreviewAndStartRunning()
        const button = findButton('重新预览')!
        expect(previewPosts()).toBe(1)
        apiFetchMock.mockResolvedValue(createSyncInProgressResponse('run-bg-1'))
        const disabled = button.disabled
        button.click()
        await flushUi(8)
        expect({ disabled, requests: previewPosts() }).toEqual({ disabled: true, requests: 1 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('known running sync also guards an already queued preview event and restores normal preview after polling ends', async () => {
      vi.useFakeTimers()
      try {
        await openPreviewAndStartRunning()
        apiFetchMock.mockResolvedValue(createSyncInProgressResponse('run-bg-1'))
        findButton('重新预览')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(previewPosts()).toBe(1)
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('completed')])))
        mockPostSyncRefresh(createRunsPayload([createBackgroundRun('completed')]))
        await vi.advanceTimersByTimeAsync(5000)
        await flushUi(12)
        const primary = findButton('预览同步')!
        expect(primary.disabled).toBe(false)
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ wouldCreateAccounts: 2 })))
        primary.click()
        await flushUi(8)
        expect(previewPosts()).toBe(2)
        expect(findButton('重新预览')?.disabled).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    })

    it('switching to a second integration mid-poll stops the OLD poll and clears the OLD preview card', async () => {
      vi.useFakeTimers()
      try {
        const integrationA = createIntegration()
        const integrationB = createIntegration({ id: 'dir-2', name: 'DingTalk CN 2', corpId: 'dingcorp-2' })

        apiFetchMock
          .mockResolvedValueOnce(createJsonResponse({ ok: true, data: { items: [integrationA, integrationB] } }))
          .mockResolvedValueOnce(createJsonResponse(createRunsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload()))
          .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))

        mountView()
        await flushUi()

        // Render a preview card for A (the footer 预览同步 button, not gated on pollingRunId yet).
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createPreviewPayload({ wouldCreateAccounts: 3 })))
        findButton('预览同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(container?.textContent).toContain('预计新增目录账号记录 3')

        // Start a background poll for A too (independent of the preview).
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))
        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)
        expect(container?.textContent).toContain('后台同步进行中（运行 run-bg-1）')

        // Switch to B.
        apiFetchMock
          .mockResolvedValueOnce(createJsonResponse(createRunsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createScheduleSnapshotPayload({ integrationId: 'dir-2' })))
          .mockResolvedValueOnce(createJsonResponse(createAlertListPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createReviewItemsPayload([])))
          .mockResolvedValueOnce(createJsonResponse(createAccountListPayload([])))
        findIntegrationButton('DingTalk CN 2')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)

        // Preview hygiene: A's stale preview card must not render under B's header.
        expect(container?.textContent).not.toContain('预计新增目录账号记录 3')
        expect(container?.textContent).not.toContain('同步预览（dry-run）')

        // Poll hygiene: the OLD poll must not keep firing against A after the switch.
        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(10_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    // Gate P3-1 (adversarial review of #4069, author-flagged): a crashed worker with the
    // scheduler disabled leaves a run row 'running' forever, and this tab locks its own
    // sync/preview buttons on pollingRunId — the very action that would reclaim the lease —
    // so it would otherwise poll every 5s indefinitely. Bound it.
    it('stops polling after ~10 minutes if the run never reaches terminal, surfaces guidance, and unlocks the buttons', async () => {
      vi.useFakeTimers()
      try {
        mockInitialLoad(createIntegration())
        apiFetchMock.mockResolvedValueOnce(createJsonResponse(
          { ok: true, data: { accepted: true, runId: 'run-bg-1', integrationId: 'dir-1' } },
          202,
        ))
        apiFetchMock.mockResolvedValue(createJsonResponse(createRunsPayload([createBackgroundRun('running')])))

        mountView()
        await flushUi()

        findButton('后台同步')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flushUi(8)

        // Cross the 10-minute cap (120 ticks of the 5s interval would otherwise run forever).
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 5_000)
        await flushUi(8)

        expect(container?.textContent).toContain('已停止自动轮询')
        expect(container?.textContent).toContain('运行记录')
        expect(container?.textContent).not.toContain('后台同步进行中')
        expect(findButton('后台同步')?.disabled).toBe(false)

        const settledCallCount = apiFetchMock.mock.calls.length
        await vi.advanceTimersByTimeAsync(30_000)
        await flushUi(4)
        expect(apiFetchMock.mock.calls.length).toBe(settledCallCount)
      } finally {
        vi.useRealTimers()
      }
    })

    it('renders R5 per-run change stats (#4054 keys) when present and omits them for pre-R5 runs', async () => {
      mockInitialLoad(createIntegration(), createRunsPayload([
        {
          id: 'run-new',
          status: 'completed',
          startedAt: '2026-07-10T01:00:00.000Z',
          finishedAt: '2026-07-10T01:05:00.000Z',
          errorMessage: null,
          stats: {
            accountsSynced: 99,
            departmentsSynced: 13,
            pendingCount: 3,
            linkedCount: 89,
            accountsCreatedCount: 5,
            accountsUpdatedCount: 94,
            accountsDeactivatedCount: 2,
            departmentsCreatedCount: 1,
            departmentsUpdatedCount: 12,
            departmentsDeactivatedCount: 0,
            managerCount: 6,
            linkedManagerCount: 5,
            managerCoverage: 0.8333333333333334,
            durationMs: 4230,
          },
        },
        {
          id: 'run-old',
          status: 'completed',
          startedAt: '2026-07-09T01:00:00.000Z',
          finishedAt: '2026-07-09T01:05:00.000Z',
          errorMessage: null,
          stats: {
            accountsSynced: 98,
            departmentsSynced: 12,
            pendingCount: 4,
            linkedCount: 88,
          },
        },
      ]))

      mountView()
      await flushUi()

      const runCards = Array.from(container!.querySelectorAll('.directory-admin__run'))
      expect(runCards.length).toBe(2)

      const newCard = runCards[0].textContent ?? ''
      expect(newCard).toContain('目录账号记录：新增 5 · 同步已有 94（含资料未变） · 转为停用 2')
      expect(newCard).toContain('目录部门记录：新增 1 · 同步已有 12（含资料未变） · 转为停用 0')
      expect(newCard).toContain('主管绑定覆盖 83%（5/6）')
      expect(newCard).toContain('耗时 4.2s')

      // Pre-R5 run: keys ABSENT — the change-summary lines must not render at all
      // (an all-zero "this run changed nothing" line would be a lie).
      const oldCard = runCards[1].textContent ?? ''
      expect(oldCard).toContain('目录账号 98')
      expect(oldCard).not.toContain('目录账号记录：')
      expect(oldCard).not.toContain('目录部门记录：')
      expect(oldCard).not.toContain('主管绑定覆盖')
      expect(oldCard).not.toContain('耗时')
    })

    it('reports only supplied directory record counters without inventing changes to local users', async () => {
      mockInitialLoad(createIntegration(), createRunsPayload([createBackgroundRun('completed', {
        stats: {
          accountsCreatedCount: '0',
          accountsUpdatedCount: 4,
          accountsDeactivatedCount: null,
          departmentsCreatedCount: false,
          departmentsUpdatedCount: 'unknown',
          departmentsDeactivatedCount: 1,
        },
      })]))
      mountView()
      await flushUi()
      const lines = Array.from(container!.querySelectorAll('.directory-admin__run > p'), row => row.textContent?.trim())
      expect(lines.filter(line => line?.startsWith('目录账号记录：') || line?.startsWith('目录部门记录：'))).toEqual([
        '目录账号记录：新增 0 · 同步已有 4（含资料未变）',
        '目录部门记录：转为停用 1',
      ])
    })
  })

  describe('directory save response ownership', () => {
    const base = '/api/admin/directory/integrations'
    const first = createIntegration({ id: 'dir-a', name: 'Alpha' })
    const second = createIntegration({ id: 'dir-b', name: 'Beta' })
    const saved = { ...first, name: 'Saved Alpha' }
    const created = createIntegration({ id: 'dir-new', name: 'Created' })
    const data = (value: unknown) => createJsonResponse({ ok: true, data: value })

    function delayed() {
      let finish!: (response: ReturnType<typeof createJsonResponse>) => void
      const response = new Promise<ReturnType<typeof createJsonResponse>>((resolve) => { finish = resolve })
      return { response, finish }
    }

    async function mountSettings() {
      window.history.replaceState({}, '', '/admin/directory?tab=settings')
      app = createApp(DirectoryManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(16)
    }

    function press(label: string) {
      const button = [...container!.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
      expect(button?.disabled, label).toBe(false)
      button!.click()
    }

    function select(name: string) {
      const button = [...container!.querySelectorAll<HTMLButtonElement>('.directory-admin__item')]
        .find((item) => item.textContent?.includes(`用途：${name}`))
      expect(button?.disabled, name).toBe(false)
      button!.click()
    }

    function field(placeholder = '例如 DingTalk CN') {
      return container!.querySelector<HTMLInputElement>(`[data-testid="directory-connection-settings"] input[placeholder="${placeholder}"]`)!
    }

    function edit(value: string, placeholder?: string) {
      const input = field(placeholder)
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }

    function editor() {
      return [container!.querySelector('.directory-admin__item--active span')?.textContent?.trim(), field().value]
    }

    it.each([
      { newDraft: false, missing: false }, { newDraft: true, missing: false },
      { newDraft: false, missing: true }, { newDraft: true, missing: true },
    ])('retries a post-create list without writing or taking over a draft: newDraft=$newDraft missing=$missing', async ({ newDraft, missing }) => {
      const writes: string[] = []
      let needsFailure = true
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method) {
          writes.push(`${options.method} ${path}`)
          return data({ integration: created })
        }
        if (path === base && writes.length && needsFailure) {
          needsFailure = false
          return missing ? data({ items: [first] }) : createApiErrorResponse('list unavailable')
        }
        return data({ items: path === base ? (writes.length ? [first, created] : [first]) : [], total: 0 })
      })
      await mountSettings()
      press('新建集成')
      await flushUi()
      edit(created.name)
      for (const placeholder of ['dingxxxx', '填写企业应用 appKey', '创建必填，更新可留空']) edit('fixture', placeholder)
      await nextTick()
      press('创建集成')
      await flushUi(16)
      if (newDraft) {
        press('新建集成')
        await flushUi()
        edit('keep this new draft')
      } else {
        const save = container!.querySelector<HTMLButtonElement>('.directory-admin__footer button')!
        expect(save.textContent).not.toContain('创建集成')
        expect(save.disabled).toBe(true)
      }
      press('重试加载集成')
      await flushUi(16)
      expect(editor()).toEqual(newDraft ? [undefined, 'keep this new draft'] : ['用途：Created', 'Created'])
      expect(writes).toEqual([`POST ${base}`])
    })

    it.each([
      { changed: 'name', edited: false }, { changed: 'name', edited: true },
      { changed: 'root department', edited: false }, { changed: 'root department', edited: true },
    ])('reconciles a returned editor after a confirmed save; $changed edited=$edited', async ({ changed, edited }) => {
      const returned = changed === 'name' ? saved : { ...first, config: { ...first.config, rootDepartmentId: '9' } }
      const placeholder = changed === 'name' ? '例如 DingTalk CN' : '默认 1'
      const value = changed === 'name' ? returned.name : returned.config.rootDepartmentId
      const put = delayed()
      const writes: Array<{ name: string; rootDepartmentId: string }> = []
      let confirmed = false
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          const payload = JSON.parse(options.body!)
          writes.push({ name: payload.name, rootDepartmentId: payload.rootDepartmentId })
          return put.response
        }
        return data({ items: path === base ? [confirmed ? returned : first, second] : [], total: 0 })
      })
      await mountSettings()
      edit(value, placeholder)
      await nextTick()
      press('保存变更')
      await flushUi()
      select(second.name)
      await flushUi()
      select(first.name)
      await flushUi()
      if (edited) edit('New local edit')
      confirmed = true
      put.finish(data({ integration: returned }))
      await flushUi(16)
      const expectedWrite = { name: returned.name, rootDepartmentId: returned.config.rootDepartmentId }
      if (edited) {
        expect(field().value).toBe('New local edit')
        if (changed === 'root department') expect(field(placeholder).value).toBe('1')
        expect(container!.textContent).toContain('此表单基于已被替换的版本')
        expect(container!.querySelector('[role="alert"]')?.classList.contains('directory-admin__status--error')).toBe(true)
        const saveButton = [...container!.querySelectorAll('button')].find((item) => item.textContent?.trim() === '保存变更')!
        expect(saveButton.disabled).toBe(true)
        saveButton.click()
        await flushUi()
        expect(writes).toEqual([expectedWrite])
        select(returned.name)
        await flushUi()
      } else {
        expect(field(placeholder).value).toBe(value)
        expect(container!.textContent).toContain('目录集成已更新')
      }
      expect(field(placeholder).value).toBe(value)
      press('保存变更')
      await flushUi(16)
      expect(writes).toEqual([expectedWrite, expectedWrite])
    })

    it('keeps the editor saveable after saving identity display names', async () => {
      let identitySaved = false
      const named = { ...first, config: { ...first.config, corpName: 'Synthetic Corp', appName: 'Synthetic App' } }
      const writes: string[] = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method) {
          writes.push(`${options.method} ${path}`)
          identitySaved = true
          return data({ integration: named })
        }
        return data({ items: path === base ? [identitySaved ? named : first] : [], total: 0 })
      })
      await mountSettings()
      edit('Synthetic Corp', '填写已确认的企业名称')
      edit('Synthetic App', '填写已确认的应用名称')
      await flushUi()
      press('仅保存展示名称')
      await flushUi(20)
      expect(writes).toEqual([`PUT ${base}/dir-a/identity`])
      expect(field('填写已确认的企业名称').value).toBe('Synthetic Corp')
      expect(field('填写已确认的应用名称').value).toBe('Synthetic App')
      expect.soft(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(findButtonByLabel(container!, '保存变更')?.disabled).toBe(false)
    })

    it.each(['release', 'fail'] as const)('keeps a confirmed save fresh while its list refresh will %s', async (mode) => {
      const list = delayed()
      let puts = 0
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method === 'PUT') {
          puts += 1
          return data({ integration: saved })
        }
        if (path === base && puts > 0) return list.response
        return data({ items: path === base ? [first, second] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      edit('synthetic-secret-input', '创建必填，更新可留空')
      await nextTick()
      press('保存变更')
      await flushUi(16)
      const during = container!.textContent
      const secretDuring = field('创建必填，更新可留空').value
      list.finish(mode === 'release' ? data({ items: [saved, second], total: 2 }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect(puts).toBe(1)
      expect(during).toContain('目录集成已更新')
      expect.soft(during).not.toContain('此表单基于已被替换的版本')
      expect(secretDuring).toBe('')
      expect(field().value).toBe(saved.name)
      expect.soft(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(findButtonByLabel(container!, '保存变更')?.disabled).toBe(false)
      if (mode === 'fail') expect(container!.textContent).toContain('list unavailable')
    })

    it.each(['release', 'fail'] as const)('clears a confirmed secret before a name-only save: refresh %s', async (outcome) => {
      const list = delayed()
      const writes: Array<{ name: string; appSecret: string }> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          expect(path).toBe(`${base}/${first.id}`)
          writes.push(JSON.parse(options.body!))
          return data({ integration: { ...first, name: writes.at(-1)!.name } })
        }
        if (path === base && writes.length === 1) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit('synthetic-submitted-input', '创建必填，更新可留空')
      await nextTick()
      press('保存变更')
      await flushUi(16)
      list.finish(outcome === 'release' ? data({ items: [first] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect(writes).toHaveLength(1)
      expect(writes[0].appSecret).toBe('synthetic-submitted-input')
      expect.soft(field('创建必填，更新可留空').value).toBe('')
      expect.soft(container!.textContent).not.toContain('请先保存企业标识或凭据变更')
      expect.soft(findButtonByLabel(container!, '仅保存展示名称')?.disabled).toBe(false)
      edit('Name only')
      await nextTick()
      press('保存变更')
      await flushUi(16)
      expect(writes).toHaveLength(2)
      expect(writes[1].name).toBe('Name only')
      expect(writes[1].appSecret).toBe('')
    })

    it.each([
      ['', 'release'], ['', 'fail'],
      ['synthetic-submitted-input', 'release'], ['synthetic-submitted-input', 'fail'],
    ] as const)('retains a secret entered during PUT after submitting "%s": refresh %s', async (submitted, outcome) => {
      const put = delayed()
      const list = delayed()
      const writes: Array<{ appSecret: string }> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          expect(path).toBe(`${base}/${first.id}`)
          writes.push(JSON.parse(options.body!))
          return writes.length === 1 ? put.response : data({ integration: first })
        }
        if (path === base && writes.length === 1) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit(submitted, '创建必填，更新可留空')
      await nextTick()
      press('保存变更')
      await flushUi()
      expect(writes).toHaveLength(1)
      expect(writes[0].appSecret).toBe(submitted)
      edit('synthetic-pending-input', '创建必填，更新可留空')
      await nextTick()
      put.finish(data({ integration: first }))
      await flushUi(16)
      expect.soft(field('创建必填，更新可留空').value).toBe('synthetic-pending-input')
      list.finish(outcome === 'release' ? data({ items: [first] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect.soft(field('创建必填，更新可留空').value).toBe('synthetic-pending-input')
      expect(container!.textContent).toContain('请先保存企业标识或凭据变更')
      expect(findButtonByLabel(container!, '仅保存展示名称')?.disabled).toBe(true)
      press('保存变更')
      await flushUi(16)
      expect(writes).toHaveLength(2)
      expect(writes[1].appSecret).toBe('synthetic-pending-input')
    })

    it.each(['release', 'fail'] as const)('retains notification inputs through a main-form save: refresh %s', async (outcome) => {
      const list = delayed()
      const writes: Array<Record<string, unknown>> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          expect(path).toBe(`${base}/${first.id}`)
          writes.push(JSON.parse(options.body!))
          return data({ integration: saved })
        }
        if (path === base && writes.length) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      const agent = container!.querySelector<HTMLInputElement>('input[placeholder="不回显已保存值；仅系统管理员填写"]')!
      const user = container!.querySelector<HTMLInputElement>('input[placeholder="可选；填写后会发送测试工作通知"]')!
      setInput(agent, 'synthetic-pending-agent')
      setInput(user, 'synthetic-pending-user')
      edit(saved.name)
      await nextTick()
      press('保存变更')
      await flushUi(16)
      expect.soft(agent.value).toBe('synthetic-pending-agent')
      expect.soft(user.value).toBe('synthetic-pending-user')
      list.finish(outcome === 'release' ? data({ items: [saved] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect.soft(agent.value).toBe('synthetic-pending-agent')
      expect.soft(user.value).toBe('synthetic-pending-user')
      expect(field().value).toBe(saved.name)
      expect(writes).toHaveLength(1)
      expect(writes[0]).not.toHaveProperty('workNotificationAgentId')
      expect(writes[0]).not.toHaveProperty('workNotificationTestUserId')
    })

    it.each([
      ['', 'release'], ['', 'fail'],
      ['synthetic-submitted-input', 'release'], ['synthetic-submitted-input', 'fail'],
    ] as const)('preserves a name reverted during PUT after submitting secret "%s": refresh %s', async (submitted, outcome) => {
      const put = delayed()
      const list = delayed()
      let recoverList = false
      const writes: Array<{ name: string; appSecret: string }> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          expect(path).toBe(`${base}/${first.id}`)
          writes.push(JSON.parse(options.body!))
          return put.response
        }
        if (path === base && writes.length) return recoverList ? data({ items: [saved] }) : list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      edit(submitted, '创建必填，更新可留空')
      await nextTick()
      press('保存变更')
      await flushUi()
      expect(writes).toHaveLength(1)
      expect(writes[0].name).toBe(saved.name)
      expect(writes[0].appSecret).toBe(submitted)
      edit(first.name)
      await nextTick()
      put.finish(data({ integration: saved }))
      await flushUi(16)
      expect.soft(field().value).toBe(first.name)
      expect.soft(field('创建必填，更新可留空').value).toBe('')
      expect.soft(container!.textContent).toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(true)
      list.finish(outcome === 'release' ? data({ items: [saved] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect.soft(field().value).toBe(first.name)
      expect.soft(field('创建必填，更新可留空').value).toBe('')
      expect.soft(container!.textContent).toContain('此表单基于已被替换的版本')
      expect.soft(saveButton().disabled).toBe(true)
      saveButton().click()
      await flushUi()
      expect(writes).toHaveLength(1)
      if (outcome === 'fail') {
        recoverList = true
        press('重试加载集成')
        await flushUi(16)
        expect(field().value).toBe(first.name)
        expect(container!.textContent).toContain('此表单基于已被替换的版本')
        expect(saveButton().disabled).toBe(true)
        expect(writes).toHaveLength(1)
      }
      select(saved.name)
      await flushUi(16)
      expect(field().value).toBe(saved.name)
      expect(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(false)
    })

    function saveButton() {
      return container!.querySelector<HTMLButtonElement>('[data-testid="directory-connection-settings"] > .directory-admin__footer button')!
    }

    function listField(index = 0) {
      return container!.querySelectorAll<HTMLTextAreaElement>('[data-testid="directory-connection-settings"] textarea')[index]
    }

    function setInput(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }

    it.each([
      ['comma IDs', 'release'], ['comma IDs', 'fail'],
      ['empty root', 'release'], ['empty root', 'fail'],
      ['large page size', 'release'], ['large page size', 'fail'],
    ] as const)('keeps its own normalized save fresh: %s, refresh %s', async (input, outcome) => {
      const list = delayed()
      const initial = { ...first, config: { ...first.config, rootDepartmentId: '9' } }
      const confirmed = { ...initial, config: {
        ...initial.config,
        ...(input === 'comma IDs' ? { admissionDepartmentIds: ['101', '102'] } : {}),
        ...(input === 'empty root' ? { rootDepartmentId: '1' } : {}),
        ...(input === 'large page size' ? { pageSize: 100 } : {}),
      } }
      const writes: Array<{ admissionDepartmentIds: string[]; rootDepartmentId: string; pageSize: number }> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method) {
          expect(options.method).toBe('PUT')
          expect(path).toBe(`${base}/${first.id}`)
          writes.push(JSON.parse(options.body!))
          return data({ integration: confirmed })
        }
        if (path === base && writes.length) return list.response
        return data({ items: path === base ? [initial, second] : [], total: 0 })
      })
      await mountSettings()
      if (input === 'comma IDs') setInput(listField(), '101,102')
      else if (input === 'empty root') edit('', '默认 1')
      else setInput(container!.querySelector<HTMLInputElement>('[data-testid="directory-connection-settings"] input[type="number"]')!, '150')
      await nextTick()
      press('保存变更')
      await flushUi(16)
      expect.soft(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().textContent?.trim()).toBe('处理中...')
      expect(saveButton().disabled).toBe(true)
      expect(writes).toHaveLength(1)
      expect(writes[0].admissionDepartmentIds).toEqual(input === 'comma IDs' ? ['101', '102'] : [])
      expect(writes[0].rootDepartmentId).toBe(input === 'empty root' ? '1' : '9')
      expect(writes[0].pageSize).toBe(input === 'large page size' ? 150 : 50)
      list.finish(outcome === 'release' ? data({ items: [confirmed, second] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect.soft(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(false)
      expect(writes).toHaveLength(1)
      expect(listField().value).toBe(confirmed.config.admissionDepartmentIds.join('\n'))
      expect(field('默认 1').value).toBe(confirmed.config.rootDepartmentId)
      expect(container!.querySelector<HTMLInputElement>('[data-testid="directory-connection-settings"] input[type="number"]')!.value).toBe(String(confirmed.config.pageSize))
    })

    it.each([['103', '104'], ['102', '101']])('blocks a foreign ID replacement without writing: %s, %s', async (left, right) => {
      let replaced = false
      const foreign = { ...first, config: { ...first.config, admissionDepartmentIds: [left, right] } }
      const writes: string[] = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method) writes.push(options.method)
        return data({ items: path === base ? [replaced ? foreign : first] : [], total: 0 })
      })
      await mountSettings()
      setInput(listField(), '101,102')
      await nextTick()
      replaced = true
      press('刷新列表')
      await flushUi(16)
      expect(listField().value).toBe('101,102')
      expect(container!.textContent).toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(true)
      saveButton().click()
      await flushUi()
      expect(writes).toEqual([])
    })

    it.each([
      '创建必填，更新可留空',
      '不回显已保存值；仅系统管理员填写',
      '可选；填写后会发送测试工作通知',
    ])('retains a pending write-only input through an aligned refresh and a replacement: %s', async (placeholder) => {
      const aligned = { ...first, config: { ...first.config, rootDepartmentId: '9' } }
      const foreign = { ...first, config: { ...first.config, rootDepartmentId: '12' } }
      let current = first
      const writes: string[] = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method) writes.push(options.method)
        return data({ items: path === base ? [current] : [], total: 0 })
      })
      await mountSettings()
      edit('9', '默认 1')
      const pending = container!.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!
      setInput(pending, 'synthetic-unsent-input')
      await nextTick()
      current = aligned
      press('刷新列表')
      await flushUi(16)
      expect(pending.value).toBe('synthetic-unsent-input')
      expect(field('默认 1').value).toBe('9')
      expect(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(false)
      current = foreign
      press('刷新列表')
      await flushUi(16)
      expect.soft(pending.value).toBe('synthetic-unsent-input')
      expect.soft(field('默认 1').value).toBe('9')
      expect.soft(container!.textContent).toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(true)
      saveButton().click()
      await flushUi()
      expect(writes).toEqual([])
    })

    it.each([
      'admissionDepartmentIds', 'excludeDepartmentIds', 'memberGroupDepartmentIds',
      'memberGroupDefaultRoleIds', 'memberGroupDefaultNamespaces',
    ] as const)('compares %s in submitted order while preserving later text edits', async (key) => {
      const keys = ['admissionDepartmentIds', 'excludeDepartmentIds', 'memberGroupDepartmentIds', 'memberGroupDefaultRoleIds', 'memberGroupDefaultNamespaces']
      const put = delayed()
      const list = delayed()
      const confirmed = { ...first, config: { ...first.config, [key]: ['101', '102'] } }
      let puts = 0
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          puts += 1
          expect(JSON.parse(options.body!)[key]).toEqual(['101', '102'])
          return put.response
        }
        if (path === base && puts) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      const input = listField(keys.indexOf(key))
      setInput(input, '101\n102')
      await nextTick()
      press('保存变更')
      await flushUi()
      setInput(input, '101, 102,101')
      await nextTick()
      put.finish(data({ integration: confirmed }))
      await flushUi(16)
      expect.soft(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(input.value).toBe('101, 102,101')
      list.finish(data({ items: [confirmed] }))
      await flushUi(16)
      expect(input.value).toBe('101, 102,101')
      expect(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().disabled).toBe(false)
      expect(puts).toBe(1)
    })

    it.each(['release', 'fail'])('preserves edits made during PUT after a confirmed save: refresh %s', async (outcome) => {
      const put = delayed()
      const list = delayed()
      let puts = 0
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method === 'PUT') { puts += 1; return put.response }
        if (path === base && puts) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      await nextTick()
      press('保存变更')
      await flushUi()
      edit('Later local name')
      await nextTick()
      put.finish(data({ integration: saved }))
      await flushUi(16)
      edit('synthetic-later-input', '创建必填，更新可留空')
      await nextTick()
      list.finish(outcome === 'release' ? data({ items: [saved] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      expect.soft(field().value).toBe('Later local name')
      expect(field('创建必填，更新可留空').value).toBe('synthetic-later-input')
      expect(puts).toBe(1)
      expect(container!.textContent).toContain(outcome === 'fail' ? 'list unavailable' : '目录集成已更新')
      expect(container!.textContent).toContain('此表单基于已被替换的版本')
      expect(saveButton().textContent?.trim()).toBe('保存变更')
      expect(saveButton().disabled).toBe(true)
      saveButton().click()
      await flushUi()
      expect(puts).toBe(1)
    })

    it('preserves edits made during list refresh after a confirmed save', async () => {
      const put = delayed()
      const list = delayed()
      let puts = 0
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
        if (options?.method === 'PUT') { puts += 1; return put.response }
        if (path === base && puts) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      await nextTick()
      press('保存变更')
      await flushUi()
      await nextTick()
      put.finish(data({ integration: saved }))
      await flushUi(16)
      edit('Later local name')
      edit('synthetic-later-input', '创建必填，更新可留空')
      await nextTick()
      list.finish(data({ items: [saved] }))
      await flushUi(16)
      expect.soft(field().value).toBe('Later local name')
      expect(field('创建必填，更新可留空').value).toBe('synthetic-later-input')
      expect(puts).toBe(1)
      expect(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(saveButton().textContent?.trim()).toBe('保存变更')
      expect(saveButton().disabled).toBe(false)
    })

    it.each(['release', 'fail'])('adopts confirmed display names before another save after refresh %s', async (outcome) => {
      const list = delayed()
      const confirmed = { ...saved, config: { ...saved.config, corpName: 'Current Corp', appName: 'Current App' } }
      const writes: Array<Record<string, unknown>> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method === 'PUT') {
          writes.push(JSON.parse(options.body!))
          return data({ integration: confirmed })
        }
        if (path === base && writes.length) return list.response
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      await nextTick()
      press('保存变更')
      await flushUi(16)
      expect.soft(field('填写已确认的企业名称').value).toBe('Current Corp')
      expect.soft(field('填写已确认的应用名称').value).toBe('Current App')
      list.finish(outcome === 'release' ? data({ items: [confirmed] }) : createApiErrorResponse('list unavailable'))
      await flushUi(16)
      press('保存变更')
      await flushUi(16)
      expect(writes).toHaveLength(2)
      for (const body of writes) {
        expect(body).not.toHaveProperty('corpName')
        expect(body).not.toHaveProperty('appName')
      }
    })

    it('preserves unsaved inputs when a list refresh returns the same record', async () => {
      let reads = 0
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === base) reads += 1
        return data({ items: path === base ? [first] : [], total: 0 })
      })
      await mountSettings()
      edit('Unsaved local name')
      edit('9', '默认 1')
      await flushUi()
      press('刷新列表')
      await flushUi(16)
      expect(reads).toBe(2)
      expect(field().value).toBe('Unsaved local name')
      expect(field('默认 1').value).toBe('9')
      expect(container!.textContent).not.toContain('此表单基于已被替换的版本')
      expect(findButtonByLabel(container!, '保存变更')?.disabled).toBe(false)
    })

    it.each([
      ['switch', 'success'], ['switch', 'denied'],
      ['return', 'success'], ['return', 'denied'],
      ['new during refresh', 'success'],
    ])('keeps the new editor on %s after an earlier PUT: %s', async (navigation, result) => {
      const put = delayed()
      const refresh = delayed()
      let reads = 0
      const writes: Array<[string, string, string]> = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method) {
          writes.push([path, options.method, JSON.parse(options.body!).name])
          return put.response
        }
        if (path === base && ++reads > 1) return refresh.response
        return data({ items: path === base ? [first, second] : [], total: 0 })
      })
      await mountSettings()
      edit(saved.name)
      await nextTick()
      press('保存变更')
      await flushUi()
      const openingDraft = navigation === 'new during refresh'
      if (openingDraft) {
        put.finish(data({ integration: saved }))
        await flushUi()
        expect(reads).toBe(2)
        press('新建集成')
      } else {
        select(second.name)
        if (navigation === 'return') {
          await flushUi()
          select(first.name)
        }
      }
      await flushUi()
      edit('unsaved current label')
      await nextTick()
      if (!openingDraft) put.finish(result === 'success' ? data({ integration: saved }) : createApiErrorResponse('old refusal'))
      refresh.finish(data({ items: [saved, second] }))
      await flushUi(16)
      const expected = openingDraft ? undefined : `用途：${navigation === 'return' ? (result === 'success' ? saved.name : first.name) : second.name}`
      expect(editor()).toEqual([expected, 'unsaved current label'])
      expect(container!.querySelector('.directory-admin > .directory-admin__status--error')).toBeNull()
      expect(writes).toEqual([[`${base}/${first.id}`, 'PUT', saved.name]])
      expect(reads).toBe(result === 'success' ? 2 : 1)
      if (result === 'success') {
        select(saved.name)
        await flushUi()
        expect(field().value).toBe(saved.name)
      }
    })

    it.each([false, true])('chooses the created row once; switch during child reads: %s', async (switchDuringDetails) => {
      const details = delayed()
      const writes: string[] = []
      const accountReads: string[] = []
      apiFetchMock.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
        if (options?.method) {
          writes.push(`${options.method} ${path} ${JSON.parse(options.body!).name}`)
          return data({ integration: created })
        }
        if (path === base) return data({ items: writes.length ? [first, second, created] : [first, second] })
        if (path.includes('/accounts?')) {
          accountReads.push(path.split('/accounts?')[0])
          if (writes.length && accountReads.length === 2) return details.response
        }
        return data({ items: [], total: 0 })
      })
      await mountSettings()
      press('新建集成')
      await flushUi()
      edit(created.name)
      for (const placeholder of ['dingxxxx', '填写企业应用 appKey', '创建必填，更新可留空']) edit('fixture', placeholder)
      await nextTick()
      press('创建集成')
      await flushUi(16)
      expect(writes).toEqual([`POST ${base} ${created.name}`])
      expect(accountReads).toEqual([first, created].map((row) => `${base}/${row.id}`))
      expect(editor()).toEqual([`用途：${created.name}`, created.name])
      expect(findButtonByLabel(container!, '刷新列表')?.disabled).toBe(false)
      if (switchDuringDetails) {
        select(second.name)
        await flushUi()
        edit('unsaved Beta')
      }
      details.finish(data({ items: [], total: 0 }))
      await flushUi(16)
      expect(editor()).toEqual(switchDuringDetails ? ['用途：Beta', 'unsaved Beta'] : ['用途：Created', 'Created'])
    })
  })
})


describe('directory connection disable panel', () => {
  let app: App<Element>
  let root: HTMLDivElement
  beforeEach(() => {
    apiFetchMock.mockReset()
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(DirectoryConnectionDisablePanel, { integrationId: 'synthetic-integration' })
    app.mount(root)
  })
  afterEach(() => { app.unmount(); root.remove() })
  const button = (root: HTMLElement, label: string) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!
  it('does no IO on mount; preview is read-only and disable requires explicit confirmation', async () => {
    expect(apiFetchMock).not.toHaveBeenCalled()
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integrationCount: 1, disabledCount: 0 } }))
    button(root, '预览停用影响').click()
    await flushUi()
    expect(apiFetchMock.mock.calls).toEqual([['/api/admin/directory/integrations/synthetic-integration/disable-preview?scope=integration']])
    expect(button(root, '确认停用连接').disabled).toBe(true)
    const checkbox = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { disabled: true } }))
    button(root, '确认停用连接').click()
    await flushUi()
    expect(apiFetchMock).toHaveBeenLastCalledWith('/api/admin/directory/integrations/synthetic-integration/disable', {
      method: 'POST', body: JSON.stringify({ scope: 'integration' }),
    })
    expect(root.textContent).toContain('本地账号、成员权限和业务数据已保留')
    expect(root.textContent).toContain('登录授权未变更')
  })
  it('invalidates a preview when the scope changes', async () => {
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integrationCount: 1, disabledCount: 0 } }))
    button(root, '预览停用影响').click()
    await flushUi()
    const select = root.querySelector('select')!
    select.value = 'enterprise'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(button(root, '确认停用连接')).toBeUndefined()
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integrationCount: 2, disabledCount: 0 } }))
    button(root, '预览停用影响').click()
    await flushUi()
    expect(apiFetchMock).toHaveBeenLastCalledWith('/api/admin/directory/integrations/synthetic-integration/disable-preview?scope=enterprise')
    expect(root.textContent).toContain('涉及 2 个集成')
  })
  it.each(['shared', 'network', 'malformed-success'])('does not retry or falsely acknowledge a %s disable result', async (kind) => {
    apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: { integrationCount: 1, disabledCount: 0 } }))
    button(root, '预览停用影响').click()
    await flushUi()
    const checkbox = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    if (kind === 'shared') apiFetchMock.mockResolvedValueOnce(createJsonResponse({ error: { code: 'DIRECTORY_CONNECTION_APP_SHARED' } }, 409))
    else if (kind === 'network') apiFetchMock.mockRejectedValueOnce(new Error('synthetic network'))
    else apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: true, data: {} }))
    button(root, '确认停用连接').click()
    await flushUi()
    expect(root.textContent).not.toContain('钉钉连接已停用，本地账号')
    expect(root.textContent).toContain(kind === 'shared' ? '应用凭据被范围外的集成共用' : '无法确认停用结果')
    expect(apiFetchMock.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(1)
  })
  it.each([500, 403])('never presents a failed preview (%s) as success', async (status) => {
    apiFetchMock.mockResolvedValue(createJsonResponse({ error: { code: 'FAIL' } }, status))
    button(root, '预览停用影响').click()
    await flushUi()
    expect(root.textContent).toContain('无法预览停用影响')
    expect(button(root, '确认停用连接')).toBeUndefined()
  })
})
