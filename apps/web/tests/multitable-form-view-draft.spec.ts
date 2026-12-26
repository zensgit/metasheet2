/** What a person has typed in the form view, while the record behind it changes or does not exist yet. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App } from 'vue'
import MetaFormView from '../src/multitable/components/MetaFormView.vue'
import PublicMultitableFormView from '../src/views/PublicMultitableFormView.vue'
import { useLocale } from '../src/composables/useLocale'

const api = vi.hoisted(() => ({ loadFormContext: vi.fn(), submitForm: vi.fn() }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: api }))

type Props = Record<string, unknown>
let app: App | null = null
let host: HTMLElement | null = null

async function flushUi(cycles = 6) {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  useLocale().setLocale('en')
  vi.clearAllMocks()
})

function mount(component: unknown, props: Props) {
  host = document.createElement('div')
  document.body.appendChild(host)
  const state = reactive({ props }) as { props: Props }
  const view = ref<{ setDraftValue: (id: string, ids: string[], names: Array<{ id: string; display: string }>) => void; draftValue: (id: string) => unknown } | null>(null)
  app = createApp({ render: () => h(component as never, { ...state.props, ref: view }) })
  app.mount(host)
  const input = (id: string) => host!.querySelector<HTMLInputElement>(`#field_${id}`)!
  return {
    view,
    input,
    set: async (patch: Props) => { state.props = { ...state.props, ...patch }; await flushUi() },
    type: async (id: string, text: string) => {
      input(id).value = text
      input(id).dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
    },
    submit: async () => { host!.querySelector('form')!.dispatchEvent(new Event('submit')); await flushUi() },
    notice: () => host!.querySelector('[data-form-overtaken]')?.textContent?.trim(),
  }
}

const FIELDS = [
  { id: 'title', name: 'Title', type: 'string' },
  { id: 'note', name: 'Note', type: 'string' },
  { id: 'parts', name: 'Parts', type: 'link' },
  { id: 'place', name: 'Place', type: 'location' },
  { id: 'files', name: 'Files', type: 'attachment' },
]
const record = (version: number, data: Props = {}) => ({
  id: 'rec_1', version, data: { title: 'old', note: 'n1', parts: [], place: { address: 'A' }, files: ['f1', 'f2'], ...data },
})

describe('the form view keeps what was typed when its record is read again', () => {
  it('other fields take the new values, the typed one stays and is what Save sends', async () => {
    const onSubmit = vi.fn()
    const dirty = vi.fn()
    const form = mount(MetaFormView, { fields: FIELDS, record: record(1), loading: false, savedCount: 0, onSubmit, 'onUpdate:dirty': dirty })
    await flushUi()
    expect(dirty).toHaveBeenLastCalledWith(false)
    await form.type('title', 'typed')
    await form.set({ record: record(2, { note: 'n2', parts: ['p1'] }) })
    expect(form.input('title').value).toBe('typed')
    expect(form.input('note').value).toBe('n2')
    expect(form.notice()).toBeUndefined()
    await form.submit()
    expect(onSubmit).toHaveBeenCalledWith({ title: 'typed', note: 'n2', parts: ['p1'], place: { address: 'A' }, files: ['f1', 'f2'] })
  })

  it('says so when someone else changed the same field, until the two agree again', async () => {
    useLocale().setLocale('zh-CN')
    const form = mount(MetaFormView, { fields: FIELDS, record: record(1), loading: false, savedCount: 0 })
    await flushUi()
    await form.type('title', 'typed')
    await form.set({ record: record(2, { title: 'theirs' }) })
    expect(form.input('title').value).toBe('typed')
    expect(form.notice()).toBe('别人刚把这一项改成了「theirs」，保存后会换成你填的内容。')
    await form.type('title', 'theirs')
    expect(form.notice()).toBeUndefined()
  })

  it('a removed file leaves the list, one uploaded here and not saved yet stays', async () => {
    const onSubmit = vi.fn()
    const form = mount(MetaFormView, {
      fields: FIELDS, record: record(1), loading: false, savedCount: 0, onSubmit,
      uploadFn: async () => ({ id: 'f_new', filename: 'new.pdf', mimeType: 'application/pdf', size: 1, url: '', thumbnailUrl: null, uploadedAt: '' }),
    })
    await flushUi()
    const picker = host!.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(picker, 'files', { value: [new File(['x'], 'new.pdf')] })
    picker.dispatchEvent(new Event('change'))
    await flushUi()
    await form.set({ record: record(2, { files: ['f2', 'f_theirs'] }) })
    await form.submit()
    expect(onSubmit.mock.calls[0][0].files).toEqual(['f2', 'f_theirs', 'f_new'])
    expect(form.notice()).toBeUndefined()
  })

  it('an accepted save shows what the server stored, but keeps what was typed while it was on its way', async () => {
    const form = mount(MetaFormView, { fields: FIELDS, record: record(1), loading: false, savedCount: 0 })
    await flushUi()
    await form.type('title', ' typed ')
    await form.submit()
    await form.type('note', 'typed later')
    await form.set({ savedCount: 1, record: record(2, { title: 'typed' }) })
    expect(form.input('title').value).toBe('typed')
    expect(form.input('note').value).toBe('typed later')
    expect(form.notice()).toBeUndefined()
    await form.set({ record: { ...record(1, { title: 'another' }), id: 'rec_2' } })
    expect(form.input('note').value).toBe('n1')
  })
})

describe('what the form view sends', () => {
  it('leaves out the fields the server takes from nobody, and empty ones that were empty', async () => {
    const onSubmit = vi.fn()
    const form = mount(MetaFormView, {
      fields: [
        { id: 'title', name: 'Title', type: 'string' },
        { id: 'note', name: 'Note', type: 'string' },
        { id: 'sum', name: 'Sum', type: 'formula' },
        { id: 'back', name: 'Back', type: 'link', property: { mirrorOf: 'fld_x' } },
        { id: 'code', name: 'Code', type: 'string', property: { readOnly: true } },
        { id: 'plm', name: 'PLM', type: 'string', property: { humanWriteLock: 'plm_system' } },
        { id: 'locked', name: 'Locked', type: 'string' },
        { id: 'status', name: 'Status', type: 'select', options: [{ value: 'a' }] },
      ],
      fieldPermissions: { locked: { visible: true, readOnly: true } },
      record: { id: 'rec_1', version: 1, data: { title: 'old', note: 'same', sum: 3, back: [], code: 'c', plm: 'p', locked: 'l', status: null } },
      loading: false, onSubmit,
    })
    await flushUi()
    await form.type('title', 'new')
    await form.submit()
    expect(onSubmit).toHaveBeenCalledWith({ title: 'new', note: 'same' })
  })

  it('a number box takes decimals', async () => {
    const onSubmit = vi.fn()
    const form = mount(MetaFormView, { fields: [{ id: 'qty', name: 'Qty', type: 'number' }], record: null, loading: false, onSubmit })
    await flushUi()
    await form.type('qty', '1.5')
    expect(form.input('qty').step).toBe('any')
    await form.submit()
    expect(onSubmit).toHaveBeenCalledWith({ qty: 1.5 })
  })

  it('a record picked for a new record is shown by name, satisfies a required field and is sent; not over a stored record', async () => {
    const onSubmit = vi.fn()
    const form = mount(MetaFormView, { fields: [{ ...FIELDS[2], required: true }], record: null, loading: false, onSubmit })
    await flushUi()
    await form.submit()
    expect(onSubmit).not.toHaveBeenCalled()
    form.view.value!.setDraftValue('parts', ['p1', 'p2'], [{ id: 'p1', display: 'Bolt' }, { id: 'p2', display: 'Nut' }])
    await flushUi()
    expect(host!.querySelector('.meta-form-view__link-summary')?.textContent).toBe('Bolt, Nut')
    expect(form.view.value!.draftValue('parts')).toEqual(['p1', 'p2'])
    await form.submit()
    expect(onSubmit).toHaveBeenCalledWith({ parts: ['p1', 'p2'] })
    await form.set({ record: record(1, { parts: ['p9'] }) })
    form.view.value!.setDraftValue('parts', ['p1'], [])
    await flushUi()
    expect(host!.querySelector('.meta-form-view__link-summary')?.textContent).toBe('p9')
  })
})

describe('the public form', () => {
  it('says which fields cannot be filled in here and sends the others', async () => {
    useLocale().setLocale('zh-CN')
    api.loadFormContext.mockResolvedValue({
      fields: [FIELDS[0], { ...FIELDS[2], required: true }, { id: 'who', name: 'Who', type: 'person' }, FIELDS[4]],
      record: null, readOnly: false, view: { id: 'v1', name: 'Form' },
    })
    api.submitForm.mockResolvedValue({ mode: 'create', record: { id: 'rec_9', version: 1, data: {} } })
    const form = mount(PublicMultitableFormView, { sheetId: 's1', viewId: 'v1', publicToken: 'token' })
    await flushUi()
    expect([...host!.querySelectorAll('[data-form-unsupported]')].map((node) => node.textContent?.trim())).toEqual([
      '这一项必填，但此表单暂不支持填写，请联系发送表单的人。', '此表单暂不支持填写这一项。', '此表单暂不支持填写这一项。',
    ])
    expect(host!.querySelector('input[type="file"], .meta-form-view__link-btn')).toBeNull()
    await form.type('title', 'Alpha')
    await form.submit()
    expect(api.submitForm.mock.calls[0][1].data).toEqual({ title: 'Alpha' })
  })
})
