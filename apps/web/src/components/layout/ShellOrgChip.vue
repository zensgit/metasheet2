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
      <img
        v-if="currentLogo"
        class="shell-org-chip__logo"
        data-testid="org-chip-logo"
        :src="currentLogo"
        alt=""
        draggable="false"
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
      <img
        v-if="currentLogo"
        class="shell-org-chip__logo"
        data-testid="org-chip-logo"
        :src="currentLogo"
        alt=""
        draggable="false"
      >
      {{ copy.setEnterpriseProfile }}
    </button>

    <template v-else>
      <button
        :id="triggerId"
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
        <img
          v-if="currentLogo"
          class="shell-org-chip__logo"
          data-testid="org-chip-logo"
          :src="currentLogo"
          alt=""
          draggable="false"
        >
        <bdi class="shell-org-chip__trigger-label">{{ state.kind === 'select' ? copy.selectEnterprise : currentLabel }}</bdi>
        <span class="shell-org-chip__arrow" aria-hidden="true">▾</span>
      </button>

      <!-- One frame for the open menu and a closed refusal. The alert stays mounted
           across open and close, so the same error is not announced twice. -->
      <div
        v-if="menuOpen || error"
        ref="panelRef"
        class="shell-org-chip__panel"
      >
        <div
          v-if="menuOpen"
          :id="menuId"
          ref="menuRef"
          class="shell-org-chip__menu"
          role="menu"
          tabindex="-1"
          :aria-labelledby="triggerId"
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
              :aria-disabled="switching || item.orgId === selectedOrgId ? 'true' : undefined"
              :aria-current="item.orgId === selectedOrgId ? 'true' : undefined"
              @click="chooseOrg(item)"
            >
              <span class="shell-org-chip__check" aria-hidden="true">{{ item.orgId === selectedOrgId ? '✓' : '' }}</span>
              <img
                v-if="displayOrgLogo(item.logo)"
                class="shell-org-chip__logo"
                :src="displayOrgLogo(item.logo) || undefined"
                alt=""
                draggable="false"
              >
              <bdi>{{ menuItemLabel(item) }}</bdi>
            </button>
          </template>

          <button
            v-if="isPlatformAdmin && (state.kind === 'single-named' || state.kind === 'multiple')"
            type="button"
            class="shell-org-chip__menu-item shell-org-chip__menu-item--settings"
            role="menuitem"
            data-menu-item
            data-testid="org-chip-settings"
            :aria-disabled="switching ? 'true' : undefined"
            @click="openSettings"
          >
            {{ copy.enterpriseProfileSettings }}
          </button>
        </div>
        <Teleport v-if="error" :to="mobileErrorTarget ?? 'body'" :disabled="!mobileErrorTarget">
          <p class="shell-org-chip__error" role="alert">{{ error }}</p>
        </Teleport>
      </div>
    </template>

  </div>

  <Teleport to="body">
    <div
      v-if="pendingSwitch"
      ref="overlayRef"
      class="shell-org-chip__dialog-overlay"
      data-testid="org-chip-confirm-overlay"
      @click.self="cancelSwitch"
    >
      <div
        ref="dialogRef"
        class="shell-org-chip__dialog"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="dialogTitleId"
        :aria-describedby="dialogDescriptionId"
        data-testid="org-chip-confirm"
        @keydown="onDialogKeydown"
      >
        <h2 :id="dialogTitleId" class="shell-org-chip__dialog-title">{{ copy.switchTitle }}</h2>
        <p :id="dialogDescriptionId" class="shell-org-chip__dialog-copy">
          {{ copy.switchLead }}<bdi>{{ pendingSwitchName }}</bdi>{{ copy.switchTail }}
        </p>
        <div class="shell-org-chip__dialog-actions">
          <button
            ref="cancelButtonRef"
            type="button"
            class="shell-org-chip__dialog-button"
            data-testid="org-chip-cancel"
            @click="cancelSwitch"
          >
            {{ copy.cancel }}
          </button>
          <button
            type="button"
            class="shell-org-chip__dialog-button shell-org-chip__dialog-button--primary"
            data-testid="org-chip-confirm-switch"
            :disabled="!canConfirmPending"
            @click="confirmSwitch"
          >
            {{ copy.switchAction }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { displayOrgLogo } from '../../utils/orgLogo'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { orgChipDisplayName, orgChipFullName, resolveShellOrgChipState } from './shellOrgChipState'
import type { OrgChipItem } from './shellOrgChipState'
import type { AppLocale } from '../../composables/useLocale'
import { useOrgOptionLabelMap } from '../../composables/useOrgOptionLabel'

interface ShellOrgChipCopy {
  selectEnterprise: string
  setEnterpriseProfile: string
  enterpriseProfileSettings: string
  switchTitle: string
  switchLead: string
  switchTail: string
  cancel: string
  switchAction: string
}

// Component-owned copy only. Organization names and the error prop stay caller text.
// An omitted locale keeps the original Chinese strings.
const ZH_COPY: ShellOrgChipCopy = {
  selectEnterprise: '选择企业',
  setEnterpriseProfile: '设置企业信息',
  enterpriseProfileSettings: '企业信息设置',
  switchTitle: '切换企业',
  switchLead: '切换到『',
  switchTail: '』？页面将重新载入，未保存的内容会丢失。',
  cancel: '取消',
  switchAction: '切换',
}

const EN_COPY: ShellOrgChipCopy = {
  selectEnterprise: 'Select an enterprise',
  setEnterpriseProfile: 'Set up enterprise profile',
  enterpriseProfileSettings: 'Enterprise profile settings',
  switchTitle: 'Switch enterprise',
  switchLead: 'Switch to "',
  switchTail: '"? The page will reload, and unsaved changes will be lost.',
  cancel: 'Cancel',
  switchAction: 'Switch',
}


const props = defineProps<{
  items: OrgChipItem[]
  currentOrgId: string | null
  isPlatformAdmin: boolean
  switching?: boolean
  error?: string | null
  locale?: AppLocale
  mobileMenuRevision?: number
  mobileNavFocusTarget?: () => HTMLButtonElement | null
  mobileErrorTarget?: HTMLElement | null
}>()

const copy = computed(() => (props.locale === 'en' ? EN_COPY : ZH_COPY))

const emit = defineEmits<{
  'request-switch': [orgId: string]
  'open-settings': []
}>()

const triggerId = `shell-org-chip-trigger-${useId()}`
const menuId = `shell-org-chip-menu-${useId()}`
const dialogTitleId = `shell-org-chip-dialog-${useId()}`
const dialogDescriptionId = `shell-org-chip-description-${useId()}`
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const VIEWPORT_MARGIN_PX = 8
const overlayRef = ref<HTMLElement | null>(null)
const dialogRef = ref<HTMLElement | null>(null)
const cancelButtonRef = ref<HTMLButtonElement | null>(null)
const menuOpen = ref(false)
const pendingSwitch = ref<OrgChipItem | null>(null)
const backgroundInertState = new Map<HTMLElement, boolean>()
let backgroundObserver: MutationObserver | null = null
let isUnmounted = false

const state = computed(() => resolveShellOrgChipState(props.items, props.currentOrgId))
const isVisible = computed(() => {
  if (state.value.kind === 'empty') return false
  return state.value.kind !== 'single-unnamed' || props.isPlatformAdmin
})
const selectedOrgId = computed(() => state.value.currentOrg?.orgId ?? null)
const currentLabel = computed(() => state.value.currentOrg ? orgChipDisplayName(state.value.currentOrg) : '')
const currentTitle = computed(() => state.value.currentOrg ? orgChipFullName(state.value.currentOrg) : '')
const currentLogo = computed(() => displayOrgLogo(state.value.currentOrg?.logo))
const optionLabels = useOrgOptionLabelMap(() => props.items)

function menuItemLabel(item: OrgChipItem): string {
  return optionLabels.value.get(item.orgId) ?? orgChipFullName(item)
}

const pendingSwitchName = computed(() => pendingSwitch.value ? menuItemLabel(pendingSwitch.value) : '')
const canConfirmPending = computed(() => pendingSwitch.value !== null && latestSwitchTarget(pendingSwitch.value) !== null)

function menuItems(): HTMLButtonElement[] {
  return Array.from(menuRef.value?.querySelectorAll<HTMLButtonElement>('button[data-menu-item]') ?? [])
}

function availableMenuItems(): HTMLButtonElement[] {
  return menuItems().filter((button) => button.getAttribute('aria-disabled') !== 'true')
}

function focusMenuItem(index: number): void {
  const buttons = menuItems()
  if (buttons.length === 0) return
  const normalizedIndex = (index + buttons.length) % buttons.length
  buttons[normalizedIndex]?.focus()
}

function fitPanelInViewport(): void {
  const panel = panelRef.value
  const root = rootRef.value
  if (!panel || !root) return
  // Measure the stylesheet position (right-aligned to the trigger). Shift with `left`
  // only when that box would cross the viewport, same as ShellNavMenu. A transform would
  // still widen the page's scroll width on a phone.
  panel.style.left = ''
  panel.style.right = ''
  const rect = panel.getBoundingClientRect()
  if (rect.width === 0) return
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth
  let left = rect.left
  if (left + rect.width > viewportWidth - VIEWPORT_MARGIN_PX) {
    left = viewportWidth - VIEWPORT_MARGIN_PX - rect.width
  }
  if (left < VIEWPORT_MARGIN_PX) left = VIEWPORT_MARGIN_PX
  if (Math.abs(left - rect.left) >= 0.5) {
    panel.style.left = `${Math.round(left - root.getBoundingClientRect().left)}px`
    panel.style.right = 'auto'
  }
}

function openMenu(focusLast = false): void {
  menuOpen.value = true
  void nextTick(() => {
    fitPanelInViewport()
    const available = availableMenuItems()
    const target = focusLast ? available[available.length - 1] : available[0]
    if (target) target.focus()
    else menuRef.value?.focus()
  })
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
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    if (menuOpen.value) closeMenu(true)
    else openMenu()
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    openMenu()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    openMenu(true)
  } else if (event.key === 'Escape' && menuOpen.value) {
    event.preventDefault()
    event.stopPropagation()
    closeMenu(true)
  }
}

function onMenuKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && menuOpen.value) {
    event.preventDefault()
    event.stopPropagation()
    closeMenu(true)
    return
  }
  if (event.key === 'Tab') {
    closeMenu()
    return
  }
  const buttons = menuItems()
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
  } else if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLButtonElement) {
    event.preventDefault()
    event.target.click()
  }
}

function latestSwitchTarget(target: OrgChipItem): OrgChipItem | null {
  if (!isVisible.value || props.switching) return null
  const latestTarget = props.items.find((item) => item.orgId === target.orgId)
  if (!latestTarget || latestTarget.orgId === props.currentOrgId) return null
  return latestTarget
}

function setElementInert(element: HTMLElement): void {
  if (!backgroundInertState.has(element)) {
    backgroundInertState.set(element, element.hasAttribute('inert'))
  }
  element.setAttribute('inert', '')
}

function setBackgroundInert(): void {
  for (const element of Array.from(document.body.children)) {
    if (!(element instanceof HTMLElement) || element === overlayRef.value) continue
    setElementInert(element)
  }
  if (backgroundObserver) return
  backgroundObserver = new MutationObserver((mutations) => {
    if (isUnmounted || !pendingSwitch.value || !overlayRef.value) return
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.addedNodes)) {
        if (node instanceof HTMLElement && node !== overlayRef.value) setElementInert(node)
      }
    }
  })
  backgroundObserver.observe(document.body, { childList: true })
}

