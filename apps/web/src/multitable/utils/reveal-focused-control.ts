import type { MetaFieldPermission } from '../types'

export function revealFocusedControl(event: FocusEvent) {
  const { currentTarget, target } = event
  if (!(currentTarget instanceof HTMLElement) || currentTarget.scrollWidth <= currentTarget.clientWidth) return
  if (target instanceof HTMLElement && target.matches(':focus-visible')) {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

export function notificationFormOpener(
  root: HTMLElement | null,
  permissions: Record<string, MetaFieldPermission>,
  canEdit: boolean,
): HTMLElement | undefined {
  const el = root?.ownerDocument.activeElement
  if (!root || !(el instanceof HTMLElement) || !el.matches('input, textarea, select')) return
  if (!el.id.startsWith('field_') || !el.closest('.meta-form-view') || el.closest('.mt-workbench') !== root) return
  const perm = permissions[el.id.slice('field_'.length)]
  if (canEdit !== false && perm?.visible !== false && perm?.readOnly !== true) return
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button.meta-notif-bell__btn:enabled'))
    .find(button => button.closest('.mt-workbench') === root)
}
