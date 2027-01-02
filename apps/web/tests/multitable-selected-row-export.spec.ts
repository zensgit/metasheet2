import { describe, expect, it } from 'vitest'
import { selectedRowExportValue } from '../src/multitable/utils/selected-row-export'

const cell = (type: string, value: unknown, names = {}, property = {}) =>
  selectedRowExportValue({ id: 'f', type, property } as Parameters<typeof selectedRowExportValue>[0], value, names, true)

describe('a cell of the "selected rows" export', () => {
  it('writes links, people and files by name, never by id', () => {
    expect(cell('link', ['rec_1', 'rec_2'], { links: { f: [{ id: 'rec_1', display: '甲' }, { id: 'rec_2', display: '乙' }] } })).toBe('甲, 乙')
    expect(cell('link', ['rec_1'])).toBe('')
    expect(cell('attachment', ['att_1', 'att_2'], { attachments: { f: [{ id: 'att_1', filename: '图纸.pdf' }, { id: 'att_2', filename: 'att_2' }] } })).toBe('图纸.pdf')
    const people = { people: { f: [{ id: 'u_1', display: '张三' }] } }
    expect(cell('person', ['u_1', { dirty: true }], people)).toBe('张三')
    expect(cell('createdBy', 'u_1', people)).toBe('张三')
    expect(String(cell('person', ['u_gone'], people))).not.toContain('u_gone')
  })

  it('writes rich text as text, and keeps numbers and tick boxes as they are', () => {
    expect(cell('longText', '<p>你好 <b>世界</b></p>', {}, { rich: true })).toBe('你好 世界')
    expect(cell('longText', '<p>', {})).toBe('<p>')
    expect(cell('number', 1.5)).toBe(1.5)
    expect(cell('boolean', false)).toBe(false)
    expect(cell('multiSelect', ['a', 'b'])).toBe('a; b')
    expect(cell('location', { address: '上海' })).toBe('{"address":"上海"}')
    expect(cell('string', null)).toBe('')
  })
})
