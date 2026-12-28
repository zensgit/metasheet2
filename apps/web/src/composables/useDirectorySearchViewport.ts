import { onScopeDispose } from 'vue'

// Android can shrink only the visual viewport, leaving the nested page scroller
// convinced the focused search field is still visible, especially on short lists.
export function useDirectorySearchViewport() {
  const viewport = window.visualViewport
  if (!viewport) return

  const selector = '.app-main > main.directory > .filters input[type="search"]'
  let padded: HTMLElement | undefined
  let frame: number | undefined
  const clear = () => {
    padded?.style.removeProperty('margin-bottom')
    padded = undefined
  }
  const reveal = () => {
    frame = undefined
    const input = document.activeElement
    const bottom = viewport.offsetTop + viewport.height
    const inset = window.innerHeight - bottom
    if (inset <= 1 || viewport.scale !== 1 ||
      !input?.matches(selector) ||
      !window.matchMedia?.('(pointer: coarse) and (orientation: landscape)').matches) {
      clear()
      return
    }

    const main = input.closest<HTMLElement>('.app-main')!
    const rect = input.getBoundingClientRect()
    if (rect.bottom <= bottom) return
    const bounds = main.getBoundingClientRect()
    const room = rect.top - Math.max(bounds.top, viewport.offsetTop)
    if (room <= 0) return

    // An empty directory can end above the scrollport's bottom. Include that gap
    // and keep the spacer on the route element so it can't affect the next page.
    const shift = Math.min(room, rect.bottom - bottom + 6)
    const directory = input.closest<HTMLElement>('main.directory')!
    const missing = Math.ceil(bounds.bottom + shift - directory.getBoundingClientRect().bottom)
    if (missing > 0) {
      padded = directory
      directory.style.marginBottom = `${missing}px`
    }
    main.scrollTop += shift
  }

  // Don't move the query button between the input's blur and the button's click.
  const schedule = () => {
    if (frame !== undefined || (!padded && !document.activeElement?.matches(selector))) return
    frame = requestAnimationFrame(reveal)
  }
  viewport.addEventListener('resize', schedule)
  document.addEventListener('focusin', schedule)
  document.addEventListener('focusout', schedule)
  onScopeDispose(() => {
    viewport.removeEventListener('resize', schedule)
    document.removeEventListener('focusin', schedule)
    document.removeEventListener('focusout', schedule)
    if (frame !== undefined) cancelAnimationFrame(frame)
    clear()
  })
}
