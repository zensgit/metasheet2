import { computed, nextTick, onBeforeUnmount, reactive, ref, watch, type Ref } from 'vue'
import { focusAfterSwap } from './tasksFocus'

/** Panels that fold on a phone (640px and below). Without `matchMedia` the page counts as wide. */
export function useTaskPanels(viewRef: Ref<HTMLElement | null>, beforeWiden?: () => void) {
  const phoneMedia = typeof window === 'undefined' ? undefined : window.matchMedia?.('(max-width: 640px)')
  const narrow = ref(phoneMedia?.matches ?? false)
  function onWidthChange(event: MediaQueryListEvent): void {
    if (!event.matches) beforeWiden?.()
    narrow.value = event.matches
  }
  phoneMedia?.addEventListener?.('change', onWidthChange)
  onBeforeUnmount(() => phoneMedia?.removeEventListener?.('change', onWidthChange))

  function useDisclosure(id: string, keepOpen?: () => boolean) {
    const expanded = ref(false)
    const collapsed = computed(() => narrow.value && !expanded.value)
    const panel = computed(() => ({ id, hidden: collapsed.value, inert: collapsed.value || undefined }))
    const button = computed(() => ({
      type: 'button' as const,
      class: 'tasks-view__toggle',
      'data-testid': `${id}-toggle`,
      'aria-controls': id,
      'aria-expanded': expanded.value,
      onClick(event: MouseEvent) {
        if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
        expanded.value = !expanded.value
      },
    }))

    watch(narrow, async (small) => {
      const content = viewRef.value?.querySelector<HTMLElement>(`#${id}`)
      const focused = document.activeElement
      if (small) {
        expanded.value = Boolean(content?.contains(focused) || keepOpen?.())
      } else if (focused?.getAttribute('aria-controls') === id) {
        // The toggle disappears on wide screens. Continue at its first available control.
        await nextTick()
        const first = content?.querySelector<HTMLElement>('input:enabled, select:enabled, button:enabled, a[href]')
        ;(first ?? content?.querySelector<HTMLElement>('[tabindex="-1"]'))?.focus()
      }
    })

    function reveal(field: string): void {
      if (!collapsed.value) return
      expanded.value = true
      // A failure can arrive after the user has moved on: open the panel, but leave the focus alone.
      const focused = document.activeElement
      const content = viewRef.value?.querySelector(`#${id}`)
      if (focused && focused !== document.body && focused.getAttribute('aria-controls') !== id
        && !focused.closest('form')?.contains(content ?? null)) return
      void focusAfterSwap(() => viewRef.value, field)
    }
    return reactive({ expanded, collapsed, panel, button, reveal })
  }
  return { narrow, useDisclosure }
}
