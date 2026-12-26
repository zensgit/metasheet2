import { describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, shallowRef } from 'vue'
import MetaFormView from '../src/multitable/components/MetaFormView.vue'

async function flushUi(cycles = 4) {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('MetaFormView attachment flow', () => {
  it('reads a tick box stored as text by an older paste like the real value', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const data = { yes: true, no: false, oldYes: 'true', oldNo: 'false' }
    const app = createApp({
      render: () => h(MetaFormView, {
        fields: Object.keys(data).map((id) => ({ id, name: id, type: 'boolean' })),
        record: { id: 'rec_1', version: 1, data }, loading: false, readOnly: false, onSubmit: vi.fn(), onOpenLinkPicker: vi.fn(),
      }),
    })
    app.mount(container)
    await flushUi()
    const boxes = [...container.querySelectorAll<HTMLLabelElement>('.meta-form-view__check')]
    expect(boxes.map((box) => box.querySelector('input')?.checked)).toEqual([true, false, true, false])
    expect(boxes[3].textContent?.trim()).toBe(boxes[1].textContent?.trim())
    app.unmount()
    container.remove()
  })

  it('renders longText as textarea and submits multiline values unchanged', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_notes', name: 'Notes', type: 'longText' },
          ],
          record: {
            id: 'rec_1',
            version: 1,
            data: {
              fld_notes: 'line 1',
            },
          },
          loading: false,
          readOnly: false,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    const textarea = container.querySelector('#field_fld_notes') as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    expect(textarea?.tagName).toBe('TEXTAREA')
    textarea!.value = 'line 1\nline 2\n'
    textarea!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const form = container.querySelector('form') as HTMLFormElement | null
    form?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).toHaveBeenCalledWith({
      fld_notes: 'line 1\nline 2\n',
    })

    app.unmount()
    container.remove()
  })

  it('hides non-visible fields and disables read-only scoped fields', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_secret', name: 'Secret', type: 'string' },
          ],
          record: {
            id: 'rec_1',
            version: 1,
            data: {
              fld_title: 'Draft',
              fld_secret: 'Hidden',
            },
          },
          loading: false,
          readOnly: false,
          fieldPermissions: {
            fld_title: { visible: true, readOnly: true },
            fld_secret: { visible: false, readOnly: false },
          },
          onSubmit: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    const titleInput = container.querySelector('#field_fld_title') as HTMLInputElement | null
    const secretInput = container.querySelector('#field_fld_secret') as HTMLInputElement | null

    expect(titleInput).not.toBeNull()
    expect(titleInput?.disabled).toBe(true)
    expect(secretInput).toBeNull()
    expect(container.textContent).not.toContain('Secret')

    app.unmount()
    container.remove()
  })

  it('omits readonly system fields from submit payloads', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_created_at', name: 'Created at', type: 'createdTime' },
          ],
          record: {
            id: 'rec_1',
            version: 1,
            data: {
              fld_title: 'Draft',
              fld_created_at: '2026-04-30T08:15:00.000Z',
            },
          },
          loading: false,
          readOnly: false,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    expect(container.querySelector('#field_fld_created_at')).toBeNull()
    expect(container.textContent).toContain('2026')

    const titleInput = container.querySelector('#field_fld_title') as HTMLInputElement | null
    titleInput!.value = 'Revised'
    titleInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).toHaveBeenCalledWith({
      fld_title: 'Revised',
    })

    app.unmount()
    container.remove()
  })

  it('emits dirty state while the form has unsaved edits', async () => {
    const dirtySpy = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
          ],
          record: {
            id: 'rec_1',
            version: 1,
            data: {
              fld_title: 'Draft',
            },
          },
          loading: false,
          readOnly: false,
          onSubmit: vi.fn(),
          onOpenLinkPicker: vi.fn(),
          'onUpdate:dirty': dirtySpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    expect(dirtySpy).toHaveBeenLastCalledWith(false)

    const input = container.querySelector('#field_fld_title') as HTMLInputElement | null
    input!.value = 'Revised'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    expect(dirtySpy).toHaveBeenLastCalledWith(true)

    const resetButton = container.querySelector('.meta-form-view__reset') as HTMLButtonElement | null
    resetButton?.click()
    await flushUi()

    expect(dirtySpy).toHaveBeenLastCalledWith(false)
    expect(confirmSpy).toHaveBeenCalledWith('Discard unsaved changes?')

    app.unmount()
    container.remove()
  })

  it('renders uploaded attachment summaries and submits attachment ids', async () => {
    const uploadFn = vi.fn().mockResolvedValue({
      id: 'att_brief',
      filename: 'brief.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      url: 'https://files.example.com/brief.pdf',
      thumbnailUrl: null,
      uploadedAt: '2026-03-25T01:00:00.000Z',
    })
    const submitSpy = vi.fn()

    const container = document.createElement('div')
    document.body.appendChild(container)

    const Harness = defineComponent({
      setup() {
        const record = ref({
          id: 'rec_1',
          version: 1,
          data: {
            fld_title: 'Draft',
            fld_files: [],
          },
        })
        return { record }
      },
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          record: this.record,
          loading: false,
          readOnly: false,
          uploadFn,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    const app = createApp(Harness)
    app.mount(container)

    const input = container.querySelector('.meta-form-view__file-input') as HTMLInputElement | null
    expect(input).toBeTruthy()
    const file = new File(['brief'], 'brief.pdf', { type: 'application/pdf' })
    Object.defineProperty(input, 'files', {
      value: {
        0: file,
        length: 1,
        item: (index: number) => (index === 0 ? file : null),
        [Symbol.iterator]: function* iterator() {
          yield file
        },
      },
      configurable: true,
    })
    input?.dispatchEvent(new Event('change'))
    await flushUi()

    expect(uploadFn).toHaveBeenCalledWith(file, {
      recordId: 'rec_1',
      fieldId: 'fld_files',
    })
    expect(container.textContent).toContain('brief.pdf')

    const form = container.querySelector('form') as HTMLFormElement | null
    expect(form).toBeTruthy()
    form?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).toHaveBeenCalledWith({
      fld_title: 'Draft',
      fld_files: ['att_brief'],
    })

    app.unmount()
    container.remove()
  })

  it('replaces an existing single attachment locally after upload succeeds', async () => {
    const uploadFn = vi.fn().mockResolvedValue({
      id: 'att_new',
      filename: 'replacement.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      url: 'https://files.example.com/replacement.pdf',
      thumbnailUrl: null,
      uploadedAt: '2026-03-25T01:00:00.000Z',
    })
    const submitSpy = vi.fn()

    const container = document.createElement('div')
    document.body.appendChild(container)

    const Harness = defineComponent({
      setup() {
        const record = ref({
          id: 'rec_1',
          version: 1,
          data: {
            fld_files: ['att_old'],
          },
        })
        return { record }
      },
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_files', name: 'Files', type: 'attachment', property: { maxFiles: 1 } },
          ],
          record: this.record,
          loading: false,
          readOnly: false,
          uploadFn,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    const app = createApp(Harness)
    app.mount(container)

    const input = container.querySelector('.meta-form-view__file-input') as HTMLInputElement | null
    const file = new File(['replacement'], 'replacement.pdf', { type: 'application/pdf' })
    Object.defineProperty(input, 'files', {
      value: {
        0: file,
        length: 1,
        item: (index: number) => (index === 0 ? file : null),
        [Symbol.iterator]: function* iterator() {
          yield file
        },
      },
      configurable: true,
    })
    input?.dispatchEvent(new Event('change'))
    await flushUi()

    expect(container.textContent).toContain('replacement.pdf')

    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).toHaveBeenCalledWith({
      fld_files: ['att_new'],
    })

    app.unmount()
    container.remove()
  })

  it('preserves uploaded attachment filenames across same-record hydration during multi-upload', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const Harness = defineComponent({
      setup() {
        const record = ref({
          id: 'rec_1',
          version: 1,
          data: {
            fld_files: [],
          },
        })

        const uploadFn = vi.fn(async (file: File) => {
          if (file.name === 'beta.txt') {
            record.value = {
              id: 'rec_1',
              version: 2,
              data: {
                fld_files: ['att_alpha', 'att_beta'],
              },
            }
            await nextTick()
          }

          return {
            id: file.name === 'alpha.txt' ? 'att_alpha' : 'att_beta',
            filename: file.name,
            mimeType: 'text/plain',
            size: file.size,
            url: `https://files.example.com/${file.name}`,
            thumbnailUrl: null,
            uploadedAt: '2026-03-25T01:00:00.000Z',
          }
        })

        const submitSpy = vi.fn()
        return { record, uploadFn, submitSpy }
      },
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          record: this.record,
          loading: false,
          readOnly: false,
          uploadFn: this.uploadFn,
          onSubmit: this.submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    const app = createApp(Harness)
    app.mount(container)

    const input = container.querySelector('.meta-form-view__file-input') as HTMLInputElement | null
    const alpha = new File(['alpha'], 'alpha.txt', { type: 'text/plain' })
    const beta = new File(['beta'], 'beta.txt', { type: 'text/plain' })
    Object.defineProperty(input, 'files', {
      value: {
        0: alpha,
        1: beta,
        length: 2,
        item: (index: number) => (index === 0 ? alpha : index === 1 ? beta : null),
        [Symbol.iterator]: function* iterator() {
          yield alpha
          yield beta
        },
      },
      configurable: true,
    })
    input?.dispatchEvent(new Event('change'))
    await flushUi(6)

    const text = container.textContent ?? ''
    expect(text).toContain('alpha.txt')
    expect(text).toContain('beta.txt')
    expect(text).not.toContain('att_alpha')

    app.unmount()
    container.remove()
  })
})

