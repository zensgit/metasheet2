import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import main from '../src/main.ts?raw'

const css = readFileSync(resolve(__dirname, '../src/styles/tasks-touch.css'), 'utf8')

describe('task pages on touch phones', () => {
  const [before, rules] = css.replace(/\/\*[\s\S]*?\*\//g, '').split('@media (pointer: coarse) and (max-width: 960px) {')

  it('is loaded, and says nothing outside the touch-phone query', () => {
    expect(main).toContain("import './styles/tasks-touch.css'")
    expect(before.trim()).toBe('')
    expect(css.match(/@media/g)).toHaveLength(1)
  })

  it('gives buttons a 44px width and fields the 16px text that keeps iOS from zooming in', () => {
    expect(rules).toMatch(/\) button\s*\{[^}]*min-width: 44px;/)
    expect(rules).toMatch(/select, textarea\)\s*\{[^}]*padding-inline: 10px;[^}]*font-size: 16px;/)
  })
})
