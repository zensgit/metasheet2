import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef, type App } from 'vue'
import StockPreparationRuleMatrix from '../src/components/integration/stockPreparation/StockPreparationRuleMatrix.vue'
import { defaultPlan, parsePlan, type DispositionChangeType, type DispositionPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import { operatorChangeTypes } from '../src/services/integration/stockPreparation/proposalDisposition'

describe('order setting field rule matrix', () => {
  const root = document.createElement('div')
  let app: App
  afterEach(() => app.unmount())
  function mount(initial = defaultPlan('std'), isZh = true, manualFields: readonly DispositionChangeType[] = operatorChangeTypes) {
    const plan = shallowRef(initial)
    const change = vi.fn((next: DispositionPlan) => { plan.value = next })
    app = createApp(() => h(StockPreparationRuleMatrix, { plan: plan.value, isZh, manualFields, onChange: change }))
    app.mount(root)
    return { plan, change }
  }
  function select(id: string) {
    const control = root.querySelector<HTMLSelectElement>(`[data-testid="stock-prep-rule-${id}"]`)
    expect(control, id).toBeInstanceOf(HTMLSelectElement)
    return control!
  }
  async function set(id: string, value: string) {
    const el = select(id)
    el.value = value
    el.dispatchEvent(new Event('change'))
    await nextTick()
  }
  const rowOf = (id: string) => select(id).closest('tr')!
  const options = (id: string) => Array.from(select(id).options, item => item.value)

  it('shows one row per change with only the settings that take effect', () => {
    mount()
    const headings = [...root.querySelectorAll('thead th')].map(th => th.textContent)
    expect(headings).toEqual(['字段变化', '关注级别', '建议处理方式'])
    expect(rowOf('added')).toBe(rowOf('level-added'))
    expect(rowOf('spec_changed')).toBe(rowOf('level-spec_changed'))
    expect(rowOf('material_changed')).toBe(rowOf('level-material_changed'))
    for (const direction of ['quantity_increase', 'quantity_decrease']) {
      expect(rowOf(direction).querySelectorAll('select')).toHaveLength(1)
      expect(rowOf(direction).cells[1].textContent).toContain('必须确认')
    }
    expect(options('quantity_increase')).toEqual(['choose', 'update', 'supplement', 'independent'])
    expect(options('quantity_decrease')).toEqual(['choose', 'update'])
    for (const field of ['level-parent_changed', 'level-version_changed', 'designer_changed', 'remark_changed']) {
      expect(rowOf(field).cells[1].querySelector('select')).toBe(select(field))
      expect(rowOf(field).cells[2].querySelector('select')).toBeNull()
    }
    const locked = root.querySelector('details')!
    expect(locked.open).toBe(false)
    expect(locked.textContent).toContain('单位变更')
    expect(locked.textContent).toContain('材料类型变更')
    expect(locked.querySelector('select')).toBeNull()
    expect(root.querySelector('table')?.textContent).not.toContain('材料类型变更')
    expect(root.querySelector('fieldset legend')?.textContent).toBe('原有人工填写内容')
    expect(select('purchase_reply').closest('fieldset')).not.toBeNull()
  })

  it('emits valid plans without mutating the original or using action keys for ordinary levels', async () => {
    const initial = defaultPlan('spare')
    const { plan } = mount(initial)
    await set('level-parent_changed', 'must')
    await set('designer_changed', 'warn')
    await set('quantity_increase', 'supplement')
    await set('purchase_reply', 'reconfirm')
    expect(plan.value).toEqual({ ...initial, overrides: { parent_changed: 'must' },
      actions: { designer_changed: 'warn', quantity_increase: 'supplement' },
      manual: { purchase_reply: 'reconfirm' },
    })
    expect(parsePlan(plan.value)).toEqual(plan.value)
    expect(initial).toEqual(defaultPlan('spare'))
    await set('designer_changed', 'log')
    await set('quantity_increase', 'independent')
    await set('purchase_reply', 'keep')
    expect(plan.value).toEqual({ ...initial, overrides: { parent_changed: 'must' } })
  })

  it('preserves language, field-specific control names and the preset’s suggestions', async () => {
    const { plan } = mount(defaultPlan('std'), false)
    expect(root.querySelector('table')?.getAttribute('aria-label')).toBe('Field change rules')
    expect(select('level-spec_changed').getAttribute('aria-label')).toContain('Specification changed')
    expect(select('spec_changed').getAttribute('aria-label')).toContain('Suggested action')
    expect(root.querySelector('legend')?.textContent).toBe('Manual entries')
    expect(select('quantity_increase').value).toBe('supplement')
    plan.value = defaultPlan('custom')
    await nextTick()
    expect(select('quantity_increase').value).toBe('choose')
    expect(select('remark_changed').value).toBe('warn')
  })
})
