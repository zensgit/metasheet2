import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import ContextMenu, { type MenuItem } from '../src/components/ContextMenu.vue'

let app: App | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  app?.unmount()
  container?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountMenu(options: { items?: MenuItem[]; select?: () => void } = {}) {
  const open = ref(false)
  const position = ref({ x: 24, y: 36 })
  const items = options.items ?? [{ label: 'Copy' }]
  container = document.body.appendChild(document.createElement('div'))
  app = createApp({
    render: () => [
      h('button', { id: 'open-menu', onClick: () => { open.value = true } }, 'Open'),
      h('button', {
        id: 'retarget-menu',
        onContextmenu: (event: MouseEvent) => {
          event.preventDefault()
          event.stopPropagation()
          position.value = { x: 52, y: 64 }
          open.value = true
        },
      }, 'Retarget'),
      h('button', { id: 'other-control' }, 'Other control'),
      h(ContextMenu, {
        modelValue: open.value,
        ...position.value,
        items,
        'onUpdate:modelValue': (value: boolean) => { open.value = value },
        onSelect: options.select,
      }),
    ],
  })
  app.mount(container)
  const opener = container.querySelector<HTMLButtonElement>('#open-menu')!
  opener.focus()
  opener.click()
  await nextTick()
  await nextTick()
  return {
    opener,
    other: container.querySelector<HTMLButtonElement>('#other-control')!,
    retarget: container.querySelector<HTMLButtonElement>('#retarget-menu')!,
    position,
  }
}

const menu = () => document.querySelector<HTMLElement>('.context-menu')
const menuItem = () => menu()?.querySelector<HTMLButtonElement>('button[role="menuitem"]')

describe('ContextMenu focus and positioning', () => {
  it.each([false, true])('dismisses Tab (Shift=%s) relative to the opener without consuming the key', async (shiftKey) => {
    const { opener } = await mountMenu()
    expect(document.activeElement).toBe(menuItem())
    const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })

    menuItem()!.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(opener)
    await nextTick()
    expect(menu()).toBeNull()
  })

  it('returns focus after an action without overriding focus chosen by its owner', async () => {
    const onSelect = vi.fn()
    const { opener, other } = await mountMenu({ select: onSelect })
    menuItem()!.click()
    await nextTick()
    expect(onSelect).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(opener)
    expect(menu()).toBeNull()

    onSelect.mockImplementation(() => other.focus())
    opener.click()
    await nextTick()
    await nextTick()
    menuItem()!.click()
    await nextTick()
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(other)
    expect(menu()).toBeNull()
  })

  it('keeps a retargeted menu open and leaves an outside control focused on dismissal', async () => {
    const { other, retarget } = await mountMenu()
    retarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await nextTick()
    await nextTick()
    expect(menu()?.style.left).toBe('52px')
    expect(menu()?.style.top).toBe('64px')
    expect(document.activeElement).toBe(menuItem())

    other.focus()
    other.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await nextTick()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(other)
  })

  it('clamps each edge after a retarget or resize and focuses menus with no enabled items', async () => {
    vi.stubGlobal('innerWidth', 260)
    vi.stubGlobal('innerHeight', 180)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 190, 140))
    const { position } = await mountMenu({ items: [{ label: 'Unavailable', disabled: true }] })
    expect(document.activeElement).toBe(menu())

    position.value = { x: 230, y: 175 }
    await nextTick()
    await nextTick()
    expect(menu()?.style.left).toBe('62px')
    expect(menu()?.style.top).toBe('32px')

    vi.stubGlobal('innerWidth', 198)
    vi.stubGlobal('innerHeight', 148)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    expect(menu()?.style.left).toBe('8px')
    expect(menu()?.style.top).toBe('8px')

    position.value = { x: -50, y: -60 }
    await nextTick()
    await nextTick()
    expect(menu()?.style.left).toBe('8px')
    expect(menu()?.style.top).toBe('8px')
  })
})
