<template>
  <nav ref="nav" class="member-nav" aria-label="成员详情分区">
    <button
      v-for="(label, index) in labels"
      :key="label"
      type="button"
      :aria-current="current === index ? 'location' : undefined"
      @click="jump(index)"
    >{{ label }}</button>
  </nav>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

const labels = ['基础资料', '角色权限', '成员准入', '插件使用', '管理范围']
const nav = ref<HTMLElement>()
const current = ref(0)
let panel: HTMLElement | null = null
let headings: HTMLElement[] = []

function updateCurrent() {
  if (!nav.value || !panel) return
  // The last section can be too short to reach the sticky header.
  const { scrollTop, scrollHeight, clientHeight } = panel
  if (scrollHeight > clientHeight && scrollTop > 0 && scrollHeight - scrollTop - clientHeight <= 1) {
    current.value = headings.length - 1
    return
  }
  const edge = nav.value.getBoundingClientRect().bottom + 24
  current.value = headings.reduce((last, heading, index) =>
    heading.getBoundingClientRect().top <= edge ? index : last, 0)
}

function jump(index: number) {
  const heading = headings[index]
  if (!panel || !nav.value || !heading) return
  panel.scrollTop += heading.getBoundingClientRect().top - nav.value.getBoundingClientRect().bottom - 18
  heading.focus({ preventScroll: true })
  current.value = index
}

onMounted(() => {
  panel = nav.value?.closest('.user-admin__panel--detail') ?? null
  if (!panel) return
  headings = Array.from(panel.querySelectorAll<HTMLElement>('[data-member-section]'))
  panel.scrollTop = 0
  headings[0]?.focus({ preventScroll: true })
  panel.addEventListener('scroll', updateCurrent, { passive: true })
})

onBeforeUnmount(() => panel?.removeEventListener('scroll', updateCurrent))
</script>

<style scoped>
.member-nav {
  display: flex;
  justify-content: space-between;
  gap: 4px;
}
.member-nav button {
  background: none;
  border-radius: 6px 6px 0 0;
  color: #52637a;
  border: 0;
  border-bottom: 3px solid transparent;
  padding: 10px clamp(4px, 1.2vw, 12px);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.member-nav button:hover,
.member-nav button[aria-current] { color: #1d4ed8; }
.member-nav button[aria-current] { background: #edf4ff; border-color: currentColor; font-weight: 600; }
.member-nav button:focus-visible { outline: 2px solid #2563eb; outline-offset: -2px; }
@media (max-width: 420px) {
  .member-nav button { padding-inline: 0; font-size: clamp(12px, 3.6vw, 14px); }
}
</style>
