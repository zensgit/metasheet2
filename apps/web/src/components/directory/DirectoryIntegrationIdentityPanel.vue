<template>
  <section class="identity-panel" data-testid="directory-identity-panel">
    <h3>企业与应用归属核验</h3>
    <p>核对钉钉后台的企业、应用 Client ID 和应用所属企业后，再记录管理员核验。名称保存不会修改凭据、账号关联或同步开关。</p>
    <p v-if="integration.config.identityVerification">
      来源：管理员后台核验 · 时间：{{ integration.config.identityVerification.checkedAt }}
    </p>
    <label>
      应用所属企业名称
      <input v-model.trim="appCorpName" maxlength="200" data-testid="identity-owner-name" />
    </label>
    <label>
      应用所属企业 Corp ID
      <input v-model.trim="appCorpId" maxlength="512" data-testid="identity-owner-id" autocomplete="off" />
    </label>
    <label>
      <input v-model="confirmed" type="checkbox" data-testid="identity-confirm" />
      我已在钉钉后台核对当前企业、应用及所属企业
    </label>
    <p v-if="configurationChanged">请先保存企业标识或凭据变更，再重新核验。</p>
    <button type="button" :disabled="busy || configurationChanged || (confirmed && !confirmationComplete)" @click="void save()">
      {{ busy ? '保存中…' : confirmed ? '保存并记录管理员核验' : '仅保存展示名称' }}
    </button>
    <p v-if="message" role="status">{{ message }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useDirectoryFetch } from './useDirectoryFetch'

const apiFetch = useDirectoryFetch()
const props = defineProps<{
  integration: {
    id: string
    corpId: string
    config: {
      appKey: string
      identityVerification?: { appCorpId: string; appCorpName: string; checkedAt: string } | null
    }
  }
  corpName: string
  appName: string
  configurationChanged: boolean
}>()
const emit = defineEmits<{ saved: [] }>()
const appCorpName = ref('')
const appCorpId = ref('')
const confirmed = ref(false)
const busy = ref(false)
const errorMessage = ref('')
const saved = ref(false)
const message = computed(() => saved.value ? '身份信息已保存，请以列表中的核验状态为准。' : errorMessage.value)
const unknownResult = '未收到保存结果，请刷新核对。'
let selectionVersion = 0
let identityVersion = 0
let ownerSubmitted = false
const confirmationComplete = computed(() => props.corpName.trim() && props.appName.trim() && appCorpId.value && appCorpName.value)
watch(() => props.integration.id, () => {
  selectionVersion += 1
  saved.value = false
})
watch(() => props.integration, (integration) => {
  appCorpName.value = integration.config.identityVerification?.appCorpName ?? ''
  appCorpId.value = integration.config.identityVerification?.appCorpId ?? ''
  confirmed.value = false
  errorMessage.value = ''
}, { immediate: true })
function invalidateReceipt() {
  identityVersion += 1
  saved.value = false
  confirmed.value = false
}
watch([
  () => props.corpName.trim(), () => props.appName.trim(), () => props.configurationChanged,
  () => props.integration.corpId, () => props.integration.config.appKey,
], invalidateReceipt)
watch([appCorpName, appCorpId], () => {
  // A names-only save can clear prior verification when the list reloads.
  if (ownerSubmitted) invalidateReceipt()
  else confirmed.value = false
})

async function save() {
  if (busy.value || props.configurationChanged || (confirmed.value && !confirmationComplete.value)) return
  const integration = props.integration
  const version = selectionVersion
  const submittedVersion = identityVersion
  ownerSubmitted = confirmed.value
  busy.value = true
  saved.value = false
  errorMessage.value = ''
  try {
    const response = await apiFetch(`/api/admin/directory/integrations/${integration.id}/identity`, {
      method: 'PUT',
      body: JSON.stringify({
        corpId: integration.corpId,
        appKey: integration.config.appKey,
        corpName: props.corpName.trim(),
        appName: props.appName.trim(),
        confirm: confirmed.value,
        ...(confirmed.value ? { appCorpId: appCorpId.value, appCorpName: appCorpName.value } : {}),
      }),
    })
    const body = response.ok ? await response.json() : null
    if (version !== selectionVersion) return
    if (!response.ok) {
      errorMessage.value = response.status === 409 ? '身份配置已变化，请刷新后重新核验。' : '保存身份信息失败，请重试。'
      return
    }
    if (body?.ok !== true || body.data?.integration?.id !== integration.id) {
      errorMessage.value = unknownResult
      return
    }
    confirmed.value = false
    saved.value = submittedVersion === identityVersion
    emit('saved')
  } catch {
    if (version === selectionVersion) errorMessage.value = unknownResult
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.identity-panel { display: grid; gap: 10px; margin-top: 16px; padding: 16px; border: 1px solid #d1d5db; border-radius: 8px; }
.identity-panel h3, .identity-panel p { margin: 0; }
.identity-panel p { color: #475569; font-size: 14px; line-height: 1.5; }
.identity-panel label { display: block; }
.identity-panel input:not([type='checkbox']) { display: block; width: 100%; padding: 8px; box-sizing: border-box; border: 1px solid #cbd5e1; border-radius: 8px; }
.identity-panel button { justify-self: start; padding: 8px 12px; border: 0; border-radius: 8px; background: #1d4ed8; color: white; cursor: pointer; }
.identity-panel button:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
