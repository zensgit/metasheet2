<template>
  <button class="trigger" type="button" aria-haspopup="dialog" :aria-label="label" :title="label" @click="openDialog">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <rect x="5" y="2.5" width="15.5" height="19" rx="2" />
      <path d="M3 7h4m-4 5h4m-4 5h4" />
      <circle cx="13" cy="9" r="2.2" />
      <path d="M9.4 16.5a3.6 3.6 0 0 1 7.2 0" />
    </svg>
  </button>
  <Teleport to="body">
    <dialog ref="dialog" aria-labelledby="directory-dialog-title" @keydown.esc.capture.prevent="!isInputMethodKey($event) && dialog?.close()" @close="onDialogClose">
      <header>
        <h2 id="directory-dialog-title">{{ isZh ? '内部通讯录' : 'Employee directory' }}</h2>
        <button type="button" @click="dialog?.close()">{{ isZh ? '关闭' : 'Close' }}</button>
      </header>
      <div v-if="opened" class="results">
        <EmployeeDirectoryView quick-search />
      </div>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { isInputMethodKey } from '../../tasks/focusTrap'
import EmployeeDirectoryView from '../../views/EmployeeDirectoryView.vue'

const props = defineProps<{
  isZh: boolean
  mobileNavFocusTarget?: () => HTMLButtonElement | null
}>()
const label = computed(() => props.isZh ? '通讯录' : 'Directory')
const dialog = ref<HTMLDialogElement | null>(null)
const opened = ref(false)

async function onDialogClose() {
  // Native close events may arrive after the dialog has reopened or unmounted.
  const el = dialog.value
  if (!opened.value || !el?.isConnected || el.open) return
  opened.value = false
  // The search field can retain focus until the results are removed.
  await nextTick()
  if (opened.value || !el.isConnected || el.open) return
  const active = document.activeElement
  if (active === document.body || el.contains(active)) props.mobileNavFocusTarget?.()?.focus()
}

async function openDialog(event: Event) {
  const invoker = event.currentTarget
  opened.value = true
  await nextTick()
  // WebKit leaves a pointer- or touch-clicked button unfocused, so focus the invoker immediately before showModal.
  if (invoker instanceof HTMLElement && invoker.isConnected) invoker.focus()
  dialog.value?.showModal()
}
</script>

<style scoped>
.trigger, header button { font: inherit; color: inherit; cursor: pointer; background: transparent; border: 0; border-radius: 6px; padding: 8px; }
.trigger { display: inline-grid; place-items: center; min-width: 40px; min-height: 40px; }
.trigger:hover, header button:hover { background: rgb(128 128 128 / 14%); }
dialog { box-sizing: border-box; width: 100%; max-width: min(48rem, calc(100% - 24px)); max-height: 80dvh; margin: auto; padding: 12px clamp(12px, 4vw, 20px) 16px; border: 1px solid #bdc9d6; border-radius: 12px; color: #223047; }
dialog[open] { display: flex; flex-direction: column; overflow: hidden; }
dialog::backdrop { background: rgb(20 33 51 / 38%); }
header { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid #d9e1eb; }
header button { flex: none; min-width: 44px; min-height: 44px; color: #2455a4; }
h2 { min-width: 0; margin: 0; font-size: 1.125rem; line-height: 1.25; overflow-wrap: anywhere; }
.results { min-height: 0; overflow: auto; overscroll-behavior: contain; margin: 8px -4px -4px; padding: 4px; scroll-padding-block: 4px; }
</style>
