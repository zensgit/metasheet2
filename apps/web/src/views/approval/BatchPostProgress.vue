<template>
  <div class="batch-post-progress" data-testid="batch-post-progress">
    <strong>{{ isZh ? '办理 · 全部提交' : 'Handling · All submit' }} ({{ submitted }}/{{ posts.length }})</strong>
    <span v-if="latest"> · {{ isZh ? '全部提交时间' : 'Last submission' }} <time :datetime="latest">{{ formatTime(latest) }}</time></span>
    <div v-for="post in displayPosts" :key="post.key" class="batch-post-progress__post">
      <span :class="{ 'batch-post-progress__done': post.submittedAt }">{{ post.label }}{{ post.submittedAt ? (isZh ? '已提交' : ' submitted') : (isZh ? '待提交' : ' pending') }}</span>
      <span>{{ post.handler }}</span>
      <time v-if="post.submittedAt" :datetime="post.submittedAt">{{ formatTime(post.submittedAt) }}</time>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import type { BatchPostProgress } from '../../multitable/api/batch-push'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import { formatApprovalInstant } from '../../approvals/instantDisplay'

const props = defineProps<{ posts: BatchPostProgress[]; isZh: boolean }>()
const displayPosts = computed(() => props.posts.map(({ nodeKey, userId, label, submittedAt }, index) => ({
  key: JSON.stringify([nodeKey, userId]),
  handler: getResolvedUserName(userId) || (props.isZh ? '办理人 ' : 'Handler ') + (index + 1),
  label,
  submittedAt,
})))
const submitted = computed(() => props.posts.filter(post => !!post.submittedAt).length)
const latest = computed(() => props.posts.length && submitted.value === props.posts.length
  ? props.posts.map(post => post.submittedAt!).sort((a, b) => Date.parse(b) - Date.parse(a))[0] : null)
const formatTime = (value: string) => formatApprovalInstant(value, props.isZh ? 'zh-CN' : 'en-US') || '—'
watch(() => props.posts.map(post => post.userId), ids => ensureUserNamesResolved(ids), { immediate: true })
</script>

<style scoped>
.batch-post-progress { margin-block: 6px; font-size: 13px; line-height: 1.6; text-align: start; white-space: normal; overflow-wrap: anywhere; }
.batch-post-progress__post { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 8px; }
.batch-post-progress__post time { color: var(--el-text-color-secondary); font-size: 12px; }
.batch-post-progress__done { color: var(--el-color-success-dark-2); }
</style>
