<template>
  <div
    ref="rootEl"
    class="shell-nav-menu"
    :class="{ 'shell-nav-menu--open': isOpen, 'shell-nav-menu--end': align === 'end' }"
    :data-shell-nav-menu="menuId"
    @focusout="onFocusOut"
  >
    <button
      :id="triggerId"
      ref="triggerEl"
      type="button"
      class="nav-link nav-link--button shell-nav-menu__trigger"
      :class="{ 'shell-nav-menu__trigger--active': active }"
      :aria-current="inline && active ? 'page' : undefined"
      aria-haspopup="menu"
      :aria-expanded="isOpen ? 'true' : 'false'"
      :aria-controls="panelId"
      :data-shell-nav-menu-trigger="menuId"
      @keydown="onKeydown"
      @click="onTriggerClick"
    >
      <slot name="trigger">
        <span class="shell-nav-menu__label">{{ label }}</span>
      </slot>
      <svg
        v-if="!tile"
        class="shell-nav-menu__caret"
        viewBox="0 0 12 12"
        width="10"
        height="10"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M2.5 4.5 6 8l3.5-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
    <!-- Keep members mounted. Only the open mobile grid panel moves to its row end. -->
    <Teleport :to="tile?.target" :disabled="!tile || !isOpen">
    <div
      v-show="isOpen"
      :id="panelId"
      ref="panelEl"
      class="shell-nav-menu__panel"
      data-shell-nav-menu-panel
      @keydown="onKeydown"
      @click="onPanelClick"
    >
      <!-- `header` and `footer` sit INSIDE the popup and OUTSIDE the element with role="menu":
           a menu may own menu items only, so anything that is not one (the identity lines, a
           form control) goes in these two slots. -->
      <div v-if="$slots.header" class="shell-nav-menu__header">
        <slot name="header" />
      </div>
      <div
        ref="itemsEl"
        class="shell-nav-menu__items"
        role="menu"
        :aria-label="label"
      >
        <slot />
      </div>
      <div v-if="$slots.footer" class="shell-nav-menu__footer">
        <slot name="footer" />
      </div>
    </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
// The one dropdown the application shell uses: for its grouped top-bar entries and for the
// account menu.
//
// ROUTER-AGNOSTIC ON PURPOSE. The shell specs replace `vue-router` with `{ useRoute }` alone, and
// App.vue is mounted that way in more than a dozen files. Importing anything from the router here
// would break the import of the whole shell in all of them, so the two things this component needs
// from the route arrive as props: `closeKey` (the parent passes `route.fullPath`; a change closes
// the menu) and `active` (the parent decides whether a member route is the current one).
//
// VISIBILITY OF THE TRIGGER IS THE CALLER'S. Slot content cannot be counted reliably from here: a
// member that gates itself (a component that renders nothing) is still a vnode. The caller puts a
// `v-if` on this component that is the OR of its members' own gates.
//
// MEMBERS. Give each link or button in the default slot `role="menuitem"`; wrap related ones in
// `<div class="shell-nav-menu__group" role="group">` to get a separator between groups. A group
// may open with a small heading instead (`shell-nav-menu__group--titled` on the group, then a
// `shell-nav-menu__group-title` element hidden from assistive technology, with the group named by
// its `aria-label`). Content that is not a menu item goes in the `header` or `footer` slot.
import { computed, nextTick, onBeforeUnmount, ref, useId, watch, type Ref } from 'vue'

export type MobileNavTile = {
  target: HTMLElement | null
  expanded: Ref<HTMLButtonElement | null>
}

const props = withDefaults(defineProps<{
  /** Trigger text (unless the `trigger` slot replaces it) and the menu's accessible name. */
  label: string
  /** Stable name for hooks: `data-shell-nav-menu`, `data-shell-nav-menu-trigger`. */
  menuId?: string
  /** True when one of the member routes is the current route. */
  active?: boolean
  inline?: boolean
  tile?: MobileNavTile
  /** Which trigger edge the panel hangs from. It is kept inside the viewport either way. */
  align?: 'start' | 'end'
  /** Any value that changes on navigation. A change closes the menu. */
  closeKey?: string
  itemsPending?: boolean
}>(), {
  menuId: '',
  active: false,
  align: 'start',
  closeKey: '',
  itemsPending: false,
})

const baseId = useId()
const triggerId = `${baseId}-trigger`
const panelId = `${baseId}-panel`

const rootEl = ref<HTMLElement | null>(null)
const triggerEl = ref<HTMLButtonElement | null>(null)
const panelEl = ref<HTMLElement | null>(null)
const itemsEl = ref<HTMLElement | null>(null)
const isOpen = ref(false)
const inline = computed(() => props.inline || !!props.tile)
let waitingForFocus: 'first' | 'last' | undefined

const VIEWPORT_MARGIN_PX = 8
/** Never squeeze the panel below roughly three rows, even on a very short viewport. */
const MIN_PANEL_HEIGHT_PX = 120
const MENU_ITEM_SELECTOR = 'a[href], button:not([disabled]), [role^="menuitem"]:not([aria-disabled="true"])'

