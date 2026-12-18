import { describe, expect, it } from 'vitest'
import { checkYidaMappings, yidaMappingFlagText } from '../src/services/integration/yidaMappingCheck'
import { blankMappingRow, type YidaSetupMappingRow } from '../src/services/integration/yidaSetupMapping'

// Issue #7092: is each chosen YiDa field ID the column the operator means? Synthetic titles and IDs only.
const field = (fieldId: string, label: string, componentName = 'TextField', parentId: string | null = null) => ({ fieldId, label, componentName, parentId })
const row = (source: string, target: string): YidaSetupMappingRow => ({ ...blankMappingRow(source), target })
const codes = (checks: ReturnType<typeof checkYidaMappings>, source: string) => checks.find(check => check.source === source)?.flags.map(flag => flag.code)

describe('checkYidaMappings (issue #7092)', () => {
  it('without the current form directory nothing is checked, and each mapped row says so', () => {
    const checks = checkYidaMappings([row('quantity', 'numberField_a'), row('projectNo', '')], null)
    expect(checks).toHaveLength(1)
    expect(checks[0]).toMatchObject({ source: 'quantity', key: true, level: 'unchecked', title: null })
    expect(codes(checks, 'quantity')).toEqual(['no-catalog'])
    expect(yidaMappingFlagText(checks[0], checks[0].flags[0])).toContain('读取表单字段')
  })

  it('a field titled with the usual name, alone on the form, needs nothing', () => {
    const checks = checkYidaMappings([row('quantity', 'numberField_a')], [field('numberField_a', '数量', 'NumberField'), field('textField_b', '备注')])
    expect(checks[0]).toMatchObject({ level: 'ok', title: '数量', componentLabel: '数字', flags: [] })
  })

  it('数量 → 「总数量」 while 「申请数量」 is also on the form: both are named, nothing is decided', () => {
    const fields = [field('numberField_total', '总数量', 'NumberField'), field('numberField_apply', '申请数量', 'NumberField'), field('textField_note', '数量说明')]
    const checks = checkYidaMappings([row('quantity', 'numberField_total')], fields)
    expect(checks[0].level).toBe('review')
    expect(codes(checks, 'quantity')).toEqual(['similar-elsewhere'])
    const flag = checks[0].flags[0]
    // Only fields that could take a number are offered as the alternative.
    expect(flag.code === 'similar-elsewhere' && flag.fields.map(other => other.fieldId)).toEqual(['numberField_apply'])
    expect(yidaMappingFlagText(checks[0], flag)).toBe('表单里还有 「申请数量」numberField_apply 也像「数量」，确认选的是对的那一列。')
  })

  it('review P2: 数量 chosen while 「申请数量」 and 「总数量」 are also on the form still lists both, with their IDs', () => {
    const fields = [field('numberField_qty', '数量', 'NumberField'), field('numberField_apply', '申请数量', 'NumberField'),
      field('numberField_total', '总数量', 'NumberField')]
    const checks = checkYidaMappings([row('quantity', 'numberField_qty')], fields)
    expect(checks[0]).toMatchObject({ key: true, level: 'review', title: '数量' })
    expect(codes(checks, 'quantity')).toEqual(['similar-elsewhere'])
    expect(yidaMappingFlagText(checks[0], checks[0].flags[0]))
      .toBe('表单里还有 「申请数量」numberField_apply、「总数量」numberField_total 也像「数量」，确认选的是对的那一列。')
    // Another usual name of the same stock-prep field is named too.
    const alias = checkYidaMappings([row('quantity', 'numberField_qty')], [field('numberField_qty', '数量', 'NumberField'), field('numberField_pcs', '件数', 'NumberField')])
    expect(codes(alias, 'quantity')).toEqual(['exact-elsewhere'])
  })

  it('a field titled with another stock-prep field\'s usual name is not a look-alike (「父组件图号」 for 图号)', () => {
    const checks = checkYidaMappings([row('componentCode', 'textField_code'), row('parentCode', 'textField_parent')],
      [field('textField_code', '图号'), field('textField_parent', '父组件图号')])
    expect(checks.map(check => check.level)).toEqual(['ok', 'ok'])
  })

  it('re-review P2: 图号 on 「父组件图号」 is flagged on the 图号 row, while the right pairing stays quiet', () => {
    const fields = [field('textField_parent', '父组件图号'), field('textField_parent2', '父图号')]
    const wrong = checkYidaMappings([row('componentCode', 'textField_parent'), row('parentCode', 'textField_parent2')], fields)
    expect(wrong[0]).toMatchObject({ source: 'componentCode', key: true, level: 'review', title: '父组件图号' })
    expect(codes(wrong, 'componentCode')).toEqual(['other-field-name'])
    expect(yidaMappingFlagText(wrong[0], wrong[0].flags[0])).toBe('所选字段「父组件图号」是备料「父组件图号」的常见叫法，确认没有把「父组件图号」的列选给「图号」。')
    const right = checkYidaMappings([row('componentCode', 'textField_code'), row('parentCode', 'textField_parent')],
      [field('textField_code', '图号'), field('textField_parent', '父组件图号')])
    expect(right.map(check => check.level)).toEqual(['ok', 'ok'])
  })

  it('a field titled exactly like the stock-prep field elsewhere on the form is pointed out', () => {
    const checks = checkYidaMappings([row('quantity', 'numberField_total')], [field('numberField_total', '总数量', 'NumberField'), field('numberField_qty', '数量', 'NumberField')])
    expect(codes(checks, 'quantity')).toEqual(['exact-elsewhere'])
  })

  it('two swapped text fields are both flagged, each naming the row that holds the right column', () => {
    const fields = [field('textField_code', '图号'), field('textField_name', '名称')]
    const checks = checkYidaMappings([row('componentCode', 'textField_name'), row('componentName', 'textField_code')], fields)
    expect(codes(checks, 'componentCode')).toEqual(['exact-elsewhere', 'name-unlike', 'other-field-name'])
    expect(codes(checks, 'componentName')).toEqual(['exact-elsewhere', 'name-unlike', 'other-field-name'])
    expect(yidaMappingFlagText(checks[0], checks[0].flags[0])).toBe('表单里叫「图号」的是 「图号」textField_code（已映射给「名称」），确认没有选错列。')
  })

  it('two fields with the same title stay two fields: the check is by ID and names the other one', () => {
    const fields = [field('numberField_one', '数量', 'NumberField'), field('numberField_two', '数量', 'NumberField')]
    const first = checkYidaMappings([row('quantity', 'numberField_one')], fields)
    const second = checkYidaMappings([row('quantity', 'numberField_two')], fields)
    expect(first[0]).toMatchObject({ target: 'numberField_one', title: '数量', level: 'review' })
    expect(codes(first, 'quantity')).toEqual(['same-title'])
    const flag = second[0].flags[0]
    expect(second[0].target).toBe('numberField_two')
    expect(flag.code === 'same-title' && flag.fields.map(other => other.fieldId)).toEqual(['numberField_one'])
  })

  it('an ID that is not a writable field of this form, an untitled field and a wrong control are each named', () => {
    const fields = [field('textField_sub', '数量', 'NumberField', 'tableField_parent'), field('textField_blank', '  '), field('textField_qty', '件数')]
    const checks = checkYidaMappings([row('quantity', 'textField_sub'), row('projectNo', 'textField_blank'), row('priority', 'numberField_missing')], fields)
    expect(codes(checks, 'quantity')).toEqual(['not-on-form'])
    expect(codes(checks, 'projectNo')).toEqual(['untitled'])
    expect(codes(checks, 'priority')).toEqual(['not-on-form'])
    const wrongControl = checkYidaMappings([row('quantity', 'textField_qty')], fields)
    expect(codes(wrongControl, 'quantity')).toEqual(['control-mismatch'])
  })

  it('优先级 is checked but is not a key field', () => {
    const checks = checkYidaMappings([row('priority', 'selectField_p')], [field('selectField_p', '紧急程度', 'SelectField')])
    expect(checks[0]).toMatchObject({ key: false, level: 'review' })
    expect(codes(checks, 'priority')).toEqual(['name-unlike'])
  })
})
