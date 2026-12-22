import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import ContextMenu, { type MenuItem } from '../src/components/ContextMenu.vue'

let app: App | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  app?.unmount()
  container?.remove()
})

async function mountMenu(items: MenuItem[], select = vi.fn()) {
  const open = ref(false)
  container = document.body.appendChild(document.createElement('div'))
  app = createApp({
    render: () => [
      h('button', { id: 'open-menu', onClick: () => { open.value = true } }, 'Open'),
      h(ContextMenu, {
        modelValue: open.value,
        x: 12,
        y: 16,
        items,
        'onUpdate:modelValue': (value: boolean) => { open.value = value },
        onSelect: select,
      }),
    ],
  })
  app.mount(container)
  container.querySelector<HTMLButtonElement>('#open-menu')!.click()
  await nextTick()
  await nextTick()
  return select
}

const items = () => [...document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]')]

describe('context menu hint', () => {
  it('leaves an item without a hint unchanged', async () => {
    await mountMenu([
      { id: 'plain', label: 'Copy' },
      { id: 'blocked', label: 'Unavailable', disabled: true },
      { separator: true },
      { id: 'hinted', label: 'Add child', disabled: true, hint: 'This row has no drawing number or name, so it cannot be a parent.' },
    ])
    const [plain, blocked, hinted] = items()
    expect(plain.className).toBe('context-menu-item')
    expect(plain.disabled).toBe(false)
    expect(plain.hasAttribute('aria-describedby')).toBe(false)
    expect(plain.hasAttribute('aria-disabled')).toBe(false)
    expect(plain.querySelector('.context-menu-hint')).toBeNull()
    expect(plain.childElementCount).toBe(1)
    expect(plain.textContent?.trim()).toBe('Copy')

    expect(blocked.className).toBe('context-menu-item disabled')
    expect(blocked.disabled).toBe(true)
    expect(blocked.hasAttribute('aria-describedby')).toBe(false)
    expect(blocked.hasAttribute('aria-disabled')).toBe(false)
    expect(blocked.querySelector('.context-menu-hint')).toBeNull()
    expect(blocked.childElementCount).toBe(1)
    expect(blocked.textContent?.trim()).toBe('Unavailable')

    expect(hinted.classList.contains('disabled')).toBe(true)
    expect(hinted.classList.contains('context-menu-item--hint')).toBe(true)
    expect(hinted.getAttribute('aria-disabled')).toBe('true')
    const hint = hinted.querySelector('.context-menu-hint')
    expect(hint?.textContent).toBe('This row has no drawing number or name, so it cannot be a parent.')
    expect(hinted.getAttribute('aria-describedby')).toBe(hint?.id)
    expect(document.getElementById(hint!.id)).toBe(hint)
  })

  it('does not select a disabled hinted item on click or Enter, and selects a plain item once', async () => {
    const select = await mountMenu([
      { id: 'plain', label: 'Copy' },
      { id: 'hinted', label: 'Sibling', disabled: true, hint: 'No parent on this row.' },
    ])
    const hinted = items().find(item => item.querySelector('.context-menu-label')?.textContent === 'Sibling')!
    hinted.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    hinted.click()
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    hinted.dispatchEvent(enter)
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    hinted.dispatchEvent(space)
    expect(enter.defaultPrevented).toBe(true)
    expect(space.defaultPrevented).toBe(true)
    expect(select).not.toHaveBeenCalled()

    items()[0].click()
    expect(select).toHaveBeenCalledTimes(1)
  })

  it('skips a disabled hinted item when moving with the arrow keys', async () => {
    await mountMenu([
      { label: 'First' },
      { label: 'Blocked', disabled: true, hint: 'Not this row.' },
      { label: 'Second' },
    ])
    const [first, blocked, second] = items()
    expect(blocked.disabled).toBe(true)
    expect(document.activeElement).toBe(first)
    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(second)
  })
})
