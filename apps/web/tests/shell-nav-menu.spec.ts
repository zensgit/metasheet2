/**
 * ShellNavMenu — the one dropdown the application shell uses for its grouped top-bar entries and
 * for the account menu (`src/components/layout/ShellNavMenu.vue`).
 *
 * Each case here is a behaviour the shell depends on. The App-level wiring (which entries live in
 * which menu, when a trigger renders at all, which route highlights which trigger) is pinned in
 * `shell-topbar-groups.spec.ts`; this file is the component alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App as VueApp } from 'vue'
import ShellNavMenu from '../src/components/layout/ShellNavMenu.vue'

type HostState = {
  closeKey: string
  active: boolean
  align: 'start' | 'end'
  withHeader: boolean
  withFooter: boolean
}

type Mounted = {
  state: HostState
  root: HTMLElement
  trigger: HTMLButtonElement
  panel: HTMLElement
  menu: HTMLElement
  outside: HTMLButtonElement
  items: () => HTMLElement[]
  isOpen: () => boolean
}

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null

async function flush(cycles = 3): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountMenu(overrides: Partial<HostState> = {}): Promise<Mounted> {
  const state = reactive<HostState>({
    closeKey: '/a',
    active: false,
    align: 'start',
    withHeader: false,
    withFooter: false,
    ...overrides,
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    render: () => h('div', [
      h(ShellNavMenu, {
        label: '组织与权限',
        menuId: 'organization',
        active: state.active,
        align: state.align,
        closeKey: state.closeKey,
      }, {
        default: () => [
          h('a', { href: '/admin/users', class: 'nav-link', role: 'menuitem', 'data-item': 'users' }, '成员与授权'),
          h('a', { href: '/admin/roles', class: 'nav-link', role: 'menuitem', 'data-item': 'roles' }, '角色'),
          h('button', { type: 'button', class: 'nav-link', role: 'menuitem', 'data-item': 'action' }, '动作'),
        ],
        ...(state.withHeader ? { header: () => h('div', { 'data-slot': 'header' }, '示例用户') } : {}),
        ...(state.withFooter
          ? {
              footer: () => h('label', { 'data-slot': 'footer' }, [
                '语言',
                h('select', { 'data-item': 'locale' }, [
                  h('option', { value: 'en' }, 'English'),
                  h('option', { value: 'zh-CN' }, '中文'),
                ]),
              ]),
            }
          : {}),
      }),
      h('button', { type: 'button', 'data-outside': '' }, '页面上的别处'),
    ]),
  })
  app.mount(container)
  await flush()

  const root = container.querySelector('[data-shell-nav-menu="organization"]') as HTMLElement
  const trigger = root.querySelector('[data-shell-nav-menu-trigger="organization"]') as HTMLButtonElement
  const panel = root.querySelector('[data-shell-nav-menu-panel]') as HTMLElement
  const menu = panel.querySelector('[role="menu"]') as HTMLElement
  const outside = container.querySelector('[data-outside]') as HTMLButtonElement
  return {
    state,
    root,
    trigger,
    panel,
    menu,
    outside,
    items: () => Array.from(menu.querySelectorAll<HTMLElement>('[data-item]')),
    isOpen: () => trigger.getAttribute('aria-expanded') === 'true' && panel.style.display !== 'none',
  }
}

/** A real pointer click: `detail` is 1. `element.click()` produces `detail` 0, like Enter/Space. */
function pointerClick(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
}

function pointerDown(el: Element): void {
  el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
}

function key(el: Element | Document, name: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
  el.dispatchEvent(event)
  return event
}

afterEach(() => {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
  vi.restoreAllMocks()
})

