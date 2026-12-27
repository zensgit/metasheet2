<template>
  <div class="work-center-nav" :class="{ 'work-center-nav--active': active }">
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
    <ShellNavMenu
      ref="menu"
      menu-id="work-center"
      :label="menuLabel"
      :active="active"
      :close-key="fullPath"
    >
      <template #trigger>
        <span class="sr-only">{{ menuLabel }}</span>
      </template>
      <template v-if="showPartial" #header>
        <p class="work-center-nav__note" data-testid="nav-work-center-partial" role="status">{{ partialText }}</p>
      </template>
      <router-link role="menuitem" class="nav-link" data-testid="nav-todo-center" to="/todo">
        <span>
          {{ label('我的待办', 'My to-dos') }}
          <small v-if="approvals && !publicRoute && handler">
            {{ label(`含办理 ${handler}`, handler === 1 ? 'Includes 1 process step' : `Includes ${handler} process steps`) }}
          </small>
        </span>
        <span v-if="showTotal" class="work-center-nav__count">{{ totalText }}</span>
      </router-link>
      <router-link v-if="approvals" role="menuitem" class="nav-link" data-testid="nav-approvals" to="/approvals">
        <span>{{ label('审批中心', 'Approvals') }}</span>
        <span v-if="countVisible(approval)" class="work-center-nav__count">{{ approval }}</span>
      </router-link>
      <router-link v-if="tasks" role="menuitem" class="nav-link" data-testid="nav-tasks" to="/tasks">
        <span>{{ taskLabel }}</span>
        <span v-if="countVisible(task)" class="work-center-nav__count">{{ task }}</span>
      </router-link>
      <template v-if="tasks && !publicRoute" #footer>
        <div v-show="!!reminder" class="work-center-nav__footer" data-testid="nav-work-center-reminder">
          <router-link v-if="reminder" class="work-center-nav__reminder" data-testid="nav-work-center-reminder-link" :to="reminderHref">{{ reminder }}</router-link>
          <ShellChromeBoundary>
            <TasksTodoBadge ref="badge" :label="reminder || taskLabel" :show-reminder="open" />
          </ShellChromeBoundary>
        </div>
      </template>
    </ShellNavMenu>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import ShellNavMenu from '../components/layout/ShellNavMenu.vue'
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
}>()

const menu = ref<{ isOpen: boolean } | null>(null)

const open = computed(() => menu.value?.isOpen ?? false)
const { total, approval, task, handler, partial } = useWorkCounts(props, open)
const badge = ref<{ reminderScope: TaskBadgeScope | null } | null>(null)
const reminder = computed(() => {
  if (!open.value) return null
  if (badge.value?.reminderScope === 'overdue') return label('仅逾期', 'Overdue only')
  if (badge.value?.reminderScope === 'overdue_or_today') return label('逾期与今天到期', 'Overdue or due today')
  return null
})

const reminderHref = computed(() => badge.value?.reminderScope === 'overdue' ? '/todo?due=overdue' : '/todo?due=due_now')

function label(zh: string, en: string) {
  if (props.isZh) return zh
  return en
}

function countVisible(value: number | null) {
  return !props.publicRoute && value !== null
}

const menuLabel = computed(() => label('工作中心菜单', 'Work Center menu'))
const taskLabel = computed(() => label('任务中心', 'Tasks'))
const partialText = computed(() => label('部分待办暂不可用', 'Some to-dos are unavailable'))
const showPartial = computed(() => !props.publicRoute && partial.value)
const showTotal = computed(() => !props.publicRoute && !partial.value && total.value !== null)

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

.work-center-nav :deep(.shell-nav-menu__items) {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.work-center-nav .nav-link[role="menuitem"] {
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
