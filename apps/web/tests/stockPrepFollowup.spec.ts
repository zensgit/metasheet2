import { createApp, h, nextTick, shallowRef } from 'vue'
import { describe, expect, it } from 'vitest'
import { followupFor } from './fixtures/stockPrepWalkthrough/followup'
import WalkFollowup from './fixtures/stockPrepWalkthrough/WalkFollowup.vue'

function slide(independent = false) {
  const source = {
    id: 'rec_syn_8', code: 'WL-08', name: '直线滑块', completed: true,
    priorQuantity: 4, quantity: 6, priorUnit: '件', unit: '件', priorSpec: 'H20', spec: 'H25',
    issue: {
      id: 'extra-2-rec_syn_8', sourceId: 'rec_syn_8', code: 'WL-08', unit: '件', spec: 'H25',
      completed: false, mode: independent ? 'independent' : 'supplement',
      quantity: independent ? 6 : 2, total: independent ? 10 : 6,
    },
  }
  return { source, active: { id: source.issue.id, status: 'active', done: false } }
}

describe('later receipts in the offline walkthrough', () => {
  it('uses the actual issued quantity and only offers combined demand after a supplement', () => {
    for (const independent of [false, true]) {
      const { source, active } = slide(independent)
      const trial = followupFor(source, [active])!
      expect(trial.second).toEqual({ quantity: independent ? 6 : 2, spec: 'H25' })
      expect(trial.total).toBe(independent ? 10 : 6)
      expect(trial.options.map(item => item.value)).toEqual(independent ? ['first', 'second', 'new'] : ['second', 'both', 'new'])
    }
  })

  it('rejects a missing, ambiguous, withdrawn or voided issue even if a different row is active', () => {
    const { source, active } = slide()
    for (const rows of [[], [active, active], [{ ...active, id: source.id }], [{ ...active, status: 'withdrawn' }],
      [{ ...active, status: 'voided' }], [{ ...active, done: undefined }]]) {
      expect(followupFor(source, rows as typeof active[])).toBeNull()
    }
    expect(followupFor({ ...source, issue: undefined }, [active])).toBeNull()
  })

  it('requires the same synthetic source, specification, split arithmetic, units and explicit status', () => {
    const { source, active } = slide()
    for (const patch of [{ id: 'another' }, { code: 'another' }, { priorUnit: '套' }, { priorSpec: '' },
      { completed: false }, { priorQuantity: 4.5 }, { quantity: 7 }, { spec: 'H30' }]) {
      expect(followupFor({ ...source, ...patch }, [active])).toBeNull()
    }
    for (const patch of [{ sourceId: 'another' }, { id: source.id }, { code: 'another' }, { unit: '套' },
      { spec: 'H20' }, { mode: 'whole' }, { mode: 'independent' }, { completed: true }, { total: 10 }, { quantity: NaN }]) {
      expect(followupFor({ ...source, issue: { ...source.issue, ...patch } }, [active])).toBeNull()
    }
  })

  it('does not equate completing both roles with finishing a material or carry an allocation to a new scenario', async () => {
    const { source, active } = slide()
    const original = structuredClone(source)
    const example = shallowRef(followupFor(source, [{ ...active, done: true }])!)
    const host = document.createElement('div')
    document.body.append(host)
    const app = createApp({ render: () => h(WalkFollowup, { example: example.value }) })
    app.mount(host)
    const field = (key: string) => host.querySelector<HTMLInputElement>('[data-testid="walk-follow-' + key + '"]')
    async function select(key: string, value: string) {
      const control = field(key)!
      control.value = value
      control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input'))
      await nextTick()
    }
    async function verify() {
      expect(field('verify')?.checked).toBe(false)
      field('verify')!.click()
      await nextTick()
    }
    try {
      await select('incoming', '5')
      await select('basis', 'both')
      expect(field('state')?.value).toBe('unknown')
      await verify()
      expect(field('problem')?.textContent).toContain('物料状态')
      expect(field('reduce-2')).toBeNull()
      await select('state', 'completed')
      await verify()
      expect(field('problem')?.textContent).toContain('已完成')
      expect(field('reduce-2')).toBeNull()
      await select('state', 'open')
      await select('reduce-2', '1')
      await verify()
      expect(field('result')?.textContent).toContain('合计 5 件')
      expect(field('row-2')?.textContent).toContain('岗位已办')
      await select('basis', 'new')
      await verify()
      expect(field('result')?.textContent).toContain('合计 11 件')
      expect(field('row-2')?.textContent).toContain('2 件')
      expect(field('row-new')?.textContent).toContain('5 件')
      example.value = followupFor(source, [active])!
      await nextTick()
      expect(field('basis')?.value).toBe('')
      expect(field('incoming')?.value).toBe('8')
      expect(field('result')).toBeNull()
      expect(field('verify')?.checked).toBe(false)
      expect(source).toEqual(original)
    } finally {
      app.unmount()
      host.remove()
    }
  })
})
