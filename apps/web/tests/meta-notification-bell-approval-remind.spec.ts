/**
 * 催办站内通知 —— 通知中心铃铛里的显示与跳转。
 *
 * 服务端催办时写的通知不挂表、不挂记录，正文末行是审批详情路径。铃铛：
 *  - 显示时去掉路径行，只显示给人看的文字；
 *  - 点击时标已读并跳到审批详情，不发 navigate（不去多维表里找记录）；
 *  - 挂了表或记录的通知、末行不是审批路径的通知，照旧处理。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { routerKey } from 'vue-router'
import MetaNotificationBell from '../src/multitable/components/MetaNotificationBell.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { MetaRecordSubscriptionNotification } from '../src/multitable/types'
import { parseApprovalNotificationLink } from '../src/multitable/utils/approval-notification-link'

const ASSIGNMENT_ID = 'd5372dc2-21b7-4f09-b934-77cf48e9c7de'
const REMIND_TEXT = '【催办】发起人甲 提醒你处理审批「采购申请」（编号 AP-0001）'
const MERGED_TEXT = '采购：有 2 行待处理'
const MERGED_PATH = '/multitable/project%3Asheet/grid%201?batchRows=a.145f46c0-b547-45a2-9b42-386643d60d34'

function remindRow(overrides: Partial<MetaRecordSubscriptionNotification> = {}): MetaRecordSubscriptionNotification {
  return {
    id: 'n_remind',
    sheetId: '',
    recordId: '',
    userId: 'u1',
    eventType: 'notification.sent',
    actorId: 'u-req',
    revisionId: null,
    commentId: null,
    message: `${REMIND_TEXT}\n/approvals/apv_1`,
    createdAt: '2026-10-27T00:00:00Z',
    readAt: null,
    ...overrides,
  }
}

const flush = async () => { await nextTick(); await Promise.resolve(); await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); await nextTick() }

function createBell(apiClient: MultitableApiClient, onNavigate?: (p: unknown) => void) {
  return createApp({ render: () => h(MetaNotificationBell, { apiClient, ...(onNavigate ? { onNavigate } : {}) }) })
}

function mount(items: MetaRecordSubscriptionNotification[] | MultitableApiClient, options: { router?: { push: ReturnType<typeof vi.fn> } | null; onNavigate?: (p: unknown) => void } = {}) {
  const apiClient = Array.isArray(items) ? {
    listRecordSubscriptionNotifications: vi.fn(async () => items),
    getRecordSubscriptionUnreadCount: vi.fn(async () => items.filter((n) => !n.readAt).length),
    markRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    markAllRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
  } : items
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createBell(apiClient as never, options.onNavigate)
  if (options.router) app.provide(routerKey, options.router as never)
  app.mount(container)
  return { container, app, apiClient }
}

async function openPanel(container: HTMLElement) {
  await flush()
  container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
  await flush()
}

describe('parseApprovalNotificationLink', () => {
  it('accepts only an exact sheet-bound automation delivery as the final line', () => {
    const merged = { sheetId: 'project:sheet', message: MERGED_TEXT + '\n' + MERGED_PATH }
    expect(parseApprovalNotificationLink(remindRow(merged))).toEqual({ text: MERGED_TEXT, path: MERGED_PATH })
    for (const invalid of [
      { sheetId: '' }, { sheetId: 'another' }, { recordId: 'record' }, { eventType: 'record.updated' as const },
      { message: MERGED_PATH }, { message: merged.message + '\n后续正文' },
    ]) expect(parseApprovalNotificationLink(remindRow({ ...merged, ...invalid }))).toBeNull()
    for (const path of [
      MERGED_PATH + '&mode=edit', MERGED_PATH + '#fragment', MERGED_PATH + ' ', MERGED_PATH + '&batchRows=another',
      MERGED_PATH.replace('a.', ''), MERGED_PATH.replace('a.', 'b.'), MERGED_PATH.replace('a.', 'a%2E'),
      MERGED_PATH.replace('-45a2-', '-05a2-'), MERGED_PATH.replace('-9b42-', '-AB42-'),
      'https://example.invalid' + MERGED_PATH, '/' + MERGED_PATH, MERGED_PATH.replace('project%3Asheet', '..'),
      ...['.', '..', '%2E%2E', '%2F', '%5C', '%3F', '%23', '%252F', '%00', '%0A', '%', '%41', 'a/b'].map(
        part => MERGED_PATH.replace('grid%201', part),
      ),
    ]) {
      expect(parseApprovalNotificationLink(remindRow({ ...merged, message: MERGED_TEXT + '\n' + path })), path).toBeNull()
    }
  })
  it('rejects malformed batch routes, paths into the full sheet, and other notification types', () => {
    const path = '/multitable/sheet/batch?batchInstance=apv_1'
    for (const last of [
      '/multitable/sheet/grid', path + '#details', path + '&mode=edit', path + '%2Ffoo',
      path.replace('/sheet/', '/%2F/'), path.replace('/sheet/', '/../'), path.replace('/sheet/', '/%/'),
      path.replace('/sheet/', '/%252F/'), 'https://example.invalid' + path, '/' + path,
    ]) {
      expect(parseApprovalNotificationLink(remindRow({ message: '待填\n' + last }))).toBeNull()
    }
    expect(parseApprovalNotificationLink(remindRow({ sheetId: 'sheet', message: '待填\n' + path }))).toBeNull()
    expect(parseApprovalNotificationLink(remindRow({ eventType: 'record.updated', message: '待填\n' + path }))).toBeNull()
  })
  it('recognises a record-less notification.sent row whose last line is an approval path', () => {
    expect(parseApprovalNotificationLink(remindRow())).toEqual({ text: REMIND_TEXT, path: '/approvals/apv_1' })
    expect(parseApprovalNotificationLink(remindRow({ message: `${REMIND_TEXT}\n/approvals/plm%3Aeco-1` })))
      .toEqual({ text: REMIND_TEXT, path: '/approvals/plm%3Aeco-1' })
  })

  it('ignores rows that belong to a sheet or a record', () => {
    expect(parseApprovalNotificationLink(remindRow({ sheetId: 's1' }))).toBeNull()
    expect(parseApprovalNotificationLink(remindRow({ recordId: 'rec_1' }))).toBeNull()
  })

  it('ignores other event types and messages without a path line', () => {
    expect(parseApprovalNotificationLink(remindRow({ eventType: 'record.updated' }))).toBeNull()
    expect(parseApprovalNotificationLink(remindRow({ message: REMIND_TEXT }))).toBeNull()
    expect(parseApprovalNotificationLink(remindRow({ message: null }))).toBeNull()
  })

  it('only accepts a single path segment under /approvals/', () => {
    for (const last of ['/approvals/', '/approvals/a/b', '/approvals/a?x=1', '/approvals/a#x', '/other/apv_1', 'https://example.invalid/approvals/apv_1', '//approvals/apv_1']) {
      expect(parseApprovalNotificationLink(remindRow({ message: `${REMIND_TEXT}\n${last}` }))).toBeNull()
    }
  })
})

describe('MetaNotificationBell — 无数据表的站内通知', () => {
  let mounted: { container: HTMLElement; app: App } | null = null
  afterEach(() => { if (mounted) { mounted.app.unmount(); mounted.container.remove(); mounted = null } })

  it('shows the merged text, marks it read and opens only this delivery', async () => {
    const push = vi.fn(async () => undefined)
    const onNavigate = vi.fn()
    const item = remindRow({ id: 'merged', sheetId: 'project:sheet', message: MERGED_TEXT + '\n' + MERGED_PATH })
    const m = mount([item], { router: { push }, onNavigate })
    mounted = m
    await openPanel(m.container)
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toBe(MERGED_TEXT)
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['merged'])
    expect(push).toHaveBeenCalledWith(MERGED_PATH)
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it.each([
    ['/learn', '/learn'],
    ['/admin/elearning', '/admin/elearning#onboarding-title'],
  ])('opens the fixed learning destination %s, never a sheet', async (path, destination) => {
    const push = vi.fn(async () => undefined)
    const onNavigate = vi.fn()
    const text = '你有新的学习任务，请前往学习中心查看。'
    const m = mount([remindRow({ id: 'n_learn', recordId: ASSIGNMENT_ID, actorId: null, message: text + '\n' + path })], { router: { push }, onNavigate })
    mounted = m
    await openPanel(m.container)
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toBe(text)
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['n_learn'])
    expect(push).toHaveBeenCalledWith(destination)
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it.each([
    { message: '学习任务\n/learn?courseId=123' },
    { message: '培训记录\n/admin/elearning?user=1' },
    { message: '培训记录\n/admin/elearning#onboarding-title' },
    { message: '培训记录\n/admin/elearning', sheetId: 'sheet' },
    { message: '学习任务\n//learn' },
    { message: '学习任务\n/learn', sheetId: 'sheet' },
    { message: '学习任务\n/learn', recordId: 'record' },
    { message: '学习任务\n/learn', eventType: 'record.updated' as const },
  ])('does not interpret a non-learner link or a sheet event as learning: %j', async (row) => {
    const push = vi.fn(async () => undefined)
    const m = mount([remindRow({ recordId: ASSIGNMENT_ID, ...row })], { router: { push } })
    mounted = m
    await openPanel(m.container)
    const message = m.container.querySelector('[data-test="notification-message"]')
    if ('eventType' in row) expect(message).toBeNull()
    else expect(message?.textContent).toBe(row.message)
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(push).not.toHaveBeenCalled()
  })

  it('opens the exact batch from an assignment notice without entering the full sheet', async () => {
    const path = '/multitable/project%3Asheet/batch?batchInstance=apv_1'
    const push = vi.fn(async () => undefined)
    const onNavigate = vi.fn()
    const m = mount([remindRow({ message: '【采购待填写】AP-001\n' + path })], { router: { push }, onNavigate })
    mounted = m
    await openPanel(m.container)
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toBe('【采购待填写】AP-001')
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(push).toHaveBeenCalledWith(path)
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('shows the text without the path line', async () => {
    const m = mount([remindRow()], { router: { push: vi.fn(async () => undefined) } }); mounted = m
    await openPanel(m.container)
    const message = m.container.querySelector('[data-test="notification-message"]')
    expect(message?.textContent).toBe(REMIND_TEXT)
  })

  it('click marks it read and opens the approval detail; it never emits navigate', async () => {
    const push = vi.fn(async () => undefined)
    const onNavigate = vi.fn()
    const m = mount([remindRow()], { router: { push }, onNavigate }); mounted = m
    await openPanel(m.container)
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['n_remind'])
    expect(push).toHaveBeenCalledWith('/approvals/apv_1')
    expect(onNavigate).not.toHaveBeenCalled()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
  })

  it('without a router it only marks the row read', async () => {
    const m = mount([remindRow()]); mounted = m
    await openPanel(m.container)
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['n_remind'])
  })

  // 走真实的多维表客户端（真实规范化）：服务端返回的催办行 sheetId、recordId 都是空串，必须能列出来、点进审批详情。
  it('through the real client: a sheet-less remind row is listed and opens the approval detail', async () => {
    const wireRow = {
      id: 'n_remind', sheetId: '', recordId: '', userId: 'u1', eventType: 'notification.sent', actorId: 'u-req',
      revisionId: null, commentId: null, message: `${REMIND_TEXT}\n/approvals/apv_1`, createdAt: '2026-10-27T00:00:00Z', readAt: null,
    }
    const fetchFn = vi.fn(async (url: string, _init?: RequestInit) => {
      const json = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 })
      if (url.startsWith('/api/multitable/record-subscription-notifications/unread-count')) return json({ count: 1 })
      if (url.startsWith('/api/multitable/record-subscription-notifications/mark-read')) return json({ updated: 1 })
      if (url.startsWith('/api/multitable/record-subscription-notifications/mark-all-read')) return json({ updated: 1 })
      if (url.startsWith('/api/multitable/record-subscription-notifications')) return json({ items: [wireRow] })
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }), { status: 404 })
    })
    const apiClient = new MultitableApiClient({ fetchFn })
    const push = vi.fn(async () => undefined)
    const onNavigate = vi.fn()
    mounted = mount(apiClient, { router: { push }, onNavigate })
    const { container } = mounted

    await openPanel(container)
    const items = container.querySelectorAll('[data-test="notification-item"]')
    expect(items).toHaveLength(1)
    expect(container.querySelector('[data-test="notification-message"]')?.textContent).toBe(REMIND_TEXT)
    ;(items[0] as HTMLElement).click()
    await flush()
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/record-subscription-notifications/mark-read', expect.objectContaining({ method: 'POST' }))
    expect(push).toHaveBeenCalledWith('/approvals/apv_1')
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('notification receipt keeps the unread reminder on HTTP 200 ok:false and accepts a zero-update mark-all retry', async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
    const markAll = vi.fn()
      .mockResolvedValueOnce(json({ ok: false, data: { updated: 0 } }))
      .mockResolvedValueOnce(json({ ok: true, data: { updated: 0 } }))
    const apiClient = new MultitableApiClient({ fetchFn: async (url, init) => {
      if (url.endsWith('/mark-all-read') && init?.method === 'POST') return markAll()
      if (url.endsWith('/unread-count')) return json({ ok: true, data: { count: 1 } })
      return json({ ok: true, data: { items: [remindRow()] } })
    } })
    mounted = mount(apiClient)
    const { container } = mounted
    const clickMarkAll = () => container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!.click()

    await openPanel(container)
    clickMarkAll()
    await flush()
    expect(markAll).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.meta-notif-bell__state--error')).not.toBeNull()
    expect(container.querySelector('[data-test="notification-message"]')?.textContent).toBe(REMIND_TEXT)
    expect(container.querySelector('[data-test="notification-unread-dot"]')).not.toBeNull()
    expect(container.querySelector('[data-test="notification-bell-badge"]')?.textContent).toBe('1')

    clickMarkAll()
    await flush()
    expect(markAll).toHaveBeenCalledTimes(2)
    expect(container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(container.querySelector('[data-test="notification-message"]')?.textContent).toBe(REMIND_TEXT)
    expect(container.querySelector('[data-test="notification-unread-dot"]')).toBeNull()
    expect(container.querySelector('[data-test="notification-bell-badge"]')).toBeNull()
  })

  it('a record-less row from a sheet rule keeps its old behaviour (no jump, message unchanged)', async () => {
    const push = vi.fn(async () => undefined)
    const ruleRow = remindRow({ id: 'n_rule', sheetId: 's1', message: 'approval done\n/approvals/apv_1' })
    const m = mount([ruleRow], { router: { push } }); mounted = m
    await openPanel(m.container)
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toBe('approval done\n/approvals/apv_1')
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(push).not.toHaveBeenCalled()
  })
})
