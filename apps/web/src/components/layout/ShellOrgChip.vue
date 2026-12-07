<template>
  <div
    v-if="isVisible"
    ref="rootRef"
    class="shell-org-chip"
    data-testid="shell-org-chip"
  >
    <span
      v-if="state.kind === 'single-named' && !isPlatformAdmin"
      class="shell-org-chip__text"
      :title="currentTitle"
      data-testid="org-chip-label"
    >
      <bdi>{{ currentLabel }}</bdi>
    </span>

    <button
      v-else-if="state.kind === 'single-unnamed'"
      type="button"
      class="shell-org-chip__trigger"
      data-testid="org-chip-settings-direct"
      @click="emit('open-settings')"
    >
      设置企业信息
    </button>

    <template v-else>
      <button
        ref="triggerRef"
        type="button"
        class="shell-org-chip__trigger"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        :aria-controls="menuId"
        :title="state.kind === 'select' ? undefined : currentTitle"
        data-testid="org-chip-trigger"
        @click="toggleMenu"
        @keydown="onTriggerKeydown"
      >
        <bdi class="shell-org-chip__trigger-label">{{ state.kind === 'select' ? '选择企业' : currentLabel }}</bdi>
        <span class="shell-org-chip__arrow" aria-hidden="true">▾</span>
      </button>

      <div
        v-if="menuOpen"
        :id="menuId"
        ref="menuRef"
        class="shell-org-chip__menu"
        role="menu"
        data-testid="org-chip-menu"
        @keydown="onMenuKeydown"
      >
        <template v-if="state.kind === 'select' || state.kind === 'multiple'">
          <button
            v-for="item in items"
            :key="item.orgId"
            type="button"
            class="shell-org-chip__menu-item"
            role="menuitem"
            data-menu-item
            :data-org-id="item.orgId"
            :disabled="switching || item.orgId === selectedOrgId"
            :aria-current="item.orgId === selectedOrgId ? 'true' : undefined"
            @click="chooseOrg(item)"
          >
            <span class="shell-org-chip__check" aria-hidden="true">{{ item.orgId === selectedOrgId ? '✓' : '' }}</span>
            <bdi>{{ orgChipFullName(item) }}</bdi>
          </button>
        </template>

        <button
          v-if="isPlatformAdmin && (state.kind === 'single-named' || state.kind === 'multiple')"
          type="button"
          class="shell-org-chip__menu-item shell-org-chip__menu-item--settings"
          role="menuitem"
          data-menu-item
          data-testid="org-chip-settings"
          :disabled="switching"
          @click="openSettings"
        >
          企业信息设置
        </button>
        <p v-if="error" class="shell-org-chip__error" role="alert">{{ error }}</p>
      </div>
    </template>

    <div
      v-if="pendingSwitch"
      class="shell-org-chip__dialog-overlay"
      data-testid="org-chip-confirm-overlay"
      @click.self="cancelSwitch"
    >
      <div
        class="shell-org-chip__dialog"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="dialogTitleId"
        data-testid="org-chip-confirm"
      >
        <h2 :id="dialogTitleId" class="shell-org-chip__dialog-title">切换企业</h2>
        <p class="shell-org-chip__dialog-copy">
          切换到『<bdi>{{ pendingSwitchName }}</bdi>』？页面将重新载入，未保存的内容会丢失。
        </p>
        <div class="shell-org-chip__dialog-actions">
          <button
            type="button"
            class="shell-org-chip__dialog-button"
            data-testid="org-chip-cancel"
            @click="cancelSwitch"
          >
            取消
          </button>
          <button
            ref="confirmButtonRef"
            type="button"
            class="shell-org-chip__dialog-button shell-org-chip__dialog-button--primary"
            data-testid="org-chip-confirm-switch"
            @click="confirmSwitch"
          >
            切换
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { orgChipDisplayName, orgChipFullName, resolveShellOrgChipState } from './shellOrgChipState'
import type { OrgChipItem } from './shellOrgChipState'

const props = defineProps<{
  items: OrgChipItem[]
  currentOrgId: string | null
  isPlatformAdmin: boolean
  switching?: boolean
  error?: string | null
}>()

const emit = defineEmits<{
  'request-switch': [orgId: string]
  'open-settings': []
}>()

const menuId = `shell-org-chip-menu-${useId()}`
const dialogTitleId = `shell-org-chip-dialog-${useId()}`
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const confirmButtonRef = ref<HTMLButtonElement | null>(null)
const menuOpen = ref(false)
const pendingSwitch = ref<OrgChipItem | null>(null)

const state = computed(() => resolveShellOrgChipState(props.items, props.currentOrgId))
const isVisible = computed(() => {
  if (state.value.kind === 'empty') return false
  return state.value.kind !== 'single-unnamed' || props.isPlatformAdmin
})
const selectedOrgId = computed(() => state.value.currentOrg?.orgId ?? null)
const currentLabel = computed(() => state.value.currentOrg ? orgChipDisplayName(state.value.currentOrg) : '')
const currentTitle = computed(() => state.value.currentOrg ? orgChipFullName(state.value.currentOrg) : '')
const pendingSwitchName = computed(() => pendingSwitch.value ? orgChipFullName(pendingSwitch.value) : '')

function enabledMenuItems(): HTMLButtonElement[] {
  return Array.from(menuRef.value?.querySelectorAll<HTMLButtonElement>('button[data-menu-item]:not(:disabled)') ?? [])
}

