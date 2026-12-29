import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import StockPreparationYidaOptions from '../src/components/integration/stockPreparation/StockPreparationYidaOptions.vue'
import type { YidaSheetMapping } from '../src/services/integration/yidaTargetSettings'

describe('宜搭字段选项配置与本地试算', () => {
  let app: App
  let root: HTMLElement
  const network = vi.fn(() => { throw new Error('Local selection preview must not access data') })
  beforeEach(() => {
    root = document.createElement('div')
    document.body.append(root)
    network.mockClear()
    vi.stubGlobal('fetch', network)
  })
  afterEach(() => {
    app?.unmount()
    root.remove()
    vi.unstubAllGlobals()
    expect(network).not.toHaveBeenCalled()
  })

  function mount(control: YidaSheetMapping['control'] = 'select', disabled = false, extra: Partial<YidaSheetMapping> = {}) {
    const row = reactive<YidaSheetMapping>({ target: 'stage', source: 'projectNo', label: '处理状态',
      fieldId: 'syntheticColumn', control, optionsText: '待核对\n已核对', yidaRequired: true, requiredByForm: true, ...extra })
    app = createApp(() => h(StockPreparationYidaOptions, { row, disabled, sourceLabel: '项目号', onChange: patch => Object.assign(row, patch) }))
    app.mount(root)
    return row
  }
  function input(name: string) {
    return root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-testid="sp-choice-${name}"]`)!
  }
  async function type(name: string, value: string) {
    const el = input(name)
    el.value = value
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    await nextTick()
  }
  const result = () => root.querySelector('[role="status"]')?.textContent

  it('offers raw first and hides the list, mapping and trial when selected', async () => {
    const row = mount('checkbox', false, { formOptions: ['合成选项'], selection: { mode: 'map', entries: [{ from: 'X', values: ['已核对'] }] } })
    expect(input('mode-stage').querySelector('option')?.textContent).toBe('原样写入')
    expect(input('mode-stage').value).toBe('map')
    await type('mode-stage', 'raw')
    expect(row.selection).toEqual({ mode: 'raw' })
    expect(root.querySelectorAll('p')).toHaveLength(1)
    expect(root.querySelector('p')?.textContent).toBe('直接写入「项目号」的内容，不检查是否在宜搭选项中。')
    expect(root.querySelector('textarea, input, button, details')).toBeNull()
    expect(root.textContent).not.toContain('合成选项')
    await type('mode-stage', 'original')
    expect(input('options-stage').value).toBe('待核对\n已核对')
    expect(row.selection).toBeUndefined()
  })

  it('matches the original value, shows unmatched input, and leaves a blank sample unevaluated', async () => {
    const row = mount()
    expect(input('mode-stage').value).toBe('original')
    expect(root.textContent).toContain('实际可选的编号')
    expect(root.textContent).toContain('不要填写「设备编号」')
    expect(root.textContent).toContain('源列为空时沿用原有空值规则')
    await type('sample-stage', '待核对')
    expect(result()).toBe('匹配结果：待核对')
    await type('sample-stage', '项目号')
    expect(result()).toContain('阻断推送')
    expect(result()).toContain('可改用「原样写入」')
    await type('sample-stage', ' ')
    expect(result()).toBeUndefined()
    expect(row.selection).toBeUndefined()
  })

  it.each(['select', 'radio'] as const)('%s uses one fixed selection and rejects stale or duplicate options', async control => {
    const row = mount(control)
    await type('mode-stage', 'fixed')
    await type('sample-stage', 'SYN-01')
    expect(result()).toContain('请先补全')
    await type('value-stage-0', '已核对')
    expect(row.selection).toEqual({ mode: 'fixed', values: ['已核对'] })
    expect(result()).toBe('匹配结果：已核对')
    await type('options-stage', '待核对')
    expect(result()).toContain('请先补全')
    root.querySelector<HTMLButtonElement>('button[aria-label="移除无效选项 已核对"]')!.click()
    await nextTick()
    expect(row.selection).toEqual({ mode: 'fixed', values: [] })
    await type('value-stage-0', '待核对')
    expect(result()).toBe('匹配结果：待核对')
    await type('options-stage', '已核对\n已核对')
    expect(result()).toContain('请先补全')
    await type('mode-stage', 'original')
    expect(row.selection).toBeUndefined()
  })

  it.each(['checkbox', 'multiSelect'] as const)('%s stores a set of options per source and blocks missing mappings', async control => {
    const row = mount(control)
    await type('mode-stage', 'map')
    await type('from-stage-0', 'SYN-A')
    const picks = [...root.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
    expect(picks).toHaveLength(2)
    picks.forEach(checkbox => checkbox.click())
    await nextTick()
    expect(row.selection).toEqual({ mode: 'map', entries: [{ from: 'SYN-A', values: ['待核对', '已核对'] }] })
    await type('sample-stage', 'SYN-A')
    expect(result()).toBe('匹配结果：待核对、已核对')
    await type('options-stage', '已核对')
    expect(result()).toContain('请先补全')
    root.querySelector<HTMLButtonElement>('button[aria-label="移除无效选项 待核对"]')!.click()
    await nextTick()
    expect(result()).toBe('匹配结果：已核对')
    await type('options-stage', '待核对\n已核对')
    root.querySelector<HTMLInputElement>('input[type=checkbox]')!.click()
    await nextTick()
    root.querySelector<HTMLInputElement>('input[type=checkbox]')!.click()
    await nextTick()
    expect(result()).toBe('匹配结果：已核对')
    await type('sample-stage', 'SYN-B')
    expect(result()).toContain('阻断推送')
    input('add-stage').click()
    await nextTick()
    await type('from-stage-1', 'SYN-A')
    expect(result()).toContain('请先补全')
    await type('from-stage-1', 'SYN-B')
    root.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[2].click()
    await nextTick()
    expect(result()).toBe('匹配结果：待核对')
    root.querySelector<HTMLButtonElement>('button[aria-label="移除来源值 2"]')!.click()
    await nextTick()
    expect(result()).toContain('阻断推送')
    expect(row.selection).toEqual({ mode: 'map', entries: [{ from: 'SYN-A', values: ['已核对'] }] })
  })

  const note = () => root.querySelector('[data-testid="sp-choice-form-stage"]')?.textContent
  const unchecked = '系统不会与宜搭核对这些选项'

  it('without options from the form it says that nothing is checked', () => {
    mount()
    expect(note()).toBeUndefined()
    expect(root.textContent).toContain(unchecked)
    expect(input('use-form-stage')).toBeNull()
  })

  it('says a list equal to the form came from the form, in any order, and stays editable', async () => {
    const row = mount('select', false, { formOptions: ['已核对', '待核对'] })
    expect(note()).toContain('选项已从宜搭表单读取，共 2 个')
    expect(root.textContent).not.toContain(unchecked)
    expect(input('use-form-stage')).toBeNull()
    await type('options-stage', '待核对')
    expect(row.optionsText).toBe('待核对')
    expect(note()).toContain('表单里有、上面没有：已核对')
  })

  it('does not call a list with a repeated line equal to the form, and offers the form list', async () => {
    const row = mount('select', false, { formOptions: ['待核对', '已核对'], optionsText: '待核对\n待核对\n已核对' })
    expect(note()).toContain('上面重复填写：待核对')
    expect(note()).not.toContain('与上面一致')
    expect(root.textContent).toContain('宜搭选项不能重复。')
    input('use-form-stage').click()
    await nextTick()
    expect(row.optionsText).toBe('待核对\n已核对')
    expect(note()).toContain('与上面一致')
    expect(root.textContent).not.toContain('宜搭选项不能重复。')
  })

  it('shows what differs, changes nothing by itself, and takes the form list only on the button', async () => {
    const row = mount('select', false, { formOptions: ['待核对', '已退回'], selection: { mode: 'fixed', values: ['已核对'] } })
    expect(row.optionsText).toBe('待核对\n已核对')
    expect(note()).toContain('表单里有、上面没有：已退回')
    expect(note()).toContain('上面有、表单里没有：已核对')
    expect(note()).not.toContain('选项已从宜搭表单读取')
    expect(root.textContent).not.toContain(unchecked)
    expect(root.textContent).not.toContain('已不在宜搭选项中')
    input('use-form-stage').focus()
    input('use-form-stage').click()
    await nextTick()
    expect(row.optionsText).toBe('待核对\n已退回')
    expect(input('use-form-stage')).toBeNull()
    await nextTick()
    expect(document.activeElement).toBe(input('options-stage'))
    expect(row.selection).toEqual({ mode: 'fixed', values: ['已核对'] })
    expect(root.textContent).toContain('已不在宜搭选项中：已核对')
    expect(note()).toContain('选项已从宜搭表单读取')
  })

  it('lets a viewer read an existing fixed selection while every editor is disabled', async () => {
    const row = mount('multiSelect', true, { formOptions: ['待核对'] })
    row.selection = { mode: 'fixed', values: ['待核对'] }
    await nextTick()
    expect(input('mode-stage').value).toBe('fixed')
    expect(root.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(true)
    for (const el of root.querySelectorAll('textarea, select, input, button')) expect(el.matches(':disabled')).toBe(true)
  })
})
