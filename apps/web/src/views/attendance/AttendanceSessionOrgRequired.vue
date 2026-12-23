<!--
  Shown where a page has no organization switcher of its own and an attendance request was refused
  because the session has no organization. The host decides when; this only presents the choice.
-->
<template>
  <div class="attendance-session-org-required" data-testid="attendance-session-org-required">
    <p role="status">{{ sentence }}</p>
    <AttendanceSessionOrgSwitcher
      v-if="loading || orgs.length > 0"
      :tr="tr"
      :orgs="orgs"
      :model-value="currentOrgId ?? ''"
      :loading="loading"
      :switching="switching"
      :error-message="errorMessage"
      :has-usable-claim="Boolean(currentOrgId)"
      @change="emit('change', $event)"
    />
    <template v-if="!loaded && !loading && (errorMessage || orgs.length === 0)">
      <p v-if="errorMessage" role="alert">{{ tr('The organization list could not be loaded.', '组织列表加载失败。') }}</p>
      <button
        class="attendance-session-org-required__retry"
        type="button"
        data-session-orgs-retry
        @click="emit('retry')"
      >
        {{ tr('Load organizations', '加载组织列表') }}
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import AttendanceSessionOrgSwitcher from './AttendanceSessionOrgSwitcher.vue'

const props = defineProps<{
  tr: (en: string, zh: string) => string
  orgs: string[]
  loaded: boolean
  loading: boolean
  switching: boolean
  currentOrgId: string | null
  errorMessage: string
}>()

const emit = defineEmits<{
  change: [value: string]
  retry: []
}>()

// The switcher shows nothing for a list that loaded empty, so the sentence has to say it.
const sentence = computed(() => (props.loaded && props.orgs.length === 0
  ? props.tr(
      'Your account belongs to no organization. Ask an administrator to add you, then reload this page.',
      '您的账号不属于任何组织。请联系管理员将您加入组织，然后重新加载本页面。',
    )
  : props.tr(
      'Choose an organization to continue. This page needs to know which organization you are working in.',
      '请先选择组织再继续。本页面需要知道您在哪个组织下操作。',
    )))
</script>

<style scoped>
.attendance-session-org-required__retry {
  padding: 8px 14px;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
}
</style>