function focusMenuItem(index: number): void {
  const buttons = enabledMenuItems()
  if (buttons.length === 0) return
  const normalizedIndex = (index + buttons.length) % buttons.length
  buttons[normalizedIndex]?.focus()
}

function openMenu(focusFirst = false, focusLast = false): void {
  menuOpen.value = true
  if (!focusFirst && !focusLast) return
  void nextTick(() => focusMenuItem(focusLast ? enabledMenuItems().length - 1 : 0))
}

function closeMenu(restoreFocus = false): void {
  menuOpen.value = false
  if (restoreFocus) void nextTick(() => triggerRef.value?.focus())
}

function toggleMenu(): void {
  if (menuOpen.value) closeMenu()
  else openMenu()
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    if (menuOpen.value) closeMenu(true)
    else openMenu(true)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    openMenu(true)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    openMenu(false, true)
  } else if (event.key === 'Escape' && menuOpen.value) {
    event.preventDefault()
    closeMenu(true)
  }
}

function onMenuKeydown(event: KeyboardEvent): void {
  const buttons = enabledMenuItems()
  const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusMenuItem(activeIndex + 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    focusMenuItem(activeIndex < 0 ? buttons.length - 1 : activeIndex - 1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    focusMenuItem(0)
  } else if (event.key === 'End') {
    event.preventDefault()
    focusMenuItem(buttons.length - 1)
  } else if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) {
    event.preventDefault()
    event.target.click()
  }
}

function chooseOrg(item: OrgChipItem): void {
  if (props.switching || item.orgId === selectedOrgId.value) return
  pendingSwitch.value = item
  closeMenu()
  void nextTick(() => confirmButtonRef.value?.focus())
}

function cancelSwitch(): void {
  pendingSwitch.value = null
  void nextTick(() => triggerRef.value?.focus())
}

function confirmSwitch(): void {
  const target = pendingSwitch.value
  if (!target) return
  pendingSwitch.value = null
  emit('request-switch', target.orgId)
  void nextTick(() => triggerRef.value?.focus())
}

function openSettings(): void {
  if (props.switching) return
  closeMenu(true)
  emit('open-settings')
}

function onDocumentPointerdown(event: PointerEvent): void {
  if (!menuOpen.value || !(event.target instanceof Node)) return
  if (!rootRef.value?.contains(event.target)) closeMenu()
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (pendingSwitch.value) {
    event.preventDefault()
    cancelSwitch()
  } else if (menuOpen.value) {
    event.preventDefault()
    closeMenu(true)
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerdown)
  document.addEventListener('keydown', onDocumentKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerdown)
  document.removeEventListener('keydown', onDocumentKeydown)
})
</script>

<style scoped>
.shell-org-chip {
  position: relative;
  display: inline-flex;
  max-width: 100%;
  color: #666;
  font-size: 13px;
}

.shell-org-chip__text {
  display: block;
  max-width: clamp(120px, 18vw, 240px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shell-org-chip__trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 8px 12px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: #666;
  font: inherit;
  line-height: 1.2;
  cursor: pointer;
}

.shell-org-chip__trigger:hover {
  background: #f0f0f0;
  color: #333;
}

.shell-org-chip__trigger:focus-visible,
.shell-org-chip__menu-item:focus-visible,
.shell-org-chip__dialog-button:focus-visible {
  outline: 2px solid #409eff;
  outline-offset: 1px;
}

.shell-org-chip__trigger-label {
  display: block;
  max-width: clamp(100px, 16vw, 220px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shell-org-chip__arrow {
  flex: 0 0 auto;
  font-size: 11px;
}

.shell-org-chip__menu {
  position: absolute;
  z-index: 1000;
  top: calc(100% + 4px);
  right: 0;
  min-width: 220px;
  max-width: min(320px, 90vw);
  padding: 4px;
  border: 1px solid #e0e0e0;
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 4px 16px rgb(0 0 0 / 12%);
}

.shell-org-chip__menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #374151;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.shell-org-chip__menu-item:hover:not(:disabled) {
  background: #f0f0f0;
}

.shell-org-chip__menu-item:disabled {
  color: #9ca3af;
  cursor: default;
}

.shell-org-chip__menu-item--settings {
  margin-top: 4px;
  border-top: 1px solid #e5e7eb;
  border-radius: 0 0 4px 4px;
}

.shell-org-chip__check {
  flex: 0 0 14px;
}

.shell-org-chip__error {
  margin: 4px 8px 6px;
  color: #b42318;
  font-size: 12px;
  white-space: normal;
}

.shell-org-chip__dialog-overlay {
  position: fixed;
  z-index: 2000;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 35%);
}

.shell-org-chip__dialog {
  width: min(400px, calc(100vw - 32px));
  padding: 20px;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
}

.shell-org-chip__dialog-title {
  margin: 0 0 12px;
  color: #12263a;
  font-size: 16px;
}

.shell-org-chip__dialog-copy {
  margin: 0;
  color: #3d4f5f;
  line-height: 1.6;
}

.shell-org-chip__dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}

.shell-org-chip__dialog-button {
  padding: 6px 14px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #fff;
  color: #374151;
  cursor: pointer;
}

.shell-org-chip__dialog-button--primary {
  border-color: #409eff;
  background: #409eff;
  color: #fff;
}
</style>