// --- attachment writes stay with the record they started on ---
describe('MetaFormView attachment record binding', () => {
  const FIELDS = [
    { id: 'fld_title', name: 'Title', type: 'string' },
    { id: 'fld_files', name: 'Files', type: 'attachment' },
  ]
  const REC_A = () => ({ id: 'rec_A', version: 1, data: { fld_title: 'Alpha', fld_files: ['att_a1', 'att_a2'] } })
  const REC_B = () => ({ id: 'rec_B', version: 1, data: { fld_title: 'Beta', fld_files: ['att_b1'] } })

  function attachment(id: string, filename: string) {
    return {
      id,
      filename,
      mimeType: 'application/pdf',
      size: 1024,
      url: `https://files.example.com/${filename}`,
      thumbnailUrl: null,
      uploadedAt: '2026-03-25T01:00:00.000Z',
    }
  }

  function deferred<T = void>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  // Each call to the returned fn waits on its own deferred, kept in `pending` in call order.
  function deferredFn<T = void>() {
    const pending: Array<ReturnType<typeof deferred<T>>> = []
    const fn = vi.fn(() => {
      const next = deferred<T>()
      pending.push(next)
      return next.promise
    })
    return { fn, pending }
  }

  function mountForm(options: {
    record: Record<string, unknown> | null
    uploadFn?: unknown
    deleteAttachmentFn?: unknown
  }) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const record = ref(options.record)
    const initialValues = ref<Record<string, unknown> | null>(null)
    const submitSpy = vi.fn()
    const Harness = defineComponent({
      render() {
        return h(MetaFormView, {
          fields: FIELDS,
          record: record.value,
          initialValues: initialValues.value,
          loading: false,
          readOnly: false,
          uploadFn: options.uploadFn,
          deleteAttachmentFn: options.deleteAttachmentFn,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    const app = createApp(Harness)
    app.mount(container)
    return {
      container,
      record,
      initialValues,
      submitSpy,
      fileInput: () => container.querySelector('.meta-form-view__file-input') as HTMLInputElement,
      unmount() {
        app.unmount()
        container.remove()
      },
    }
  }

  function pickFiles(input: HTMLInputElement, files: File[]) {
    Object.defineProperty(input, 'files', {
      value: {
        ...files,
        length: files.length,
        item: (index: number) => files[index] ?? null,
        [Symbol.iterator]: function* iterator() {
          yield* files
        },
      },
      configurable: true,
    })
    input.dispatchEvent(new Event('change'))
  }

  // What the form would submit right now.
  async function submitted(view: ReturnType<typeof mountForm>) {
    view.submitSpy.mockClear()
    view.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(view.submitSpy).toHaveBeenCalledTimes(1)
    return view.submitSpy.mock.calls[0][0]
  }

  const fieldError = (view: ReturnType<typeof mountForm>) =>
    view.container.querySelector('.meta-form-view__attachment-field .meta-form-view__field-error')

  it('keeps an upload that ends after the form moved to another record out of that record\'s form', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn })
    const file = new File(['new'], 'new.pdf', { type: 'application/pdf' })

    pickFiles(view.fileInput(), [file])
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    upload.pending[0].resolve(attachment('att_new', 'new.pdf'))
    await flushUi()

    // The upload was A's; B's form keeps B's own list and does not show A's file.
    expect(upload.fn).toHaveBeenCalledWith(file, { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(view.container.textContent).not.toContain('new.pdf')
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1'] })

    view.unmount()
  })

  it('sends every file of a multi-file upload to the record it started on', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn })
    const one = new File(['one'], 'one.pdf', { type: 'application/pdf' })
    const two = new File(['two'], 'two.pdf', { type: 'application/pdf' })

    pickFiles(view.fileInput(), [one, two])
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    upload.pending[0].resolve(attachment('att_one', 'one.pdf'))
    await flushUi()

    // The second file is still uploaded to A, not to the record now shown.
    expect(upload.fn).toHaveBeenCalledTimes(2)
    expect(upload.fn.mock.calls[1]).toEqual([two, { recordId: 'rec_A', fieldId: 'fld_files' }])

    upload.pending[1].resolve(attachment('att_two', 'two.pdf'))
    await flushUi()
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1'] })

    view.unmount()
  })

  it('deletes every attachment of a clear-all from the record it started on and leaves the next record\'s list alone', async () => {
    const remove = deferredFn()
    const view = mountForm({ record: REC_A(), deleteAttachmentFn: remove.fn })

    ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    remove.pending[0].resolve()
    await flushUi()

    // The second delete still names A.
    expect(remove.fn).toHaveBeenCalledTimes(2)
    expect(remove.fn.mock.calls[1]).toEqual(['att_a2', { recordId: 'rec_A', fieldId: 'fld_files' }])

    remove.pending[1].resolve()
    await flushUi()
    // B's list is not emptied by A's clear.
    expect(view.container.querySelector('.meta-form-view__attachment-clear')).not.toBeNull()
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1'] })

    view.unmount()
  })

  it('leaves the next record\'s form data alone when a remove ends after the switch', async () => {
    const remove = deferredFn()
    const view = mountForm({ record: REC_A(), deleteAttachmentFn: remove.fn })

    ;(view.container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click()
    await flushUi()
    // B has never had a value for the field, so any write to it shows up in the payload.
    view.record.value = { id: 'rec_B', version: 1, data: { fld_title: 'Beta' } }
    await flushUi()
    remove.pending[0].resolve()
    await flushUi()

    expect(remove.fn).toHaveBeenCalledWith('att_a1', { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(await submitted(view)).toEqual({ fld_title: 'Beta' })
    expect(view.submitSpy.mock.calls[0][0]).not.toHaveProperty('fld_files')

    view.unmount()
  })

  it('keeps the next record\'s own upload shown as uploading when the earlier record\'s upload ends', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn })

    pickFiles(view.fileInput(), [new File(['late'], 'late.pdf', { type: 'application/pdf' })])
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    expect(view.fileInput().disabled).toBe(false)
    pickFiles(view.fileInput(), [new File(['own'], 'own.pdf', { type: 'application/pdf' })])
    await flushUi()
    expect(upload.fn.mock.calls[1][1]).toEqual({ recordId: 'rec_B', fieldId: 'fld_files' })

    upload.pending[0].resolve(attachment('att_late', 'late.pdf'))
    await flushUi()

    // A's late result neither ends B's activity nor puts A's file into B's list.
    expect(view.fileInput().disabled).toBe(true)
    expect(view.container.querySelector('.meta-form-view__uploading')).not.toBeNull()
    expect(view.container.textContent).not.toContain('late.pdf')

    upload.pending[1].resolve(attachment('att_b2', 'own.pdf'))
    await flushUi()
    expect(view.fileInput().disabled).toBe(false)
    expect(view.container.querySelector('.meta-form-view__uploading')).toBeNull()
    expect(view.container.textContent).toContain('own.pdf')
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1', 'att_b2'] })

    view.unmount()
  })

  it('keeps the next record\'s own upload shown as uploading when the earlier record\'s remove ends', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = deferredFn()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn, deleteAttachmentFn: remove.fn })

    ;(view.container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click()
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    pickFiles(view.fileInput(), [new File(['own'], 'own.pdf', { type: 'application/pdf' })])
    await flushUi()

    remove.pending[0].resolve()
    await flushUi()

    // A's finished remove does not end B's upload activity.
    expect(view.fileInput().disabled).toBe(true)
    expect(view.container.querySelector('.meta-form-view__uploading')).not.toBeNull()

    upload.pending[0].resolve(attachment('att_b2', 'own.pdf'))
    await flushUi()
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1', 'att_b2'] })

    view.unmount()
  })

  it.each(['remove fails', 'clear-all fails', 'clear-all ends'])(
    'keeps the next record\'s own upload shown as uploading when the earlier record\'s %s after the switch',
    async (settle) => {
      const upload = deferredFn<ReturnType<typeof attachment>>()
      const remove = deferredFn()
      const view = mountForm({ record: REC_A(), uploadFn: upload.fn, deleteAttachmentFn: remove.fn })
      const button = settle === 'remove fails' ? '.meta-attachment-list__remove' : '.meta-form-view__attachment-clear'
      const saveButton = () => view.container.querySelector('.meta-form-view__submit') as HTMLButtonElement

      ;(view.container.querySelector(button) as HTMLButtonElement).click()
      await flushUi()
      view.record.value = REC_B()
      await flushUi()
      pickFiles(view.fileInput(), [new File(['own'], 'own.pdf', { type: 'application/pdf' })])
      await flushUi()
      expect(saveButton().disabled).toBe(true)

      if (settle === 'clear-all ends') {
        // Both of A's deletes finish: the clear's success path runs after the switch.
        remove.pending[0].resolve()
        await flushUi()
        remove.pending[1].resolve()
      } else {
        remove.pending[0].reject(new Error('Delete refused'))
      }
      await flushUi()

      // A's settled write neither ends B's upload activity nor shows its error under B.
      expect(view.fileInput().disabled).toBe(true)
      expect(saveButton().disabled).toBe(true)
      expect(view.container.querySelector('.meta-form-view__uploading')).not.toBeNull()
      expect(fieldError(view)).toBeNull()
      expect(view.container.textContent).not.toContain('Delete refused')

      upload.pending[0].resolve(attachment('att_b2', 'own.pdf'))
      await flushUi()
      expect(view.fileInput().disabled).toBe(false)
      expect(saveButton().disabled).toBe(false)
      expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1', 'att_b2'] })

      view.unmount()
    },
  )

  it.each([
    {
      name: 'upload',
      start: (view: ReturnType<typeof mountForm>) =>
        pickFiles(view.fileInput(), [new File(['big'], 'big.pdf', { type: 'application/pdf' })]),
    },
    {
      name: 'remove',
      start: (view: ReturnType<typeof mountForm>) =>
        (view.container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click(),
    },
    {
      name: 'clear-all',
      start: (view: ReturnType<typeof mountForm>) =>
        (view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click(),
    },
  ])('shows no error under the next record when the earlier record\'s $name fails after the switch', async ({ start }) => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = deferredFn()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn, deleteAttachmentFn: remove.fn })

    start(view)
    await flushUi()
    view.record.value = REC_B()
    await flushUi()
    ;[...upload.pending, ...remove.pending].forEach((call) => call.reject(new Error('Storage quota exceeded')))
    await flushUi()

    expect(fieldError(view)).toBeNull()
    expect(view.container.textContent).not.toContain('Storage quota exceeded')
    expect(view.fileInput().disabled).toBe(false)
    expect(await submitted(view)).toEqual({ fld_title: 'Beta', fld_files: ['att_b1'] })

    view.unmount()
  })

  it('appends an upload to the same record\'s form when no switch happens', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn })
    const file = new File(['new'], 'new.pdf', { type: 'application/pdf' })

    pickFiles(view.fileInput(), [file])
    await flushUi()
    expect(view.container.querySelector('.meta-form-view__uploading')).not.toBeNull()
    upload.pending[0].resolve(attachment('att_new', 'new.pdf'))
    await flushUi()

    expect(upload.fn).toHaveBeenCalledWith(file, { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(view.container.textContent).toContain('new.pdf')
    expect(view.container.querySelector('.meta-form-view__uploading')).toBeNull()
    expect(view.fileInput().disabled).toBe(false)
    expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: ['att_a1', 'att_a2', 'att_new'] })

    view.unmount()
  })

  it('updates the same record\'s form after a remove and then a clear-all', async () => {
    const remove = vi.fn().mockResolvedValue(undefined)
    const view = mountForm({ record: REC_A(), deleteAttachmentFn: remove })

    ;(view.container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click()
    await flushUi()
    expect(remove).toHaveBeenCalledWith('att_a1', { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: ['att_a2'] })

    ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
    await flushUi()
    expect(remove).toHaveBeenLastCalledWith('att_a2', { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: [] })
    expect(view.container.querySelector('.meta-form-view__attachment-clear')).toBeNull()

    view.unmount()
  })

  it('shows the error on the same record when its upload or remove fails', async () => {
    const upload = vi.fn().mockRejectedValue(new Error('Storage quota exceeded'))
    const remove = vi.fn().mockRejectedValue(new Error('Delete refused'))
    const view = mountForm({ record: REC_A(), uploadFn: upload, deleteAttachmentFn: remove })

    pickFiles(view.fileInput(), [new File(['big'], 'big.pdf', { type: 'application/pdf' })])
    await flushUi()
    expect(fieldError(view)?.textContent).toBe('Storage quota exceeded')
    expect(view.fileInput().disabled).toBe(false)

    ;(view.container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click()
    await flushUi()
    expect(fieldError(view)?.textContent).toBe('Delete refused')
    expect(view.fileInput().disabled).toBe(false)
    // The failed remove keeps the list as it was.
    expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: ['att_a1', 'att_a2'] })

    view.unmount()
  })

  // A form that moves between create mode and a record (a deep link with its discard prompt accepted, or the record
  // removed under it) is another form too: the late upload stays out of it.
  it.each([
    ['create mode, then rec_B', null, REC_B],
    ['rec_A, then create mode', REC_A, null],
  ] as const)('keeps an upload that ends after the form moved from %s out of the form now shown', async (_label, first, second) => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: first && first(), uploadFn: upload.fn })
    await flushUi()

    pickFiles(view.fileInput(), [new File(['late'], 'late.pdf', { type: 'application/pdf' })])
    await flushUi()
    view.record.value = second && second()
    await flushUi()
    upload.pending[0].resolve(attachment('att_late', 'late.pdf'))
    await flushUi()

    expect(view.container.textContent).not.toContain('late.pdf')
    expect((await submitted(view)).fld_files ?? []).not.toContain('att_late')

    view.unmount()
  })

  it('lands an upload in a create-mode form (no record) even when the prefill arrives during the upload', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const view = mountForm({ record: null, uploadFn: upload.fn })
    const file = new File(['new'], 'new.pdf', { type: 'application/pdf' })

    pickFiles(view.fileInput(), [file])
    await flushUi()
    // The public form loads its prefill late; the form re-syncs but is still the same (record-less) form.
    view.initialValues.value = { fld_title: 'Seeded' }
    await flushUi()
    upload.pending[0].resolve(attachment('att_new', 'new.pdf'))
    await flushUi()

    expect(upload.fn).toHaveBeenCalledTimes(1)
    expect(upload.fn.mock.calls[0][1]).toEqual({ recordId: undefined, fieldId: 'fld_files' })
    expect(upload.fn.mock.calls[0][1].recordId).toBeUndefined()
    expect(view.container.textContent).toContain('new.pdf')
    expect(view.container.querySelector('.meta-form-view__uploading')).toBeNull()
    expect(await submitted(view)).toEqual({ fld_title: 'Seeded', fld_files: ['att_new'] })

    view.unmount()
  })

  it('keeps Save disabled and the field busy while an upload is out, also when the user goes for an earlier file\'s remove', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = vi.fn().mockResolvedValue(undefined)
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn, deleteAttachmentFn: remove })
    const saveButton = () => view.container.querySelector('.meta-form-view__submit') as HTMLButtonElement

    try {
      pickFiles(view.fileInput(), [new File(['one'], 'one.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[0].resolve(attachment('att_n1', 'one.pdf'))
      await flushUi()
      pickFiles(view.fileInput(), [new File(['two'], 'two.pdf', { type: 'application/pdf' })])
      await flushUi()
      // The earlier file's remove, if the form offers it while the second upload runs.
      ;(view.container.querySelectorAll('.meta-attachment-list__remove')[2] as HTMLButtonElement | undefined)?.click()
      await flushUi()

      expect(saveButton().disabled).toBe(true)
      expect(view.container.querySelector('.meta-form-view__uploading')).not.toBeNull()
      expect(view.fileInput().disabled).toBe(true)

      upload.pending[1].resolve(attachment('att_n2', 'two.pdf'))
      await flushUi()
      expect(saveButton().disabled).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it('writes no deleted file back into the list when an upload ends after a remove', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = vi.fn().mockResolvedValue(undefined)
    const view = mountForm({ record: REC_A(), uploadFn: upload.fn, deleteAttachmentFn: remove })

    try {
      pickFiles(view.fileInput(), [new File(['one'], 'one.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[0].resolve(attachment('att_n1', 'one.pdf'))
      await flushUi()
      pickFiles(view.fileInput(), [new File(['two'], 'two.pdf', { type: 'application/pdf' })])
      await flushUi()
      // The earlier file's remove, if the form offers it while the second upload runs.
      ;(view.container.querySelectorAll('.meta-attachment-list__remove')[2] as HTMLButtonElement | undefined)?.click()
      await flushUi()
      upload.pending[1].resolve(attachment('att_n2', 'two.pdf'))
      await flushUi()

      const deletedIds = remove.mock.calls.map((call) => call[0])
      const payload = await submitted(view)
      // No id whose delete was answered is in what the form would submit, and the earlier upload is shown by its name.
      expect((payload.fld_files as string[]).filter((id) => deletedIds.includes(id))).toEqual([])
      expect(view.container.textContent).not.toContain('att_n1')
      expect(payload).toEqual({ fld_title: 'Alpha', fld_files: ['att_a1', 'att_a2', 'att_n1', 'att_n2'] })
    } finally {
      view.unmount()
    }
  })

  it('drops the files a clear-all already deleted when a later delete of it fails', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = deferredFn()
    // No stored file in the field: both files are uploads not saved yet.
    const view = mountForm({ record: { id: 'rec_A', version: 1, data: { fld_title: 'Alpha' } }, uploadFn: upload.fn, deleteAttachmentFn: remove.fn })

    try {
      pickFiles(view.fileInput(), [new File(['one'], 'one.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[0].resolve(attachment('att_n1', 'one.pdf'))
      await flushUi()
      pickFiles(view.fileInput(), [new File(['two'], 'two.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[1].resolve(attachment('att_n2', 'two.pdf'))
      await flushUi()

      ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
      await flushUi()
      remove.pending[0].resolve()
      await flushUi()
      remove.pending[1].reject(new Error('Delete refused'))
      await flushUi()

      expect(remove.fn).toHaveBeenNthCalledWith(1, 'att_n1', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(remove.fn).toHaveBeenNthCalledWith(2, 'att_n2', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(fieldError(view)?.textContent).toBe('Delete refused')
      expect(view.container.textContent).toContain('two.pdf')
      // The file whose delete was answered leaves the list; it is not left behind as a bare id.
      expect(view.container.textContent).not.toContain('att_n1')
      expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: ['att_n2'] })
    } finally {
      view.unmount()
    }
  })

  it('keeps a clear-all whole when the user goes for a later file\'s remove while it runs', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    // A delete stand-in, answered in the order the test chooses: a second delete of the same id fails.
    const deleted = new Set<string>()
    const deletes: Array<() => void> = []
    const remove = vi.fn((id: string) => new Promise<void>((resolve, reject) => {
      deletes.push(() => {
        if (deleted.has(id)) {
          reject(new Error('Delete refused'))
        } else {
          deleted.add(id)
          resolve()
        }
      })
    }))
    const view = mountForm({ record: { id: 'rec_A', version: 1, data: { fld_title: 'Alpha' } }, uploadFn: upload.fn, deleteAttachmentFn: remove })
    const saveButton = () => view.container.querySelector('.meta-form-view__submit') as HTMLButtonElement

    try {
      pickFiles(view.fileInput(), [new File(['one'], 'one.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[0].resolve(attachment('att_n1', 'one.pdf'))
      await flushUi()
      pickFiles(view.fileInput(), [new File(['two'], 'two.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[1].resolve(attachment('att_n2', 'two.pdf'))
      await flushUi()

      ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
      await flushUi()
      // The later file's remove, if the form offers it while the clear runs; its delete is answered first.
      ;(view.container.querySelectorAll('.meta-attachment-list__remove')[1] as HTMLButtonElement | undefined)?.click()
      await flushUi()
      if (deletes.length > 1) {
        deletes[1]()
        await flushUi()
      }
      expect(saveButton().disabled).toBe(true)

      // The clear's delete of the first file, then its delete of the second (sent only now).
      deletes[0]()
      await flushUi()
      deletes[deletes.length - 1]()
      await flushUi()

      expect([...deleted].sort()).toEqual(['att_n1', 'att_n2'])
      expect(fieldError(view)).toBeNull()
      expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: [] })
    } finally {
      view.unmount()
    }
  })

  it('takes a failed clear-all\'s deleted files out of the list as the form holds it then, not as it was when the clear started', async () => {
    const upload = deferredFn<ReturnType<typeof attachment>>()
    const remove = deferredFn()
    const view = mountForm({
      record: { id: 'rec_A', version: 1, data: { fld_title: 'Alpha', fld_files: ['att_a1'] } },
      uploadFn: upload.fn,
      deleteAttachmentFn: remove.fn,
    })

    try {
      pickFiles(view.fileInput(), [new File(['one'], 'one.pdf', { type: 'application/pdf' })])
      await flushUi()
      upload.pending[0].resolve(attachment('att_n1', 'one.pdf'))
      await flushUi()

      ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
      await flushUi()
      // Before the stored file's delete returns, the form gets a new copy of the same record without that file, as the
      // workbench gives it after a stored file's delete; the form re-reads its draft from that copy.
      view.record.value = { id: 'rec_A', version: 2, data: { fld_title: 'Alpha', fld_files: [] } }
      await flushUi()
      remove.pending[0].resolve()
      await flushUi()
      remove.pending[1].reject(new Error('Delete refused'))
      await flushUi()

      expect(remove.fn).toHaveBeenNthCalledWith(1, 'att_a1', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(remove.fn).toHaveBeenNthCalledWith(2, 'att_n1', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(fieldError(view)?.textContent).toBe('Delete refused')
      expect(await submitted(view)).toEqual({ fld_title: 'Alpha', fld_files: [] })
    } finally {
      view.unmount()
    }
  })

  it('leaves the next record\'s form data alone when the earlier record\'s clear-all fails on a later delete after the switch', async () => {
    const remove = deferredFn()
    const view = mountForm({ record: REC_A(), deleteAttachmentFn: remove.fn })

    try {
      ;(view.container.querySelector('.meta-form-view__attachment-clear') as HTMLButtonElement).click()
      await flushUi()
      // B has never had a value for the field, so any write to it shows up in the payload.
      view.record.value = { id: 'rec_B', version: 1, data: { fld_title: 'Beta' } }
      await flushUi()
      remove.pending[0].resolve()
      await flushUi()
      remove.pending[1].reject(new Error('Delete refused'))
      await flushUi()

      expect(remove.fn).toHaveBeenNthCalledWith(1, 'att_a1', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(remove.fn).toHaveBeenNthCalledWith(2, 'att_a2', { recordId: 'rec_A', fieldId: 'fld_files' })
      expect(fieldError(view)).toBeNull()
      expect(await submitted(view)).toEqual({ fld_title: 'Beta' })
      expect(view.submitSpy.mock.calls[0][0]).not.toHaveProperty('fld_files')
    } finally {
      view.unmount()
    }
  })
})

// --- A4: multi-page / prefill / cross-page validation ---
describe('MetaFormView A4 form logic', () => {
  it('renders exactly the flat single-page form when no layout is provided (backward compat)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_a', name: 'A', type: 'string' },
            { id: 'fld_b', name: 'B', type: 'string' },
          ],
          record: null,
          loading: false,
          readOnly: false,
          onSubmit: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    // Both fields visible at once; no page header / nav chrome.
    expect(container.querySelector('#field_fld_a')).not.toBeNull()
    expect(container.querySelector('#field_fld_b')).not.toBeNull()
    expect(container.querySelector('[data-form-page-header]')).toBeNull()
    expect(container.querySelector('[data-form-next]')).toBeNull()
    expect(container.querySelector('[data-form-submit]')).not.toBeNull()

    app.unmount()
    container.remove()
  })

  it('renders only the current page and navigates with Next/Prev', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_a', name: 'A', type: 'string' },
            { id: 'fld_b', name: 'B', type: 'string' },
          ],
          record: null,
          loading: false,
          readOnly: false,
          formLayout: {
            pages: [
              { id: 'p1', title: 'First', fieldIds: ['fld_a'] },
              { id: 'p2', title: 'Second', fieldIds: ['fld_b'] },
            ],
          },
          onSubmit: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    // Page 1: only fld_a, Next present, submit absent.
    expect(container.querySelector('#field_fld_a')).not.toBeNull()
    expect(container.querySelector('#field_fld_b')).toBeNull()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')
    expect(container.querySelector('[data-form-submit]')).toBeNull()

    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()

    // Page 2: only fld_b, Prev present, submit present, Next absent.
    expect(container.querySelector('#field_fld_a')).toBeNull()
    expect(container.querySelector('#field_fld_b')).not.toBeNull()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
    expect(container.querySelector('[data-form-prev]')).not.toBeNull()
    expect(container.querySelector('[data-form-submit]')).not.toBeNull()
    expect(container.querySelector('[data-form-next]')).toBeNull()

    container.querySelector<HTMLButtonElement>('[data-form-prev]')?.click()
    await flushUi()
    expect(container.querySelector('#field_fld_a')).not.toBeNull()

    app.unmount()
    container.remove()
  })

  it('blocks submit on a required field on ANOTHER page and jumps to it (no silent cross-page skip)', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_a', name: 'A', type: 'string' },
            { id: 'fld_required', name: 'Required B', type: 'string', required: true },
          ],
          record: null,
          loading: false,
          readOnly: false,
          formLayout: {
            pages: [
              { id: 'p1', title: 'First', fieldIds: ['fld_a'] },
              { id: 'p2', title: 'Second', fieldIds: ['fld_required'] },
            ],
          },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    // On page 1; submit isn't even shown here, so navigate to page 2 to reach it,
    // then clear the required value to force the cross-page block via the form.
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')

    // Go back to page 1, then submit the form directly (the required field on
    // page 2 is empty). validate() must fail and jump back to page 2.
    container.querySelector<HTMLButtonElement>('[data-form-prev]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')

    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).not.toHaveBeenCalled()
    // Jumped to the page carrying the error, and the inline error is visible there.
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
    expect(container.querySelector('#error_fld_required')).not.toBeNull()
    expect(container.textContent).toContain('Required B is required')

    app.unmount()
    container.remove()
  })

  it('seeds create-mode formData from initialValues but never seeds a read-only field', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_locked', name: 'Locked', type: 'string' },
          ],
          record: null, // create mode
          loading: false,
          readOnly: false,
          fieldPermissions: {
            fld_name: { visible: true, readOnly: false },
            fld_locked: { visible: true, readOnly: true },
          },
          initialValues: { fld_name: 'Seeded', fld_locked: 'should-be-ignored' },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    const nameInput = container.querySelector('#field_fld_name') as HTMLInputElement | null
    expect(nameInput?.value).toBe('Seeded')
    const lockedInput = container.querySelector('#field_fld_locked') as HTMLInputElement | null
    expect(lockedInput?.value).toBe('') // read-only field NOT seeded

    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()

    expect(submitSpy).toHaveBeenCalledWith({ fld_name: 'Seeded' })

    app.unmount()
    container.remove()
  })

  it('never lets initialValues override a loaded record (edit mode)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [{ id: 'fld_name', name: 'Name', type: 'string' }],
          record: { id: 'rec_1', version: 1, data: { fld_name: 'FromRecord' } },
          loading: false,
          readOnly: false,
          initialValues: { fld_name: 'FromPrefill' },
          onSubmit: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    })

    app.mount(container)
    await flushUi()

    const nameInput = container.querySelector('#field_fld_name') as HTMLInputElement | null
    expect(nameInput?.value).toBe('FromRecord')

    app.unmount()
    container.remove()
  })
})

// A number box holding a draft it cannot read ("-", "1e") reports `validity.badInput`, and its value reads "".
// jsdom never reports it, so the cells set it on the box.
describe('MetaFormView number boxes: a draft the box cannot read', () => {
  function mountNumberForm(options: {
    type?: string
    pages?: boolean
    initialValues?: { value: Record<string, unknown> | null }
  } = {}) {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    // Held outside the render, so that the form can be drawn again with the same record, or be handed a new copy of it.
    const record = shallowRef<{ id: string; version: number; data: Record<string, unknown> }>({
      id: 'rec_1',
      version: 1,
      data: { fld_qty: 5, fld_note: 'kept' },
    })
    const message = ref<string | null>(null)
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_qty', name: 'Quantity', type: options.type ?? 'number' },
            { id: 'fld_note', name: 'Note', type: 'string' },
          ],
          ...(options.initialValues
            ? { record: null, initialValues: options.initialValues.value }
            : { record: record.value }),
          loading: false,
          readOnly: false,
          successMessage: message.value,
          ...(options.pages
            ? { formLayout: { pages: [{ id: 'p1', title: 'First', fieldIds: ['fld_qty'] }, { id: 'p2', title: 'Second', fieldIds: ['fld_note'] }] } }
            : {}),
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    const box = () => container.querySelector('#field_fld_qty') as HTMLInputElement
    /** What the box reads, and whether it could read it. */
    async function type(text: string, badInput = false) {
      const input = box()
      Object.defineProperty(input, 'validity', { get: () => ({ badInput }), configurable: true })
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
    }
    async function submit() {
      container.querySelector('form')!.dispatchEvent(new Event('submit'))
      await flushUi()
    }
    /** The focus goes into the box, as before typing in it. */
    function focus() {
      box().focus()
    }
    /** The form is drawn again with nothing it holds changed: a success line comes or goes. */
    async function redraw() {
      message.value = message.value ? null : 'Saved'
      await flushUi()
    }
    /** The form gets a new copy of the same record, with these values: a load of the form's values. */
    async function replaceRecord(data: Record<string, unknown>) {
      record.value = { id: 'rec_1', version: record.value.version + 1, data }
      await flushUi()
    }
    function unmount() {
      app.unmount()
      container.remove()
    }
    return { container, submitSpy, box, type, submit, focus, redraw, replaceRecord, unmount }
  }

  it.each(['number', 'currency', 'percent'])('a %s box left on a draft it cannot read keeps the stored number: Save sends it as it was', async (type) => {
    const form = mountNumberForm({ type })
    await flushUi()
    expect(form.box().value).toBe('5')
    await form.type('', true)
    await form.submit()
    expect(form.submitSpy).toHaveBeenCalledTimes(1)
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 5, fld_note: 'kept' })
    form.unmount()
  })

  it('on a form with pages: the draft is left on the first page, and Save on the last page does not clear the stored number', async () => {
    const form = mountNumberForm({ pages: true })
    await flushUi()
    await form.type('', true)
    form.container.querySelector<HTMLButtonElement>('[data-form-next]')!.click()
    await flushUi()
    expect(form.container.querySelector('#field_fld_qty')).toBeNull()
    await form.submit()
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 5, fld_note: 'kept' })
    form.unmount()
  })

  it('a number typed before the unreadable draft stays: the last number the box could read is sent', async () => {
    const form = mountNumberForm()
    await flushUi()
    await form.type('12')
    await form.type('', true) // "12e"
    await form.submit()
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 12, fld_note: 'kept' })
    form.unmount()
  })

  // Controls (pass before the change too): an empty box still clears, and a number is still taken.
  it('an empty box (nothing typed in it, not an unreadable draft) still clears the stored number', async () => {
    const form = mountNumberForm()
    await flushUi()
    await form.type('')
    await form.submit()
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: null, fld_note: 'kept' })
    form.unmount()
  })

  it('a box emptied and then holding "-" keeps the cleared value, and takes the number once it can be read', async () => {
    const form = mountNumberForm()
    await flushUi()
    await form.type('')
    await form.type('', true) // "-"
    await form.type('-3')
    await form.submit()
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: -3, fld_note: 'kept' })
    form.unmount()
  })

  // A focused box that holds typing of its own keeps it when the form is drawn again.
  it.each(['number', 'currency', 'percent'])('a focused %s box holding a draft it cannot read keeps it through a redraw of the form', async (type) => {
    const form = mountNumberForm({ type })
    try {
      await flushUi()
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('', true) // "-"
      await form.redraw()
      expect(form.box().value).toBe('')
    } finally {
      form.unmount()
    }
  })

  it.each(['number', 'currency', 'percent'])('a focused %s box typed to "-0" (on the way to "-0.5") keeps "-0"', async (type) => {
    const form = mountNumberForm({ type })
    try {
      await flushUi()
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('-0')
      expect(form.box().value).toBe('-0')
      await form.type('-0.5')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: -0.5, fld_note: 'kept' })
    } finally {
      form.unmount()
    }
  })

  // Controls (pass before the change too): leaving the box, typing in another field, and a load of the form's values
  // still show the form's value.
  it.each(['number', 'currency', 'percent'])('a focused %s box typed away from its number and back, then left, shows that number (what Save sends)', async (type) => {
    const form = mountNumberForm({ type })
    try {
      await flushUi()
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('50') // a "0" typed after the 5
      await form.type('5') // and taken back
      form.box().blur()
      await flushUi()
      expect(form.box().value).toBe('5')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 5, fld_note: 'kept' })
    } finally {
      form.unmount()
    }
  })

  it('a box left holding a draft it cannot read shows the stored number again when typing in another field redraws the form, and Save sends it', async () => {
    const form = mountNumberForm()
    try {
      await flushUi()
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('', true) // "-"
      const note = form.container.querySelector('#field_fld_note') as HTMLInputElement
      note.focus()
      expect(document.activeElement).toBe(note)
      note.value = 'kept 2'
      note.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(form.box().value).toBe('5')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 5, fld_note: 'kept 2' })
    } finally {
      form.unmount()
    }
  })

  it.each(['number', 'currency', 'percent'])('a new copy of the same record loaded while the focused %s box holds typing: the box shows the loaded number, which is what Save sends', async (type) => {
    const form = mountNumberForm({ type })
    try {
      await flushUi()
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('12')
      await form.replaceRecord({ fld_qty: 7, fld_note: 'kept' })
      expect(form.box().value).toBe('7')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 7, fld_note: 'kept' })
    } finally {
      form.unmount()
    }
  })

  it.each(['number', 'currency', 'percent'])('prefill arriving after typing in a focused %s box replaces the typing, and Save sends the prefilled number', async (type) => {
    const initialValues = shallowRef<Record<string, unknown> | null>(null)
    const form = mountNumberForm({ type, initialValues })
    try {
      await flushUi()
      expect(form.box().value).toBe('')
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('12')
      expect(form.box().value).toBe('12')
      initialValues.value = { fld_qty: 4 }
      await flushUi()
      expect(document.activeElement).toBe(form.box())
      expect(form.box().value).toBe('4')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledTimes(1)
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 4 })
    } finally {
      form.unmount()
    }
  })

  it.each(['number', 'currency', 'percent'])('Reset replaces typing in a focused %s box with the stored number, and Save sends that number', async (type) => {
    const form = mountNumberForm({ type })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      await flushUi()
      expect(form.box().value).toBe('5')
      form.focus()
      expect(document.activeElement).toBe(form.box())
      await form.type('12')
      expect(form.box().value).toBe('12')
      form.container.querySelector<HTMLButtonElement>('.meta-form-view__reset')!.click()
      await flushUi()
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(document.activeElement).toBe(form.box())
      expect(form.box().value).toBe('5')
      await form.submit()
      expect(form.submitSpy).toHaveBeenCalledTimes(1)
      expect(form.submitSpy).toHaveBeenCalledWith({ fld_qty: 5, fld_note: 'kept' })
    } finally {
      confirmSpy.mockRestore()
      form.unmount()
    }
  })
})

