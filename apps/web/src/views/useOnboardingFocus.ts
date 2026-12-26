import { nextTick, ref, watch, type Ref } from 'vue'

export function useOnboardingFocus(
  open: Ref<boolean>,
  creating: Readonly<Ref<boolean>>,
  confirming: () => boolean,
  detailOpen: Ref<boolean>,
  memberId: Ref<string>,
) {
  const onboardingPanel = ref<HTMLElement | null>(null)
  const onboardingHeading = ref<HTMLElement | null>(null)
  const memberPanel = ref<HTMLElement | null>(null)
  let origin: { button: HTMLElement; current: () => boolean } | null = null
  let receiptMember = ''

  function rememberOpener(event: MouseEvent, current: () => boolean) {
    const button = event.currentTarget
    if (!(button instanceof HTMLElement)) return
    const saved = { button, current }
    origin = saved
    receiptMember = ''
    const previous = document.activeElement
    void nextTick(() => {
      if (origin !== saved || !open.value || confirming() || !current()) return
      if (document.activeElement === previous || document.activeElement === document.body) {
        onboardingHeading.value?.focus({ preventScroll: true })
      }
    })
  }

  // The confirmation may return to a submit button that is now disabled.
  watch([creating, confirming, detailOpen], async () => {
    if (!open.value || confirming()) return
    const saved = origin
    await nextTick()
    if (!saved || saved !== origin || !open.value || confirming()) return
    const active = document.activeElement
    if (active === document.body || memberPanel.value?.contains(active) || active?.closest(':disabled, [inert]')) {
      onboardingHeading.value?.focus({ preventScroll: true })
    }
  })

  watch([open, detailOpen], ([shown, detail], [wasShown, wasDetail]) => {
    if (!origin || shown || (!wasShown && !wasDetail)) return
    const active = document.activeElement
    const previous = wasShown ? onboardingPanel.value : memberPanel.value
    const backdrop = wasShown ? '.user-admin__modal-backdrop' : '.user-admin__drawer-backdrop'
    if (!origin.current() || (active !== document.body && !previous?.contains(active) && !active?.matches(backdrop))) {
      origin = null
      return
    }
    if (detail) {
      receiptMember = memberId.value
      memberPanel.value?.querySelector<HTMLElement>('.user-admin__detail-close')?.focus({ preventScroll: true })
      return
    }
    const { button } = origin
    origin = null
    if (button.isConnected && (wasShown || receiptMember === memberId.value)) button.focus({ preventScroll: true })
  }, { flush: 'post' })

  function moveOnboardingFocus(event: KeyboardEvent) {
    const panel = onboardingPanel.value
    const active = document.activeElement
    if (!panel || (active !== document.body && !panel.contains(active))) return
    // The browser manages the individual date segments.
    if (active instanceof HTMLInputElement && active.type === 'date') return
    const controls = Array.from(panel.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, a[href], [tabindex]'))
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]'))
      .filter(el => el.matches('summary') || !el.closest('details:not([open])'))
      .filter(el => el.getClientRects().length > 0)
    const index = controls.findIndex(el => el === active)
    // Native reverse traversal enters the last date segment. Calling focus() starts at the first.
    if (event.shiftKey && index > 0 && controls[index - 1].matches('input[type="date"]')) return
    event.preventDefault()
    if (!controls.length) {
      onboardingHeading.value?.focus()
      return
    }
    const next = event.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length
    controls[next].focus()
  }

  return { onboardingPanel, onboardingHeading, memberPanel, rememberOpener, moveOnboardingFocus }
}
