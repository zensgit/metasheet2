import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import MetaBusinessAssistant from '../src/multitable/components/MetaBusinessAssistant.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../src/utils/api', () => ({ apiFetch }))

const enabled = { enabled: true, canManage: true, mode: 'inherit' } as const
const question = '[data-testid="assistant-question"]'
const panel = '[data-testid="business-assistant"]'
const toggle = '[data-action="open-business-assistant"]'
const count = '[data-testid="assistant-count-result"]'
const cleanup: Array<() => void> = []

function mountAssistant() {
  const client = {
    businessAssistantCapabilities: vi.fn().mockResolvedValue(enabled),
    explainAssistantAiFields: vi.fn(),
    assistantSummarySources: vi.fn(),
    createAssistantSummaryField: vi.fn(),
    interpretBusinessAssistant: vi.fn().mockResolvedValue({ intent: 'clarify', available: false }),
    countAssistantView: vi.fn().mockResolvedValue({ count: 31 }),
    suggestAssistantTableStructure: vi.fn(),
    setBusinessAssistantPolicy: vi.fn(),
  }
  const props = reactive({
    client, isZh: false, baseId: 'base-a', baseName: 'Demo', sheetId: 'sheet-a', sheetName: 'Kit', viewId: 'view-a',
    viewName: 'Items', canReadSheet: true, canReadView: true, canCreateSheet: true, canManageFields: true, unsavedFilters: false,
    search: 'head', viewerFilter: '{"conditions":[]}', openTable: vi.fn().mockResolvedValue(undefined),
    refreshSummaryFields: vi.fn().mockResolvedValue(true),
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaBusinessAssistant, props) })
  app.mount(container)
  cleanup.push(() => {
    app.unmount()
    container.remove()
  })
  return { container, props, client }
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await nextTick()
}

async function click(container: HTMLElement, selector: string) {
  const button = container.querySelector<HTMLButtonElement>(selector)
  expect(button, selector).toBeTruthy()
  button!.click()
  await flush()
}

function enterText(container: HTMLElement, selector: string, text: string) {
  const input = container.querySelector<HTMLInputElement>(selector)!
  expect(input, selector).toBeTruthy()
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function ask(container: HTMLElement, text: string) {
  enterText(container, question, text)
  await nextTick()
  await click(container, '.assistant__question button[type="submit"]')
}

function reply(data: object) {
  return new Response(JSON.stringify({ ok: true, data }), { status: 201 })
}

beforeEach(() => {
  apiFetch.mockReset()
  localStorage.setItem('auth_token', 'demo-session-a')
})

afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose())
  localStorage.clear()
})

