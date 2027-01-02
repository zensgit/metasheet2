import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createYidaOwnerClient } from '../src/services/integration/yidaOwner'
import { autoMatchYidaRows, buildTargetMapping, changedYidaFields, droppedYidaRows, inferYidaSource, registrationRows, sourceColumnType,
  targetMappingRows, yidaSettingReason } from '../src/services/integration/yidaTargetSettings'
import { buildYidaStaticPlan, parseYidaStaticRows } from '../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { catalog, connection, draft, fields, id, list, observation, ok, preview, setting, settingsList, submitted, token } from './fixtures/yidaTargetSettings'

describe('#7251 sheet mappings', () => {
  const standard = ['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode', 'quantity']
  const template = ['项目号', '图号', '名称', '组件规格', '材料', '源版本', '父组件图号', '总用量']
  const columns = (names: string[]) => names.map((name, i) => ({ ...fields[i], name }))

  it.each([
    ['中文业务名', ['项目编号', '产品图号', '产品名称', '型号规格', '材质', '版本号', '父图号', '备料数量']],
    ['英文标准键', standard],
    ['英文工作表列名', ['Project No', 'Component Code', 'Component Name', 'Component Specification', 'Material',
      'PLM Source Version', 'Parent Component Code', 'Total Quantity']],
  ] as const)('maps %s to the working sheet and keeps the primary contract', (_, labels) => {
    const form = catalog(1)
    form.fields.forEach((item, i) => { item.label = labels[i] })
    const sheet = columns(template)
    const rows = targetMappingRows(form, sheet, true)
    expect(rows.map(row => row.fieldId)).toEqual(sheet.map(field => field.id))
    expect(rows.map(row => row.source)).toEqual(standard)
    const { config } = buildTargetMapping(form, rows, sheet, true)
    expect(config.fieldMap.map(item => item.required)).toEqual([true, true, true, true, true, true, false, true])
    expect(config.businessKey).toEqual(standard.slice(0, 7))
    expect(config.emptyKeyFields).toEqual(['parentCode'])
    rows[6].fieldId = ''
    expect(() => buildTargetMapping(form, rows, sheet, true)).toThrow('父组件图号')
  })

  it('prefers a unique exact label regardless of order and never steals an existing choice', () => {
    const form = catalog(2)
    form.fields[0].label = '物料名称'
    form.fields[1].label = '名称'
    form.fields.splice(2)
    const sheet = [fields[2]]
    const rows = targetMappingRows(form, sheet, false)
    expect(rows.map(row => row.fieldId)).toEqual(['', fields[2].id])
    expect(autoMatchYidaRows(rows.reverse(), sheet, false)).toBe(0)
    const other = { ...fields[2], name: '物料名称', id: 'other' }
    expect(autoMatchYidaRows(rows, [other, ...sheet], false)).toBe(1)
    expect(rows.map(row => [row.source, row.fieldId])).toEqual([['col2', fields[2].id], ['col1', 'other']])
  })

  it('skips ambiguous columns, duplicate receivers and incompatible types without guessing from order', () => {
    const form = catalog(2)
    form.fields[1].label = '物料图号'
    form.fields[2].label = '物料名称'
    form.fields[4].label = '规格'
    const sheet = [fields[0], { ...fields[0], id: 'duplicate' }, fields[1], { ...fields[1], name: '产品图号', id: 'alias' },
      { ...fields[7], name: '物料名称' }, fields[3]]
    for (const primary of [true, false]) {
      const rows = targetMappingRows(form, sheet, primary)
      expect(rows.every(row => !row.fieldId)).toBe(true)
      expect(autoMatchYidaRows(rows, sheet, primary)).toBe(0)
    }
  })

  it('never assigns the same primary business field to two different columns', () => {
    const form = catalog(2)
    form.fields.splice(2)
    form.fields[1].label = '项目编号'
    const sheet = [fields[0], { ...fields[0], name: '项目编号', id: 'second' }]
    const rows = targetMappingRows(form, sheet, true)
    expect(rows.every(row => !row.fieldId && !row.source)).toBe(true)
    rows[1].fieldId = 'second'
    expect(autoMatchYidaRows(rows, sheet, true)).toBe(0)
    expect(rows[1]).toMatchObject({ source: 'projectNo', fieldId: 'second' })
    expect(rows[0]).toMatchObject({ source: '', fieldId: '' })
  })

  it('uses only the supplied view and never substitutes raw quantity or an obsolete pack copy', () => {
    const form = catalog(1)
    form.fields[7].label = '需求数量'
    const sheet = columns(template)
    const legacy = [
      { ...fields[3], id: 'old-spec', property: { stockPreparation: { extension: true } } },
      { ...fields[6], id: 'ext_parentDrawingNo' },
      { ...fields[7], id: 'raw', name: '单层用量' },
      { ...fields[7], id: 'key', name: '需求数量', property: { stockPreparation: { key: true } } },
    ]
    const rows = targetMappingRows(form, legacy, true)
    expect(rows.every(row => !row.fieldId)).toBe(true)
    expect(autoMatchYidaRows(rows, [...legacy, ...sheet], true)).toBe(8)
    expect(rows.map(row => row.fieldId)).toEqual(sheet.map(field => field.id))
    expect(autoMatchYidaRows(rows, sheet, true)).toBe(0)
  })

  it('infers a manual primary assignment from either side and refuses contradictions or inaccessible columns', () => {
    const row = targetMappingRows(catalog(1), fields, true)[1]
    expect(inferYidaSource({ ...row, label: '自定义接收列' }, fields)).toBe('componentCode')
    expect(inferYidaSource(row, [{ ...fields[1], name: '自定义来源列' }])).toBe('componentCode')
    expect(inferYidaSource({ ...row, label: '产品名称' }, fields)).toBe('')
    expect(inferYidaSource({ ...row, label: '数量' }, fields)).toBe('')
    expect(inferYidaSource(row, [])).toBe('')
    expect(inferYidaSource(row, [{ ...fields[1], type: 'formula' }])).toBe('')
    row.source = ''
    expect(autoMatchYidaRows([row], fields, true)).toBe(0)
    expect(row.source).toBe('componentCode')
    row.source = 'material'
    row.fieldId = ''
    expect(autoMatchYidaRows([row], fields, true)).toBe(0)
    expect(row).toMatchObject({ fieldId: '', source: 'material' })
  })

  it('restores only saved assignments, including unavailable columns, until explicitly asked to fill gaps', () => {
    const form = catalog(2)
    const original = setting(2)
    const previous = { ...original, columns: original.columns.slice(1), config: {
      ...original.config, fieldMap: original.config.fieldMap.slice(1),
    } }
    const sheet = fields.filter((_, i) => i !== 1)
    const rows = targetMappingRows(form, sheet, false, previous)
    expect(rows[0].fieldId).toBe('')
    expect(rows[1].fieldId).toBe(fields[1].id)
    expect(autoMatchYidaRows(rows, sheet, false)).toBe(1)
    expect(rows[0].fieldId).toBe(fields[0].id)
    expect(() => buildTargetMapping(form, rows, sheet, false)).toThrow('不可用')
  })

  it('keeps what was filled in through a re-read, and drops only fields that are gone or changed type', () => {
    const form = catalog(2)
    Object.assign(form.fields[1], { componentName: 'SelectField' })
    const draft = targetMappingRows(form, fields, false)
    Object.assign(draft[1], { fieldId: fields[1].id, optionsText: '甲\n乙', selection: { mode: 'fixed', values: ['乙'] } })
    draft[0].fieldId = ''
    draft[2].yidaRequired = true
    const again = catalog(2)
    Object.assign(again.fields[1], { componentName: 'SelectField', label: '新标签' })
    Object.assign(again.fields[3], { componentName: 'NumberField' })
    again.fields.splice(4, 1)
    again.fields.unshift({ fieldId: 'extra', label: '新增项', componentName: 'TextField', parentId: null })
    const rows = targetMappingRows(again, fields, false, undefined, draft)
    // An emptied row stays empty, the new field takes an unused source, and the changed field starts blank.
    expect(rows.map(row => [row.target, row.source, row.fieldId])).toEqual([
      ['extra', 'col6', ''], ['component0', 'col1', ''], ['component1', 'col2', fields[1].id],
      ['component2', 'col3', fields[2].id], ['component3', 'col7', ''],
    ])
    expect(rows[2]).toMatchObject({ label: '新标签', optionsText: '甲\n乙', selection: { mode: 'fixed', values: ['乙'] } })
    expect(rows[3].yidaRequired).toBe(true)
    expect(droppedYidaRows(draft, rows)).toEqual([draft[3].label, draft[4].label])
    // A saved mapping made for the old type does not come back either.
    expect(targetMappingRows(again, fields, false, setting(2), draft)[4]).toMatchObject({ target: 'component3', fieldId: '' })
    expect(targetMappingRows(form, fields, false, undefined, []).filter(row => row.fieldId)).toHaveLength(5)
  })

  it('ignores optional unmapped changes and ordering but reports a newly required or renamed mapping', () => {
    const before = catalog(2), after = catalog(2)
    Object.assign(before.fields[0], { componentName: 'SelectField', options: ['甲', '乙'] })
    Object.assign(after.fields[0], { componentName: 'SelectField', options: ['乙', '甲'] })
    const draft = targetMappingRows(before, fields, false)
    draft[4].fieldId = ''
    after.fields.pop()
    const newlyAdded = { fieldId: 'new', label: '备注', componentName: 'TextField', parentId: null }
    after.fields.push(newlyAdded)
    after.fields.reverse()
    expect(changedYidaFields(before, after, draft)).toEqual([])
    Object.assign(newlyAdded, { required: true })
    after.fields[1].label = '新规格'
    const names = changedYidaFields(before, after, draft).join('')
    expect(names).toContain('备注')
    expect(names).toContain('新规格')
  })

  it('does not restore an incompatible mapping when reopening a setting saved after field changes', () => {
    const changed = catalog(2)
    changed.fields[0].componentName = 'NumberField'
    const saved = setting(2, { enabled: false, closedReason: 'FORM_READ_REQUIRED' })
    const rows = targetMappingRows(changed, fields, false, saved)
    expect(rows[0]).toMatchObject({ target: 'component0', control: 'number', fieldId: '' })
    expect(rows[1]).toMatchObject({ target: 'component1', fieldId: fields[1].id })
  })

  it.each(['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])('defaults a new %s to raw even without a list', componentName => {
    const form = catalog(2)
    form.fields[0].componentName = componentName
    const rows = targetMappingRows(form, [], false)
    expect(autoMatchYidaRows(rows, fields, false)).toBe(5)
    expect(rows[0].selection).toEqual({ mode: 'raw' })
    const { config } = buildTargetMapping(form, rows, fields, false)
    expect(config.fieldCatalog[0]).toEqual({ id: 'component0', control: rows[0].control, required: false, selection: { mode: 'raw' } })
    const sample = JSON.parse(registrationRows(config, id(1)))
    const value = '合成甲,合成乙'
    sample[0][rows[0].source] = value
    const payload = buildYidaStaticPlan({ config, rows: sample }).rows[0].payload
    expect(payload?.component0).toEqual(['MultiSelectField', 'CheckboxField'].includes(componentName) ? [value] : value)
    const again = catalog(2)
    Object.assign(again.fields[0], { componentName, options: ['合成丙'] })
    expect(changedYidaFields(form, again, rows)).toEqual([])
    const restored = targetMappingRows(again, fields, false, setting(2, { config }))
    expect(buildTargetMapping(again, restored, fields, false).config).toEqual(config)
    const refreshed = targetMappingRows(again, fields, false, undefined, rows)
    expect(refreshed[0]).toMatchObject({ selection: { mode: 'raw' }, optionsText: '合成丙' })
    refreshed[0].optionsText = '合成手填'
    const next = catalog(2)
    Object.assign(next.fields[0], { componentName, options: ['合成丁'] })
    expect(targetMappingRows(next, fields, false, undefined, refreshed)[0].optionsText).toBe('合成手填')
    expect(droppedYidaRows(rows, rows.slice(1))).toEqual([rows[0].label])
    delete rows[0].selection
    expect(changedYidaFields(form, again, rows)).toEqual(['「项目号」选项已变'])
    again.fields[0].componentName = 'TextField'
    expect(changedYidaFields(form, again, restored)).toEqual(['「项目号」类型已变'])
  })

  it('fills a new choice field from the form, and never replaces a saved or typed list', () => {
    const read = (options?: string[]) => {
      const form = catalog(2)
      Object.assign(form.fields[0], { componentName: 'SelectField', ...(options ? { options } : {}) })
      return form
    }
    const fresh = targetMappingRows(read(['甲', '乙']), fields, false)
    expect(fresh[0]).toMatchObject({ optionsText: '甲\n乙', formOptions: ['甲', '乙'] })
    delete fresh[0].selection
    const saved = setting(2, buildTargetMapping(read(['甲', '乙']), fresh, fields, false))
    expect(saved.config.fieldCatalog[0]).toEqual({ id: 'component0', control: 'select', required: false, options: ['甲', '乙'] })
    const restored = targetMappingRows(read(['甲', '丙']), fields, false, saved)
    expect(restored[0]).toMatchObject({ optionsText: '甲\n乙', formOptions: ['甲', '丙'] })
    expect(restored[0].selection).toBeUndefined()
    expect(buildTargetMapping(read(['甲', '丙']), restored, fields, false).config).toEqual(saved.config)
    fresh[0].optionsText = '甲\n丁'
    expect(targetMappingRows(read(['甲', '丙']), fields, false, undefined, fresh)[0]).toMatchObject({ optionsText: '甲\n丁', formOptions: ['甲', '丙'] })
    // The next read could not tell: the text stays, and no earlier list is compared with it.
    const unknown = targetMappingRows(read(), fields, false, undefined, fresh)[0]
    expect(unknown.optionsText).toBe('甲\n丁')
    expect(unknown.formOptions).toBeUndefined()
    expect(targetMappingRows(read(), fields, false)[0].optionsText).toBe('')
    fresh[0].optionsText = ' '
    expect(targetMappingRows(read(['甲', '丙']), fields, false, undefined, fresh)[0].optionsText).toBe('甲\n丙')
  })

  it('does not report a list copied from the form as lost work when that field disappears', () => {
    const form = catalog(2)
    Object.assign(form.fields[0], { label: '无对应列', componentName: 'SelectField', options: ['甲'] })
    const draft = targetMappingRows(form, fields, false)
    expect(draft[0]).toMatchObject({ fieldId: '', optionsText: '甲' })
    expect(droppedYidaRows(draft, draft.slice(1))).toEqual([])
    draft[0].optionsText = '甲\n乙'
    expect(droppedYidaRows(draft, draft.slice(1))).toEqual(['无对应列'])
  })

  it('accepts a named conflict cause only from the known list and only beside the generic conflict', () => {
    const reason = (code: string, value?: string) => yidaSettingReason(code, new Headers(value ? { 'x-yida-setting-reason': value } : {}))
    expect(reason('YIDA_INITIALIZATION_CONFLICT', 'YIDA_SETTING_EXISTS')).toBe('YIDA_SETTING_EXISTS')
    expect(reason('YIDA_INITIALIZATION_CONFLICT', 'SYN-UNKNOWN')).toBeUndefined()
    expect(reason('YIDA_INITIALIZATION_CONFLICT')).toBeUndefined()
    expect(reason('YIDA_INITIALIZATION_UNAVAILABLE', 'YIDA_SETTING_EXISTS')).toBeUndefined()
  })

  // The form knows a record that is already there by these seven values. Raw scalar writing is explicit and keeps the
  // original value as the business key. Lists remain refused for identity fields.
  it.each(['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])('slot 1 handles a project number on %s', componentName => {
    const form = catalog(1)
    Object.assign(form.fields[0], { label: '设备编号', componentName })
    const rows = targetMappingRows(form, fields, true)
    expect(rows[0].fieldId).toBe('')
    rows[0].fieldId = fields[0].id
    rows[0].source = inferYidaSource(rows[0], fields)
    expect(rows[0].source).toBe('projectNo')
    const multi = ['MultiSelectField', 'CheckboxField'].includes(componentName)
    const reason = '「设备编号」身份字段必须原样发送，不能改成其他选项，也不能用多选。'
    if (multi) {
      expect(() => buildTargetMapping(form, rows, fields, true)).toThrow(reason)
      rows[0].optionsText = 'SYN-01\n设备乙'
      rows[0].selection = { mode: 'raw' }
      expect(() => buildTargetMapping(form, rows, fields, true)).toThrow(reason)
      return
    }
    rows[0].selection = { mode: 'raw' }
    const data = buildTargetMapping(form, rows, fields, true)
    expect(data.config.fieldCatalog[0].selection).toEqual({ mode: 'raw' })
    const raw = { projectNo: 'SYN-02', componentCode: 'D', componentName: '零件', specification: 'S',
      material: 'M', version: 'V1', quantity: 2, parentCode: 'P' }
    const planned = buildYidaStaticPlan({ config: data.config, rows: [raw] }).rows[0]
    expect(planned.payload?.component0).toBe('SYN-02')
    expect(planned.localBusinessKey).toContain('SYN-02')
    expect(planned.issues).toHaveLength(0)
  })

  it.each(['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'])('slot 1 sends a project number to %s only as it is', componentName => {
    const form = catalog(1)
    Object.assign(form.fields[0], { label: '设备编号', componentName })
    const rows = targetMappingRows(form, fields, true)
    expect(rows[0].fieldId).toBe('')
    rows[0].fieldId = fields[0].id
    rows[0].source = inferYidaSource(rows[0], fields)
    expect(rows[0].source).toBe('projectNo')
    const multi = ['MultiSelectField', 'CheckboxField'].includes(componentName)
    const reason = '「设备编号」身份字段必须原样发送，不能改成其他选项，也不能用多选。'
    rows[0].optionsText = 'SYN-01\n设备乙'
    const same = { mode: 'map' as const, entries: [{ from: 'SYN-01', values: ['SYN-01'] }] }
    for (const selection of [{ mode: 'map' as const, entries: [{ from: 'SYN-01', values: ['设备乙'] }] },
      { mode: 'map' as const, entries: [...same.entries, { from: 'SYN-02', values: ['设备乙'] }] },
      { mode: 'fixed' as const, values: ['SYN-01'] }]) {
      rows[0].selection = selection
      expect(() => buildTargetMapping(form, rows, fields, true)).toThrow(reason)
    }
    rows[0].selection = same
    if (multi) {
      expect(() => buildTargetMapping(form, rows, fields, true)).toThrow(reason)
      delete rows[0].selection
      expect(() => buildTargetMapping(form, rows, fields, true)).toThrow(reason)
      return
    }
    const data = buildTargetMapping(form, rows, fields, true)
    const saved = setting(1, data)
    const restored = targetMappingRows(form, fields, true, saved)
    expect(restored[0].selection).toEqual(same)
    if (restored[0].selection?.mode === 'map') restored[0].selection.entries[0].from = 'SYN-02'
    expect(data.config.fieldCatalog[0].selection).toEqual(same)
    const raw = { projectNo: 'SYN-01', componentCode: 'D', componentName: '零件', specification: 'S',
      material: 'M', version: 'V1', quantity: 2, parentCode: 'P' }
    const planned = buildYidaStaticPlan({ config: data.config, rows: [raw] }).rows[0]
    expect(planned.payload?.component0).toBe('SYN-01')
    expect(planned.localBusinessKey).toContain('SYN-01')
    const bad = buildYidaStaticPlan({ config: data.config, rows: [{ ...raw, projectNo: 'SYN-02' }] }).rows[0]
    expect(bad.issues.map(issue => issue.code)).toContain('FIELD_OPTION_INVALID')
    expect(bad.payload).toBeUndefined()
    // Without a rule the options themselves are the allowed values: also sent as it is.
    delete rows[0].selection
    expect(buildTargetMapping(form, rows, fields, true).config.fieldCatalog[0]).toEqual({ id: 'component0', control: data.config.fieldCatalog[0].control,
      required: data.config.fieldCatalog[0].required, options: ['SYN-01', '设备乙'] })
  })

  it('starts the project number of the product form with option matching', () => {
    const form = catalog(1)
    Object.assign(form.fields[0], { componentName: 'SelectField', options: ['SYN-01'] })
    const rows = targetMappingRows(form, fields, true)
    expect(rows[0]).toMatchObject({ source: 'projectNo', optionsText: 'SYN-01' })
    expect(rows[0].selection).toBeUndefined()
    expect(buildTargetMapping(form, rows, fields, true).config.fieldCatalog[0]).toMatchObject({ options: ['SYN-01'] })
    const managed = targetMappingRows(Object.assign(form, { formUuid: 'FORM-2' }), fields, false)
    expect(managed[0].selection).toEqual({ mode: 'raw' })
  })

  it('allows a raw scalar on a non-query identity field but never a list', () => {
    const form = catalog(1)
    form.fields[1].componentName = 'SelectField'
    const rows = targetMappingRows(form, fields, true)
    const { config } = buildTargetMapping(form, rows, fields, true)
    expect(config.fieldCatalog[1].selection).toEqual({ mode: 'raw' })
    expect(config.businessKey).toContain('componentCode')
    form.fields[1].componentName = 'MultiSelectField'
    expect(() => buildTargetMapping(form, targetMappingRows(form, fields, true), fields, true)).toThrow('不能用多选')
  })

  it('a managed target has no identity field of its own: the same columns take a changed option, a fixed one or a list', () => {
    for (const componentName of ['SelectField', 'CheckboxField']) {
      const form = catalog(2)
      form.fields[0].componentName = componentName
      const rows = targetMappingRows(form, fields, false)
      expect(rows[0].fieldId).toBe(fields[0].id)
      rows[0].optionsText = 'SYN-01\n设备乙'
      for (const selection of [{ mode: 'map' as const, entries: [{ from: 'SYN-01', values: ['设备乙'] }] }, { mode: 'fixed' as const, values: ['设备乙'] }]) {
        rows[0].selection = selection
        expect(buildTargetMapping(form, rows, fields, false).config.fieldCatalog[0].selection).toEqual(selection)
      }
    }
  })

  it('keeps the selected option rules specific to the sheet and validates before registration', () => {
    const form = catalog(2)
    form.fields[0].componentName = 'MultiSelectField'
    const rows = targetMappingRows(form, fields, false)
    rows[0].optionsText = '装配\n调试'
    rows[0].selection = { mode: 'fixed', values: ['装配', '调试'] }
    const fixed = buildTargetMapping(form, rows, fields, false)
    expect(buildYidaStaticPlan({ config: fixed.config, rows: JSON.parse(registrationRows(fixed.config, id(1))) }).rows[0].payload?.component0).toEqual(['装配', '调试'])
    rows[0].selection = { mode: 'map', entries: [{ from: 'F', values: ['调试'] }] }
    const { config } = buildTargetMapping(form, rows, fields, false)
    const sample = JSON.parse(registrationRows(config, id(1)))
    expect(sample[0][rows[0].source]).toEqual('F')
    expect(buildYidaStaticPlan({ config, rows: sample }).rows[0].payload?.component0).toEqual(['调试'])
    rows[0].selection.entries.push({ from: 'F', values: ['装配'] })
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('一个备料值')
    rows[0].selection.entries.pop()
    rows[0].optionsText = '装配'
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('重新选择')
    rows[0].fieldId = ''
    expect(buildTargetMapping(form, rows, fields, false).config.fieldCatalog.some(f => f.id === rows[0].target)).toBe(false)
  })

  it('keeps the seven legacy identity fields and requires quantity on A', () => {
    const result = setting(1)
    expect(result.config.businessKey).toEqual(['projectNo', 'componentCode', 'componentName', 'specification', 'material', 'version', 'parentCode'])
    expect(result.config.emptyKeyFields).toEqual(['parentCode'])
    const rows = targetMappingRows(catalog(1), fields, true)
    rows[7].fieldId = ''
    expect(() => buildTargetMapping(catalog(1), rows, fields, true)).toThrow('数量')
  })
  it('supports five arbitrarily labelled text fields, keeping server identity out of the payload', () => {
    const form = catalog(2)
    form.fields.forEach((f, i) => { f.label = '列' + (i + 1) })
    const rows = targetMappingRows(form, fields, false)
    expect(rows.every(row => !row.fieldId)).toBe(true)
    rows.forEach((row, i) => { row.fieldId = fields[i].id })
    const mapped = buildTargetMapping(form, rows, fields, false)
    expect(mapped.config.businessKey).toEqual(['idempotencyKey'])
    expect(mapped.config.emptyKeyFields).toEqual([])
    expect(mapped.columns.map(item => item.source)).toEqual(['col1', 'col2', 'col3', 'col4', 'col5'])
    const text = registrationRows(mapped.config, id(14))
    const plan = buildYidaStaticPlan({ config: mapped.config, rows: parseYidaStaticRows(text, mapped.config) })
    expect(plan.rows[0].status).toBe('planned_create')
    expect(Object.keys(plan.rows[0].payload ?? {})).toEqual(form.fields.map(item => item.fieldId))
    rows[0].fieldId = ''
    expect(buildTargetMapping(form, rows, fields, false).config.fieldCatalog).toHaveLength(5)
    rows[0].yidaRequired = true
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('必填')
    rows[0].fieldId = fields[7].id
    expect(() => buildTargetMapping(form, rows, fields, false)).toThrow('类型不符')
  })
  it('does not offer the internal key or computed columns and restores earlier assignments by component id', () => {
    expect(sourceColumnType({ ...fields[0], property: { stockPreparation: { key: true } } })).toBeNull()
    expect(sourceColumnType({ ...fields[0], type: 'formula' })).toBeNull()
    const form = catalog(2)
    form.fields.reverse()
    const restored = targetMappingRows(form, fields, false, setting(2))
    expect(restored[0]).toMatchObject({ target: 'component4', fieldId: 'column4', source: 'col5' })
  })
})

