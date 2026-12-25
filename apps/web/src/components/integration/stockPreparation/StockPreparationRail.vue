<template>
  <nav
    ref="navEl"
    class="sp-rail"
    :aria-label="bi('备料工作台导航', 'Stock preparation navigation')"
    @keydown="handleTablistKeydown"
  >
    <button
      ref="trigger"
      type="button"
      class="sp-rail__trigger"
      data-testid="stock-prep-navigation-toggle"
      aria-controls="stock-prep-navigation"
      :aria-expanded="open"
      :aria-label="bi(`${currentLabel}，备料工作台导航`, `${currentLabel}, stock preparation navigation`)"
      @click="open ? closeNavigation(true) : openNavigation()"
      @keydown.down.prevent="openNavigation"
    >
      {{ currentLabel }}
      <svg class="sp-rail__icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    <div
      v-show="open"
      id="stock-prep-navigation"
      class="sp-rail__popup"
      data-testid="stock-prep-navigation"
    >
      <div
        class="sp-rail__tablist"
        role="tablist"
        :aria-label="bi('备料视图', 'Stock preparation views')"
        aria-orientation="vertical"
        data-testid="stock-prep-tabs"
        :aria-owns="advancedOpen && advancedTabIdRefs ? advancedTabIdRefs : undefined"
      >
        <!-- Group headings label their tabs by reference without adding text nodes to the tablist. -->
        <div
          v-for="group in groups"
          :key="group.group"
          role="presentation"
          class="sp-rail__group"
          :data-testid="`stock-prep-rail-group-${group.group}`"
        >
          <p
            role="presentation"
            aria-hidden="true"
            :id="groupHeadingId(group.group)"
            class="sp-rail__group-title"
            :data-testid="`stock-prep-rail-group-title-${group.group}`"
          >
            {{ bi(group.zh, group.en) }}
          </p>

          <button
            v-for="item in group.items"
            :key="item.key"
            :id="`stock-prep-tab-${item.key}`"
            type="button"
            role="tab"
            class="sp-rail__tab"
            aria-controls="stock-prep-panel"
            :class="{ 'sp-rail__tab--active': item.key === activeKey }"
            :data-testid="`stock-prep-tab-${item.key}`"
            :data-rail-key="item.key"
            :aria-selected="item.key === activeKey ? 'true' : 'false'"
            :aria-labelledby="`${groupHeadingId(group.group)} stock-prep-tab-${item.key}`"
            :tabindex="item.key === rovingKey ? 0 : -1"
            @click="selectTab(item.key)"
          >
            <svg
              v-if="icons[item.key]"
              class="sp-rail__icon"
              role="presentation"
              aria-hidden="true"
              viewBox="0 0 24 24"
            >
              <path role="presentation" :d="icons[item.key]" />
            </svg>
            {{ bi(item.zh, item.en) }}
            <!-- 备料分批拉取第一期 step 4 PR-7 (R-62 ④): an item's count badge — today only 物料变更确认's, the open
                 project's open holds, passed ONLY for a PULL-tier viewer. aria-hidden keeps the tab's accessible
                 name its label alone (the P1-08 lane reads it). -->
            <span
              v-if="(counts?.[item.key] ?? 0) > 0"
              class="sp-rail__count"
              role="presentation"
              aria-hidden="true"
              :data-testid="`stock-prep-rail-count-${item.key}`"
            >{{ counts?.[item.key] }}</span>
          </button>
        </div>
      </div>

      <!-- Keep the disclosure button outside the tablist. aria-owns links its tabs while expanded. -->
      <div v-if="advancedGroup" role="presentation" class="sp-rail__advanced">
        <button
          type="button"
          class="sp-rail__disclosure"
          data-testid="stock-prep-rail-advanced-toggle"
          aria-controls="stock-prep-rail-advanced-panel"
          :aria-expanded="advancedOpen ? 'true' : 'false'"
          @click="advancedOpen = !advancedOpen"
        >
          {{ bi('深度工具', 'Advanced tools') }}
          <svg class="sp-rail__icon" aria-hidden="true" viewBox="0 0 24 24">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <div
          id="stock-prep-rail-advanced-panel"
          role="presentation"
          class="sp-rail__advanced-panel"
          data-testid="stock-prep-rail-advanced-panel"
          :hidden="!advancedOpen"
        >
          <button
            v-for="item in advancedGroup.advanced"
            :key="item.key"
            :id="`stock-prep-tab-${item.key}`"
            type="button"
            role="tab"
            class="sp-rail__tab sp-rail__tab--advanced"
            aria-controls="stock-prep-panel"
            :class="{ 'sp-rail__tab--active': item.key === activeKey }"
            :data-testid="`stock-prep-tab-${item.key}`"
            :data-rail-key="item.key"
            :aria-selected="item.key === activeKey ? 'true' : 'false'"
            :aria-labelledby="`${groupHeadingId(advancedGroup.group)} stock-prep-tab-${item.key}`"
            :tabindex="item.key === rovingKey ? 0 : -1"
            @click="selectTab(item.key)"
          >
            {{ bi(item.zh, item.en) }}
          </button>
        </div>
      </div>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'

