import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import MetaBusinessAssistantFollowUp from '../src/multitable/components/MetaBusinessAssistantFollowUp.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import type { FollowUpItem } from '../src/multitable/api/businessAssistantFollowUp'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({ apiFetch }))

const basePath = '/api/multitable/sheets/follow-up-sheet/business-assistant/follow-up'
const projection = (items: FollowUpItem[], canExport = true, viewId = 'follow-up-grid') => ({ items, viewId, canExport })
const sourceItem: FollowUpItem = {
  id: 'item-a', version: 3, label: 'Parts request', status: '待处理', note: 'Review plan', editableFields: ['note'],
}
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
  localStorage.clear()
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
