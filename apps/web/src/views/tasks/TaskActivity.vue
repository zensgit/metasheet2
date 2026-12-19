<template>
  <section class="task-activity" data-testid="tasks-detail-activity-section">
    <h3 class="task-activity__heading">
      <button
        type="button"
        data-testid="tasks-detail-activity-toggle"
        aria-controls="tasks-detail-activity-panel"
        :aria-expanded="expanded ? 'true' : 'false'"
        @click="toggle"
      >{{ expanded ? t.hide : t.show }}</button>
    </h3>
    <div
      v-if="expanded"
      id="tasks-detail-activity-panel"
      class="task-activity__panel"
      data-testid="tasks-detail-activity-panel"
      :aria-busy="status === 'loading' || loadingMore"
    >
      <p v-if="status === 'loading'" data-testid="tasks-detail-activity-loading" role="status">{{ t.loading }}</p>
      <p v-else-if="status === 'denied'" data-testid="tasks-detail-activity-denied" role="status">{{ t.denied }}</p>
      <template v-else-if="status === 'error'">
        <p class="task-activity__error" data-testid="tasks-detail-activity-error" role="alert">{{ t.loadFailed }}</p>
        <button type="button" data-testid="tasks-detail-activity-retry" @click="loadFirstPage">{{ t.retry }}</button>
      </template>
      <template v-else-if="status === 'ready'">
        <p v-if="items.length === 0" data-testid="tasks-detail-activity-empty" role="status">{{ t.empty }}</p>
        <ol v-else class="task-activity__list" data-testid="tasks-detail-activity-list">
          <li
            v-for="(event, index) in items"
            :key="`${event.occurredAt}:${event.eventType}:${index}`"
            class="task-activity__event"
            data-testid="tasks-detail-activity-event"
          >
            <span data-testid="tasks-detail-activity-event-actor">{{ event.actorName || t.unknownActor }}</span>
            <span data-testid="tasks-detail-activity-event-type">{{ t.events[event.eventType] }}</span>
            <time data-testid="tasks-detail-activity-event-time" :datetime="event.occurredAt">
              {{ formatViewerInstant(event.occurredAt, undefined, viewerLocale) }}
            </time>
          </li>
        </ol>
        <p v-if="moreFailed" class="task-activity__error" data-testid="tasks-detail-activity-more-error" role="alert">
          {{ t.moreFailed }}
        </p>
        <button
          v-if="nextCursor !== null"
          type="button"
          data-testid="tasks-detail-activity-more"
          :disabled="loadingMore"
          @click="loadNextPage"
        >{{ loadingMore ? t.loadingMore : t.loadMore }}</button>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { formatViewerInstant } from '../../tasks/tasksDateDisplay'
import { readDispatchIdentity } from '../../tasks/recordTaskDispatchIdentity'
import { listTaskActivity, type TaskActivityEvent, type TaskActivityEventType } from '../../tasks/taskActivityApi'

const props = defineProps<{ taskId: string }>()

const ZH = {
  show: '查看任务动态',
  hide: '收起任务动态',
  loading: '正在加载任务动态…',
  loadingMore: '正在加载…',
  empty: '暂无任务动态。',
  denied: '当前无法查看任务动态。',
  loadFailed: '任务动态加载失败，请重试。',
  moreFailed: '更多动态加载失败，已保留当前内容。请重试。',
  retry: '重试',
  loadMore: '加载更多',
  unknownActor: '未知成员',
  events: {
    created: '创建了任务', title_changed: '修改了标题', description_changed: '修改了描述',
    due_changed: '修改了截止时间', start_changed: '修改了开始时间', remind_changed: '修改了提醒',
    assignee_added: '添加了负责人', assignee_removed: '移除了负责人', follower_added: '添加了关注人',
    follower_removed: '移除了关注人', completion_mode_changed: '修改了完成方式', self_completed: '完成了自己的部分',
    self_reopened: '重开了自己的部分', completed: '完成了任务', completed_by_any: '完成了任务', reopened: '重开了任务',
    deleted: '删除了任务', left: '取消关注了任务', parent_set: '设置了父任务', parent_cleared: '转为了独立任务',
    commented: '发表了评论', attachment_added: '添加了附件', attachment_removed: '移除了附件',
    field_value_changed: '修改了字段值', list_added: '加入了任务列表', list_removed: '移出了任务列表',
    group_changed: '修改了分组', milestone_set: '设置了里程碑', milestone_cleared: '清除了里程碑',
    dependency_added: '添加了依赖', dependency_removed: '移除了依赖', recurrence_set: '设置了重复规则',
    recurrence_cleared: '清除了重复规则', recurrence_spawned: '生成了重复任务',
  } satisfies Record<TaskActivityEventType, string>,
}

