<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      ref="menuRef"
      class="context-menu"
      role="menu"
      tabindex="-1"
      :style="menuStyle"
      @click.stop
      @contextmenu.stop
      @keydown="handleNavigation"
    >
      <div class="context-menu-items">
        <template v-for="(item, index) in items" :key="item.id ?? index">
          <div v-if="item.separator || item.divider" class="context-menu-separator" role="separator" />
          <button
            v-else
            type="button"
            role="menuitem"
            tabindex="-1"
            :disabled="item.disabled"
            :aria-disabled="item.hint && item.disabled ? 'true' : undefined"
            :aria-describedby="item.hint ? menuHintId(item, index) : undefined"
            class="context-menu-item"
            :class="{ disabled: item.disabled, 'context-menu-item--hint': !!item.hint }"
            @click="handleItemClick(item)"
          >
            <span v-if="item.icon" class="context-menu-icon">{{ item.icon }}</span>
            <span class="context-menu-label">{{ item.label }}</span>
            <span v-if="item.shortcut" class="context-menu-shortcut">{{ item.shortcut }}</span>
            <span v-if="item.hint" :id="menuHintId(item, index)" class="context-menu-hint">{{ item.hint }}</span>
          </button>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch, onUnmounted, nextTick } from 'vue'

export interface MenuItem {
  id?: string
  label?: string
  icon?: string
  shortcut?: string
  action?: () => void
  handler?: () => void
  disabled?: boolean
  /** Short reason, shown under the label when this command cannot run. */
  hint?: string
  separator?: boolean
  divider?: boolean
}

interface Props {
  modelValue: boolean
  x: number
  y: number
  items: MenuItem[]
}

const props = defineProps<Props>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'select': [item: MenuItem]
}>()

const menuRef = ref<HTMLDivElement | null>(null)
let opener: HTMLElement | null = null
const position = ref({ left: 0, top: 0 })
const VIEWPORT_MARGIN = 8

const menuStyle = computed(() => ({
  left: `${position.value.left}px`,
  top: `${position.value.top}px`,
}))

function positionMenu() {
  const rect = menuRef.value?.getBoundingClientRect()
  if (!props.modelValue || !rect) return
  position.value = {
    left: Math.max(VIEWPORT_MARGIN, Math.min(props.x, window.innerWidth - rect.width - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(props.y, window.innerHeight - rect.height - VIEWPORT_MARGIN)),
  }
}

function dismiss(restoreFocus = false) {
  const active = document.activeElement
  const returnTo = restoreFocus && opener?.isConnected ? opener : null
  emit('update:modelValue', false)
  if (returnTo && document.activeElement === active) returnTo.focus({ preventScroll: true })
}

function menuHintId(item: MenuItem, index: number): string {
  return `context-menu-hint-${item.id ?? index}`
}

function handleItemClick(item: MenuItem) {
  if (item.disabled) return

  const active = document.activeElement
  const ownedFocus = menuRef.value?.contains(active) ?? false
  // Support both action and handler for backwards compatibility
  if (item.action) {
    item.action()
  } else if (item.handler) {
    item.handler()
  }

  emit('select', item)
  dismiss(ownedFocus && document.activeElement === active)
}

function handleClickOutside(event: MouseEvent) {
  if (menuRef.value && !menuRef.value.contains(event.target as Node)) {
    dismiss()
  }
}

// The menu's only key listener: with a second one on the items, Vue drops this one for an event in the millisecond the
// menu was rendered, and Escape would close the menu without giving the focus back.
function handleNavigation(event: KeyboardEvent) {
  if ((event.key === 'Enter' || event.key === ' ') && (event.target as Element).closest('button[role="menuitem"]:disabled')) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const menu = menuRef.value
  if (!menu?.contains(document.activeElement)) return

  if (event.key === 'Tab') {
    // The next native tab stop is relative to the opener, not the teleported menu.
    dismiss(true)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    dismiss(true)
    return
  }

  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'))
  const currentIndex = items.findIndex(item => item === document.activeElement)
  if (currentIndex < 0) return

  let nextIndex: number
  switch (event.key) {
    case 'ArrowDown':
      nextIndex = (currentIndex + 1) % items.length
      break
    case 'ArrowUp':
      nextIndex = (currentIndex - 1 + items.length) % items.length
      break
    case 'Home':
      nextIndex = 0
      break
    case 'End':
      nextIndex = items.length - 1
      break
    default:
      return
  }
  event.preventDefault()
  event.stopPropagation()
  items[nextIndex].focus()
}

function handleEscape(event: KeyboardEvent) {
  if (event.key === 'Escape') dismiss()
}

function stopListening() {
  document.removeEventListener('click', handleClickOutside)
  document.removeEventListener('contextmenu', handleClickOutside)
  document.removeEventListener('keydown', handleEscape)
  window.removeEventListener('resize', positionMenu)
}

watch([() => props.x, () => props.y, () => props.items], positionMenu, { flush: 'post' })
watch(() => props.modelValue, async (visible) => {
  if (visible) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    document.addEventListener('click', handleClickOutside)
    document.addEventListener('contextmenu', handleClickOutside)
    document.addEventListener('keydown', handleEscape)
    window.addEventListener('resize', positionMenu)
    await nextTick()
    if (props.modelValue && menuRef.value) {
      positionMenu()
      const target = menuRef.value.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menuRef.value
      target.focus({ preventScroll: true })
    }
  } else {
    opener = null
    stopListening()
  }
}, { immediate: true })

onUnmounted(stopListening)
</script>

<style scoped>
.context-menu {
  position: fixed;
  z-index: 9999;
  box-sizing: border-box;
  min-width: min(160px, calc(100vw - 16px));
  max-width: min(300px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  max-height: calc(100dvh - 16px);
  overflow: hidden auto;
  background: var(--context-menu-bg, #ffffff);
  border: 1px solid var(--context-menu-border, #e0e0e0);
  border-radius: 6px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  padding: 4px 0;
  font-size: 13px;
  user-select: none;
}

.context-menu-items {
  display: flex;
  flex-direction: column;
}

.context-menu-item {
  display: flex;
  align-items: center;
  padding: 8px 12px;
  cursor: pointer;
  width: 100%;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: start;
  transition: background-color 0.15s;
  gap: 8px;
}

.context-menu-item:hover:not(.disabled) {
  background-color: var(--context-menu-hover, #f5f5f5);
}

.context-menu-item:focus-visible {
  outline: 2px solid var(--ms-color-primary, #409eff);
  outline-offset: -2px;
}

.context-menu-item.disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.context-menu-icon {
  width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
}

.context-menu-item--hint {
  flex-wrap: wrap;
  align-items: flex-start;
  min-width: 0;
  max-width: 100%;
}

.context-menu-label {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.context-menu-hint {
  flex: 1 0 100%;
  min-width: 0;
  max-width: 100%;
  margin-top: var(--ms-space-1);
  color: var(--ms-text-1);
  font-size: 12px;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
}

.context-menu-shortcut {
  font-size: 11px;
  color: var(--context-menu-shortcut, #999);
  margin-left: auto;
}

.context-menu-separator {
  height: 1px;
  margin: 4px 8px;
  background-color: var(--context-menu-border, #e0e0e0);
}

/* Dark mode support */
@media (prefers-color-scheme: dark) {
  .context-menu {
    --context-menu-bg: #2d2d2d;
    --context-menu-border: #404040;
    --context-menu-hover: #3d3d3d;
    --context-menu-shortcut: #888;
    color: #e0e0e0;
  }
}
</style>
