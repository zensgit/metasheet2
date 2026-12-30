import { describe, expect, it } from 'vitest'
import { batchMessage } from '../../src/multitable/automation-batch-message'
import { batchMessageTitle } from '../../src/multitable/automation-batch-config'

const id = 'b7323923-672b-4d8e-9120-7545e01e1172'

describe('合并消息', () => {
  it('uses a single static title, the personal count and a final standalone path', () => {
    const title = batchMessageTitle({ titleTemplate: ' 请\n处理 ', bodyTemplate: '不发送正文' }, '规则')
    const path = `/multitable/s_1/v%201?batchRows=a.${id}`
    expect(batchMessage(title, 20, 's_1', 'v 1', id)).toEqual({
      text: '请 处理：有 20 行待处理', path, message: `请 处理：有 20 行待处理\n${path}`,
    })
    expect(batchMessage('入库', 1, 's', 'v', id).text).toBe('入库：有 1 行待处理')
    expect(batchMessage('入库', 500, 's', 'v', id).text).toBe('入库：有 500 行待处理')
  })

  it('never includes a count for a group even when the number of assigned rows changes', () => {
    const one = batchMessage('入库', 1, 's', 'v', id, true)
    expect(batchMessage('入库', 500, 's', 'v', id, true)).toEqual(one)
    expect(one.message).toBe(`入库：有一批记录待处理\n/multitable/s/v?batchRows=a.${id}`)
  })

  it('does not build empty or oversized batches, or paths with traversal', () => {
    for (const count of [0, 1.1, 501]) expect(() => batchMessage('标题', count, 's', 'v', id)).toThrow()
    for (const view of ['..', 'a/b', 'x?y', '%2e%2e']) expect(() => batchMessage('标题', 1, 's', view, id)).toThrow()
  })
})