// The shell supplies permission-filtered groups. Arrow keys only move focus. Opening the
// menu or moving past a tab must never activate that panel or cause its data to load.
interface StockPreparationRailItem {
  key: string
  zh: string
  en: string
}

interface StockPreparationRailGroupView {
  /** Group id — `work` / `deploy` / `help`, mirrored from `STOCK_PREP_RAIL_GROUPS`. */
  group: string
  zh: string
  en: string
  items: StockPreparationRailItem[]
  /** 深度工具 members. Empty for every group that has none, so the template needs no optional chain. */
  advanced: StockPreparationRailItem[]
}

const props = defineProps<{
  groups: StockPreparationRailGroupView[]
  /** The key currently rendered by the panel — never the raw click state. */
  activeKey: string | null
  /** PR-7: per-item count badges (positive integers only render). Optional — every existing mount passes none. */
  counts?: Record<string, number | null | undefined>
}>()

const emit = defineEmits<{ (e: 'select', key: string): void }>()

const { locale } = useLocale()

// Icons are decorative. Only the shell's filtered groups add or remove tabs.
const icons: Record<string, string> = {
  home: 'M4 5h16v14H4z M4 10h16 M10 10v9',
  'project-board': 'M3 6h7l2 2h9v12H3z M7 12h10 M7 16h7',
  'project-query': 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
  'confirmation-queue': 'M4 4h16v16H4z M8 12l3 3 6-7',
  'refresh-queue': 'M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4',
  'getting-started': 'M4 6h16v13H4z M9 6V3h6v3 M8 11h8 M8 15h5',
  install: 'M3 12h5l3-8 4 16 2-8h4',
  ops: 'M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5 M12 7v5l3 2',
  'material-rules': 'M3 6h4m4 0h10 M3 12h10m4 0h4 M3 18h4m4 0h10 M7 4h4v4H7z M13 10h4v4h-4z M7 16h4v4H7z',
  members: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 20v-1a7 5 0 0 1 14 0v1 M17 5a4 4 0 0 1 0 7 M19 15q3 1 3 5',
  help: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
}

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

function groupHeadingId(group: string): string {
  return `stock-prep-rail-group-title-${group}`
}

/** The open page's own name. While no page is decided yet, the workbench's name. */
const currentLabel = computed<string>(() => {
  const item = props.groups.flatMap((group) => [...group.items, ...group.advanced])
    .find((entry) => entry.key === props.activeKey)
  return item ? bi(item.zh, item.en) : bi('备料工作台', 'Stock preparation')
})

/** 默认收起 (设计稿 §2.2). Per-mount state: a fold is a view preference, not shared shell state. */
const advancedOpen = ref(false)

