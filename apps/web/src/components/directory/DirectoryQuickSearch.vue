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
    <dialog ref="dialog" aria-labelledby="directory-dialog-title" @keydown.esc.capture.prevent="dialog?.close()" @close="opened = false">
      <header>
        <h2 id="directory-dialog-title">{{ isZh ? '内部通讯录' : 'Employee directory' }}</h2>
        <button type="button" @click="dialog?.close()">{{ isZh ? '关闭' : 'Close' }}</button>
      </header>
      <EmployeeDirectoryView v-if="opened" quick-search />
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import EmployeeDirectoryView from '../../views/EmployeeDirectoryView.vue'

const props = defineProps<{ isZh: boolean }>()
const label = computed(() => props.isZh ? '通讯录' : 'Directory')
const dialog = ref<HTMLDialogElement | null>(null)
const opened = ref(false)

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
dialog { box-sizing: border-box; width: min(48rem, calc(100% - 2rem)); max-height: 80dvh; margin: auto; padding: 20px; border: 1px solid #bdc9d6; border-radius: 12px; color: #223047; }
dialog::backdrop { background: rgb(20 33 51 / 38%); }
header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
h2 { margin: 0; font-size: 1.25rem; }
</style>
