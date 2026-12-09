<template>
  <details class="directory-admin__field directory-admin__field--wide" @toggle="openPanel">
    <summary>设置网页扫码登录</summary>
    <p>此设置对本站网页登录生效，使用当前已保存的钉钉应用。已绑定的员工可以继续使用原账号，个人扫码权限保持不变。</p>
    <p v-if="otherSelected">当前由另一个目录应用提供网页登录。请先在原应用关闭。</p>
    <label class="directory-admin__field">
      <span>钉钉开放平台登记的 HTTPS 回调地址</span>
      <input v-model.trim="uri" class="directory-admin__input" type="url" :disabled="busy || otherSelected" />
    </label>
    <p>请确认员工可访问该地址，并将完整地址登记到同一钉钉应用。保存后可使用上方的登录配置检查。</p>
    <button type="button" :disabled="busy || !loaded || otherSelected || !uri" @click="save(uri)">
      {{ enabled ? '更新网页登录配置' : '使用此应用开通扫码登录' }}
    </button>
    <button v-if="enabled" type="button" :disabled="busy" @click="save(null)">停止使用此应用登录</button>
    <p v-if="enabled">停止后恢复服务器原有的网页登录配置，员工的绑定会保留。</p>
    <span role="status">{{ message }}</span>
  </details>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { apiFetch } from '../../utils/api'

const props = defineProps<{ integrationId: string }>()
const uri = ref(window.location.origin + '/login/dingtalk/callback')
const enabled = ref(false)
const otherSelected = ref(false)
const busy = ref(false)
const loaded = ref(false)
const message = ref('')
async function request(value?: string | null) {
  busy.value = true
  try {
    const path = '/api/admin/directory/integrations/' + encodeURIComponent(props.integrationId) + '/web-login'
    const response = await apiFetch(path, value === undefined ? {} : {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirectUri: value }),
    })
    const body = await response.json()
    if (!response.ok || body.ok !== true) throw new Error(body.error?.message || '无法读取或保存网页登录配置。')
    enabled.value = body.data.enabled
    otherSelected.value = body.data.otherSelected
    if (body.data.redirectUri) uri.value = body.data.redirectUri
    loaded.value = true
    message.value = enabled.value ? '当前应用已用于网页登录。' : '当前应用未用于网页登录。'
  } catch (error) {
    message.value = error instanceof Error ? error.message : '操作失败，请刷新后重试。'
  } finally { busy.value = false }
}
function save(value: string | null) { if (!busy.value) void request(value) }
function openPanel(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open && !busy.value && !loaded.value) void request()
}
</script>

<style scoped src="./directory-admin.css"></style>
