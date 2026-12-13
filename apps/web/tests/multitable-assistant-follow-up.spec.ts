import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import MetaBusinessAssistantFollowUp from '../src/multitable/components/MetaBusinessAssistantFollowUp.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { resetBusinessTimezone, setBusinessTimezone } from '../src/multitable/utils/business-timezone'
import type { FollowUpItem } from '../src/multitable/api/businessAssistantFollowUp'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({ apiFetch }))

const basePath = '/api/multitable/sheets/follow-up-sheet/business-assistant/follow-up'
const projection = (items: FollowUpItem[], canExport = true, viewId = 'follow-up-grid') => ({ items, viewId, canExport })
const sourceItem: FollowUpItem = {
  id: 'item-a', version: 3, label: 'Parts request', status: '待处理', note: 'Review plan', editableFields: ['note'],
}
const workItem: FollowUpItem = { ...sourceItem, owner: 'Buyer', editableFields: ['owner', 'note', 'status'] }
const interrupted = () => Object.assign(new Error('private network diagnostic'), { status: 0, code: 'NETWORK_UNAVAILABLE' })
const cleanup: Array<() => void> = []

function response(data: object) {
  return new Response(JSON.stringify({ ok: true, data }))
}

function refused(status: number, code: string) {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'private internal diagnostic and source id' } }), { status })
}

function mountPanel() {
  const props = reactive({
    sheetId: 'follow-up-sheet',
    viewId: 'follow-up-grid',
    isZh: false,
    openSource: vi.fn().mockResolvedValue(undefined),
    download: vi.fn(),
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaBusinessAssistantFollowUp, props) })
  app.mount(container)
  cleanup.push(() => { app.unmount(); container.remove() })
  return { props, container }
}

async function flush() {
  for (let i = 0; i < 24; i++) await Promise.resolve()
  await nextTick()
}

async function click(container: HTMLElement, action: string) {
  const element = container.querySelector<HTMLButtonElement>(`[data-testid="follow-up-${action}"]`)
  expect(element).toBeTruthy()
  element!.click()
  await flush()
}

function editNote(container: HTMLElement, note: string) {
  const element = container.querySelector<HTMLTextAreaElement>('[data-testid="follow-up-note"]')!
  element.value = note
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

async function submitNote(container: HTMLElement) {
  await flush()
  await click(container, 'edit')
  editNote(container, 'Private draft')
  await click(container, 'save')
}

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve(String(reader.result))
    reader.readAsText(blob)
  })
}

beforeEach(() => {
  apiFetch.mockReset()
  localStorage.setItem('auth_token', 'synthetic-session-a')
})

afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose())
  vi.useRealTimers()
  resetBusinessTimezone()
  localStorage.clear()
})

