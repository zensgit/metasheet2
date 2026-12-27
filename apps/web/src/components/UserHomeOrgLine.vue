<template>
  <p v-if="detail" class="user-admin__hint" data-testid="user-home-org">
    所属公司（组织）：{{ detail.home ? detail.home.orgId : '未确定' }}
    <span v-if="detail.skippedBySync.length > 0" data-testid="user-home-org-skipped">
      · 目录同步有 {{ detail.skippedBySync.length }} 条成员资格因归属其他公司被跳过
    </span>
  </p>
</template>

<script setup lang="ts">
// MO-A3a: the home organization on the user detail. Read-only; only platform administrators may read it, so any
// refusal or failure leaves the line out rather than showing an error on the page.
import { ref, watch } from 'vue'
import { apiFetch } from '../utils/api'

interface HomeOrgDetail {
  home: { orgId: string } | null
  skippedBySync: unknown[]
}

const props = defineProps<{ userId: string }>()
const detail = ref<HomeOrgDetail | null>(null)
let reading = 0

watch(() => props.userId, async (userId) => {
  const mine = ++reading
  detail.value = null
  if (!userId) return
  try {
    const response = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/home-org`)
    if (!response.ok) return
    const payload = await response.json() as { ok?: boolean; data?: HomeOrgDetail }
    // A slower answer for a user that is no longer selected is dropped.
    if (mine !== reading || payload.ok !== true || !payload.data || !Array.isArray(payload.data.skippedBySync)) return
    detail.value = payload.data
  } catch {
    // Nothing to show.
  }
}, { immediate: true })
</script>
