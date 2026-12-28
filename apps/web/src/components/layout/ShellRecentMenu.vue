<template>
  <template v-if="mobileRoute">
    <section v-if="mobileOpen && groups.length" class="nav-mobile-recent" :aria-label="labels.recent">
      <h2>{{ labels.recent }}</h2>
      <template v-for="group in groups" :key="group.title">
        <h3 v-if="group.title && group.title !== 'latest'" :style="{ visibility: group.items.some(Boolean) ? undefined : 'hidden' }">{{ labels[group.title] }}</h3>
        <div v-for="(item, index) in group.items" :key="index" class="nav-mobile-recent__row">
          <router-link
            v-if="item"
            :to="item.to"
            class="nav-link nav-recent__item"
            :aria-label="group.title ? groupedLabel(item, group.title === 'latest') : undefined"
            :data-recent-kind="item.kind"
            :data-recent-id="item.id"
          >
            <span v-if="group.title === 'latest'">{{ labels.latest }}</span>
            <svg v-if="item.kind === 'base'" class="nav-recent__mark nav-recent__mark--base" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M3 10h18M3 15h18M10 10v10" />
            </svg>
            <svg v-else class="nav-recent__mark nav-recent__mark--app" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z" />
            </svg>
            <span class="nav-recent__name">{{ item.name }}</span>
            <span v-if="!group.title" class="nav-recent__type">{{ kindLabel(item.kind) }}</span>
            <span class="nav-recent__time">{{ relativeTime(item.openedAt) }}</span>
          </router-link>
        </div>
      </template>
    </section>
  </template>
  <ShellNavMenu
    v-else
    ref="menuRef"
    class="nav-recent"
    menu-id="recent"
    align="end"
    :label="labels.recent"
    :close-key="closeKey"
    :items-pending="loading"
  >
    <template #trigger>
      <!-- A clock, then the word. On a narrow bar only the clock shows: the word stays in the
           document, visually hidden, so it is still the trigger's accessible name. -->
      <svg class="nav-recent__icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
        <circle cx="10" cy="10" r="7.25" fill="none" stroke="currentColor" stroke-width="1.5" />
        <path d="M10 6.25V10l2.5 1.75" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span class="nav-recent__label">{{ labels.recent }}</span>
    </template>
    <template v-if="items.length === 0" #header>
      <p class="nav-recent__empty" data-testid="nav-recent-empty">{{ loading ? labels.loading : labels.empty }}</p>
    </template>
    <div v-if="items.length > 0" class="shell-nav-menu__group" role="group" :aria-label="labels.recent">
      <router-link
        v-for="item in items"
        :key="`${item.kind}:${item.id}`"
        :to="item.to"
        class="nav-link nav-recent__item"
        role="menuitem"
        :data-recent-kind="item.kind"
        :data-recent-id="item.id"
      >
        <!-- The mark is decoration: its character is drawn by the stylesheet, so the row's text
             is the name, the type and the time, and nothing else. -->
        <span class="nav-recent__mark" :class="`nav-recent__mark--${item.kind}`" :data-initial="initialOf(item.name)" aria-hidden="true"></span>
        <span class="nav-recent__text">
          <span class="nav-recent__name">{{ item.name }}</span>
          <span class="nav-recent__meta">
            <span class="nav-recent__type">{{ kindLabel(item.kind) }}</span>
            <span class="nav-recent__time">{{ relativeTime(item.openedAt) }}</span>
          </span>
        </span>
      </router-link>
    </div>
    <div class="shell-nav-menu__group nav-recent__footer" role="group">
      <router-link to="/home" class="nav-link nav-recent__all" role="menuitem" data-testid="nav-recent-view-all">{{ labels.viewAll }}</router-link>
    </div>
  </ShellNavMenu>
</template>

<script setup lang="ts">
// The 最近 / Recent menu of the platform top bar: up to eight things the signed-in person opened
// recently (apps, multitable bases, plugin pages of the 更多 menu), each with its type and how long
// ago, and a way to 我的应用 (/home) for everything else.
// On mobile, freeze the rows at open and recheck access in the background.
//
// WHAT IS STORED AND WHAT IS SHOWN are kept apart (utils/shellRecentOpens.ts): the store holds
// ids, per user; this component resolves names and access from live data when the menu opens.
//
// Load the full app catalog when needed and revalidate the base list each time the menu opens.
// Both are list requests, independent of the number of rows.

