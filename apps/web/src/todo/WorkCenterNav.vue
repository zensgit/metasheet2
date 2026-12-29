<template>
  <div class="work-center-nav" :class="{ 'work-center-nav--active': active }">
    <Teleport v-if="mobileTarget" :to="mobileTarget">
      <router-link class="nav-link nav-mobile-todo" data-testid="nav-mobile-todo" to="/todo">
        {{ label('待办', 'To-dos') }}
        <span v-if="showMobileTotal" class="work-center-nav__badge" role="img" :aria-label="totalAria">{{ totalText }}</span>
        <span v-if="showPartial" class="work-center-nav__mark" role="img" :title="partialText" :aria-label="partialText">!</span>
      </router-link>
    </Teleport>
    <template v-if="!tile">
    <router-link class="nav-link work-center-nav__title" data-testid="nav-work-center" to="/todo">
      {{ label('工作中心', 'Work Center') }}
    </router-link>
    <span
      v-if="showTotal"
      class="work-center-nav__badge"
      role="img"
      data-testid="nav-work-center-count"
      :aria-label="totalAria"
    >{{ totalText }}</span>
    <span v-if="showPartial" class="work-center-nav__mark" role="img" :title="partialText" :aria-label="partialText">!</span>
    </template>
    <ShellNavMenu
      ref="menu"
      menu-id="work-center"
      :tile="tile"
      :label="menuLabel"
      :active="active"
      :close-key="fullPath"
    >
      <template #trigger>
        <template v-if="tile">
          <Briefcase aria-hidden="true" />
          {{ label('工作中心', 'Work Center') }}
          <span v-if="showMobileTotal" class="work-center-nav__badge" data-testid="nav-work-center-count" role="img" :aria-label="totalAria">{{ totalText }}</span>
          <span v-if="showPartial" class="work-center-nav__mark" role="img" :title="partialText" :aria-label="partialText">!</span>
        </template>
        <span v-else class="sr-only">{{ menuLabel }}</span>
      </template>
      <template v-if="showPartial" #header>
        <p class="work-center-nav__note" data-testid="nav-work-center-partial" role="status">{{ partialText }}</p>
      </template>
      <router-link role="menuitem" class="nav-link" data-testid="nav-todo-center" to="/todo" v-bind="mobileCurrent?.('/todo')">
        <span>
          {{ label('我的待办', 'My to-dos') }}
          <small v-if="approvals && !publicRoute && handler">
            {{ label(`含办理 ${handler}`, handler === 1 ? 'Includes 1 process step' : `Includes ${handler} process steps`) }}
          </small>
        </span>
        <span v-if="tile ? showMobileTotal : showTotal" class="work-center-nav__count">{{ totalText }}</span>
      </router-link>
      <router-link v-if="approvals" role="menuitem" class="nav-link" data-testid="nav-approvals" to="/approvals" v-bind="mobileCurrent?.('/approvals')">
        <span>{{ label('审批中心', 'Approvals') }}</span>
        <span v-if="countVisible(approval)" class="work-center-nav__count">{{ approval }}</span>
      </router-link>
      <router-link v-if="tasks" role="menuitem" class="nav-link" data-testid="nav-tasks" to="/tasks" v-bind="mobileCurrent?.('/tasks', '/task-lists')">
        <span>{{ taskLabel }}</span>
        <span v-if="countVisible(task)" class="work-center-nav__count">{{ task }}</span>
      </router-link>
      <template v-if="tasks && !publicRoute" #footer>
        <div v-show="showReminder" class="work-center-nav__footer" data-testid="nav-work-center-reminder">
          <span v-if="reminderUnavailable" class="work-center-nav__reminder-status" data-testid="nav-work-center-reminder-unavailable">{{ label('提醒暂不可用', 'Reminder unavailable') }}</span>
          <router-link v-else-if="reminder" class="work-center-nav__reminder" :class="{ 'work-center-nav__reminder--tile': tile }" data-testid="nav-work-center-reminder-link" :to="reminderHref">{{ reminder }}</router-link>
          <ShellChromeBoundary>
            <!-- It reads the numbers, so it stays mounted. A count of an unknown range means nothing here. -->
            <TasksTodoBadge v-show="!reminderUnavailable" ref="badge" :label="reminder || taskLabel" :show-reminder="open" />
          </ShellChromeBoundary>
        </div>
      </template>
    </ShellNavMenu>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Briefcase } from '@element-plus/icons-vue'
import ShellNavMenu, { type MobileNavTile } from '../components/layout/ShellNavMenu.vue'
import ShellChromeBoundary from '../components/ShellChromeBoundary.vue'
import TasksTodoBadge from '../tasks/TasksTodoBadge.vue'
import type { TaskBadgeScope } from '../tasks/tasksApi'
import { useWorkCounts } from './useWorkCounts'