describe('#7251 owner settings client', () => {
  const fetchSpy = vi.fn()
  let client: ReturnType<typeof createYidaOwnerClient>
  beforeEach(() => {
    localStorage.setItem('auth_token', token); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockReset()
    client = createYidaOwnerClient()
  })
  afterEach(() => { client.dispose(); vi.unstubAllGlobals() })
  it('reads original, changed and unavailable targets independently and rejects invalid values', async () => {
    const response = list([1, 2, 3])
    const read = (patch: object) => {
      const [first, second, third] = response.targets
      const targets = [first, { ...second, ...patch }, { ...third, credentialUnavailable: true }]
      fetchSpy.mockResolvedValueOnce(ok({ ...response, targets }))
      return client.targets()
    }
    const credentialChangedAt = '2026-12-27T01:02:03.004Z'
    const current = { credentialGeneration: 2, credentialChangedAt }
    expect(await read(current)).toEqual([{ ...response.targets[0], credentialGeneration: 1 },
      { ...response.targets[1], ...current }, { ...response.targets[2], credentialUnavailable: true }])
    expect(fetchSpy.mock.calls[0][1].headers['X-MetaSheet-Yida-Targets-Version']).toBe('2')
    for (const patch of [{ credentialChangedAt }, { credentialGeneration: 1, credentialChangedAt },
      { credentialUnavailable: false }, { credentialUnavailable: true, ...current }, { ...current, credentialChangedAt: 'bad' },
      ...['2', 0, 1.5, 2147483648].map(credentialGeneration => ({ credentialGeneration }))]) {
      await expect(read(patch)).rejects.toThrow('YIDA_OWNER_RESPONSE_INVALID')
    }
  })
  it('displays the reviewed multi-choice payload, rejecting malformed option arrays', async () => {
    const { operationId, rowKey } = preview(1)
    const show = (value: unknown) => {
      fetchSpy.mockResolvedValueOnce(ok({ ...preview(1), payload: { device: value } }))
      return client.preview({ operationId, rowKey })
    }
    const review = await show(['A', 'B'])
    expect(review.payload.device).toEqual(['A', 'B'])
    expect(Object.isFrozen(review.payload.device)).toBe(true)
    for (const value of [[], [''], ['A', 'A'], [' A'], ['A\nB'], [1], [{}], [['A']], ['A'.repeat(129)]]) {
      await expect(show(value)).rejects.toThrow()
    }
  })

  it('requires both preview digests and an explicit target when binding approvals', () => {
    const command = { operationId: id(21), rowKey: id(31), confirmationId: id(67), acknowledgeOnce: true }
    const planDigest = 'a'.repeat(64), rowPayloadDigest = 'b'.repeat(64), targetRef = id(1)
    for (const partial of [{ planDigest }, { targetRef, planDigest }, { targetRef, rowPayloadDigest },
      { planDigest, rowPayloadDigest }, { targetRef, planDigest, rowPayloadDigest: 'bad' }]) {
      expect(() => client.approve({ ...command, ...partial } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('registers a new slot once using only the saved connection and a synthetic draft', async () => {
    const commandId = id(72)
    const response = list([1, 2], { commandId, slot: 2, targetRef: id(2), draft: draft(2) })
    Object.assign(response.targets[0], { credentialGeneration: 2 })
    fetchSpy.mockResolvedValueOnce(ok(response, 201))
    const result = await client.registerTarget({ commandId, connectionId: connection.connectionId, reviewRef: 'R1', config: setting(2).config })
    expect(result.target.slot).toBe(2)
    expect(result.targets.map(t => t.credentialGeneration)).toEqual([2, 1])
    const [url, req] = fetchSpy.mock.calls[0]
    expect(url).toMatch(/owner-send\/targets$/u)
    expect(req.method).toBe('POST')
    expect(req.headers['X-MetaSheet-Yida-Targets-Version']).toBe('2')
    expect(JSON.parse(req.body)).toEqual({ commandId, connectionId: connection.connectionId,
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'R1' },
      draft: { config: setting(2).config, allocation: { mode: 'original' }, rowsText: registrationRows(setting(2).config, commandId) } })
  })
  it('saves, lists, disables and reads a single filtered record through closed endpoints', async () => {
    const initial = setting(2, { viewId: 'view1' })
    const { version, ...definition } = initial
    const body = { ...definition, expectedVersion: 0, confirmRequired: true as const }
    fetchSpy.mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce(ok(settingsList([initial])))
      .mockResolvedValueOnce(ok({ matched: false, draft: null })).mockResolvedValueOnce(ok({ ...initial, version: 2, enabled: false }))
    expect(await client.saveSetting(body)).toEqual(initial)
    expect(await client.listSettings('sheet1')).toEqual({ settings: [initial], columnIds: new Set(fields.map(field => field.id)) })
    const query = { sheetId: 'sheet1', targetRef: id(2), version, recordId: 'record1' }
    expect(await client.settingDraft(query)).toBeNull()
    expect(await client.setSettingState({ sheetId: 'sheet1', targetRef: id(2), expectedVersion: version, enabled: false }))
      .toMatchObject({ version: 2, enabled: false })
    expect(fetchSpy.mock.calls.map(([url, req]) => req.method + ' ' + url.split('/').at(-1))).toEqual(['POST save', 'POST list', 'POST draft', 'POST state'])
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual(body)
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body)).toEqual({ sheetId: 'sheet1', withColumns: true })
    expect(JSON.parse(fetchSpy.mock.calls[2][1].body)).toEqual(query)
  })
  it('accepts a disabled save only with a known reason, and the credential notice only in a save receipt', async () => {
    const initial = setting(2)
    const { version: _version, ...definition } = initial
    const body = { ...definition, expectedVersion: 0, confirmRequired: true as const }
    const closed = { ...initial, enabled: false, closedReason: 'FORM_READ_REQUIRED' }
    const warning = { ...initial, notice: 'CREDENTIAL_MISMATCH' }
    fetchSpy.mockResolvedValueOnce(ok(closed)).mockResolvedValueOnce(ok(settingsList([closed]))).mockResolvedValueOnce(ok(warning))
    expect(await client.saveSetting({ ...body, reread: 'failed' })).toEqual(closed)
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({ ...body, reread: 'failed' })
    expect((await client.listSettings('sheet1')).settings).toEqual([closed])
    expect(await client.saveSetting(body)).toEqual(warning)
    for (const receipt of [{ ...initial, enabled: false }, { ...closed, enabled: true }, { ...closed, closedReason: 'unknown' },
      { ...initial, notice: 'unknown' }, { ...closed, notice: 'CREDENTIAL_MISMATCH' }, { ...closed, version: 2 }]) {
      fetchSpy.mockResolvedValueOnce(ok(receipt))
      await expect(client.saveSetting(body)).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    for (const entry of [warning, { ...closed, enabled: true }, { ...closed, closedReason: 'unknown' }]) {
      fetchSpy.mockResolvedValueOnce(ok(settingsList([entry])))
      await expect(client.listSettings('sheet1')).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    for (const reread of ['failed', 'changed'] as const) {
      fetchSpy.mockResolvedValueOnce(ok(initial))
      await expect(client.saveSetting({ ...body, reread })).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(ok({ ...closed, version: 2 }))
    await expect(client.setSettingState({ sheetId: initial.sheetId, targetRef: initial.targetRef, expectedVersion: 1, enabled: true }))
      .rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
  })
  it('refuses stale, mixed or unconfirmed settings and malformed draft matches', async () => {
    const { version: _version, ...base } = setting(2)
    for (const extra of [{ confirmRequired: false }, { material: {} }, { columns: [] }, { reread: 'unknown' },
      { closedReason: 'KEY_MISMATCH' }, { notice: 'CREDENTIAL_MISMATCH' }]) {
      expect(() => client.saveSetting({ ...base, expectedVersion: 0, confirmRequired: true, ...extra } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    for (const settings of [[setting(2, { sheetId: 'different' })], [setting(1), setting(1)], [{ ...setting(1), material: {} }]]) {
      fetchSpy.mockResolvedValueOnce(ok(settingsList(settings)))
      await expect(client.listSettings('sheet1')).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    // Which columns may be used is never guessed.
    for (const reply of [{ settings: [] }, settingsList([], null), settingsList([], [1]), settingsList([], [' column0'])]) {
      fetchSpy.mockResolvedValueOnce(ok(reply))
      await expect(client.listSettings('sheet1')).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(ok({ matched: false, draft: draft(2) }))
    await expect(client.settingDraft({ sheetId: 'sheet1', targetRef: id(2), version: 1, recordId: 'record1' }))
      .rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
  })
  it('admits only explicit prepared failure proof and a separately confirmed retry', async () => {
    const grantId = id(42), submissionId = id(88)
    expect(() => client.retry({ grantId, submissionId, acknowledgeOnce: false } as never)).toThrow('YIDA_OWNER_INPUT_INVALID')
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'outcome_unknown', true)))
    await expect(client.observe(grantId)).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(ok({ ...submitted(2, 'prepared', true), externalWriteAttempted: true }))
    await expect(client.submit({ grantId, submissionId })).rejects.toMatchObject({ code: 'YIDA_OWNER_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(ok(observation(2, 'prepared', true)))
    expect((await client.observe(grantId)).retryAvailable).toBe(true)
    fetchSpy.mockResolvedValueOnce(ok(submitted(2, 'acknowledged')))
    expect((await client.retry({ grantId, submissionId, acknowledgeOnce: true })).status).toBe('acknowledged')
    expect(fetchSpy.mock.calls.at(-1)![0]).toMatch(/submissions\/retry$/u)
  })
})