// Router-agnostic like ShellNavMenu: the shell specs replace `vue-router` with `{ useRoute }`.
// `useAuth` is not imported either: App.vue passes the catalog visibility check in, built from the
// same gates the rest of the bar uses.
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue'
import type { RouteLocationNormalizedLoaded } from 'vue-router'
import { resolveMultitableRouteProps } from '../../router/multitableRoute'
import ShellNavMenu from './ShellNavMenu.vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'
import { multitableClient } from '../../multitable/api/client'
import { automationLastRunRelativeTime } from '../../multitable/utils/meta-automation-labels'
import { apiGet } from '../../utils/api'
import { scheduleIdle } from '../../utils/scheduleIdle'
import {
  type PlatformAppSummary,
  resolvePlatformAppPrimaryAction,
} from '../../composables/usePlatformApps'
import {
  currentShellRecentBaseId,
  isMobileRecentPage,
  readShellRecentOpens,
  readShellRecentUserId,
  resolveShellRecentOpenFromRoute,
  SHELL_RECENT_STORE_LIMIT,
  shellRecentRevision,
  shellRecentStorageKey,
  type ShellRecentKind,
  type ShellRecentOpen,
} from '../../utils/shellRecentOpens'
import {
  filterMobileRecentItems,
  mobileRecentGroups,
  resolveShellRecentItems,
  shouldGroupMobileRecent,
  type ShellRecentBaseSource,
  type ShellRecentItem,
  type ShellRecentPageSource,
} from '../../utils/shellRecentItems'

const props = defineProps<{
  isZh: boolean
  closeKey: string
  mobileRoute?: RouteLocationNormalizedLoaded
  mobileOpen?: boolean
  /** The 更多 menu's pages and mobile entries that can appear here, exactly as the bar gates and labels them. */
  pages: readonly ShellRecentPageSource[]
  /** Whether the catalog would show this app to the person now. */
  isAppVisible: (app: PlatformAppSummary) => boolean
}>()

const menuRef = ref<InstanceType<typeof ShellNavMenu> | null>(null)
const entries = ref<ShellRecentOpen[]>([])
const apps = ref<readonly PlatformAppSummary[] | null>(null)
const bases = ref<readonly ShellRecentBaseSource[] | null>(null)
// Desktop rows are held until the current reads settle, so they do not shift under the pointer.
const loading = ref(false)
const now = ref(new Date())
let sourcesSession: string | null = null
let sourceRequest = 0
const lastRead = { apps: 0, bases: 0 }

const labels = computed(() => (props.isZh
  ? { recent: '最近', empty: '最近打开的会出现在这里', loading: '正在加载…', viewAll: '查看全部', latest: '刚才', bases: '多维表', apps: '应用' }
  : { recent: 'Recent', empty: 'Things you open will appear here', loading: 'Loading…', viewAll: 'View all', latest: 'Just now', bases: 'Multitables', apps: 'Apps' }))

function kindLabel(kind: ShellRecentKind): string {
  if (kind === 'base') return props.isZh ? '多维表' : 'Multitable'
  if (kind === 'app' || props.mobileRoute) return props.isZh ? '应用' : 'App'
  return props.isZh ? '插件页面' : 'Plugin page'
}

function groupedLabel(item: ShellRecentItem, latest: boolean): string {
  return [latest && labels.value.latest, item.name, kindLabel(item.kind), relativeTime(item.openedAt)].filter(Boolean).join(' · ')
}

function relativeTime(openedAt: string): string {
  return automationLastRunRelativeTime(openedAt, now.value, props.isZh)
}

function initialOf(name: string): string {
  const first = Array.from(name.trim())[0]
  return first ? first.toLocaleUpperCase() : '·'
}

const resolvedItems = computed<ShellRecentItem[]>(() => resolveShellRecentItems(entries.value, {
  apps: apps.value,
  bases: bases.value,
  pages: props.pages,
  isAppVisible: props.isAppVisible,
  appRoute: (app) => resolvePlatformAppPrimaryAction(app).route ?? `/apps/${encodeURIComponent(app.id)}`,
}, props.mobileRoute ? Infinity : undefined))
const items = computed<ShellRecentItem[]>(() => (loading.value ? [] : resolvedItems.value))

