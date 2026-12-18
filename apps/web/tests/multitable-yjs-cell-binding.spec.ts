import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import type { Ref } from 'vue'

// Socket.IO mock: records every `io()` call and hands out a fake socket
// whose lifecycle we drive from the tests.
type Handler = (...args: any[]) => void
const handlers = new Map<string, Handler>()
const emitMock = vi.fn()
const disconnectMock = vi.fn()
const reconnectMock = vi.fn()
const ioMock = vi.fn(() => ({
  connected: true,
  on: (event: string, handler: Handler) => {
    handlers.set(event, handler)
  },
  emit: emitMock,
  disconnect: disconnectMock,
  connect: reconnectMock,
}))

vi.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => ioMock(...args),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: vi.fn(() => 'jwt-token'),
    getCurrentUserId: vi.fn().mockResolvedValue('user_self'),
  }),
}))

async function flushUi(cycles = 12): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function flushLazyRuntime(): Promise<void> {
  await vi.dynamicImportSettled()
  await flushUi()
}

async function loadBinding() {
  // Dynamic import so each test picks up the current stubbed env.
  return import('../src/multitable/composables/useYjsCellBinding')
}

describe('useYjsCellBinding', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    handlers.clear()
    emitMock.mockReset()
    disconnectMock.mockReset()
    reconnectMock.mockReset()
    ioMock.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
    vi.useRealTimers()
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.resetModules()
  })

  it('is inert when VITE_ENABLE_YJS_COLLAB is not "true" (flag off)', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', '')
    vi.resetModules()
    const { useYjsCellBinding } = await loadBinding()

    const onFallback = vi.fn()
    let activeRef: Ref<boolean> | null = null
    let setText: (n: string) => void = () => {}

    app = createApp(defineComponent({
      setup() {
        const binding = useYjsCellBinding({
          recordId: ref('rec_1'),
          fieldId: ref('fld_title'),
          onFallback,
        })
        activeRef = binding.active
        setText = binding.setText
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushLazyRuntime()

    // Discriminating assertion: no Socket.IO client was constructed.
    expect(ioMock).not.toHaveBeenCalled()
    expect(activeRef?.value).toBe(false)
    // fallback 'disabled' is the single contract signal.
    expect(onFallback).toHaveBeenCalledWith('disabled')
    expect(onFallback).toHaveBeenCalledTimes(1)

    // setText is a safe no-op when flag off.
    expect(() => setText('hello')).not.toThrow()
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('is inert when VITE_ENABLE_YJS_COLLAB is "1" (not exactly "true")', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', '1')
    vi.resetModules()
    const { useYjsCellBinding } = await loadBinding()

    app = createApp(defineComponent({
      setup() {
        useYjsCellBinding({
          recordId: ref('rec_1'),
          fieldId: ref('fld_title'),
        })
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushLazyRuntime()

    expect(ioMock).not.toHaveBeenCalled()
  })

  it.each(['text', 'scalar'] as const)('checks the editor owner after loading the %s binding', async (kind) => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    const { useYjsCellBinding } = await loadBinding()
    const { useYjsScalarCell } = await import('../src/multitable/composables/useYjsScalarCell')
    let current = true
    app = createApp(defineComponent({
      setup() {
        const options = { recordId: ref('rec_1'), fieldId: ref('fld_1'), canConnect: () => current }
        if (kind === 'text') useYjsCellBinding(options)
        else useYjsScalarCell(options)
        return () => h('div')
      },
    }))
    app.mount(container!)
    current = false
    await flushLazyRuntime()
    expect(ioMock).not.toHaveBeenCalled()
  })

  it.each(['user lookup', 'subscribe', 'reopen', 'retry', 'same owner'])('checks the owner during %s', async (stage) => {
    const { useYjsDocument } = await import('../src/multitable/composables/useYjsDocument')
    vi.useFakeTimers()
    let current = true
    const api = useYjsDocument(ref('rec_1'), { registerUnmount: false, canConnect: () => current })
    try {
      if (stage === 'user lookup') current = false
      await flushUi()
      if (stage === 'user lookup') {
        expect(ioMock).not.toHaveBeenCalled()
        return
      }
      expect(ioMock).toHaveBeenCalledTimes(1)
      if (stage === 'subscribe') current = false
      if (stage === 'retry') {
        handlers.get('connect_error')!({ data: { code: 'REALTIME_UNAVAILABLE', retry: true } })
        current = false
        await vi.advanceTimersByTimeAsync(31_000)
        expect(reconnectMock).not.toHaveBeenCalled()
        expect(disconnectMock).toHaveBeenCalledTimes(1)
        return
      }
      handlers.get('connect')!()
      if (stage === 'subscribe') {
        expect(emitMock.mock.calls.filter(([event]) => event === 'yjs:subscribe')).toEqual([])
        expect(disconnectMock).toHaveBeenCalledTimes(1)
        return
      }
      expect(emitMock).toHaveBeenCalledWith('yjs:subscribe', { recordId: 'rec_1', protocol: 1, generation: null })
      handlers.get('yjs:error')!({ recordId: 'rec_1', code: 'HELD_ELSEWHERE', message: 'held' })
      current = stage === 'same owner'
      await vi.advanceTimersByTimeAsync(31_000)
      await flushUi()
      expect(ioMock).toHaveBeenCalledTimes(current ? 2 : 1)
    } finally {
      api.dispose()
    }
  })

  it('drives Y.Text when flag is on and the sync handshake completes', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    vi.resetModules()
    const { useYjsCellBinding, isYjsCollabEnabled } = await loadBinding()
    expect(isYjsCollabEnabled()).toBe(true)

    let activeRef: Ref<boolean> | null = null
    let textRef: Ref<string> | null = null
    let setText: (n: string) => void = () => {}

    app = createApp(defineComponent({
      setup() {
        const binding = useYjsCellBinding({
          recordId: ref('rec_1'),
          fieldId: ref('fld_title'),
          // Long enough that the test never trips the timeout.
          connectTimeoutMs: 10_000,
        })
        activeRef = binding.active
        textRef = binding.text
        setText = binding.setText
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushLazyRuntime()

    // io() was called, socket subscribe sent.
    expect(ioMock).toHaveBeenCalledTimes(1)
    handlers.get('connect')?.()
    await flushUi()
    expect(emitMock).toHaveBeenCalledWith('yjs:subscribe', { recordId: 'rec_1', protocol: 1, generation: null })

    // Simulate a sync-protocol message: useYjsDocument uses real
    // y-protocols readSyncMessage, so we need a well-formed envelope. We
    // send a SyncStep2 carrying a primer Y.Doc update that already
    // contains a Y.Text for 'fld_title' — matching what the backend
    // YjsSyncService does by seeding from meta_records.data. Without
    // this, useYjsTextField's seed guard would keep yjsActive=false
    // (no auto-create of empty Y.Text).
    const encodingModule = await import('lib0/encoding')
    const Y = await import('yjs')
    const primerDoc = new Y.Doc()
    const seededText = new Y.Text()
    seededText.insert(0, '')
    primerDoc.getMap('fields').set('fld_title', seededText)
    const primerUpdate = Y.encodeStateAsUpdate(primerDoc)
    primerDoc.destroy()
    const encoder = encodingModule.createEncoder()
    encodingModule.writeVarUint(encoder, 0) // MSG_SYNC (outer envelope in useYjsDocument)
    encodingModule.writeVarUint(encoder, 1) // messageYjsSyncStep2 (y-protocols)
    encodingModule.writeVarUint8Array(encoder, primerUpdate)
    const payload = encodingModule.toUint8Array(encoder)
    handlers.get('yjs:message')?.({ recordId: 'rec_1', data: Array.from(payload) })
    await flushUi()

    expect(activeRef?.value).toBe(true)
    expect(emitMock.mock.calls.some((call) => call[0] === 'yjs:update')).toBe(false)

    // Writing via setText should fire a yjs:update emit (Y.Doc 'update' path).
    setText('hello')
    await flushUi()
    const emittedEvents = emitMock.mock.calls.map((call) => call[0])
    expect(emittedEvents).toContain('yjs:update')
    const updateCall = emitMock.mock.calls.find((call) => call[0] === 'yjs:update')
    expect(updateCall?.[1]).toMatchObject({ recordId: 'rec_1' })
    expect(Array.isArray(updateCall?.[1].data)).toBe(true)

    // text mirrors the Y.Text content.
    expect(textRef?.value).toBe('hello')
  })

  it('the server refuses a change because the record is locked: the binding is read-only from then on, also after it fell back, and takes no text any more', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    vi.resetModules()
    const { useYjsCellBinding } = await loadBinding()
    let readOnlyRef: Ref<boolean> | null = null
    let activeRef: Ref<boolean> | null = null
    let setText: (n: string) => void = () => {}
    app = createApp(defineComponent({
      setup() {
        const binding = useYjsCellBinding({ recordId: ref('rec_1'), fieldId: ref('fld_title'), connectTimeoutMs: 10_000 })
        readOnlyRef = binding.readOnly
        activeRef = binding.active
        setText = binding.setText
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushLazyRuntime()
    handlers.get('connect')?.()
    await flushUi()
    expect(readOnlyRef!.value).toBe(false)

    handlers.get('yjs:invalidated')?.({ recordId: 'rec_1', reason: 'locked' })
    await flushUi()

    expect(readOnlyRef!.value).toBe(true)
    expect(activeRef!.value).toBe(false)
    const sent = emitMock.mock.calls.filter(([event]) => event === 'yjs:update').length
    setText('typed into a locked record')
    await flushUi()
    expect(emitMock.mock.calls.filter(([event]) => event === 'yjs:update').length).toBe(sent)
    expect(readOnlyRef!.value).toBe(true)
  })

  it('the server says at the subscription that the record is read-only for this user: the binding is read-only', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    vi.resetModules()
    const { useYjsCellBinding } = await loadBinding()
    let readOnlyRef: Ref<boolean> | null = null
    app = createApp(defineComponent({
      setup() {
        readOnlyRef = useYjsCellBinding({ recordId: ref('rec_1'), fieldId: ref('fld_title'), connectTimeoutMs: 10_000 }).readOnly
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushLazyRuntime()
    handlers.get('connect')?.()
    handlers.get('yjs:subscribed')?.({ recordId: 'rec_1', generation: 'g-1', readOnly: true })
    await flushUi()
    expect(readOnlyRef!.value).toBe(true)
  })

  it('falls back to REST when the connection times out', async () => {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    vi.resetModules()
    vi.useFakeTimers()
    const { useYjsCellBinding, isYjsCollabEnabled } = await loadBinding()
    expect(isYjsCollabEnabled()).toBe(true)

    const onFallback = vi.fn()
    let activeRef: Ref<boolean> | null = null
    let setText: (n: string) => void = () => {}

    app = createApp(defineComponent({
      setup() {
        const binding = useYjsCellBinding({
          recordId: ref('rec_1'),
          fieldId: ref('fld_title'),
          connectTimeoutMs: 100,
          onFallback,
        })
        activeRef = binding.active
        setText = binding.setText
        return () => h('div')
      },
    }))
    app.mount(container!)
    // Flush initial watcher + lazy Yjs runtime import without advancing
    // the fake timer.
    await flushLazyRuntime()

    expect(ioMock).toHaveBeenCalledTimes(1)
    // Intentionally do NOT fire `connect` / `yjs:message`.

    // Advance timers past the timeout → fallback fires.
    vi.advanceTimersByTime(200)
    await Promise.resolve()
    await nextTick()
    await Promise.resolve()
    await nextTick()

    expect(onFallback).toHaveBeenCalledWith('timeout')
    expect(activeRef?.value).toBe(false)
    // disconnect was invoked as part of tearing down the stale socket.
    expect(disconnectMock).toHaveBeenCalled()

    // After fallback, setText is a no-op (nothing emitted via socket).
    const emitCountBefore = emitMock.mock.calls.length
    setText('post-fallback')
    await Promise.resolve()
    await nextTick()
    expect(emitMock.mock.calls.length).toBe(emitCountBefore)
  })
})

/**
 * A text cell of the grid whose edit goes over the realtime record document: the grid, the cell
 * editor, the binding and the document are the real ones; the server is the socket above.
 *
 * What is pinned is where the text of the user ends up. While the document carries it, confirming
 * makes no ordinary save. Once the server has said that a change of this page was not taken, or
 * the connection is gone, the document carries nothing any more: the text has to stay in the input
 * and has to go out as an ordinary save when the user confirms, with the version the row has.
 */
describe('a text cell of the grid edited over the realtime record document', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    handlers.clear()
    emitMock.mockReset()
    disconnectMock.mockReset()
    reconnectMock.mockReset()
    ioMock.mockClear()
    vi.useRealTimers()
  })
  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  /** The grid with one text field and one row that stands on version 7; the cell is opened for editing. */
  async function openCell(onPatchCell: (...args: unknown[]) => void): Promise<HTMLInputElement> {
    vi.stubEnv('VITE_ENABLE_YJS_COLLAB', 'true')
    vi.resetModules()
    const { default: MetaGridTable } = await import('../src/multitable/components/MetaGridTable.vue')
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp({
      render() {
        return h(MetaGridTable, {
          rows: [{ id: 'rec_1', version: 7, data: { fld_title: 'before' } }],
          visibleFields: [{ id: 'fld_title', name: 'Title', type: 'string' }],
          sortRules: [],
          loading: false,
          currentPage: 1,
          totalPages: 1,
          startIndex: 0,
          selectedRecordId: null,
          canEdit: true,
          canDelete: true,
          onPatchCell,
        })
      },
    })
    app.mount(container)
    await flushUi()
    const cell = container.querySelector('tbody tr.meta-grid__row .meta-grid__cell') as HTMLElement
    cell.click()
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await flushLazyRuntime()
    const input = container.querySelector('.meta-cell-editor__input') as HTMLInputElement | null
    if (!input) throw new Error('the cell editor did not open')
    return input
  }

  /** The server takes the subscription and sends the document, which holds the text of the record. */
  async function serverSendsTheDocument(): Promise<void> {
    expect(ioMock).toHaveBeenCalledTimes(1)
    handlers.get('connect')?.()
    await flushUi()
    expect(emitMock).toHaveBeenCalledWith('yjs:subscribe', { recordId: 'rec_1', protocol: 1, generation: null })
    const encodingModule = await import('lib0/encoding')
    const Y = await import('yjs')
    const primer = new Y.Doc()
    const text = new Y.Text()
    text.insert(0, 'before')
    primer.getMap('fields').set('fld_title', text)
    const update = Y.encodeStateAsUpdate(primer)
    primer.destroy()
    const encoder = encodingModule.createEncoder()
    encodingModule.writeVarUint(encoder, 0)
    encodingModule.writeVarUint(encoder, 1)
    encodingModule.writeVarUint8Array(encoder, update)
    handlers.get('yjs:message')?.({ recordId: 'rec_1', data: Array.from(encodingModule.toUint8Array(encoder)) })
    await flushUi()
  }

  const type = async (input: HTMLInputElement, value: string): Promise<void> => {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
  }
  const confirm = async (input: HTMLInputElement): Promise<void> => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushUi()
  }
  const sentChanges = (): number => emitMock.mock.calls.filter((call) => call[0] === 'yjs:update').length
  const editorInput = (): HTMLInputElement | null => container!.querySelector('.meta-cell-editor__input')

  it('while the document carries the text, confirming makes no ordinary save: the text went to the server as changes of the document', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    await type(input, 'typed over the document')
    expect(sentChanges()).toBeGreaterThan(0)
    await confirm(input)
    expect(editorInput()).toBeNull()
    expect(onPatchCell).not.toHaveBeenCalled()
  })

  it('the server says that a change of this page was not taken: what was typed stays in the input, and confirming saves it the ordinary way, with the version of the row', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    await type(input, 'typed before the refusal')
    const sent = sentChanges()
    expect(sent).toBeGreaterThan(0)

    handlers.get('yjs:invalidated')?.({ recordId: 'rec_1', reason: 'refused' })
    await flushUi()

    // The copy of the document is dropped, and the input still shows what the user typed.
    expect(disconnectMock).toHaveBeenCalled()
    expect(editorInput()).toBe(input)
    expect(input.value).toBe('typed before the refusal')
    // Typing goes on, and nothing of it is sent over the document any more.
    await type(input, 'typed before the refusal, and after')
    expect(sentChanges()).toBe(sent)
    expect(input.value).toBe('typed before the refusal, and after')

    await confirm(input)
    expect(editorInput()).toBeNull()
    expect(onPatchCell).toHaveBeenCalledTimes(1)
    expect(onPatchCell).toHaveBeenCalledWith('rec_1', 'fld_title', 'typed before the refusal, and after', 7)
  })

  it('the connection goes away while the user types, as when the server stops: what was typed stays in the input, and confirming saves it the ordinary way', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    await type(input, 'typed before the stop')

    // The notice of an orderly stop, then the closed connection.
    handlers.get('yjs:invalidated')?.({ recordId: 'rec_1', reason: 'refused' })
    handlers.get('disconnect')?.('io server disconnect')
    await flushUi()

    expect(editorInput()).toBe(input)
    expect(input.value).toBe('typed before the stop')
    await confirm(input)
    expect(onPatchCell).toHaveBeenCalledTimes(1)
    expect(onPatchCell).toHaveBeenCalledWith('rec_1', 'fld_title', 'typed before the stop', 7)
  })

  // The two cases below give the page no notice about the document: its copy is not dropped, so
  // only the binding itself can stop sending over it and hand the edit back to the ordinary save.
  it('the connection is lost without a word from the server, as when the server is killed or the network drops: nothing more is sent over the document, what was typed stays in the input, and confirming saves it the ordinary way, with the version of the row', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    await type(input, 'typed before the loss')
    const sent = sentChanges()
    expect(sent).toBeGreaterThan(0)

    // No notice came before it, and the reason is not the server closing the connection.
    handlers.get('disconnect')?.('transport close')
    await flushUi()

    expect(editorInput()).toBe(input)
    expect(input.value).toBe('typed before the loss')
    await type(input, 'typed before the loss, and after')
    expect(sentChanges()).toBe(sent)
    expect(input.value).toBe('typed before the loss, and after')

    await confirm(input)
    expect(editorInput()).toBeNull()
    expect(onPatchCell).toHaveBeenCalledTimes(1)
    expect(onPatchCell).toHaveBeenCalledWith('rec_1', 'fld_title', 'typed before the loss, and after', 7)
  })

  it('the server answers with an error for this record and keeps the connection, as when it stops serving the record to this user: nothing more is sent over the document, what was typed stays in the input, and confirming saves it the ordinary way, with the version of the row', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    await type(input, 'typed before the error')
    const sent = sentChanges()
    expect(sent).toBeGreaterThan(0)

    // An error and nothing else: no notice about the document, and the connection stays.
    handlers.get('yjs:error')?.({ recordId: 'rec_1', code: 'FORBIDDEN', message: 'No read access' })
    await flushUi()

    expect(editorInput()).toBe(input)
    expect(input.value).toBe('typed before the error')
    await type(input, 'typed before the error, and after')
    expect(sentChanges()).toBe(sent)
    expect(input.value).toBe('typed before the error, and after')

    await confirm(input)
    expect(editorInput()).toBeNull()
    expect(onPatchCell).toHaveBeenCalledTimes(1)
    expect(onPatchCell).toHaveBeenCalledWith('rec_1', 'fld_title', 'typed before the error, and after', 7)
  })

  it('the user had typed nothing when the refusal came: confirming saves nothing', async () => {
    const onPatchCell = vi.fn()
    const input = await openCell(onPatchCell)
    await serverSendsTheDocument()
    handlers.get('yjs:invalidated')?.({ recordId: 'rec_1', reason: 'refused' })
    await flushUi()
    expect(input.value).toBe('before')
    await confirm(input)
    expect(onPatchCell).not.toHaveBeenCalled()
  })
})

