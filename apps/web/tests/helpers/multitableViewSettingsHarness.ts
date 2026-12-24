import { createApp, h, nextTick, reactive, type Component } from 'vue'

// The reason the workbench hands a view component for a member who may not change the view's shared settings.
export const VIEW_SETTINGS_LOCKED_HINT = 'Only people with edit rights on this view can change its settings.'

export type ViewSettingsState = {
  viewId: string
  viewConfig: Record<string, unknown>
  viewSettingsLockedHint: string | null
  // The workbench counts every settings write of the active view that was refused or failed.
  viewConfigRefusals: number
}

/**
 * Mounts a view component the way MultitableWorkbench does: the active view's id, stored config, lock and refused-write
 * count are reactive, and every `update-view-config` is recorded. The "server" here never stores anything by itself —
 * a test that wants a write accepted assigns `state.viewConfig`; one that wants it refused bumps `viewConfigRefusals`.
 */
export function mountViewWithSettings(component: Component, base: Record<string, unknown>, initial: Partial<ViewSettingsState> = {}) {
  const state = reactive<ViewSettingsState>({
    viewId: 'view_a', viewConfig: {}, viewSettingsLockedHint: null, viewConfigRefusals: 0, ...initial,
  })
  const emitted: Array<{ config: Record<string, unknown>; groupInfo?: Record<string, unknown> }> = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    render: () => h(component, {
      ...base, ...state,
      onUpdateViewConfig: (input: { config: Record<string, unknown> }) => { emitted.push(JSON.parse(JSON.stringify(input))) },
    }),
  })
  app.mount(container)
  return { state, emitted, container, unmount: () => { app.unmount(); container.remove() } }
}

/** A user's `change` on a control (with the new value for a select / input). Dispatched even on a disabled control. */
export async function changeControl(control: Element | null | undefined, value?: string): Promise<void> {
  if (!control) throw new Error('control not found')
  if (value !== undefined) (control as HTMLSelectElement).value = value
  control.dispatchEvent(new Event('change'))
  await nextTick()
}

export const isLockedWith = (control: Element, hint: string) =>
  (control as HTMLSelectElement).disabled === true && control.getAttribute('title') === hint
