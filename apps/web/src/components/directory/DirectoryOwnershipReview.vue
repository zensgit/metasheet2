<template>
  <div class="directory-admin__ownership-review">
    <p><strong>本次已同步 {{ synced }} 人，归属待核验 {{ count }} 人</strong></p>
    <p class="directory-admin__hint">本次跳过了其他连接已收录的成员。可打开成员记录核对原有绑定。</p>
    <button type="button" class="directory-admin__button directory-admin__button--secondary" :disabled="busy" @click="load">
      {{ items ? '刷新核验结果' : '核验成员归属' }}
    </button>
    <ul v-if="items?.length">
      <li v-for="item in items" :key="item.accountId">
        <div>
          <router-link :to="{ path: '/admin/directory', query: { integrationId: item.sourceIntegrationId, accountId: item.accountId } }">
            {{ item.displayName }}
          </router-link>
          <span class="directory-admin__hint">原连接 · {{ item.sourceIntegrationName }}</span>
        </div>
        <span v-if="item.retained">已确认保留原连接</span>
        <button v-else type="button" class="directory-admin__button directory-admin__button--secondary" :disabled="busy" @click="retain(item)">
          保留原连接
        </button>
      </li>
    </ul>
    <p v-if="items && items.length < count" class="directory-admin__hint">仅可查看当前组织内的成员。请刷新运行记录，打开最近一次完成的同步核对最新归属。</p>
    <p v-if="error" role="alert" class="directory-admin__status directory-admin__status--error">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { useDirectoryFetch } from './useDirectoryFetch'

type ReviewItem = {
  accountId: string
  displayName: string
  sourceIntegrationId: string
  sourceIntegrationName: string
  retained: boolean
}

const apiFetch = useDirectoryFetch()
const props = defineProps<{ integrationId: string; runId: string; count: number; synced: number }>()
const items = ref<ReviewItem[] | null>(null)
const busy = ref(false)
const error = ref('')
const base = `/api/admin/directory/integrations/${encodeURIComponent(props.integrationId)}/runs/${encodeURIComponent(props.runId)}/ownership-conflicts`
let active = true
onBeforeUnmount(() => { active = false })

async function load() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const response = await apiFetch(base)
    const body = await response.json()
    if (!response.ok || !Array.isArray(body?.data?.items)) throw new Error()
    items.value = body.data.items
  } catch {
    items.value = null
    error.value = '加载归属信息失败，请重新核验。'
  } finally { busy.value = false }
}

async function retain(item: ReviewItem) {
  if (busy.value || item.retained) return
  busy.value = true
  error.value = ''
  try {
    try {
      await ElMessageBox.confirm(
        `将「${item.displayName}」保留在「${item.sourceIntegrationName}」，今后本连接同步时跳过该成员。其原账号绑定和扫码授权将保持现状。`,
        '确认保留原连接', { type: 'warning', confirmButtonText: '保留原连接', cancelButtonText: '取消' },
      )
    } catch { return }
    if (!active) return
    const response = await apiFetch(`${base}/${encodeURIComponent(item.accountId)}/retain`, { method: 'POST' })
    const body = await response.json()
    if (response.status === 409 && body?.error?.code === 'DIRECTORY_OWNER_REVIEW_STALE') {
      items.value = null
      error.value = '该核验记录已过期，请刷新运行记录并打开最近一次完成的同步。'
      return
    }
    if (!response.ok || body?.data?.retained !== true) throw new Error()
    item.retained = true
  } catch {
    // A rejected or interrupted request may have changed state. Reload before retrying.
    items.value = null
    error.value = '未能确认处理结果，请重新核验成员归属。'
  } finally { busy.value = false }
}
</script>

<style scoped src="./directory-admin.css"></style>