/** The menu items a person can land on, in document order. Hidden ones are not rendered at all. */
function menuItems(): HTMLElement[] {
  const items = itemsEl.value
  if (!items) return []
  return Array.from(items.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR))
}

/**
 * Keep the open panel inside the viewport, whichever edge it hangs from and however far the bar
 * has wrapped: moved sideways when it would cross the left or right edge, and given a shorter
 * (scrolling) height when it would run past the bottom.
 */
function fitPanelInViewport(): void {
  const panel = panelEl.value
  const root = rootEl.value
  if (!panel || !root || typeof window === 'undefined') return
  // Back to the stylesheet's position first: that is the position measured below.
  panel.style.left = ''
  panel.style.right = ''
  panel.style.maxHeight = ''
  if (inline.value) return
  const rect = panel.getBoundingClientRect()
  if (rect.width === 0) return
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight
  let left = rect.left
  if (left + rect.width > viewportWidth - VIEWPORT_MARGIN_PX) left = viewportWidth - VIEWPORT_MARGIN_PX - rect.width
  if (left < VIEWPORT_MARGIN_PX) left = VIEWPORT_MARGIN_PX
  if (Math.abs(left - rect.left) >= 0.5) {
    // Moved with `left`, not with a transform. A transformed box still counts at its untransformed
    // position for the page's scrollable width, so on a phone the whole page became scrollable
    // sideways for as long as the menu was open.
    panel.style.left = `${Math.round(left - root.getBoundingClientRect().left)}px`
    panel.style.right = 'auto'
  }
  const availableHeight = Math.floor(viewportHeight - rect.top - VIEWPORT_MARGIN_PX)
  if (rect.height > availableHeight) {
    panel.style.maxHeight = `${Math.max(MIN_PANEL_HEIGHT_PX, availableHeight)}px`
  }
}

function onDocumentPointerDown(event: Event): void {
  const root = rootEl.value
  const target = event.target
  if (!root || !(target instanceof Node) || root.contains(target)) return
  close()
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  // Document level and capturing, so Escape closes the menu wherever focus is: a trigger opened
  // with the mouse does not hold focus in every browser. It is consumed here so that a page
  // underneath does not also act on the same key press.
  event.stopPropagation()
  close({ restoreFocus: true })
}

function bindWhileOpen(): void {
  if (typeof document === 'undefined') return
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('keydown', onDocumentKeydown, true)
  window.addEventListener('resize', fitPanelInViewport)
}

function unbindWhileOpen(): void {
  if (typeof document === 'undefined') return
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  document.removeEventListener('keydown', onDocumentKeydown, true)
  window.removeEventListener('resize', fitPanelInViewport)
}

async function open(options: { focus?: 'first' | 'last' } = {}): Promise<void> {
  if (!isOpen.value) {
    isOpen.value = true
    if (props.tile) props.tile.expanded.value = triggerEl.value
    if (!inline.value) bindWhileOpen()
  }
  await nextTick()
  if (!isOpen.value) return
  fitPanelInViewport()
  if (!options.focus) return
  if (props.itemsPending) {
    waitingForFocus = options.focus
    return
  }
  focusEdgeItem(options.focus)
}

function focusEdgeItem(edge: 'first' | 'last'): void {
  const items = menuItems()
  const item = edge === 'first' ? items[0] : items[items.length - 1]
  item?.focus()
}

watch(() => props.itemsPending, (pending) => {
  if (pending || !waitingForFocus) return
  const edge = waitingForFocus
  waitingForFocus = undefined
  if (isOpen.value && document.activeElement === triggerEl.value) focusEdgeItem(edge)
}, { flush: 'post' })

function close(options: { restoreFocus?: boolean } = {}): void {
  if (!isOpen.value) return
  isOpen.value = false
  if (props.tile && props.tile.expanded.value === triggerEl.value) props.tile.expanded.value = null
  waitingForFocus = undefined
  unbindWhileOpen()
  if (options.restoreFocus) triggerEl.value?.focus()
}

function toggle(): void {
  if (isOpen.value) close()
  else void open()
}

function onTriggerClick(event: MouseEvent): void {
  if (isOpen.value) {
    close()
    return
  }
  // `detail` is 0 for a click produced by Enter or Space. A keyboard user is moved onto the first
  // item; a pointer user's focus is left where it is.
  void open(event.detail === 0 ? { focus: 'first' } : {})
}

function moveFocus(step: 1 | -1): void {
  const items = menuItems()
  if (items.length === 0) return
  const current = items.indexOf(document.activeElement as HTMLElement)
  const next = current < 0
    ? (step === 1 ? 0 : items.length - 1)
    : (current + step + items.length) % items.length
  items[next]?.focus()
}

function onKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null
  if (target === triggerEl.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      void open({ focus: event.key === 'ArrowDown' ? 'first' : 'last' })
    }
    return
  }
  // Arrow keys walk the menu items only. A control in the header or footer keeps its own keys
  // (the language select) and is reached with Tab.
  if (!isOpen.value || !target || !itemsEl.value?.contains(target)) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveFocus(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveFocus(-1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    menuItems()[0]?.focus()
  } else if (event.key === 'End') {
    event.preventDefault()
    const items = menuItems()
    items[items.length - 1]?.focus()
  }
}