/** The one group (今天为止只有 `deploy`) whose manifest entry carries a non-empty `advanced` list. */
const advancedGroup = computed<StockPreparationRailGroupView | null>(() => (
  props.groups.find((group) => group.advanced.length > 0) ?? null
))

const advancedTabIdRefs = computed<string>(() => (
  advancedGroup.value ? advancedGroup.value.advanced.map((item) => `stock-prep-tab-${item.key}`).join(' ') : ''
))

// Match keyboard traversal to the order of the currently visible tabs.
const visibleTabKeys = computed<string[]>(() => {
  const flat: string[] = []
  for (const group of props.groups) {
    for (const item of group.items) flat.push(item.key)
  }
  if (advancedGroup.value && advancedOpen.value) {
    for (const item of advancedGroup.value.advanced) flat.push(item.key)
  }
  return flat
})

const focusedKey = ref<string | null>(null)

// A closed disclosure can hide the focused or active tab. Always leave one reachable stop.
const rovingKey = computed<string | null>(() => {
  const flat = visibleTabKeys.value
  if (flat.length === 0) return null
  if (focusedKey.value !== null && flat.includes(focusedKey.value)) return focusedKey.value
  if (props.activeKey !== null && flat.includes(props.activeKey)) return props.activeKey
  return flat[0]
})

/** A tab was ACTIVATED — by a pointer click, or by Enter/Space on the focused tab, which a native
 *  `<button>` turns into the very same click with no listener of ours involved. */
function selectTab(key: string): void {
  focusedKey.value = key
  if (open.value) closeNavigation(true)
  emit('select', key)
}

const navEl = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const open = ref(false)

async function openNavigation(): Promise<void> {
  if (advancedGroup.value?.advanced.some(item => item.key === props.activeKey)) advancedOpen.value = true
  focusedKey.value = null
  open.value = true
  await nextTick()
  if (open.value) focusableTabs().find(tab => tab.tabIndex === 0)?.focus()
}

function closeNavigation(restoreFocus: boolean): void {
  open.value = false
  if (restoreFocus) trigger.value?.focus({ preventScroll: true })
}

watch(open, (shown, _, onCleanup) => {
  if (!shown) return
  function dismissOutside(event: Event) {
    if (event.target instanceof Node && !navEl.value?.contains(event.target)) closeNavigation(false)
  }
  document.addEventListener('pointerdown', dismissOutside, true)
  document.addEventListener('focusin', dismissOutside, true)
  onCleanup(() => {
    document.removeEventListener('pointerdown', dismissOutside, true)
    document.removeEventListener('focusin', dismissOutside, true)
  })
})

/** Every `role="tab"` currently reachable — i.e. NOT inside a `[hidden]` ancestor. A folded-and-closed
 *  深度工具 tab lives behind exactly one `[hidden]` (the panel), so `closest` is enough; nothing in this
 *  rail nests `[hidden]` two deep. */
function focusableTabs(): HTMLButtonElement[] {
  if (!navEl.value) return []
  return Array.from(navEl.value.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .filter((tab) => !tab.closest('[hidden]'))
}

const ROVING_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

// Both sets of tabs bubble here. Disclosure buttons keep their native keyboard handling.
function handleTablistKeydown(event: KeyboardEvent): void {
  if (open.value && event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeNavigation(true)
    return
  }
  const source = event.target instanceof Element ? event.target : null
  if (!source || !source.closest('button[role="tab"]')) return
  if (!ROVING_KEYS.has(event.key)) return
  const tabs = focusableTabs()
  if (tabs.length === 0) return
  const currentIndex = tabs.findIndex((tab) => tab === document.activeElement)
  let nextIndex: number
  if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = tabs.length - 1
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
    nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % tabs.length
  } else {
    // ArrowUp / ArrowLeft
    nextIndex = currentIndex < 0 ? tabs.length - 1 : (currentIndex - 1 + tabs.length) % tabs.length
  }
  // A key this handler claims must not also scroll the page (Up/Down/Home/End all do, natively).
  event.preventDefault()
  const target = tabs[nextIndex]
  // MANUAL ACTIVATION (F-ACT): move the focus and the roving stop, select NOTHING. `data-rail-key`
  // carries the business key rather than the handler re-deriving it from `data-testid` — a test id is
  // a test id, and having production keyboard behaviour silently depend on its spelling is how a
  // rename becomes a dead key that only the keyboard path notices.
  const key = target.getAttribute('data-rail-key')
  if (key) focusedKey.value = key
  target.focus()
}

