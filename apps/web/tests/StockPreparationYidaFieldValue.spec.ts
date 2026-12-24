import { createApp } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'

import YidaFieldValue from '../src/components/integration/stockPreparation/StockPreparationYidaFieldValue.vue'

describe('StockPreparationYidaFieldValue', () => {
  const root = document.createElement('div')
  let app: ReturnType<typeof createApp> | null = null
  afterEach(() => { app?.unmount(); app = null })
  function render(value: unknown): HTMLElement {
    app?.unmount()
    app = createApp(YidaFieldValue, { value })
    app.mount(root)
    return root
  }
  const options = () => Array.from(root.querySelectorAll('li'), item => item.textContent)

  it('shows one option that contains a comma differently from two options', () => {
    render(['甲、乙'])
    expect(options()).toEqual(['甲、乙'])
    render(['甲', '乙'])
    expect(options()).toEqual(['甲', '乙'])
  })

  it('shows other values as they were', () => {
    expect(render('').textContent).toBe('（空文本）')
    expect(render(0).textContent).toBe('0')
    expect(render(false).textContent).toBe('false')
    expect(render('MAT-1').textContent).toBe('MAT-1')
  })
})