describe('MetaFormView date fields', () => {
  function mountDates(options: { day?: unknown; other?: unknown; readOnly?: boolean; required?: boolean; id?: string } = {}) {
    const submitSpy = vi.fn()
    const record = ref({
      id: options.id ?? 'rec_A',
      version: 1,
      data: { fld_day: options.day ?? '2031-01-02', fld_other: options.other ?? '2031-02-02' },
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_day', name: 'Day', type: 'date', required: options.required ?? false },
            { id: 'fld_other', name: 'Other', type: 'date' },
          ],
          record: record.value,
          loading: false,
          readOnly: options.readOnly ?? false,
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    return {
      container,
      submitSpy,
      record,
      day: () => container.querySelector('#field_fld_day') as HTMLInputElement,
      other: () => container.querySelector('#field_fld_other') as HTMLInputElement,
      unmount() {
        app.unmount()
        container.remove()
      },
    }
  }

  it('keeps the field id, label, required state, and read-only disabled input', async () => {
    const form = mountDates({ required: true, readOnly: true })
    await flushUi()
    const input = form.day()
    expect(input.id).toBe('field_fld_day')
    expect(form.container.querySelector('label[for="field_fld_day"]')).not.toBeNull()
    expect(input.getAttribute('aria-required')).toBe('true')
    expect(input.disabled).toBe(true)
    expect(input.value).toBe('2031-01-02')
    form.unmount()
  })

  it('an invalid draft blocks submit of the previous day and a corrected day submits once', async () => {
    const form = mountDates({ required: true })
    await flushUi()
    const input = form.day()
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(input.value).toBe('2027-02-29')
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).not.toHaveBeenCalled()
    expect(form.container.querySelector('#error_fld_day')?.textContent).toMatch(/Date is not valid|日期无效/)
    input.value = '20261225'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(input.value).toBe('2026-12-25')
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).toHaveBeenCalledTimes(1)
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_day: '2026-12-25', fld_other: '2031-02-02' })
    form.unmount()
  })

  it.each(['date', 'dateTime'] as const)('keeps an invalid %s draft dirty through a same-record loading refresh', async type => {
    const submitSpy = vi.fn()
    const dirtySpy = vi.fn()
    const stored = type === 'date' ? '2031-01-02' : '2026-01-15T00:00:00.000Z'
    const record = ref({ id: 'rec_A', version: 1, data: { when: stored, note: 'before' } })
    const loading = ref(false)
    const locked = ref(false)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(() => h(MetaFormView, {
      fields: [{
        id: 'when',
        name: 'When',
        type,
        ...(type === 'dateTime' ? { property: { timezone: 'Etc/UTC' } } : {}),
      }],
      record: record.value,
      loading: loading.value,
      readOnly: locked.value,
      onSubmit: submitSpy,
      'onUpdate:dirty': dirtySpy,
      onOpenLinkPicker: vi.fn(),
    }))
    app.mount(container)
    try {
      await flushUi()
      const input = () => container.querySelector<HTMLInputElement>('#field_when')!
      const typeDraft = (value: string) => {
        input().value = value
        input().dispatchEvent(new Event('input', { bubbles: true }))
        input().dispatchEvent(new Event('change', { bubbles: true }))
      }
      const submit = () => container.querySelector('form')!.dispatchEvent(new Event('submit'))
      const invalidDraft = type === 'date' ? '2027-02-29' : '2026-06-15 25:00'

      typeDraft(invalidDraft)
      await flushUi()
      expect.soft(dirtySpy).toHaveBeenLastCalledWith(true)

      loading.value = true
      await flushUi(1)
      expect(container.querySelector('form')?.style.display).toBe('none')
      submit()
      await flushUi()
      expect(submitSpy).not.toHaveBeenCalled()
      record.value = { ...record.value, data: { ...record.value.data } }
      loading.value = false
      await flushUi()
      expect.soft(input().value).toBe(invalidDraft)
      submit()
      await flushUi()
      expect.soft(submitSpy).not.toHaveBeenCalled()

      record.value = { ...record.value, version: 2, data: { ...record.value.data, note: 'updated' } }
      await flushUi()
      expect.soft(input().value).toBe(invalidDraft)
      expect.soft(dirtySpy).toHaveBeenLastCalledWith(true)
      submit()
      await flushUi()
      expect.soft(submitSpy).not.toHaveBeenCalled()

      typeDraft(type === 'date' ? '20261226' : '2026-06-16 11:00')
      await flushUi()
      submit()
      await flushUi()
      expect(submitSpy).toHaveBeenCalledTimes(1)
      expect(submitSpy).toHaveBeenCalledWith({
        note: 'updated',
        when: type === 'date' ? '2026-12-26' : '2026-06-16T11:00:00.000Z',
      })
      typeDraft(invalidDraft)
      await flushUi()
      locked.value = true
      await flushUi()
      expect(input().disabled).toBe(true)
      expect(input().value).not.toBe(invalidDraft)
      locked.value = false
      await flushUi()
      expect(input().value).not.toBe(invalidDraft)
    } finally {
      app.unmount()
      container.remove()
    }
  })

  it('picking a day writes it once, and another field or record does not inherit the draft', async () => {
    const form = mountDates()
    await flushUi()
    form.day().value = 'nope'
    form.day().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(form.other().value).toBe('2031-02-02')
    const openOther = () => (form.container.querySelector('#field_fld_other')?.closest('.ms-date')?.querySelector('[data-ms-date-button]') as HTMLButtonElement).click()
    openOther()
    await flushUi()
    ;(form.container.querySelector('[data-date="2031-02-03"]') as HTMLButtonElement).click()
    await flushUi()
    expect(form.other().value).toBe('2031-02-03')
    openOther()
    await flushUi()
    ;(form.container.querySelector('[data-date="2031-02-03"]') as HTMLButtonElement).click()
    await flushUi()
    expect(form.other().value).toBe('2031-02-03')
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).not.toHaveBeenCalled()
    form.record.value = { id: 'rec_B', version: 1, data: { fld_day: '2031-05-05', fld_other: '2031-06-06' } }
    await flushUi()
    expect(form.day().value).toBe('2031-05-05')
    expect(form.other().value).toBe('2031-06-06')
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).toHaveBeenCalledTimes(1)
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_day: '2031-05-05', fld_other: '2031-06-06' })
    form.unmount()
  })

  it.each(['date', 'dateTime'])('keeps a bad %s draft on the current page when the first page also has an error', async type => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const onSubmit = vi.fn()
    const app = createApp(MetaFormView, {
      fields: [
        { id: 'note', name: 'Note', type: 'string', required: true },
        { id: 'when', name: 'When', type },
      ],
      record: null, readOnly: false, loading: false, onSubmit,
      formLayout: { pages: [
        { id: 'p1', title: 'First', fieldIds: ['note'] },
        { id: 'p2', title: 'Second', fieldIds: ['when'] },
      ] },
    })
    app.mount(container)
    try {
      await flushUi()
      container.querySelector<HTMLButtonElement>('[data-form-next]')!.click()
      await flushUi()
      const input = container.querySelector<HTMLInputElement>('#field_when')!
      input.value = type === 'date' ? '2027-02-29' : '2027-03-01 25:00'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      const submit = () => container.querySelector('form')!.dispatchEvent(new Event('submit'))
      submit()
      await flushUi()
      expect(onSubmit).not.toHaveBeenCalled()
      expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
      expect(container.querySelector('#field_when')).toBe(input)
      input.value = type === 'date' ? '2028-02-29' : '2027-03-01 12:00'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
      submit()
      await flushUi()
      expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')
      expect(onSubmit).not.toHaveBeenCalled()
    } finally {
      app.unmount()
      container.remove()
    }
  })

  it('does not submit an old required day after clearing a rejected replacement twice', async () => {
    const form = mountDates({ required: true })
    await flushUi()
    const input = form.day()
    for (const [index, value] of ['', '2027-02-29', ''].entries()) {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      if (index > 0) input.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
    }
    form.container.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).not.toHaveBeenCalled()
    expect(form.container.querySelector('#error_fld_day')?.textContent).toContain('Day')
    form.unmount()
  })

  it('a valid day turned invalid stays on its page, keeps the text, and does not submit the valid day', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_day', name: 'Day', type: 'date' },
            { id: 'fld_note', name: 'Note', type: 'string' },
          ],
          record: { id: 'rec_A', version: 1, data: { fld_day: '2031-01-02', fld_note: 'kept' } },
          loading: false,
          readOnly: false,
          formLayout: {
            pages: [
              { id: 'p1', title: 'First', fieldIds: ['fld_day'] },
              { id: 'p2', title: 'Second', fieldIds: ['fld_note'] },
            ],
          },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    await flushUi()
    const input = () => container.querySelector('#field_fld_day') as HTMLInputElement
    input().value = '20261225'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    input().dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    input().value = '2027-02-29'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')
    expect(input().value).toBe('2027-02-29')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).not.toHaveBeenCalled()
    expect(container.querySelector('#error_fld_day')?.textContent).toMatch(/Date is not valid|日期无效/)
    input().value = '20261226'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    input().dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy).toHaveBeenCalledWith({ fld_day: '2026-12-26', fld_note: 'kept' })
    app.unmount()
    container.remove()
  })

  it('a valid date-time turned unparseable stays on its page and does not keep blocking once it parses', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const stored = '2026-01-15T00:00:00.000Z'
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_dt', name: 'When', type: 'dateTime' },
            { id: 'fld_note', name: 'Note', type: 'string' },
          ],
          record: { id: 'rec_A', version: 1, data: { fld_dt: stored, fld_note: 'kept' } },
          loading: false,
          readOnly: false,
          formLayout: {
            pages: [
              { id: 'p1', title: 'First', fieldIds: ['fld_dt'] },
              { id: 'p2', title: 'Second', fieldIds: ['fld_note'] },
            ],
          },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    await flushUi()
    const input = () => container.querySelector('#field_fld_dt') as HTMLInputElement
    input().value = '2026-06-15 10:00'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    input().value = '2026-06-15 25:00'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')
    expect(input().value).toBe('2026-06-15 25:00')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).not.toHaveBeenCalled()
    input().value = '2026-06-16 11:00'
    input().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy.mock.calls[0][0].fld_dt).not.toBe(stored)
    expect(submitSpy.mock.calls[0][0].fld_note).toBe('kept')
    app.unmount()
    container.remove()
  })

  it('an empty required date does not submit', async () => {
    const form = mountDates({ day: '', required: true })
    await flushUi()
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).not.toHaveBeenCalled()
    expect(form.container.querySelector('#error_fld_day')?.textContent).toMatch(/Day is required|Day 为必填项/)
    form.unmount()
  })

  it('typing over a stored day writes nothing until change or Enter confirms it', async () => {
    const form = mountDates()
    await flushUi()
    const input = form.day()
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_day: '2031-01-02', fld_other: '2031-02-02' })
    form.submitSpy.mockClear()
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).not.toHaveBeenCalled()
    expect(input.value).toBe('2027-02-29')
    input.value = '20261227'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushUi()
    form.container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(form.submitSpy).toHaveBeenCalledTimes(1)
    expect(form.submitSpy).toHaveBeenCalledWith({ fld_day: '2026-12-27', fld_other: '2031-02-02' })
    form.unmount()
  })

  it('reset clears an unaccepted illegal date and date-time draft and submits the stored values', async () => {
    const submitSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const stored = '2026-01-15T00:00:00.000Z'
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_day', name: 'Day', type: 'date' },
            { id: 'fld_dt', name: 'When', type: 'dateTime' },
            { id: 'fld_note', name: 'Note', type: 'string' },
          ],
          record: { id: 'rec_A', version: 1, data: { fld_day: '2031-01-02', fld_dt: stored, fld_note: 'kept' } },
          loading: false,
          readOnly: false,
          formLayout: {
            pages: [
              { id: 'p1', title: 'First', fieldIds: ['fld_day', 'fld_dt'] },
              { id: 'p2', title: 'Second', fieldIds: ['fld_note'] },
            ],
          },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    await flushUi()
    const day = () => container.querySelector('#field_fld_day') as HTMLInputElement
    const when = () => container.querySelector('#field_fld_dt') as HTMLInputElement
    const shown = when().value
    day().value = '2027-02-29'
    day().dispatchEvent(new Event('input', { bubbles: true }))
    day().dispatchEvent(new Event('change', { bubbles: true }))
    when().value = '2026-06-15 25:00'
    when().dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 1 of 2')
    ;(container.querySelector('.meta-form-view__reset') as HTMLButtonElement).click()
    await flushUi()
    expect(day().value).toBe('2031-01-02')
    expect(when().value).toBe(shown)
    container.querySelector<HTMLButtonElement>('[data-form-next]')?.click()
    await flushUi()
    expect(container.querySelector('[data-form-page-indicator]')?.textContent).toContain('Page 2 of 2')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy).toHaveBeenCalledWith({ fld_day: '2031-01-02', fld_dt: stored, fld_note: 'kept' })
    app.unmount()
    container.remove()
  })

  it('skips an unreadable date prefill and keeps a readable day or instant', async () => {
    const submitSpy = vi.fn()
    const instant = '2026-09-23T16:00:00.000Z'
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render() {
        return h(MetaFormView, {
          fields: [
            { id: 'fld_day', name: 'Day', type: 'date' },
            { id: 'fld_kept', name: 'Kept', type: 'date' },
            { id: 'fld_instant', name: 'Instant', type: 'date' },
          ],
          record: null,
          loading: false,
          readOnly: false,
          initialValues: {
            fld_day: 'nope',
            fld_kept: '2026/9/18',
            fld_instant: instant,
          },
          onSubmit: submitSpy,
          onOpenLinkPicker: vi.fn(),
        })
      },
    })
    app.mount(container)
    await flushUi()
    expect((container.querySelector('#field_fld_day') as HTMLInputElement).value).toBe('')
    expect((container.querySelector('#field_fld_kept') as HTMLInputElement).value).toBe('2026-09-18')
    container.querySelector('form')?.dispatchEvent(new Event('submit'))
    await flushUi()
    expect(submitSpy).toHaveBeenCalledTimes(1)
    const payload = submitSpy.mock.calls[0][0] as Record<string, unknown>
    expect(payload.fld_day).toBeUndefined()
    expect(payload.fld_kept).toBe('2026/9/18')
    expect(payload.fld_instant).toBe(instant)
    app.unmount()
    container.remove()
  })
})
