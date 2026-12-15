import { describe, expect, it } from 'vitest'
import { routeBoardQuestion } from '../src/services/integration/stockPreparation/boardAssistant'

describe('qian batch clarification', () => {
  it.each([
    '最近两批有什么变化？',
    '上个版本到现在变过什么',
    '最近两次记录对比起来，哪些地方调整了',
    '和上一版相比呢',
    '跟上回比，这次的备料有什么不同',
    '跟上回比，这次的备料有什么不同。',
    'compare the latest two batches',
    'Compare the latest two batches!',
    'what changed since the previous batch',
  ])('routes a pure comparison without an on-site or archive source to batch: %s', (text) => {
    expect(routeBoardQuestion(text)).toEqual({ kind: 'batch' })
  })

  it.each([
    '现场最近两批有什么变化？',
    'What changed on site since the previous batch?',
    '归档里上个版本到现在变过什么',
    'What changed in the archive since the previous batch?',
    '从来源记录对比最近两批有什么变化？',
    'Compare the latest two batches from the named source.',
  ])('keeps an explicit on-site, archive, or named source out of batch: %s', (text) => {
    expect(routeBoardQuestion(text).kind).not.toBe('batch')
  })

  it.each([
    '最近两批的采购有什么变化？',
    'Which purchased items changed since the previous batch?',
    '其他项目和上一版相比呢',
    'Compare the latest two batches across projects.',
    '最近两批有什么变化？帮我改成完成。',
  ])('keeps a purchase, cross-project, or edit qualifier out of batch: %s', (text) => {
    expect(routeBoardQuestion(text).kind).not.toBe('batch')
  })
})