// Keep each group and row in its original slot, including the single newest row.
const groups = ref<{ title: '' | 'latest' | 'bases' | 'apps'; items: (ShellRecentItem | null)[] }[]>([])
if (props.mobileRoute) watch(resolvedItems, (live) => {
  for (const group of groups.value) {
    group.items.forEach((item, index) => {
      if (!item || live.some(row => row.kind === item.kind && row.id === item.id)) return
      // A page can become a catalog app without losing its own navigation entry.
      if (item.kind === 'page' && props.pages.some(page => page.id === item.id)) return
      group.items[index] = null
    })
  }
})

function currentEntry(route: RouteLocationNormalizedLoaded, stored: ShellRecentOpen[]) {
  if (route.name === 'multitable') {
    const target = resolveMultitableRouteProps(route)
    const active = currentShellRecentBaseId()
    const baseId = stored.find(entry => entry.kind === 'base' && entry.id === active)?.id || target.baseId
      || stored.find(entry => entry.kind === 'base' && entry.sheetId === target.sheetId)?.id
    if (baseId) return { kind: 'base' as const, id: baseId }
  }
  return resolveShellRecentOpenFromRoute(route)
}

function rememberLayout(list: ShellRecentItem[]) {
  const user = readShellRecentUserId()
  if (!user) return false
  try {
    const key = shellRecentStorageKey(user) + ':grouped'
    const next = shouldGroupMobileRecent(list, localStorage.getItem(key) === '1')
    localStorage.setItem(key, next ? '1' : '0')
    return next
  } catch {
    return shouldGroupMobileRecent(list, false)
  }
}

async function loadApps(): Promise<PlatformAppSummary[] | null> {
  // A deep link can populate the shared store with just one app. Read the catalog endpoint
  // directly, without triggering the launcher’s per-app runtime probes.
  const response = await apiGet<{ list?: PlatformAppSummary[] }>('/api/platform/apps', { suppressUnauthorizedRedirect: true })
  return Array.isArray(response?.list) ? response.list : (props.mobileRoute ? null : [])
}

async function loadBases(): Promise<ShellRecentBaseSource[] | null> {
  const data = await multitableClient.listBases({ force: true })
  return Array.isArray(data?.bases) ? data.bases : null
}

const isOpen = computed(() => props.mobileOpen || menuRef.value?.isOpen === true)

async function refresh(preload = false): Promise<void> {
  const session = readAuthSessionSignature()
  const request = ++sourceRequest
  if (sourcesSession !== session) {
    sourcesSession = session
    lastRead.apps = lastRead.bases = request
    apps.value = null
    bases.value = null
    groups.value = []
  }
  if (!isOpen.value && !preload) return

  now.value = new Date()
  const stored = readShellRecentOpens()
  const route = props.mobileRoute
  const current = route ? currentEntry(route, stored) : null
  const list = route
    ? filterMobileRecentItems(stored, now.value.getTime(), current)
    : stored.filter(entry => entry.kind !== 'page' || !isMobileRecentPage(entry.id)).slice(0, SHELL_RECENT_STORE_LIMIT)
  entries.value = list
  const needsApps = route
    ? list.some(entry => entry.kind === 'app') || resolvedItems.value.some(item => item.kind === 'app')
    : apps.value === null && list.some(entry => entry.kind !== 'base')
  const needsBases = list.some(entry => entry.kind === 'base')
  const appRead = needsApps ? loadApps().catch(() => null) : null
  const baseRead = needsBases ? loadBases().catch(() => null) : null
  if (route) {
    if (preload || (needsApps && !apps.value) || (needsBases && !bases.value)) {
      groups.value = []
    } else {
      // The resolver can turn a page into its catalog app.
      const page = current?.kind === 'page' && props.pages.find(page => page.id === current.id)
      const visible = filterMobileRecentItems(resolvedItems.value, now.value.getTime(), current, page ? page.path : route.path)
      groups.value = mobileRecentGroups(visible, rememberLayout(visible))
    }

    // A slow preload can still help, but cannot overwrite a newer successful read.
    function accept(source: 'apps' | 'bases') {
      if (request < lastRead[source] || session !== readAuthSessionSignature()) return false
      lastRead[source] = request
      return true
    }
    void appRead?.then(result => { if (result && accept('apps')) apps.value = result })
    void baseRead?.then(result => { if (result && accept('bases')) bases.value = result })
    return
  }

  bases.value = null
  loading.value = needsApps || needsBases
  if (!loading.value) return
  const [appResult, baseResult] = await Promise.all([appRead, baseRead])
  if (request !== sourceRequest || session !== readAuthSessionSignature()) return
  if (needsApps) apps.value = appResult
  bases.value = baseResult
  loading.value = false
}

