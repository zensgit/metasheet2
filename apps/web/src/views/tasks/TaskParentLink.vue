<template>
  <span class="task-parent-link" aria-live="polite">
    <router-link :to="`/tasks/${encodeURIComponent(parentId)}`" data-testid="tasks-detail-parent-link">{{ label }}</router-link>
    <button
      v-if="failed && !loading"
      type="button"
      class="task-parent-link__retry"
      data-testid="tasks-detail-parent-retry"
      @click="retry"
    >{{ copy.retry }}</button>
  </span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { readDispatchIdentity } from '../../tasks/recordTaskDispatchIdentity'
import { todoSessionGuard } from '../../todo/session'
import { getTask, isPathSafeSegment } from '../../tasks/tasksApi'

const props = defineProps<{
  parentId: string
  /** Changes when the page has read the task again; the title is then read again too. */
  refresh?: unknown
  beforeRequest?: () => boolean
}>()

const { isZh } = useLocale()
const copy = computed(() => isZh.value ? { retry: '重试' } : { retry: 'Retry' })
const title = ref<string | null>(null)
const loading = ref(false)
const failed = ref(false)
const label = computed(() => title.value ?? props.parentId)
let identity = readDispatchIdentity()
let generation = 0
let shownId: string | null = null
let disposed = false

function invalidate(): void {
  generation += 1
  title.value = null
  loading.value = false
  failed.value = false
}

function identityChanged(): boolean {
  const current = readDispatchIdentity()
  if (current === identity) return false
  identity = current
  invalidate()
  return true
}

async function loadParent(): Promise<void> {
  identityChanged()
  const id = props.parentId
  const mine = ++generation
  // The title already shown for this task stays until the answer.
  if (id !== shownId) title.value = null
  shownId = id
  loading.value = false
  failed.value = false
  if (disposed || !isPathSafeSegment(id) || (props.beforeRequest && !props.beforeRequest())) return
  loading.value = true
  let result: Awaited<ReturnType<typeof getTask>> | undefined
  try {
    result = await getTask(id, todoSessionGuard())
  } catch {
    result = undefined
  }
  if (disposed) return
  // The page is asked first, so that an account change seen here resets the whole page. Even a
  // superseded answer asks.
  if ((props.beforeRequest && !props.beforeRequest()) || identityChanged()) {
    invalidate()
    return
  }
  if (mine !== generation) return
  if (result?.kind === 'ok' && result.task.id === id && result.task.title.trim() !== '') {
    title.value = result.task.title
  } else {
    failed.value = result === undefined || result.kind === 'error'
    if (!failed.value) title.value = null
  }
  if (mine === generation) loading.value = false
}

function retry(): void {
  void loadParent()
}

watch([() => props.parentId, () => props.refresh], () => { void loadParent() }, { immediate: true })
const stopSessionSwitch = onAuthSessionSwitch(() => { identityChanged() })
const onStorage = () => { identityChanged() }
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

onBeforeUnmount(() => {
  disposed = true
  invalidate()
  stopSessionSwitch()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
})
</script>

<style scoped>
.task-parent-link__retry { margin-left: 8px; }
</style>