</script>

<style scoped>
.sp-rail {
  position: relative;
  flex-shrink: 0;
  color: var(--ms-text-2);
  font-size: 14px;
  line-height: 1.45;
}

.sp-rail__trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 36px;
  padding: 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.sp-rail__trigger .sp-rail__icon { width: 14px; height: 14px; }
.sp-rail__trigger[aria-expanded='true'] .sp-rail__icon { transform: rotate(180deg); }

.sp-rail__popup {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  left: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  width: min(260px, calc(100vw - 28px));
  max-height: min(72vh, 640px);
  max-height: min(72dvh, 640px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px;
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: 10px;
  box-shadow: 0 8px 32px rgb(14 39 78 / 14%);
}

.sp-rail__tablist {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sp-rail__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sp-rail__group-title {
  margin: 0 0 4px;
  padding: 0 10px;
  font-size: 12px;
  font-weight: var(--ms-font-weight-title);
  letter-spacing: 0.04em;
}

.sp-rail__tab,
.sp-rail__disclosure {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 38px;
  box-sizing: border-box;
  border: 0;
  border-radius: var(--ms-radius-md);
  background: transparent;
  padding: 8px 10px;
  color: var(--ms-text-2);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.sp-rail__icon {
  flex: none;
  width: 17px;
  height: 17px;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
  fill: none;
}

/* PR-7: the 物料变更确认 count badge. */
.sp-rail__count {
  display: inline-block;
  min-width: 18px;
  margin-left: auto;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--ms-bg-card);
  color: var(--sp-accent);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

.sp-rail button:hover,
.sp-rail__trigger[aria-expanded='true'] {
  color: var(--sp-accent);
  background: var(--sp-selected);
}

.sp-rail button:focus-visible {
  outline: 2px solid var(--sp-accent);
  outline-offset: -2px;
}

.sp-rail .sp-rail__tab--active {
  color: var(--sp-accent);
  background: var(--sp-selected);
  box-shadow: inset 3px 0 var(--sp-accent);
  font-weight: var(--ms-font-weight-title);
}

.sp-rail__advanced {
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-top: 1px solid var(--ms-border-light);
  padding-top: 8px;
}

.sp-rail__disclosure {
  justify-content: space-between;
  font-size: 13px;
}

.sp-rail__disclosure[aria-expanded='true'] .sp-rail__icon {
  transform: rotate(180deg);
}

.sp-rail__advanced-panel {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: var(--ms-space-2);
}

/* 默认收起, FOR REAL. The rule above is author-origin and scoped, so it outranks the UA stylesheet's
   `[hidden] { display: none }` on both origin and specificity — without this line the `hidden`
   attribute on the panel is inert and the seven folded tabs stay painted, focusable and announced.
   Written as an explicit `[hidden]` branch of the SAME class rather than as a forced override, so
   the layout declaration and its off state live one line apart and cannot drift. */
.sp-rail__advanced-panel[hidden] {
  display: none;
}

.sp-rail__tab--advanced {
  font-size: 13px;
}

@media (max-width: 640px) {
  .sp-rail { position: static; }
  .sp-rail__popup { left: 14px; top: calc(100% - 4px); }
  .sp-rail__trigger { padding-inline: 0; }
}
</style>