describe('ShellNavMenu', () => {
  it('starts closed, with a menu-button trigger wired to a panel that is already in the document', async () => {
    const { trigger, panel, menu, items } = await mountMenu()

    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.getAttribute('type')).toBe('button')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id)
    expect(panel.id).not.toBe('')
    expect(trigger.textContent).toContain('组织与权限')

    // v-show, not v-if: closed means hidden, not absent. The members are findable while closed.
    expect(panel.style.display).toBe('none')
    expect(menu.getAttribute('aria-label')).toBe('组织与权限')
    expect(items().map((el) => el.getAttribute('data-item'))).toEqual(['users', 'roles', 'action'])
  })

  it('a click opens it and a second click closes it', async () => {
    const { trigger, isOpen } = await mountMenu()

    pointerClick(trigger)
    await flush()
    expect(isOpen()).toBe(true)

    pointerClick(trigger)
    await flush()
    expect(isOpen()).toBe(false)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('Escape closes it and returns focus to the trigger', async () => {
    const { trigger, items, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    items()[1].focus()
    expect(document.activeElement).toBe(items()[1])

    key(items()[1], 'Escape')
    await flush()

    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('Escape closes it wherever focus is, including on the page body', async () => {
    const { trigger, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    ;(document.activeElement as HTMLElement | null)?.blur()

    key(document.body, 'Escape')
    await flush()

    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('leaves Escape alone while closed, and stops listening on the document once closed', async () => {
    const { trigger, isOpen } = await mountMenu()
    const seen: string[] = []
    const pageHandler = (event: KeyboardEvent) => { seen.push(event.key) }
    document.addEventListener('keydown', pageHandler)
    try {
      // Never opened: a page underneath (a dialog, an editor) still receives Escape.
      key(document.body, 'Escape')
      expect(seen).toEqual(['Escape'])

      // While open the menu consumes the key press, so one Escape does not also close what is under it.
      pointerClick(trigger)
      await flush()
      key(document.body, 'Escape')
      await flush()
      expect(isOpen()).toBe(false)
      expect(seen).toEqual(['Escape'])

      // Closed again: back to not interfering.
      key(document.body, 'Escape')
      expect(seen).toEqual(['Escape', 'Escape'])
    } finally {
      document.removeEventListener('keydown', pageHandler)
    }
  })

  it('a press outside closes it; a press inside does not', async () => {
    const { trigger, panel, outside, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()

    pointerDown(panel)
    await flush()
    expect(isOpen()).toBe(true)

    pointerDown(outside)
    await flush()
    expect(isOpen()).toBe(false)
  })

  it('a route change (closeKey) closes it', async () => {
    const { state, trigger, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    expect(isOpen()).toBe(true)

    state.closeKey = '/b'
    await flush()

    expect(isOpen()).toBe(false)
  })

  it('marks the trigger active only while a member route is the current one', async () => {
    const { state, trigger } = await mountMenu()
    expect(trigger.classList.contains('shell-nav-menu__trigger--active')).toBe(false)

    state.active = true
    await flush()
    expect(trigger.classList.contains('shell-nav-menu__trigger--active')).toBe(true)

    state.active = false
    await flush()
    expect(trigger.classList.contains('shell-nav-menu__trigger--active')).toBe(false)
  })

  it('choosing a link closes it, even when the route would not change', async () => {
    const { trigger, items, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    // jsdom does not navigate; keep it from logging a not-implemented navigation.
    items()[0].addEventListener('click', (event) => event.preventDefault())

    pointerClick(items()[0])
    await flush()

    expect(isOpen()).toBe(false)
  })

  it('keeps it open while a control in the footer is used', async () => {
    const { trigger, panel, isOpen } = await mountMenu({ withFooter: true })
    pointerClick(trigger)
    await flush()
    const select = panel.querySelector('select[data-item="locale"]') as HTMLSelectElement

    pointerDown(select)
    pointerClick(select)
    select.value = 'en'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    expect(isOpen()).toBe(true)
  })

  it('keyboard: Enter or Space on the trigger opens it and lands on the first item; a pointer click leaves focus alone', async () => {
    const first = await mountMenu()
    first.trigger.focus()
    // What a browser dispatches for Enter/Space on a button: a click whose `detail` is 0.
    first.trigger.click()
    await flush()
    expect(first.isOpen()).toBe(true)
    expect(document.activeElement).toBe(first.items()[0])

    app?.unmount()
    container?.remove()

    const second = await mountMenu()
    second.trigger.focus()
    pointerClick(second.trigger)
    await flush()
    expect(second.isOpen()).toBe(true)
    expect(document.activeElement).toBe(second.trigger)
  })

  it('keyboard: arrows open from the trigger and walk the items, wrapping at both ends', async () => {
    const { trigger, items, isOpen } = await mountMenu()
    trigger.focus()

    const down = key(trigger, 'ArrowDown')
    await flush()
    expect(down.defaultPrevented).toBe(true)
    expect(isOpen()).toBe(true)
    expect(document.activeElement).toBe(items()[0])

    key(items()[0], 'ArrowDown')
    expect(document.activeElement).toBe(items()[1])
    key(items()[1], 'End')
    expect(document.activeElement).toBe(items()[2])
    key(items()[2], 'ArrowDown')
    expect(document.activeElement).toBe(items()[0])
    key(items()[0], 'ArrowUp')
    expect(document.activeElement).toBe(items()[2])
    key(items()[2], 'Home')
    expect(document.activeElement).toBe(items()[0])
  })

  it('keyboard: ArrowUp on the trigger opens it on the last item', async () => {
    const { trigger, items, isOpen } = await mountMenu()
    trigger.focus()

    key(trigger, 'ArrowUp')
    await flush()

    expect(isOpen()).toBe(true)
    expect(document.activeElement).toBe(items()[2])
  })

  it('arrow keys inside a footer control are left to that control', async () => {
    const { trigger, panel, items } = await mountMenu({ withFooter: true })
    pointerClick(trigger)
    await flush()
    const select = panel.querySelector('select[data-item="locale"]') as HTMLSelectElement
    select.focus()

    const down = key(select, 'ArrowDown')

    expect(down.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(select)
    expect(items()).not.toContain(select)
  })

  it('closes when focus moves to something else on the page, but not when it goes nowhere known', async () => {
    const { trigger, items, outside, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    items()[0].focus()

    // A browser that does not focus a clicked button reports no destination. Closing on that
    // would close the menu under the trigger's own click and reopen it.
    items()[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    await flush()
    expect(isOpen()).toBe(true)

    // Moving between members is not leaving.
    items()[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: items()[1] }))
    await flush()
    expect(isOpen()).toBe(true)

    items()[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }))
    await flush()
    expect(isOpen()).toBe(false)
  })

  it('puts header and footer content inside the popup but outside the element with role="menu"', async () => {
    const { panel, menu } = await mountMenu({ withHeader: true, withFooter: true })

    const header = panel.querySelector('[data-slot="header"]') as HTMLElement
    const footer = panel.querySelector('[data-slot="footer"]') as HTMLElement
    expect(header).toBeTruthy()
    expect(footer).toBeTruthy()
    expect(menu.contains(header)).toBe(false)
    expect(menu.contains(footer)).toBe(false)
    // The menu owns menu items only.
    expect(Array.from(menu.children).every((child) => child.getAttribute('role') === 'menuitem')).toBe(true)
    // Document order: header, menu, footer.
    const order = Array.from(panel.children).map((child) => child.className)
    expect(order).toEqual(['shell-nav-menu__header', 'shell-nav-menu__items', 'shell-nav-menu__footer'])
  })

  it('renders no header or footer wrapper when the caller passes none', async () => {
    const { panel } = await mountMenu()

    expect(Array.from(panel.children).map((child) => child.className)).toEqual(['shell-nav-menu__items'])
  })

  it('moves the panel back inside the viewport with `left`, never with a transform', async () => {
    const { root, trigger, panel } = await mountMenu()
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    // The stylesheet position: hanging from a trigger at x=149, 252px wide, so it would end at 401.
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ left: 149, right: 263, top: 116, bottom: 149, width: 114, height: 33, x: 149, y: 116, toJSON: () => ({}) } as DOMRect)
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ left: 149, right: 401, top: 155, bottom: 306, width: 252, height: 151, x: 149, y: 155, toJSON: () => ({}) } as DOMRect)

    pointerClick(trigger)
    await flush()

    // 390 wide, 8px margin: the right edge may be at 382 at most, so the left edge moves to 130,
    // which is 19px to the left of the menu's own left edge.
    expect(panel.style.left).toBe('-19px')
    expect(panel.style.right).toBe('auto')
    expect(panel.style.transform).toBe('')
    expect(panel.style.maxHeight).toBe('')
  })

  it('leaves the stylesheet position alone when the panel already fits', async () => {
    const { root, trigger, panel } = await mountMenu()
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1280)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ left: 712, right: 820, top: 8, bottom: 41, width: 108, height: 33, x: 712, y: 8, toJSON: () => ({}) } as DOMRect)
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ left: 712, right: 888, top: 47, bottom: 198, width: 176, height: 151, x: 712, y: 47, toJSON: () => ({}) } as DOMRect)

    pointerClick(trigger)
    await flush()

    expect(panel.style.left).toBe('')
    expect(panel.style.right).toBe('')
    expect(panel.style.maxHeight).toBe('')
  })

  it('shortens a panel that would run past the bottom of the viewport', async () => {
    const { root, trigger, panel } = await mountMenu()
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(500)
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ left: 16, right: 124, top: 116, bottom: 149, width: 108, height: 33, x: 16, y: 116, toJSON: () => ({}) } as DOMRect)
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ left: 16, right: 192, top: 155, bottom: 655, width: 176, height: 500, x: 16, y: 155, toJSON: () => ({}) } as DOMRect)

    pointerClick(trigger)
    await flush()

    // 500 tall, the panel starts at 155 and keeps an 8px margin: 337px are left.
    expect(panel.style.maxHeight).toBe('337px')
    expect(panel.style.left).toBe('')
  })

  it('stops listening on the document when it is unmounted while open', async () => {
    const { trigger, isOpen } = await mountMenu()
    pointerClick(trigger)
    await flush()
    expect(isOpen()).toBe(true)

    app?.unmount()
    app = null

    const seen: string[] = []
    const pageHandler = (event: KeyboardEvent) => { seen.push(event.key) }
    document.addEventListener('keydown', pageHandler)
    try {
      key(document.body, 'Escape')
      // A listener left behind would have consumed the key press.
      expect(seen).toEqual(['Escape'])
    } finally {
      document.removeEventListener('keydown', pageHandler)
    }
  })
})