const EN = {
  show: 'View task activity',
  hide: 'Hide task activity',
  loading: 'Loading task activity…',
  loadingMore: 'Loading…',
  empty: 'No task activity yet.',
  denied: 'Task activity is currently unavailable.',
  loadFailed: 'Could not load task activity. Try again.',
  moreFailed: 'Could not load more activity. Loaded items are still here; try again.',
  retry: 'Retry',
  loadMore: 'Load more',
  unknownActor: 'Unknown member',
  events: {
    created: 'created the task', title_changed: 'changed the title', description_changed: 'changed the description',
    due_changed: 'changed the due date', start_changed: 'changed the start date', remind_changed: 'changed the reminder',
    assignee_added: 'added an assignee', assignee_removed: 'removed an assignee', follower_added: 'added a follower',
    follower_removed: 'removed a follower', completion_mode_changed: 'changed the completion mode',
    self_completed: 'completed their part', self_reopened: 'reopened their part', completed: 'completed the task',
    completed_by_any: 'completed the task', reopened: 'reopened the task', deleted: 'deleted the task',
    left: 'unfollowed the task', parent_set: 'set the parent task', parent_cleared: 'made the task independent',
    commented: 'commented', attachment_added: 'added an attachment', attachment_removed: 'removed an attachment',
    field_value_changed: 'changed a field value', list_added: 'added the task to a list',
    list_removed: 'removed the task from a list', group_changed: 'changed the group', milestone_set: 'set a milestone',
    milestone_cleared: 'cleared the milestone', dependency_added: 'added a dependency',
    dependency_removed: 'removed a dependency', recurrence_set: 'set recurrence', recurrence_cleared: 'cleared recurrence',
    recurrence_spawned: 'created a recurring task',
  } satisfies Record<TaskActivityEventType, string>,
}

const { isZh } = useLocale()
const t = computed(() => (isZh.value ? ZH : EN))
const viewerLocale = computed(() => (isZh.value ? 'zh-CN' : 'en-US'))

const expanded = ref(false)
const status = ref<'idle' | 'loading' | 'ready' | 'error' | 'denied'>('idle')
const items = ref<TaskActivityEvent[]>([])
const nextCursor = ref<string | null>(null)
const loadingMore = ref(false)
const moreFailed = ref(false)
const PAGE_SIZE = 20

let generation = 0
let identity = readDispatchIdentity()
let disposed = false

function clear(collapse = true): void {
  generation += 1
  items.value = []
  nextCursor.value = null
  status.value = 'idle'
  loadingMore.value = false
  moreFailed.value = false
  if (collapse) expanded.value = false
}

function identityHolds(): boolean {
  if (disposed) return false
  const current = readDispatchIdentity()
  if (current === identity) return true
  identity = current
  clear()
  return false
}

function responseHolds(token: number, taskId: string, requestIdentity: string): boolean {
  return token === generation && props.taskId === taskId && identity === requestIdentity && identityHolds()
}

async function loadFirstPage(): Promise<void> {
  if (!identityHolds()) return
  const taskId = props.taskId
  const requestIdentity = identity
  const token = ++generation
  items.value = []
  nextCursor.value = null
  loadingMore.value = false
  moreFailed.value = false
  status.value = 'loading'
  const result = await listTaskActivity(taskId, { limit: PAGE_SIZE })
  if (!expanded.value || !responseHolds(token, taskId, requestIdentity)) return
  if (result.kind === 'denied') {
    clear(false)
    status.value = 'denied'
    return
  }
  if (result.kind === 'error') {
    status.value = 'error'
    return
  }
  items.value = result.items
  nextCursor.value = result.nextCursor
  status.value = 'ready'
}

async function loadNextPage(): Promise<void> {
  const cursor = nextCursor.value
  if (cursor === null || status.value !== 'ready' || loadingMore.value || !identityHolds()) return
  const taskId = props.taskId
  const requestIdentity = identity
  const token = generation
  loadingMore.value = true
  moreFailed.value = false
  const result = await listTaskActivity(taskId, { limit: PAGE_SIZE, cursor })
  if (!expanded.value || !responseHolds(token, taskId, requestIdentity)) return
  loadingMore.value = false
  if (result.kind === 'denied') {
    clear(false)
    status.value = 'denied'
    return
  }
  if (result.kind === 'error') {
    moreFailed.value = true
    return
  }
  items.value = [...items.value, ...result.items]
  nextCursor.value = result.nextCursor
}

function toggle(): void {
  if (!identityHolds()) return
  if (expanded.value) {
    clear()
    return
  }
  expanded.value = true
  void loadFirstPage()
}

watch(() => props.taskId, () => clear())
const stopSessionSwitch = onAuthSessionSwitch(() => { identityHolds() })
const onStorage = () => { identityHolds() }
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

onBeforeUnmount(() => {
  disposed = true
  clear()
  stopSessionSwitch()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
})
</script>

<style scoped>
.task-activity__heading {
  margin: 0;
}

.task-activity__panel {
  margin-top: 8px;
}

.task-activity__list {
  margin: 0;
  padding-left: 24px;
}

.task-activity__event {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  padding: 4px 0;
}

.task-activity__error {
  color: var(--el-color-danger, #b42318);
}
</style>