function restoreBackgroundInert(): void {
  backgroundObserver?.disconnect()
  backgroundObserver = null
  for (const [element, wasInert] of backgroundInertState) {
    if (!wasInert) element.removeAttribute('inert')
  }
  backgroundInertState.clear()
}

function chooseOrg(item: OrgChipItem): void {
  if (props.switching || item.orgId === selectedOrgId.value) return
  pendingSwitch.value = item
  closeMenu()
  void nextTick(() => {
    if (isUnmounted || !pendingSwitch.value || !overlayRef.value) return
    setBackgroundInert()
    cancelButtonRef.value?.focus()
  })
}

function focusAfterSwitch(): void {
  if (isUnmounted) return
  const target = props.mobileNavFocusTarget?.() ?? triggerRef.value
  target?.focus()
}

function cancelSwitch(): void {
  pendingSwitch.value = null
  restoreBackgroundInert()
  void nextTick(focusAfterSwitch)
}

function confirmSwitch(): void {
  const target = pendingSwitch.value
  if (!target) return
  pendingSwitch.value = null
  restoreBackgroundInert()
  const latestTarget = latestSwitchTarget(target)
  if (latestTarget) emit('request-switch', latestTarget.orgId)
  void nextTick(focusAfterSwitch)
}

function openSettings(): void {
  if (props.switching) return
  closeMenu(true)
  emit('open-settings')
}

function onDialogKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab') return
  const buttons = Array.from(dialogRef.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
  const first = buttons[0]
  const last = buttons[buttons.length - 1]
  if (!first || !last) return
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  } else if (!dialogRef.value?.contains(document.activeElement)) {
    event.preventDefault()
    first.focus()
  }
}

function onDocumentPointerdown(event: PointerEvent): void {
  if (!isVisible.value || !menuOpen.value || !(event.target instanceof Node)) return
  if (!rootRef.value?.contains(event.target)) closeMenu()
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !isVisible.value) return
  if (pendingSwitch.value) {
    event.preventDefault()
    cancelSwitch()
  } else if (menuOpen.value) {
    event.preventDefault()
    closeMenu(true)
  }
}

watch(() => props.mobileMenuRevision, () => {
  if (menuOpen.value) closeMenu()
})

watch([menuOpen, () => props.error, () => props.mobileErrorTarget], () => {
  void nextTick(() => {
    if (isUnmounted) return
    fitPanelInViewport()
  })
})

watch(
  [state, isVisible, () => props.isPlatformAdmin, () => props.switching],
  ([currentState, visible, isPlatformAdmin], [previousState, wasVisible, wasPlatformAdmin]) => {
    const activeElement = document.activeElement
    const hadMenuFocus = menuOpen.value && activeElement instanceof Node && Boolean(menuRef.value?.contains(activeElement))
    const controlsChanged = currentState.kind !== previousState.kind
      || visible !== wasVisible
      || isPlatformAdmin !== wasPlatformAdmin
    if (controlsChanged) {
      menuOpen.value = false
      if (pendingSwitch.value) cancelSwitch()
    }
    void nextTick(() => {
      if (!hadMenuFocus || !menuOpen.value) return
      const activeAfterUpdate = document.activeElement
      if (activeAfterUpdate instanceof HTMLButtonElement
        && menuRef.value?.contains(activeAfterUpdate)
        && activeAfterUpdate.getAttribute('aria-disabled') !== 'true') return
      const firstAvailable = availableMenuItems()[0]
      if (firstAvailable) firstAvailable.focus()
      else closeMenu(true)
    })
  },
)

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerdown)
  document.addEventListener('keydown', onDocumentKeydown)
  window.addEventListener('resize', fitPanelInViewport)
  fitPanelInViewport()
})

onBeforeUnmount(() => {
  isUnmounted = true
  restoreBackgroundInert()
  document.removeEventListener('pointerdown', onDocumentPointerdown)
  document.removeEventListener('keydown', onDocumentKeydown)
  window.removeEventListener('resize', fitPanelInViewport)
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
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: clamp(120px, 18vw, 240px);
  min-width: 0;
}

.shell-org-chip__text bdi {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shell-org-chip__logo {
  flex: 0 0 auto;
  align-self: center;
  width: 16px;
  height: 16px;
  object-fit: contain;
  pointer-events: none;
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
.shell-org-chip__menu:focus-visible,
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

.shell-org-chip__panel {
  position: absolute;
  z-index: 1000;
  top: calc(100% + 4px);
  right: 0;
  min-width: min(220px, calc(100vw - 16px));
  max-width: min(320px, calc(100vw - 16px));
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
  min-width: 0;
  padding: 8px 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #374151;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.shell-org-chip__menu-item bdi {
  min-width: 0;
  overflow-wrap: anywhere;
}

.shell-org-chip__menu-item:hover:not([aria-disabled='true']) {
  background: #f0f0f0;
}

.shell-org-chip__menu-item[aria-disabled='true'] {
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
  overflow-wrap: anywhere;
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
