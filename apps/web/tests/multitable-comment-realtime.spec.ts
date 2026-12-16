import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import { useMultitableCommentRealtime } from '../src/multitable/composables/useMultitableCommentRealtime'

const getCurrentUserId = vi.fn().mockResolvedValue('user_self')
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
    getCurrentUserId,
    getToken: vi.fn(() => 'jwt-self'),
  }),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
  getApiBase: () => '',
}))

async function flushUi(cycles = 4): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('useMultitableCommentRealtime', () => {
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

  function mountDrawer(visible = true) {
    const reloadSelectedRecordComments = vi.fn().mockResolvedValue(undefined)
    const refreshUnreadCount = vi.fn().mockResolvedValue(undefined)
    const sheetId = ref<string | null>('sheet_ops')
    const selectedRecordId = ref('rec_1')
    const commentsVisible = ref(visible)

    app = createApp(defineComponent({
      setup() {
        useMultitableCommentRealtime({
          sheetId,
          selectedRecordId,
          commentsVisible,
          reloadSelectedRecordComments,
          refreshUnreadCount,
        })
        return () => h('div')
      },
    }))
    app.mount(container!)
    return { sheetId, selectedRecordId, commentsVisible, reloadSelectedRecordComments, refreshUnreadCount }
  }

  it('does not join a stale room when the sheet changes while identity is loading', async () => {
    let resolveUser!: (id: string) => void
    getCurrentUserId.mockReturnValueOnce(new Promise<string>(resolve => { resolveUser = resolve }))
    const { sheetId } = mountDrawer()
    sheetId.value = 'current'
    await flushUi()
    resolveUser('user_self')
    await flushUi(6)
    expect(emitMock.mock.calls).toEqual([
      ['join-sheet', 'current'],
      ['join-comment-record', { spreadsheetId: 'current', rowId: 'rec_1' }],
    ])
  })

  it('tracks only the visible selected comment record, including after reconnect', async () => {
    const { sheetId, selectedRecordId, commentsVisible, reloadSelectedRecordComments } = mountDrawer(false)
    const first = { spreadsheetId: 'sheet_ops', rowId: 'rec_1' }
    const second = { spreadsheetId: 'sheet_ops', rowId: 'rec_2' }
    const current = { spreadsheetId: 'sheet_finance', rowId: 'rec_2' }
    const created = ({ spreadsheetId, rowId }: typeof first) => handlers.get('comment:created')?.({
      comment: { id: 'c1', containerId: spreadsheetId, targetId: rowId, authorId: 'user_other' },
    })
    await flushUi(6)
    handlers.get('connect')?.()
    created(first)
    expect(emitMock.mock.calls).toEqual([['join-sheet', 'sheet_ops']])

    emitMock.mockClear()
    commentsVisible.value = true
    await flushUi()
    selectedRecordId.value = 'rec_2'
    await flushUi()
    created(first)
    sheetId.value = 'sheet_finance'
    await flushUi()
    created(second)
    expect(reloadSelectedRecordComments).not.toHaveBeenCalled()
    expect(emitMock.mock.calls).toEqual([
      ['join-comment-record', first],
      ['leave-comment-record', first],
      ['join-comment-record', second],
      ['leave-comment-record', second],
      ['leave-sheet', 'sheet_ops'],
      ['join-sheet', 'sheet_finance'],
      ['join-comment-record', current],
    ])

    emitMock.mockClear()
    handlers.get('connect')?.()
    created(current)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(1)
    commentsVisible.value = false
    await flushUi()
    created(current)
    handlers.get('connect')?.()
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(1)
    expect(emitMock.mock.calls).toEqual([
      ['join-sheet', 'sheet_finance'],
      ['join-comment-record', current],
      ['leave-comment-record', current],
      ['join-sheet', 'sheet_finance'],
    ])
    expect(ioMock).toHaveBeenCalledTimes(1)
  })

  it('catches up once on each confirmed join and leaves late rooms without reading them', async () => {
    const { sheetId, selectedRecordId, commentsVisible, reloadSelectedRecordComments } = mountDrawer()
    const first = { spreadsheetId: 'sheet_ops', rowId: 'rec_1' }
    const second = { spreadsheetId: 'sheet_ops', rowId: 'rec_2' }
    const current = { spreadsheetId: 'sheet_finance', rowId: 'rec_2' }
    const joined = (room: typeof first) => handlers.get('joined-comment-record')?.(room)
    await flushUi(6)
    handlers.get('connect')?.()
    expect(reloadSelectedRecordComments).not.toHaveBeenCalled()
    joined(first)
    joined(first)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(1)
    handlers.get('connect')?.()
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(1)
    joined(first)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(2)

    selectedRecordId.value = second.rowId
    await flushUi()
    sheetId.value = current.spreadsheetId
    await flushUi()
    emitMock.mockClear()
    joined(first)
    joined(second)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(2)
    expect(emitMock.mock.calls).toEqual([
      ['leave-comment-record', first],
      ['leave-comment-record', second],
    ])
    joined(current)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(3)

    handlers.get('connect')?.()
    commentsVisible.value = false
    await flushUi()
    emitMock.mockClear()
    joined(current)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(3)
    expect(emitMock.mock.calls).toEqual([['leave-comment-record', current]])
  })

  it('joins sheet rooms and refreshes record comments/unread state on realtime events', async () => {
    const { sheetId, reloadSelectedRecordComments, refreshUnreadCount } = mountDrawer()
    await flushUi(6)
    expect(ioMock).toHaveBeenCalledTimes(1)
    expect(ioMock.mock.calls[0]?.[1]).toMatchObject({
      autoConnect: true,
      transports: ['websocket'],
      auth: { token: 'jwt-self' },
    })
    expect(ioMock.mock.calls[0]?.[1]).not.toHaveProperty('query')
    expect(emitMock).toHaveBeenCalledWith('join-sheet', 'sheet_ops')

    handlers.get('comment:created')?.({
      comment: {
        id: 'c1',
        containerId: 'sheet_ops',
        targetId: 'rec_1',
        authorId: 'user_other',
        content: 'hello',
        resolved: false,
        createdAt: '2026-04-04T00:00:00.000Z',
      },
    })
    await flushUi(2)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(1)

    handlers.get('comment:mention')?.({
      comment: {
        id: 'c2',
        containerId: 'sheet_ops',
        targetId: 'rec_1',
        authorId: 'user_other',
        content: 'ping',
        resolved: false,
        createdAt: '2026-04-04T00:01:00.000Z',
      },
    })
    await flushUi(2)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(2)
    expect(refreshUnreadCount).toHaveBeenCalledTimes(2)

    handlers.get('comment:resolved')?.({ commentId: 'c2', targetId: 'rec_1', authorId: 'user_other' })
    await flushUi(2)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(3)

    handlers.get('comment:updated')?.({
      comment: {
        id: 'c3',
        containerId: 'sheet_ops',
        targetId: 'rec_1',
        authorId: 'user_other',
        content: 'edited',
        resolved: false,
        createdAt: '2026-04-04T00:02:00.000Z',
      },
    })
    await flushUi(2)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(4)
    expect(refreshUnreadCount).toHaveBeenCalledTimes(4)

    handlers.get('comment:deleted')?.({
      commentId: 'c3',
      targetId: 'rec_1',
      authorId: 'user_other',
    })
    await flushUi(2)
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(5)
    expect(refreshUnreadCount).toHaveBeenCalledTimes(5)

    sheetId.value = 'sheet_finance'
    await flushUi(4)
    expect(emitMock).toHaveBeenCalledWith('leave-sheet', 'sheet_ops')
    expect(emitMock).toHaveBeenCalledWith('join-sheet', 'sheet_finance')

    // Events already in flight can arrive after the same row id opens in a different sheet.
    const stale = { spreadsheetId: 'sheet_ops', rowId: 'rec_1', commentId: 'c1' }
    handlers.get('comment:created')?.({
      comment: { id: 'c1', containerId: 'sheet_ops', targetId: 'rec_1', authorId: 'user_other' },
    })
    handlers.get('comment:resolved')?.(stale)
    handlers.get('comment:deleted')?.(stale)
    await flushUi()
    expect(reloadSelectedRecordComments).toHaveBeenCalledTimes(5)
  })
})