describe('follow-up deadlines and the active work list', () => {
  const dateItem: FollowUpItem = { ...workItem, dueDate: null, editableFields: [...workItem.editableFields, 'dueDate'] }
  const lateItem: FollowUpItem = { ...dateItem, dueDate: '2026-12-12', status: '跟进中' }
  const dateInput = (container: HTMLElement) => container.querySelector<HTMLInputElement>('[data-testid="follow-up-due-date"]')
  const counter = (container: HTMLElement, key: string) =>
    container.querySelector(`[data-testid="follow-up-filter-${key}"] .follow-up__count`)?.textContent
  function fillDate(container: HTMLElement, value: string) {
    const input = dateInput(container)!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-12T16:00:00Z'))
  })

  it('counts only readable work in this view, excluding completed items from every reminder', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([
      lateItem,
      { ...dateItem, id: 'today', label: 'Due at close', dueDate: '2026-12-13' },
      { ...dateItem, id: 'later', label: 'Next week', dueDate: '2026-12-19' },
      { ...dateItem, id: 'unset', label: 'Needs a date' },
      { ...lateItem, id: 'closed', label: 'Finished', status: '已完成' },
      { ...lateItem, id: 'unknown', label: 'Hidden status', status: undefined, editableFields: [] },
      { ...sourceItem, id: 'hidden', label: 'Hidden date' },
    ])))
    const { container, props } = mountPanel()
    props.isZh = true
    await flush()
    expect(container.textContent).toContain('今天 2026-12-13 · 北京时间')
    expect(['all', 'open', 'overdue', 'today', 'undated'].map(key => counter(container, key))).toEqual(['7', '5', '1', '1', '1'])
    expect(container.querySelectorAll('[data-testid="follow-up-overdue"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-testid="follow-up-today"]')).toHaveLength(1)
    await click(container, 'filter-open')
    expect(container.querySelectorAll('tbody tr')).toHaveLength(5)
    expect(container.textContent).not.toContain('Finished')
    expect(container.textContent).not.toContain('Hidden status')
    await click(container, 'filter-overdue')
    expect(container.querySelector('tbody')?.textContent).toContain('Parts request')
    await click(container, 'filter-today')
    expect(container.querySelector('tbody')?.textContent).toContain('Due at close')
    await click(container, 'filter-undated')
    expect(container.querySelector('tbody')?.textContent).toContain('Needs a date')
    expect(container.querySelector('tbody')?.textContent).not.toContain('Hidden date')
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('hides date controls on legacy tables and suppresses inferred reminders when status is hidden', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([workItem])))
      .mockResolvedValueOnce(response(projection([{ ...lateItem, status: undefined, editableFields: ['note'] }])))
    const { container } = mountPanel()
    await flush()
    expect(counter(container, 'open')).toBe('1')
    expect(counter(container, 'overdue')).toBeUndefined()
    expect(container.querySelectorAll('th')).toHaveLength(5)
    await click(container, 'filter-open')
    await click(container, 'refresh')
    expect(counter(container, 'open')).toBeUndefined()
    expect(container.textContent).toContain('no longer visible')
    expect(container.querySelector('tbody')).toBeNull()
    await click(container, 'filter-all')
    expect(container.textContent).toContain('2026-12-12')
    expect(container.textContent).not.toContain('Overdue')
    await click(container, 'edit')
    expect(dateInput(container)).toBeNull()
  })

  it('sets and clears a date with minimal versioned patches and refreshes the selected list', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([dateItem])))
      .mockResolvedValueOnce(response({ id: dateItem.id, version: 4 }))
      .mockResolvedValueOnce(response(projection([{ ...dateItem, dueDate: '2026-12-12', version: 4 }])))
      .mockResolvedValueOnce(response({ id: dateItem.id, version: 5 }))
      .mockResolvedValueOnce(response(projection([{ ...dateItem, version: 5 }])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'filter-undated')
    await click(container, 'edit')
    expect(dateInput(container)?.value).toBe('')
    fillDate(container, '2026-12-12')
    await click(container, 'filter-all')
    expect(container.querySelector('[aria-pressed="true"]')?.textContent).toContain('No due date')
    await click(container, 'save')
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ viewId: 'follow-up-grid', version: 3, dueDate: '2026-12-12' })
    expect(container.textContent).toContain('No items match')
    expect(container.querySelector<HTMLButtonElement>('[data-testid="follow-up-export"]')?.disabled).toBe(true)
    await click(container, 'filter-overdue')
    await click(container, 'edit')
    expect(dateInput(container)?.value).toBe('2026-12-12')
    await click(container, 'clear-date')
    expect(dateInput(container)?.value).toBe('')
    await click(container, 'save')
    expect(JSON.parse(apiFetch.mock.calls[3][1].body)).toEqual({ viewId: 'follow-up-grid', version: 4, dueDate: null })
    expect(counter(container, 'overdue')).toBe('0')
    expect(counter(container, 'undated')).toBe('1')
  })

  it('does not turn an invalid date input into a request to clear a saved deadline', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([lateItem])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'edit')
    fillDate(container, '10000-03-01')
    expect(dateInput(container)?.validity.rangeOverflow).toBe(true)
    await click(container, 'save')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(dateInput(container)).not.toBeNull()
    await click(container, 'cancel')
    expect(container.textContent).toContain('2026-12-12')
  })

  it('resets the scope of a selected reminder after a change of view', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([lateItem])))
      .mockResolvedValueOnce(response(projection([dateItem], true, 'another-view')))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'filter-overdue')
    props.viewId = 'another-view'
    await flush()
    expect(container.querySelector('[aria-pressed="true"]')?.textContent).toContain('All')
    expect(container.textContent).not.toContain('2026-12-12')
    expect(counter(container, 'overdue')).toBe('0')
  })

  it('drops a completed item from the overdue list without clearing its original deadline', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([lateItem])))
      .mockResolvedValueOnce(response({ id: lateItem.id, version: 4 }))
      .mockResolvedValueOnce(response(projection([{ ...lateItem, status: '已完成', version: 4 }])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'filter-overdue')
    await click(container, 'edit')
    const status = container.querySelector<HTMLSelectElement>('select')!
    status.value = '已完成'
    status.dispatchEvent(new Event('change', { bubbles: true }))
    await click(container, 'save')
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ viewId: 'follow-up-grid', version: 3, status: '已完成' })
    expect(counter(container, 'open')).toBe('0')
    expect(container.querySelector('tbody')).toBeNull()
    await click(container, 'filter-all')
    expect(container.textContent).toContain('2026-12-12')
    expect(container.querySelector('[data-testid="follow-up-overdue"]')).toBeNull()
  })

  it('recalculates at business midnight without dismissing an active editor or posting data', async () => {
    vi.useRealTimers()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T15:59:59Z'))
    apiFetch.mockResolvedValueOnce(response(projection([lateItem])))
    const { container } = mountPanel()
    await flush()
    expect(counter(container, 'today')).toBe('1')
    await click(container, 'filter-today')
    await click(container, 'edit')
    editNote(container, 'Midnight draft')
    vi.advanceTimersByTime(1000)
    await flush()
    expect(counter(container, 'overdue')).toBe('1')
    expect(counter(container, 'today')).toBe('0')
    expect(container.querySelector('textarea')?.value).toBe('Midnight draft')
    await click(container, 'cancel')
    expect(container.querySelector('tbody')).toBeNull()
    setBusinessTimezone('America/Los_Angeles')
    await flush()
    expect(counter(container, 'today')).toBe('1')
    expect(container.querySelector('tbody')?.textContent).toContain('Due today')
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a readable null', dateItem, true],
    ['a hidden date', workItem, false],
    ['a read-only date', { ...dateItem, editableFields: workItem.editableFields }, false],
    ['a modified date', { ...dateItem, dueDate: '2026-12-10' }, false],
  ] as const)('rechecks %s before restoring a lost-save date draft', async (_, refreshed, restore) => {
    apiFetch.mockResolvedValueOnce(response(projection([dateItem])))
      .mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(response(projection([refreshed])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'edit')
    fillDate(container, '2028-02-29')
    await click(container, 'save')
    expect(dateInput(container)?.value).toBe(restore ? '2028-02-29' : undefined)
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it('does not strand an invisible editor when a lost save coincides with loss of a filter field', async () => {
    const editableNote: FollowUpItem = { ...lateItem, editableFields: ['note'] }
    apiFetch.mockResolvedValueOnce(response(projection([editableNote])))
      .mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(response(projection([{ ...editableNote, dueDate: undefined }])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'filter-overdue')
    await submitNote(container)
    expect(container.querySelector('tbody')).toBeNull()
    await click(container, 'filter-all')
    expect(container.querySelector('tbody')?.textContent).toContain('Review plan')
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('keeps the authorized date column blank in the undated export', async () => {
    apiFetch.mockImplementation(() => Promise.resolve(response(projection([dateItem]))))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'filter-undated')
    await click(container, 'export')
    expect(await blobText(props.download.mock.calls[0][0])).toBe(
      'Source,Status,Owner,Review notes,Follow-up due date\r\nParts request,Pending,Buyer,Review plan,\r\n',
    )
  })

  it('exports only displayed overdue rows that still qualify under fresh export permissions', async () => {
    const change = { ...lateItem, id: 'change', label: 'Just completed' }
    const hidden = { ...lateItem, id: 'hidden', label: 'No longer readable' }
    const newlyLate = { ...dateItem, id: 'new', label: 'Newly overdue' }
    apiFetch.mockResolvedValueOnce(response(projection([lateItem, change, hidden, newlyLate])))
      .mockResolvedValueOnce(response(projection([
        { ...lateItem, dueDate: '2026-12-11' },
        { ...change, status: '已完成' },
        { ...hidden, dueDate: undefined },
        { ...newlyLate, dueDate: '2026-12-10' },
      ])))
      .mockResolvedValueOnce(response(projection([workItem])))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'filter-overdue')
    await click(container, 'export')
    expect(await blobText(props.download.mock.calls[0][0])).toBe(
      'Source,Status,Owner,Review notes,Follow-up due date\r\nParts request,In progress,Buyer,Review plan,2026-12-11\r\n',
    )
    expect(counter(container, 'overdue')).toBeUndefined()
    expect(container.textContent).not.toContain('2026-12-11')
  })
})

describe('authorized follow-up items', () => {
  it('renders current items, edits only granted values with a version and reloads after save', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem], false)))
      .mockResolvedValueOnce(response({ id: 'item-a', version: 4 }))
      .mockResolvedValueOnce(response(projection([{ ...sourceItem, note: 'Revised plan', version: 4 }], false)))
    const { container } = mountPanel()
    await flush()
    expect(container.textContent).toContain('Review plan')
    expect(container.textContent).not.toContain('item-a')
    expect(container.querySelector('[data-testid="follow-up-export"]')).toBeNull()
    await click(container, 'edit')
    expect(container.querySelector('[data-testid="follow-up-owner"]')).toBeNull()
    expect(container.querySelector('[data-testid="follow-up-status"]')).toBeNull()
    editNote(container, 'Revised plan')
    await click(container, 'save')
    expect(apiFetch.mock.calls[1][0]).toBe(`${basePath}/items/item-a`)
    expect(apiFetch.mock.calls[1][1].method).toBe('PATCH')
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ viewId: 'follow-up-grid', version: 3, note: 'Revised plan' })
    expect(apiFetch.mock.calls[2][0]).toBe(`${basePath}?viewId=follow-up-grid`)
    expect(container.textContent).toContain('Revised plan')
  })

  it('drops stale values on a version conflict and reloads only the currently authorized projection', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockResolvedValueOnce(refused(409, 'VERSION_CONFLICT'))
      .mockResolvedValueOnce(response(projection([{ id: 'item-a', version: 9, label: null, editableFields: [] }], false)))
    const { container } = mountPanel()
    await flush()
    await click(container, 'edit')
    editNote(container, 'My stale note')
    await click(container, 'save')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Review the latest version')
    expect(container.textContent).not.toContain('Parts request')
    expect(container.textContent).not.toContain('Review plan')
    expect(container.textContent).not.toContain('My stale note')
    expect(container.textContent).not.toContain('private internal diagnostic')
    expect(container.querySelector('[data-testid="follow-up-edit"]')).toBeNull()
  })

  it('restores all inputs only after a fresh read, and waits for an explicit save', async () => {
    let complete = (_: Response) => {}
    apiFetch.mockResolvedValueOnce(response(projection([workItem])))
      .mockRejectedValueOnce(interrupted())
      .mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve }))
      .mockResolvedValueOnce(response({ id: workItem.id, version: 4 }))
      .mockResolvedValueOnce(response(projection([{
        ...workItem, status: '跟进中', note: 'Line one\nLine two', owner: 'Buyer B', version: 4,
      }])))
    const { container } = mountPanel()
    await flush()
    await click(container, 'edit')
    const owner = () => container.querySelector<HTMLInputElement>('[data-testid="follow-up-owner"]')!
    const status = () => container.querySelector<HTMLSelectElement>('[data-testid="follow-up-status"]')!
    owner().value = 'Buyer B'
    owner().dispatchEvent(new Event('input', { bubbles: true }))
    status().value = '跟进中'
    status().dispatchEvent(new Event('change', { bubbles: true }))
    editNote(container, 'Line one\nLine two')
    await click(container, 'save')
    expect(container.querySelector('tbody')).toBeNull()
    expect(apiFetch.mock.calls[2][0]).toBe(`${basePath}?viewId=follow-up-grid`)
    expect(apiFetch.mock.calls[2][1].cache).toBe('no-store')
    complete(response(projection([{ ...workItem, label: 'Current source' }])))
    await flush()
    expect(container.textContent).toContain('Current source')
    expect(container.textContent).not.toContain('Parts request')
    expect(container.textContent).not.toContain('private network diagnostic')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('No save confirmation')
    expect(owner().value).toBe('Buyer B')
    expect(status().value).toBe('跟进中')
    expect(container.querySelector('textarea')?.value).toBe('Line one\nLine two')
    expect(apiFetch.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['GET', 'PATCH', 'GET'])
    await click(container, 'save')
    expect(JSON.parse(apiFetch.mock.calls[3][1].body)).toEqual({
      viewId: 'follow-up-grid', version: 3, note: 'Line one\nLine two', owner: 'Buyer B', status: '跟进中',
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('In progress')
    expect(container.textContent).toContain('Buyer B')
    expect(container.textContent).toContain('Line one\nLine two')
  })

  it('clears the retained input and notice on cancel, even after a connection reset', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockRejectedValueOnce(Object.assign(new Error(), { status: 0, code: 'GATEWAY_INTERFERENCE' }))
      .mockResolvedValueOnce(response(projection([sourceItem])))
    const { container, props } = mountPanel()
    props.isZh = true
    await submitNote(container)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('已保留输入')
    await click(container, 'cancel')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    await click(container, 'edit')
    expect(container.querySelector('textarea')?.value).toBe(sourceItem.note)
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it('clears all input when a lost save response cannot be checked in the original view', async () => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(response(projection([sourceItem], true, 'wrong-view')))
    const { container } = mountPanel()
    await submitNote(container)
    expect(container.querySelector('tbody')).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not confirm the save')
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['a newer version', [{ ...workItem, version: 4, note: 'Another update' }]],
    ['another item', [{ ...workItem, id: 'item-b' }]],
    ['a hidden item', []],
    ['loss of edit access to an unchanged field', [{ ...workItem, editableFields: ['note', 'status'] }]],
    ['loss of read access to an unchanged field', [{ ...workItem, owner: undefined }]],
    ['a changed field at the same version', [{ ...workItem, owner: 'Buyer B' }]],
  ] as Array<[string, FollowUpItem[]]>)('discards an interrupted draft after %s', async (_, rows) => {
    apiFetch.mockResolvedValueOnce(response(projection([workItem])))
      .mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(response(projection(rows)))
    const { container } = mountPanel()
    await submitNote(container)
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.textContent).not.toContain('Private draft')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Check the refreshed list')
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['acknowledged', () => response({ id: sourceItem.id, version: 4 }), '更改已保存', true],
    ['interrupted', () => Promise.reject(interrupted()), '无法确认保存结果', true],
    ['wrong item', () => response({ id: 'item-b', version: 4 }), 'Could not confirm the save', false],
    ['wrong version', () => response({ id: sourceItem.id, version: 3 }), 'Could not confirm the save', false],
  ] as const)('distinguishes a failed read after a %s save response', async (_, save, message, isZh) => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockImplementationOnce(save)
      .mockResolvedValueOnce(refused(403, 'FORBIDDEN'))
    const { container, props } = mountPanel()
    props.isZh = isZh
    await submitNote(container)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
    expect(container.querySelector('tbody')).toBeNull()
    expect(container.textContent).not.toContain('private internal diagnostic')
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each([401, 403, 404])('clears all input after HTTP %i without attempting draft recovery', async status => {
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockResolvedValueOnce(refused(status, 'FORBIDDEN'))
    const { container } = mountPanel()
    await submitNote(container)
    expect(container.querySelector('tbody')).toBeNull()
    expect(container.textContent).not.toContain('Parts request')
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })

  it.each(['account', 'sheet', 'view'])('ignores a late recovery read after a change of %s', async change => {
    let complete = (_: Response) => {}
    const view = change === 'view' ? 'new-view' : 'follow-up-grid'
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockRejectedValueOnce(interrupted())
      .mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve }))
      .mockResolvedValueOnce(response(projection([{ ...sourceItem, label: 'New context' }], false, view)))
    const { container, props } = mountPanel()
    await submitNote(container)
    if (change === 'account') {
      localStorage.setItem('auth_token', 'synthetic-session-b')
      notifyAuthPrincipalChange()
    } else if (change === 'sheet') props.sheetId = 'new-sheet'
    else props.viewId = view
    await flush()
    complete(response(projection([sourceItem])))
    await flush()
    expect(container.textContent).toContain('New context')
    expect(container.textContent).not.toContain('Parts request')
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(4)
  })

  it('resolves the source on each click and clears items when the source is no longer authorized', async () => {
    const source = { baseId: 'base-a', sheetId: 'source-sheet', viewId: 'source-grid', recordId: 'source-record' }
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockResolvedValueOnce(response(source))
      .mockResolvedValueOnce(refused(404, 'NOT_FOUND'))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'source')
    expect(apiFetch.mock.calls[1][0]).toBe(`${basePath}/items/item-a/source?viewId=follow-up-grid`)
    expect(props.openSource).toHaveBeenCalledTimes(1)
    expect(props.openSource).toHaveBeenCalledWith(source)
    await click(container, 'source')
    expect(props.openSource).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Follow-up items are unavailable')
    expect(container.textContent).not.toContain('Parts request')
    expect(container.textContent).not.toContain('source-record')
    expect(container.querySelector('tbody')).toBeNull()
  })

  it('reauthorizes export, excludes old and newly visible rows, and protects CSV formula cells', async () => {
    const oldItem = { ...sourceItem, id: 'item-old', label: 'Old authorization' }
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem, oldItem])))
      .mockResolvedValueOnce(response(projection([
        { id: 'item-a', version: 4, label: ' =1+1', status: '跟进中', note: '@example', editableFields: [] },
        { id: 'item-new', version: 1, label: 'Newly visible after click', editableFields: [] },
      ])))
      .mockResolvedValueOnce(response(projection([], false)))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'export')
    expect(apiFetch.mock.calls[1][0]).toBe(`${basePath}?viewId=follow-up-grid&purpose=export`)
    expect(props.download).toHaveBeenCalledTimes(1)
    const [blob, filename] = props.download.mock.calls[0]
    expect(filename).toBe('follow-up-items.csv')
    const csv = await blobText(blob)
    expect(csv).toContain('Source,Status,Review notes')
    expect(csv).toContain("' =1+1,In progress,'@example")
    expect(csv).not.toContain('Owner')
    expect(csv).not.toContain('Parts request')
    expect(csv).not.toContain('Old authorization')
    expect(csv).not.toContain('Newly visible')
    expect(csv).not.toContain('item-')
    expect(container.textContent).not.toContain('Old authorization')
  })

  it('refuses export after permission changes and discards an in-flight export on a session switch', async () => {
    let complete = (_: Response) => {}
    apiFetch.mockResolvedValueOnce(response(projection([sourceItem])))
      .mockResolvedValueOnce(refused(403, 'FORBIDDEN'))
      .mockResolvedValueOnce(response(projection([sourceItem])))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { complete = resolve }))
      .mockResolvedValueOnce(response(projection([], false)))
    const { props, container } = mountPanel()
    await flush()
    await click(container, 'export')
    expect(props.download).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('Parts request')
    await click(container, 'refresh')
    await click(container, 'export')
    localStorage.setItem('auth_token', 'synthetic-session-b')
    notifyAuthPrincipalChange()
    complete(response(projection([sourceItem])))
    await flush()
    expect(props.download).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('Parts request')
    expect(container.textContent).not.toContain('item-a')
    expect(container.querySelector('tbody')).toBeNull()
  })
})