function onFocusOut(event: FocusEvent): void {
  // Collapsing an inline group here would move the target before click.
  if (inline.value) return
  // Only a KNOWN destination outside the menu closes it. `relatedTarget` is null when focus goes
  // nowhere the page can see (a click on a button in a browser that does not focus buttons);
  // closing on that would close the menu under the trigger's own click and reopen it.
  const next = event.relatedTarget
  const root = rootEl.value
  if (!root || !(next instanceof Node) || root.contains(next)) return
  close()
}

function onPanelClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  // Choosing a destination closes the menu even when the route does not change (the link to the
  // page already open). Other controls (the language select) leave it open.
  if (target.closest('a[href], [data-shell-nav-menu-close]')) close()
}

watch(() => props.closeKey, () => close())
watch(() => props.tile?.expanded.value, active => {
  if (props.tile && active !== triggerEl.value) close()
})

onBeforeUnmount(() => close())

defineExpose({ isOpen, open, close, toggle })
</script>

<style>
/* Unscoped like the shell's own styles in App.vue: the members are slotted `.nav-link`s that
   belong to the caller, and every selector here starts with this component's block name. */
.shell-nav-menu {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}

.nav-link.shell-nav-menu__trigger {
  gap: 4px;
}

/* The caret: quiet until the trigger is hovered or open, and turned over while the menu is open. */
.shell-nav-menu__caret {
  flex: 0 0 auto;
  width: 12px;
  height: 12px;
  opacity: 0.55;
  transition: transform 0.2s ease, opacity 0.15s;
}

.nav-link.shell-nav-menu__trigger:hover .shell-nav-menu__caret,
.shell-nav-menu--open > .shell-nav-menu__trigger .shell-nav-menu__caret {
  opacity: 0.9;
}

.shell-nav-menu--open > .shell-nav-menu__trigger .shell-nav-menu__caret {
  transform: rotate(180deg);
}

/* A trigger whose menu owns the current route takes the primary colour; an open one is tinted.
   (The bar adds its own indicator to the triggers on its row.) */
.nav-link.shell-nav-menu__trigger--active {
  color: var(--ms-color-primary);
}

.shell-nav-menu--open > .nav-link.shell-nav-menu__trigger {
  background-color: var(--el-color-info-light-9);
  color: var(--ms-text-1);
}

.nav-link.shell-nav-menu__trigger:focus-visible,
.shell-nav-menu__panel .nav-link:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: -2px;
}

/* Above page content (which uses z-index up to 1000) and below Element Plus overlays (2000+).
   The z-index sits on the panel, not on the nav bar: the bar itself stays underneath a page's own
   full-viewport modal backdrop exactly as it did before.
   The entrance is a short fade with a 4px drop, on the panel only, and none at all for people who
   ask their system for reduced motion. It is a keyframe animation on purpose: it restarts each
   time `v-show` displays the panel, needs no transition wrapper (so the panel stays a plain
   element that is in the document while closed), and moves the panel vertically only, so the
   horizontal fit below measures the panel where it really is. */
.shell-nav-menu__panel {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 1500;
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  /* A ceiling for the usual case; the script shortens it further when the bar has wrapped and
     the panel starts lower down. */
  max-height: calc(100vh - 72px);
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-lg);
  background: var(--ms-bg-card);
  box-shadow:
    0 16px 40px -12px rgba(17, 24, 39, 0.18),
    0 6px 14px -6px rgba(17, 24, 39, 0.08);
  animation: shell-nav-menu-enter 0.14s ease-out;
}

@keyframes shell-nav-menu-enter {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }

  to {
    opacity: 1;
    transform: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .shell-nav-menu__panel {
    animation: none;
  }

  .shell-nav-menu__caret {
    transition: none;
  }
}

.shell-nav-menu--end > .shell-nav-menu__panel {
  left: auto;
  right: 0;
}

.shell-nav-menu__items,
.shell-nav-menu__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.shell-nav-menu__panel .nav-link {
  display: flex;
  width: 100%;
  min-height: 38px;
  padding: 8px 12px;
  border-radius: var(--ms-radius-md);
  text-align: left;
}

/* A hairline between groups, and between the menu and a header or footer around it. */
.shell-nav-menu__group + .shell-nav-menu__group,
.shell-nav-menu__header + .shell-nav-menu__items,
.shell-nav-menu__items + .shell-nav-menu__footer {
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px solid var(--ms-border-light);
}

/* A group with a heading needs no hairline: the heading is the separation. The heading itself is
   for the eye only (the caller hides it from assistive technology and names the group instead). */
.shell-nav-menu__group + .shell-nav-menu__group--titled {
  margin-top: 6px;
  padding-top: 0;
  border-top: 0;
}

.shell-nav-menu__group-title {
  padding: 8px 12px 4px;
  color: var(--ms-color-info);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: 0.02em;
  user-select: none;
}
</style>