onMounted(() => {
  if (props.mobileRoute) scheduleIdle(() => {
    if (!sourceRequest) void refresh(true)
  })
})

watch(isOpen, (open) => {
  if (open) void refresh()
}, { immediate: true })

// Refresh the sources when another item is opened while the desktop menu is visible.
// Mobile takes a fresh snapshot on the next open.
watch(() => shellRecentRevision.value, () => {
  if (!props.mobileRoute && isOpen.value) void refresh()
})

function syncRecentSession(): void {
  if (sourcesSession !== null && sourcesSession !== readAuthSessionSignature()) void refresh()
}

const unsubscribeSession = onAuthSessionSwitch(syncRecentSession)
window.addEventListener('storage', syncRecentSession)
onScopeDispose(() => {
  unsubscribeSession()
  window.removeEventListener('storage', syncRecentSession)
  lastRead.apps = lastRead.bases = ++sourceRequest
})
</script>

<style>
/* Unscoped, like the rest of the shell's styles; every selector starts with this block's name. */

/* The trigger: a clock and the word, as one pill like the account trigger next to it. */
.nav-actions > .nav-recent {
  align-self: stretch;
  align-items: center;
}

.nav-actions > .nav-recent > .shell-nav-menu__trigger {
  gap: 6px;
  min-height: 36px;
  padding: 0 10px;
  border-radius: 18px;
  font-size: 14px;
  font-weight: 500;
  color: var(--ms-text-2);
}

.nav-actions > .nav-recent > .shell-nav-menu__trigger:hover,
.nav-actions > .shell-nav-menu--open.nav-recent > .shell-nav-menu__trigger {
  background-color: var(--el-color-info-light-9);
  color: var(--ms-text-1);
}

.nav-recent__icon {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
}

.nav-actions > .nav-recent > .shell-nav-menu__panel {
  width: 320px;
}

/* NAV_RECENT_ICON_ONLY: below 1600px the trigger is the clock alone, a 36px circle. The word is
   visually hidden, not removed, so it remains the trigger's accessible name; the caret goes. The
   English row of a full administrator does not leave room for the word at 1440px. */
@media (max-width: 1599px) {
  .nav-actions > .nav-recent > .shell-nav-menu__trigger {
    width: 36px;
    padding: 0;
    justify-content: center;
  }

  .nav-recent .nav-recent__label {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .nav-recent > .shell-nav-menu__trigger > .shell-nav-menu__caret {
    display: none;
  }
}

.nav-recent__empty {
  padding: 14px 12px 10px;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.nav-mobile-recent {
  display: flex;
  flex-direction: column;
}

.nav-mobile-recent:not(:has(a)) {
  visibility: hidden;
}

.nav-mobile-recent__row {
  display: flex;
  flex-direction: column;
  height: 44px;
}

.nav-mobile-recent .nav-recent__mark {
  padding: 4px;
}

.nav-mobile-recent .nav-link.nav-recent__item {
  gap: 6px;
  padding: 0 6px;
  font-size: 12px;
}

.nav-mobile-recent__row span {
  white-space: nowrap;
}

.nav-mobile-recent .nav-recent__name {
  flex: 1;
  min-width: 6em;
}

.nav-mobile-recent .nav-recent__time {
  overflow: hidden;
  text-overflow: ellipsis;
}

.shell-nav-menu__panel .nav-link.nav-recent__item {
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 6px 10px;
}

.nav-recent__mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  user-select: none;
}

.nav-recent__mark[data-initial]::before {
  content: attr(data-initial);
}

.nav-recent__mark--app {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.nav-recent__mark--base {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.nav-recent__mark--page {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.nav-recent__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.nav-recent__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ms-text-1);
  font-size: 14px;
}

.nav-recent__meta {
  display: flex;
  gap: 8px;
  color: var(--ms-text-2);
  font-size: 12px;
  white-space: nowrap;
}

.shell-nav-menu__panel .nav-link.nav-recent__all {
  color: var(--el-color-primary-dark-2);
}
</style>
