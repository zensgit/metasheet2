import { afterEach, beforeEach, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, shallowRef } from 'vue'
import business from '../../../scripts/ops/fixtures/qian-nlu-business.json'
import dialogues from '../../../scripts/ops/fixtures/qian-nlu-follow-up-dialogues.json'
import MetaBusinessAssistant from '../src/multitable/components/MetaBusinessAssistant.vue'
import MetaBusinessAssistantFollowUp from '../src/multitable/components/MetaBusinessAssistantFollowUp.vue'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({ apiFetch }))

type FailureCode =
  | 'INPUT' | 'REQUEST' | 'STALE' | 'FIXTURE' | 'MODEL' | 'SIDE_EFFECT'
  | 'ACCESS' | 'SCOPE' | 'ROW_IDS' | 'COUNT' | 'FORMAT' | 'NOTICE'

const filterLabels: Record<string, [string, string]> = {
  all: ['全部', 'All'],
  open: ['待办', 'Open'],
  overdue: ['已逾期', 'Overdue'],
  today: ['今日到期', 'Due today'],
  undated: ['未设截止日', 'No due date'],
}
const notices: Record<string, [string, string]> = {
  disjoint: ['没有交集', 'do not overlap'],
  unsupported: ['请在项目看板查询', 'on the project board'],
  unavailable: ['无法重新核对', 'Could not verify'],
  missing_dates: ['无法按此条件判断', 'requires readable status or due date'],
  missing_owners: ['没有可读取的负责人信息', 'Owner information is not available'],
  disabled: ['本表已禁用小千', 'Qian is disabled for this table'],
}
const toggle = '[data-action="open-business-assistant"]'
const input = '[data-testid="assistant-question"]'
const answer = '[data-testid="assistant-follow-up-result"]'
const context = '[data-testid="assistant-follow-up-context"]'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${business.today}T12:00:00+08:00`))
  apiFetch.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

function mount(isZh: boolean) {
  const viewId = ref('view-a')
  const service = { enabled: true, readable: true, dates: true, owners: true, completedA: false }
  const forbidden = vi.fn()
  const interpret = vi.fn()
  const checkAccess = vi.fn(async () => ({
    enabled: service.enabled, canManage: true, mode: service.enabled ? 'inherit' as const : 'disabled' as const,
  }))
  vi.stubGlobal('fetch', forbidden)

  // The service returns the entire readable view. Questions and expected matches never enter it.
  apiFetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    if (url !== `/api/multitable/sheets/sheet-a/business-assistant/follow-up?viewId=${viewId.value}`
      || (init.method ?? 'GET') !== 'GET' || init.body != null || init.cache !== 'no-store') {
      forbidden()
    }
    if (!service.readable) return new Response('{}', { status: 403 })
    const items = business.followUps
      .filter(item => viewId.value === 'view-a' || ['B', 'D'].includes(item.id))
      .map(item => ({
        ...item, version: 1, editableFields: ['note'], note: 'Private note',
        status: service.completedA && item.id === 'A' ? '已完成' : item.status,
        dueDate: service.dates ? item.dueDate : undefined,
        owner: service.owners ? item.owner : undefined,
      }))
    return new Response(JSON.stringify({ ok: true, data: { items, viewId: viewId.value, canExport: false } }))
  })
  const client = {
    businessAssistantCapabilities: checkAccess, interpretBusinessAssistant: interpret,
    assistantSummarySources: forbidden, createAssistantSummaryField: forbidden, countAssistantView: forbidden,
    setBusinessAssistantPolicy: forbidden, explainAssistantAiFields: forbidden, suggestAssistantTableStructure: forbidden,
  }
  const table = shallowRef<InstanceType<typeof MetaBusinessAssistantFollowUp> | null>(null)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => [
    h(MetaBusinessAssistant, {
      client, isZh, baseId: 'base-a', baseName: 'Demo', sheetId: 'sheet-a', sheetName: 'Kit',
      viewId: viewId.value, viewName: 'Items', canReadSheet: true, canReadView: false, followUpView: true,
      followUpPanel: table.value, canCreateSheet: true, canManageFields: true, unsavedFilters: false,
      openTable: forbidden, refreshSummaryFields: forbidden,
    }),
    h(MetaBusinessAssistantFollowUp, {
      ref: table, sheetId: 'sheet-a', viewId: viewId.value, isZh, openSource: forbidden, download: forbidden,
    }),
  ] })
  app.mount(container)
  function dispose() {
    app.unmount()
    container.remove()
  }
  return { container, service, viewId, checkAccess, forbidden, interpret, dispose }
}

for (const row of dialogues) {
  it(row.id, async () => {
    const isZh = row.locale === 'zh-CN'
    const lang = isZh ? 0 : 1
    const { container, service, viewId, checkAccess, forbidden, interpret, dispose } = mount(isZh)
    let current = 1
    function check(value: unknown, code: FailureCode): asserts value {
      if (!value) throw new Error(`TURN_${current}_${code}`)
    }
    async function click(selector: string) {
      const button = container.querySelector<HTMLButtonElement>(selector)
      check(button && !button.disabled, 'INPUT')
      button.click()
      await flush()
    }

    try {
      await flush()
      await click(toggle)
      check(apiFetch.mock.calls.length === 1, 'REQUEST')
      // Source labels identify rows in the UI, including in count-only turns.
      check(new Set(business.followUps.map(item => item.label)).size === business.followUps.length, 'FIXTURE')
      for (const [index, turn] of row.turns.entries()) {
        current = index + 1
        const event = 'event' in turn ? turn.event : undefined
        switch (event) {
          case 'complete_a': service.completedA = true; break
          case 'deny_read': service.readable = false; break
          case 'restore_read': service.readable = true; break
          case 'hide_dates': service.dates = false; break
          case 'hide_owners': service.owners = false; break
          case 'disable_assistant': service.enabled = false; break
          case 'select_today': await click('[data-testid="follow-up-filter-today"]'); break
          case 'reopen': await click('[data-testid="assistant-close"]'); break
          case 'switch_view':
            viewId.value = 'view-b'
            await flush()
            break
          case undefined: break
          default: check(false, 'FIXTURE')
        }
        if (event === 'reopen' || event === 'switch_view') {
          check(!container.querySelector(input), 'STALE')
          await click(toggle)
          check(container.querySelector<HTMLInputElement>(input)?.value === '', 'STALE')
        }
        if (event === 'reopen' || event === 'switch_view' || event === 'select_today') {
          check(!container.querySelector(answer), 'STALE')
        }

        const reads: number = apiFetch.mock.calls.length
        const checks: number = checkAccess.mock.calls.length
        const field = container.querySelector<HTMLInputElement>(input)
        check(field && !field.disabled, 'INPUT')
        field.value = turn.question
        field.dispatchEvent(new Event('input', { bubbles: true }))
        await nextTick()
        await click('.assistant__question button[type="submit"]')

        check(!interpret.mock.calls.length, 'MODEL')
        check(!forbidden.mock.calls.length, 'SIDE_EFFECT')
        check(checkAccess.mock.calls.length === checks + 1, 'ACCESS')
        const local = ['unsupported', 'disjoint', 'disabled'].includes(turn.format)
        check(apiFetch.mock.calls.length === reads + (local ? 0 : 1), 'REQUEST')

        const label = filterLabels[turn.filter]?.[lang]
        const scope = container.querySelector(context)
        if (turn.format === 'disabled') {
          check(!scope && !container.querySelector(input), 'ACCESS')
        } else {
          check(label && scope?.textContent?.includes(`· ${label}`), 'SCOPE')
        }
        const selected = container.querySelectorAll('[data-testid^="follow-up-filter-"][aria-pressed="true"]')
        if (turn.format === 'unavailable' || turn.format === 'missing_dates') {
          check(!selected.length, 'SCOPE')
        } else {
          check(selected.length === 1 && selected[0].getAttribute('data-testid') === `follow-up-filter-${turn.filter}`, 'SCOPE')
        }
        const expected = turn.ids.map(id => {
          const item = business.followUps.find(candidate => candidate.id === id)
          check(item, 'FIXTURE')
          return item
        })
        const rows = container.querySelectorAll('[data-testid="assistant-follow-up"] tbody tr')
        check(rows.length === expected.length && expected.every((item, i) =>
          rows[i].querySelector('.follow-up__source > span')?.textContent === item.label,
        ), 'ROW_IDS')

        const result = container.querySelector(answer)
        const panel = container.querySelector('[data-testid="business-assistant"]')
        check(panel && !panel.textContent?.includes('Private note'), 'STALE')
        if (notices[turn.format] || turn.format === 'count') {
          check(!business.followUps.some(item =>
            panel.textContent?.includes(item.label) || (item.owner && panel.textContent?.includes(item.owner)),
          ), 'STALE')
        }
        if (notices[turn.format]) {
          check(!result, 'STALE')
          check(panel.textContent?.includes(notices[turn.format][lang]), 'NOTICE')
          continue
        }
        check(result && result.getAttribute('data-format') === turn.format, 'FORMAT')
        const unit = isZh ? '项' : expected.length === 1 ? 'item' : 'items'
        check(result.querySelector('strong')?.textContent?.trim() === `${label} · ${expected.length} ${unit}`, 'COUNT')
        const details = turn.format === 'count' ? [] : expected.map(item => {
          const detail = turn.format === 'owners'
            ? item.owner || (isZh ? '未指定负责人' : 'Unassigned')
            : service.dates && item.dueDate
          return detail ? `${item.label} · ${detail}` : item.label
        })
        const items = result.querySelectorAll('li')
        check(items.length === details.length && details.every((text, i) =>
          items[i].textContent?.replace(/\s+/g, ' ').trim() === text,
        ), 'ROW_IDS')
      }
    } finally {
      dispose()
    }
  })
}
