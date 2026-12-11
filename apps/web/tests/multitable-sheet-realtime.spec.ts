import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import { useMultitableSheetRealtime } from '../src/multitable/composables/useMultitableSheetRealtime'

const handlers = new Map<string, (...args: any[]) => void>()
const emitMock = vi.fn()
const disconnectMock = vi.fn()
const ioMock = vi.fn(() => ({
  on: (event: string, handler: (...args: any[]) => void) => {
    handlers.set(event, handler)
  },
  emit: emitMock,
  disconnect: disconnectMock,
}))

vi.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => ioMock(...args),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUserId: vi.fn().mockResolvedValue('user_self'),
    getToken: vi.fn(() => 'jwt-self'),
  }),
}))

vi.mock('../src/utils/api', () => ({
  getApiBase: () => '',
}))

async function flushUi(cycles = 4): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('useMultitableSheetRealtime', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    handlers.clear()
    emitMock.mockReset()
    disconnectMock.mockReset()
    ioMock.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
  })

  it('joins sheet rooms with token auth and refetches for remote record updates only', async () => {
    const reloadCurrentSheetPage = vi.fn().mockResolvedValue(undefined)
    const reloadSelectedRecordContext = vi.fn().mockResolvedValue(undefined)
    const applyRemoteRecordPatch = vi.fn().mockResolvedValue(true)
    const mergeRemoteRecord = vi.fn().mockResolvedValue(true)
    const removeLocalRecord = vi.fn().mockReturnValue(true)
    const sheetId = ref('sheet_ops')
    const selectedRecordId = ref('rec_1')
    const visibleRecordIds = ref(['rec_1', 'rec_2'])
    const structuralFieldIds = ref(['fld_status'])

    app = createApp(defineComponent({
      setup() {
        useMultitableSheetRealtime({
          sheetId,
          selectedRecordId,
          visibleRecordIds,
          structuralFieldIds,
          reloadCurrentSheetPage,
          reloadSelectedRecordContext,
          applyRemoteRecordPatch,
          mergeRemoteRecord,
          removeLocalRecord,
        })
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushUi(6)

    expect(ioMock).toHaveBeenCalledTimes(1)
    expect(ioMock.mock.calls[0]?.[1]).toMatchObject({
      autoConnect: true,
      transports: ['websocket'],
      auth: { token: 'jwt-self' },
    })
    expect(ioMock.mock.calls[0]?.[1]).not.toHaveProperty('query')
    expect(emitMock).toHaveBeenCalledWith('join-sheet', 'sheet_ops')

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-updated',
        fieldIds: ['fld_title'],
        recordIds: ['rec_1'],
        recordPatches: [{
          recordId: 'rec_1',
          version: 8,
          patch: { fld_title: 'Remote title' },
        }],
      },
    })
    await flushUi(4)

    expect(applyRemoteRecordPatch).not.toHaveBeenCalled()
    expect(mergeRemoteRecord).toHaveBeenCalledWith('rec_1')
    expect(reloadCurrentSheetPage).not.toHaveBeenCalled()
    expect(reloadSelectedRecordContext).not.toHaveBeenCalled()

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_self',
        kind: 'record-updated',
        recordIds: ['rec_1'],
      },
    })
    await flushUi(3)
    expect(applyRemoteRecordPatch).not.toHaveBeenCalled()
    expect(mergeRemoteRecord).toHaveBeenCalledTimes(1)

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-updated',
        fieldIds: ['fld_status'],
        recordIds: ['rec_1'],
      },
    })
    await flushUi(4)
    expect(reloadCurrentSheetPage).toHaveBeenCalledTimes(1)
    expect(reloadSelectedRecordContext).toHaveBeenCalledWith('rec_1')

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-updated',
        fieldIds: ['fld_title'],
        recordIds: ['rec_2'],
      },
    })
    await flushUi(4)
    expect(mergeRemoteRecord).toHaveBeenCalledWith('rec_2')
    expect(reloadCurrentSheetPage).toHaveBeenCalledTimes(1)

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-deleted',
        recordIds: ['rec_2'],
      },
    })
    await flushUi(4)
    expect(removeLocalRecord).toHaveBeenCalledWith('rec_2')

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-created',
        recordIds: ['rec_3'],
      },
    })
    await flushUi(4)
    expect(reloadCurrentSheetPage).toHaveBeenCalledTimes(2)

    sheetId.value = 'sheet_finance'
    await flushUi(4)
    expect(emitMock).toHaveBeenCalledWith('leave-sheet', 'sheet_ops')
    expect(emitMock).toHaveBeenCalledWith('join-sheet', 'sheet_finance')
  })

  it('refetches an actorless dependent row in the editing user’s sheet', async () => {
    const reloadCurrentSheetPage = vi.fn().mockResolvedValue(undefined)
    const mergeRemoteRecord = vi.fn().mockResolvedValue(true)

    app = createApp(defineComponent({
      setup() {
        useMultitableSheetRealtime({
          sheetId: ref('sheet_ops'),
          selectedRecordId: ref(null),
          visibleRecordIds: ref(['rec_edited', 'rec_dependent']),
          structuralFieldIds: ref<string[]>([]),
          reloadCurrentSheetPage,
          mergeRemoteRecord,
        })
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushUi(6)

    const onSheetOp = handlers.get('sheet:op')!
    onSheetOp({
      data: {
        spreadsheetId: 'sheet_ops',
        kind: 'record-updated',
        actorId: 'user_self',
        recordIds: ['rec_edited'],
        fieldIds: ['fld_title'],
      },
    })
    onSheetOp({
      data: {
        spreadsheetId: 'sheet_ops',
        kind: 'record-updated',
        recordIds: ['rec_dependent'],
        fieldIds: ['fld_formula'],
      },
    })
    await flushUi(6)

    expect(mergeRemoteRecord.mock.calls).toEqual([['rec_dependent']])
    expect(reloadCurrentSheetPage).not.toHaveBeenCalled()
  })

  it('ignores legacy value patches and refetches the changed record', async () => {
    const reloadCurrentSheetPage = vi.fn().mockResolvedValue(undefined)
    const applyRemoteRecordPatch = vi.fn().mockResolvedValue(false)
    const mergeRemoteRecord = vi.fn().mockResolvedValue(true)

    app = createApp(defineComponent({
      setup() {
        useMultitableSheetRealtime({
          sheetId: ref('sheet_ops'),
          selectedRecordId: ref('rec_1'),
          visibleRecordIds: ref(['rec_1']),
          structuralFieldIds: ref<string[]>([]),
          reloadCurrentSheetPage,
          applyRemoteRecordPatch,
          mergeRemoteRecord,
        })
        return () => h('div')
      },
    }))
    app.mount(container!)
    await flushUi(6)

    handlers.get('sheet:op')?.({
      type: 'cell-update',
      data: {
        spreadsheetId: 'sheet_ops',
        actorId: 'user_other',
        kind: 'record-updated',
        fieldIds: ['fld_title'],
        recordIds: ['rec_1'],
        recordPatches: [{
          recordId: 'rec_1',
          version: 9,
          patch: { fld_title: 'Fallback title' },
        }],
      },
    })
    await flushUi(4)

    expect(applyRemoteRecordPatch).not.toHaveBeenCalled()
    expect(mergeRemoteRecord).toHaveBeenCalledWith('rec_1')
    expect(reloadCurrentSheetPage).not.toHaveBeenCalled()
  })
})
