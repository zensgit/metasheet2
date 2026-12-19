export function revealFocusedControl(event: FocusEvent) {
  const { currentTarget, target } = event
  if (!(currentTarget instanceof HTMLElement) || currentTarget.scrollWidth <= currentTarget.clientWidth) return
  if (target instanceof HTMLElement && target.matches(':focus-visible')) {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}