const props = defineProps<{
  isZh: boolean
  approvals: boolean
  tasks: boolean
  active: boolean
  fullPath: string
  publicRoute: boolean
  tile?: MobileNavTile
  mobileTarget?: HTMLElement | null
  mobileCurrent?: (...paths: string[]) => { 'aria-current'?: 'page' }
}>()

const menu = ref<{ isOpen: boolean } | null>(null)

const open = computed(() => menu.value?.isOpen ?? false)
const { total, approval, task, handler, partial } = useWorkCounts(props, open)
const badge = ref<{ reminderScope: TaskBadgeScope | 'unavailable' | null; state: string; count: number | null } | null>(null)
const reminderUnavailable = computed(() => open.value && badge.value?.reminderScope === 'unavailable')
const reminder = computed(() => {
  if (!open.value || reminderUnavailable.value) return null
  if (badge.value?.reminderScope === 'overdue') return label('仅逾期', 'Overdue only')
  if (badge.value?.reminderScope === 'overdue_or_today') return label('逾期与今天到期', 'Overdue or due today')
  return null
})
// A phone hides a known zero. A failed read stays visible; a read still in flight does not flash one.
const showReminder = computed(() => reminderUnavailable.value
  || (!!reminder.value && !(props.tile && badge.value?.state === 'ready' && badge.value.count === 0)))

const reminderHref = computed(() => badge.value?.reminderScope === 'overdue' ? '/todo?due=overdue' : '/todo?due=due_now')

function label(zh: string, en: string) {
  if (props.isZh) return zh
  return en
}

function countVisible(value: number | null) {
  return !props.publicRoute && value !== null && !(props.tile && value === 0)
}

const menuLabel = computed(() => label('工作中心菜单', 'Work Center menu'))
const taskLabel = computed(() => label('任务中心', 'Tasks'))
const partialText = computed(() => label('部分待办暂不可用', 'Some to-dos are unavailable'))
const showPartial = computed(() => !props.publicRoute && partial.value)
const showTotal = computed(() => !props.publicRoute && !partial.value && total.value !== null)
const showMobileTotal = computed(() => showTotal.value && total.value !== 0)

const totalText = computed(() => {
  const value = total.value
  if (value === null) return ''
  if (value > 99) return '99+'
  return String(value)
})

const totalAria = computed(() => {
  const value = total.value
  if (value === null) return undefined
  return label(`${value} 条待办`, `${value} to-dos`)
})
</script>

<style scoped>
.work-center-nav--active .work-center-nav__title {
  color: var(--ms-primary, #2563eb);
}

.work-center-nav :deep(.shell-nav-menu__trigger) {
  padding-inline: 6px;
}

.work-center-nav__badge,
.work-center-nav__count,
.work-center-nav__mark {
  display: inline-grid;
  flex: none;
  place-items: center;
  min-width: 1.125rem;
  height: 1.125rem;
  padding-inline: 0.3rem;
  border-radius: 999px;
  font-size: 0.6875rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.work-center-nav__badge {
  background: var(--ms-color-danger, #d14343);
  color: #fff;
}

.work-center-nav__mark {
  color: inherit;
  text-decoration: underline dotted;
  text-underline-offset: 0.15em;
}

.work-center-nav__count {
  background: color-mix(in srgb, currentColor 12%, transparent);
}

.work-center-nav :deep(.shell-nav-menu__panel) {
  width: max-content;
  min-width: 12.5rem;
  max-width: min(16rem, calc(100vw - 1.5rem));
}

.nav-mobile-todo {
  justify-content: center;
  gap: 4px;
  min-width: 44px;
  min-height: 44px;
  padding-inline: 6px;
}

.work-center-nav :deep(.shell-nav-menu__trigger) > :is(.work-center-nav__badge, .work-center-nav__mark) {
  position: absolute;
  top: 0;
  right: 0;
  padding-inline: 2px;
  font-size: 12px;
}

.work-center-nav :deep(.shell-nav-menu__items) {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.nav-link[role="menuitem"] {
  justify-content: space-between;
  width: 100%;
  box-sizing: border-box;
}

.work-center-nav__footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.work-center-nav__reminder {
  color: var(--ms-primary, #2563eb);
}

.work-center-nav__reminder--tile {
  display: flex;
  flex: 1;
  align-items: center;
  min-height: 44px;
}

.work-center-nav__reminder-status {
  min-width: 0;
  overflow-wrap: anywhere;
}

.work-center-nav__note,
.work-center-nav__footer {
  margin: 0;
  padding: 0.375rem 0.625rem;
  font-size: 0.75rem;
  line-height: 1.35;
  white-space: normal;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
