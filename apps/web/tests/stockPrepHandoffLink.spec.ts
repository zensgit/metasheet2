import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { stockPrepHandoffLink } from '../src/multitable/stockPrepHandoffLink'
import { buildMultitableRoute } from '../src/router/multitableRoute'

const id = 'e5c259cf-98a6-413d-b860-de4b4e93b8ef'
const params = { sheetId: 'sheet-测试', viewId: 'view-1' }

describe('handoff notification route', () => {
  it('round-trips the encoded path from the row handoff notifier through the application route', () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [buildMultitableRoute({ render: () => null })] })
    const path = '/multitable/sheet-%E6%B5%8B%E8%AF%95%20%231/view%3Fx%3D1%26y%3D2%25'
    const route = router.resolve(path + '?stockPrepHandoff=' + id)
    expect(stockPrepHandoffLink(route)).toEqual({
      kind: 'notification', batchId: id, sheetId: 'sheet-测试 #1', viewId: 'view?x=1&y=2%',
    })
  })
  it('distinguishes an ordinary table visit from a notification', () => {
    expect(stockPrepHandoffLink()).toEqual({ kind: 'absent' })
    expect(stockPrepHandoffLink({ params, query: {} })).toEqual({ kind: 'absent' })
    expect(stockPrepHandoffLink({ params, query: { stockPrepHandoff: id.toUpperCase() } }))
      .toEqual({ kind: 'notification', batchId: id, ...params })
  })
  it.each([null, '', '..', 'batch-1', ' ' + id, id + '\n', id + '/complete', encodeURIComponent('../' + id), [id], [id, id]]
    .map(value => ({ value })))('rejects invalid or ambiguous query %#', ({ value }) => {
    expect(stockPrepHandoffLink({ params, query: { stockPrepHandoff: value } })).toEqual({ kind: 'invalid' })
  })
  it.each(['', ' ', '..', 'a/b', 'a\\b', ['sheet-1']].map(value => ({ value })))('requires a single table and view %#', ({ value }) => {
    for (const key of ['sheetId', 'viewId']) {
      expect(stockPrepHandoffLink({ params: { ...params, [key]: value }, query: { stockPrepHandoff: id } }))
        .toEqual({ kind: 'invalid' })
    }
  })
})