describe('multitable business assistant', () => {
  it('shows the current view in the shared side panel and restores focus when it closes', async () => {
    const { container } = mountAssistant()
    await flush()
    await click(container, toggle)
    const dialog = container.querySelector<HTMLElement>(panel)!
    const heading = dialog.querySelector('h2')
    expect(container.querySelector(toggle)?.getAttribute('aria-label')).toBe('Ask Qian')
    expect(heading?.textContent).toBe('Qian')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-labelledby')).toBe(heading?.id)
    expect(dialog.querySelector('header p')?.textContent).toBe('Demo / Kit / Items')
    expect(document.activeElement).toBe(heading)
    heading!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(document.activeElement).toBe(container.querySelector(toggle))
    await click(container, toggle)
    await click(container, '[data-testid="assistant-close"]')
    expect(container.querySelector(panel)).toBeNull()
    expect(document.activeElement).toBe(container.querySelector(toggle))
  })

  it('counts readable records in the current view using the active search and filters', async () => {
    const { container, client, props } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'How many records are in the current view?')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).toHaveBeenCalledWith({
      sheetId: 'sheet-a', viewId: 'view-a', search: 'head', viewerFilter: '{"conditions":[]}',
    })
    expect(container.querySelector(count)?.textContent).toContain('31 readable records in “Items”')
    expect(container.querySelector(count)?.textContent).toContain('saved shared or personal view settings')
    props.search = 'new search'
    await flush()
    expect(container.querySelector(count)).toBeNull()
    props.unsavedFilters = true
    await ask(container, 'Count rows in this view')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Apply the current view’s filter')
  })

  it('requires confirmation after governed interpretation and leaves unsupported requests inert', async () => {
    const { container, client } = mountAssistant()
    client.interpretBusinessAssistant.mockResolvedValueOnce({ intent: 'view_count', available: true })
    await flush()
    await click(container, toggle)
    await ask(container, 'Where are all the washers?')
    expect(client.interpretBusinessAssistant).toHaveBeenCalledWith('sheet-a', 'Where are all the washers?')
    expect(client.countAssistantView).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-accept-interpretation"]')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    await ask(container, 'Write that record to the external ERP')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Choose an available action')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('reports an over-limit refusal without keeping the previous count', async () => {
    const { container, client } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeTruthy()
    client.countAssistantView.mockRejectedValueOnce({ status: 413, code: 'ASSISTANT_VIEW_TOO_LARGE' })
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Narrow the view filters or search')
  })

  it('clears data and an in-flight response across a view or session change', async () => {
    const { container, client, props } = mountAssistant()
    let finish = (_: object) => {}
    client.countAssistantView.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(client.countAssistantView).toHaveBeenCalledTimes(1)
    props.viewId = 'view-b'
    await flush()
    finish({ count: 81 })
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(container.querySelector(count)).toBeNull()
    await click(container, toggle)
    client.countAssistantView.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await ask(container, 'Count rows in this view')
    localStorage.setItem('auth_token', 'demo-session-b')
    notifyAuthPrincipalChange()
    finish({ count: 42 })
    await flush()
    expect(container.querySelector(panel)).toBeNull()
    expect(container.querySelector(count)).toBeNull()
  })

  it('clears results when view access is refused and enables a manager to disable the table', async () => {
    const { container, client } = mountAssistant()
    await flush()
    await click(container, toggle)
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeTruthy()
    client.countAssistantView.mockRejectedValueOnce({ status: 403 })
    await ask(container, 'Count rows in this view')
    expect(container.querySelector(count)).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('access permissions')
    client.setBusinessAssistantPolicy.mockResolvedValueOnce({ enabled: false, canManage: true, mode: 'disabled' })
    await click(container, '[data-testid="assistant-toggle-policy"]')
    expect(client.setBusinessAssistantPolicy).toHaveBeenCalledWith('sheet-a', 'disabled')
    expect(container.querySelector(question)).toBeNull()
    expect(container.querySelector(panel)?.textContent).toContain('Qian is disabled for this table.')
  })

  it('explains only returned AI field descriptors and keeps the existing cell confirmation flow', async () => {
    const { container, client, props } = mountAssistant()
    client.explainAssistantAiFields.mockResolvedValueOnce({
      modelAvailable: false,
      fields: [
        { id: 'demo-ai-a', name: 'Notes digest', task: 'summarize', targetType: 'longText', editable: false, prompt: 'private-config-example' },
        { id: 'demo-ai-b', name: 'Category', task: 'classify', targetType: 'select', editable: true },
      ],
    })
    await flush()
    await click(container, toggle)
    await ask(container, 'How do I use this AI field?')
    expect(client.explainAssistantAiFields).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).not.toHaveBeenCalled()
    const result = container.querySelector('[data-testid="assistant-ai-fields"]')
    const fieldChoice = result?.querySelector<HTMLSelectElement>('[data-testid="assistant-ai-field-choice"]')
    expect(fieldChoice).toBeTruthy()
    fieldChoice!.value = 'demo-ai-a'
    fieldChoice!.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(result?.textContent).toContain('Summarize content')
    expect(result?.textContent).toContain('A field manager can change the AI configuration.')
    expect(result?.textContent).toContain('confirm it in the cell')
    expect(result?.textContent).toContain('The model is currently unavailable.')
    expect(result?.textContent).not.toContain('private-config-example')
    fieldChoice!.value = 'demo-ai-b'
    fieldChoice!.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(result?.textContent).toContain('Classify content')
    expect(result?.textContent).toContain('You can manage the AI configuration for this field.')
    props.canReadView = false
    await flush()
    expect(container.querySelector('[data-testid="assistant-ai-fields"]')).toBeNull()
  })

  it('configures an AI summary field offline only after review and safely retries with the same request ID', async () => {
    const { container, client, props } = mountAssistant()
    client.assistantSummarySources.mockResolvedValue({
      fields: [
        { id: 'f-order', name: 'Order heading', sample: 'private-example' },
        { id: 'f-note', name: 'Receiving notes' },
      ],
      modelAvailable: false,
    })
    client.createAssistantSummaryField.mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ fieldId: 'summary-id', name: 'Receiving digest' })
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    expect(client.assistantSummarySources).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.countAssistantView).not.toHaveBeenCalled()
    const form = container.querySelector('[data-testid="assistant-summary-form"]')!
    expect(form.textContent).toContain('when the model is available')
    expect(form.textContent).not.toContain('private-example')
    enterText(container, '[data-testid="assistant-summary-name"]', 'Receiving digest')
    form.querySelector<HTMLInputElement>('input[type="checkbox"][value="f-note"]')!.click()
    await flush()
    await click(container, '[data-testid="assistant-summary-review"]')
    expect(form.textContent).toContain('Receiving notes')
    expect(form.textContent).not.toContain('Order heading')
    expect(client.createAssistantSummaryField).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-summary-confirm"]')
    const submit = client.createAssistantSummaryField.mock.calls[0][0]
    expect(submit).toEqual({
      sheetId: 'sheet-a', viewId: 'view-a', name: 'Receiving digest', sourceFieldIds: ['f-note'], requestId: expect.any(String),
    })
    expect(props.refreshSummaryFields).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-summary-confirm"]')
    expect(client.createAssistantSummaryField.mock.calls[1][0]).toEqual(submit)
    expect(props.refreshSummaryFields).toHaveBeenCalledWith('sheet-a', 'view-a')
    expect(container.querySelector('[data-testid="assistant-summary-created"]')?.textContent).toContain('Created summary field')
    expect(container.querySelector('[data-testid="assistant-summary-created"]')?.textContent).toContain('when the model is available')
  })

  it('requires field management access and clears the summary form on a server refusal', async () => {
    const { container, client, props } = mountAssistant()
    props.canManageFields = false
    await flush()
    await click(container, toggle)
    expect(container.querySelector('[data-testid="assistant-configure-summary"]')).toBeNull()
    await ask(container, 'Configure an AI summary field')
    expect(client.assistantSummarySources).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Field management access is required')
    props.canManageFields = true
    client.assistantSummarySources.mockResolvedValue({
      fields: [{ id: 'f-source', name: 'Visible only before refusal' }], modelAvailable: true,
    })
    client.createAssistantSummaryField.mockRejectedValueOnce({ status: 403 })
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    enterText(container, '[data-testid="assistant-summary-name"]', 'Draft summary name')
    container.querySelector<HTMLInputElement>('[data-testid="assistant-summary-form"] input[type="checkbox"]')!.click()
    await flush()
    await click(container, '[data-testid="assistant-summary-review"]')
    await click(container, '[data-testid="assistant-summary-confirm"]')
    expect(container.querySelector('[data-testid="assistant-summary-form"]')).toBeNull()
    expect(container.textContent).not.toContain('Visible only before refusal')
    expect(container.textContent).not.toContain('Draft summary name')
    expect(props.refreshSummaryFields).not.toHaveBeenCalled()
  })

  it('drops a late summary-source response from the preceding session', async () => {
    const { container, client } = mountAssistant()
    let complete = (_: unknown) => {}
    client.assistantSummarySources.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    await flush()
    await click(container, toggle)
    await click(container, '[data-testid="assistant-configure-summary"]')
    localStorage.setItem('auth_token', 'demo-session-b')
    notifyAuthPrincipalChange()
    complete({ fields: [{ id: 'former', name: 'Former session only' }], modelAvailable: true })
    await flush()
    expect(container.querySelector('[data-testid="assistant-summary-form"]')).toBeNull()
    expect(container.textContent).not.toContain('Former session only')
  })

  it('waits for the user to accept a suggested table intent, then prefills an editable structure', async () => {
    const { container, client } = mountAssistant()
    const originalQuestion = 'Design a table for tracking software update checks'
    client.interpretBusinessAssistant.mockResolvedValueOnce({ intent: 'blank_table', available: true })
    client.suggestAssistantTableStructure.mockResolvedValueOnce({
      structure: {
        name: 'Update checks',
        fields: [
          { name: 'Product', type: 'string' },
          { name: 'Status', type: 'select', options: ['Due', 'Checked'] },
        ],
        kanbanField: 'Status',
      },
    })
    await flush()
    await click(container, toggle)
    await ask(container, originalQuestion)
    expect(client.suggestAssistantTableStructure).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-accept-interpretation"]')
    expect(client.suggestAssistantTableStructure).toHaveBeenCalledWith('sheet-a', originalQuestion)
    expect(container.querySelector(panel)?.textContent).toContain('This is a suggested structure')
    expect(container.querySelector<HTMLInputElement>('[data-testid="assistant-table-name"]')?.value).toBe('Update checks')
    expect(container.querySelector<HTMLTextAreaElement>('.assistant-table-form textarea')?.value).toBe('Due\nChecked')
    expect(apiFetch).not.toHaveBeenCalled()
    apiFetch.mockResolvedValueOnce(reply({
      kind: 'emptyTable', baseId: 'base-a', baseName: 'Demo', name: 'Update review',
      draftId: 'draft-b', version: 1, fields: [
        { name: 'Product', type: 'string' },
        { name: 'Status', type: 'select', options: ['Due', 'Checked'] },
      ],
      views: [{ name: 'Grid', type: 'grid' }, { name: 'Progress', type: 'kanban', groupField: 'Status' }],
      recordCount: 0, expiresAt: '2030-01-01',
    }))
    enterText(container, '[data-testid="assistant-table-name"]', 'Update review')
    await click(container, '[data-testid="assistant-preview-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({
      kind: 'emptyTable', baseId: 'base-a', name: 'Update review',
      fields: [{ name: 'Product', type: 'string' }, { name: 'Status', type: 'select', options: ['Due', 'Checked'] }],
      kanbanField: 'Status',
    })
    expect(container.querySelector('[data-testid="assistant-table-preview"]')?.textContent).toContain('Progress')
  })

  it('offers a procurement follow-up structure from the exact request without creating a draft', async () => {
    const { container, client } = mountAssistant()
    client.suggestAssistantTableStructure.mockResolvedValueOnce({
      structure: { name: 'Procurement follow-up', fields: [{ name: 'Part', type: 'string' }] },
    })
    await flush()
    await click(container, toggle)
    await ask(container, 'Create a procurement follow-up table')
    expect(client.interpretBusinessAssistant).not.toHaveBeenCalled()
    expect(client.suggestAssistantTableStructure).toHaveBeenCalledWith('sheet-a', 'Create a procurement follow-up table')
    expect(container.querySelector<HTMLInputElement>('[data-testid="assistant-table-name"]')?.value).toBe('Procurement follow-up')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('sends only structure at preview, commits the confirmed draft and opens the created table', async () => {
    const { container, props } = mountAssistant()
    apiFetch.mockResolvedValueOnce(reply({
      kind: 'emptyTable', baseId: 'base-a', baseName: 'Demo', name: 'Parts',
      draftId: 'draft-a', version: 1, fields: [{ name: 'Title', type: 'string' }],
      views: [{ name: 'Grid', type: 'grid' }], recordCount: 0, expiresAt: '2030-01-01',
    }))
    apiFetch.mockResolvedValueOnce(reply({ baseId: 'base-a', sheetId: 'sheet-new', viewId: 'view-new', recordCount: 0, replayed: false }))
    await flush()
    await click(container, toggle)
    await ask(container, 'Create a blank table')
    expect(apiFetch).not.toHaveBeenCalled()
    enterText(container, '[data-testid="assistant-table-name"]', 'Parts')
    await click(container, '[data-testid="assistant-preview-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    const [previewPath, previewRequest] = apiFetch.mock.calls[0]
    expect(previewPath).toBe('/api/multitable/business-assistant/drafts')
    expect(JSON.parse(previewRequest.body)).toEqual({
      kind: 'emptyTable', baseId: 'base-a', name: 'Parts', fields: [{ name: 'Title', type: 'string' }],
    })
    expect(container.querySelector('[data-testid="assistant-table-preview"]')?.textContent).toContain('Initial record count0')
    await click(container, '[data-testid="assistant-commit-table"]')
    expect(apiFetch).toHaveBeenCalledTimes(2)
    const [commitPath, commitRequest] = apiFetch.mock.calls[1]
    expect(commitPath).toBe('/api/multitable/business-assistant/drafts/draft-a/commit')
    expect(JSON.parse(commitRequest.body)).toEqual({ version: 1 })
    expect(props.openTable).not.toHaveBeenCalled()
    await click(container, '[data-testid="assistant-open-table"]')
    expect(props.openTable).toHaveBeenCalledWith({
      baseId: 'base-a', sheetId: 'sheet-new', viewId: 'view-new', recordCount: 0, replayed: false,
    })
  })
})
