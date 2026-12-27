<template>
  <details class="directory-admin__field directory-admin__field--wide" @toggle="openPanel">
    <summary>设置网页扫码登录</summary>
    <p>此设置对本站网页登录生效，使用当前已保存的钉钉应用。已绑定的员工可以继续使用原账号，个人扫码权限保持不变。</p>
    <p v-if="otherSelected && !needsRead">当前由另一个目录应用提供网页登录。请先在原应用关闭。</p>
    <label class="directory-admin__field">
      <span>钉钉开放平台登记的 HTTPS 回调地址</span>
      <input v-model.trim="uri" class="directory-admin__input" type="url" :disabled="busy || otherSelected || needsRead" />
    </label>
    <p>请确认员工可访问该地址，并将完整地址登记到同一钉钉应用。保存后可使用上方的登录配置检查。</p>
    <button type="button" :disabled="busy || !loaded || needsRead || otherSelected || !uri" @click="save(uri)">
      {{ enabled ? '更新网页登录配置' : '使用此应用开通扫码登录' }}
    </button>
    <button v-if="enabled" type="button" :disabled="busy || needsRead" @click="save(null)">停止使用此应用登录</button>
    <button v-if="needsRead" type="button" :disabled="busy" @click="retry">重新读取</button>
    <p v-if="enabled && !needsRead">停止后恢复服务器原有的网页登录配置，员工的绑定会保留。</p>
    <span role="status">{{ message }}</span>
  </details>
</template>

<script lang="ts">
let pendingWebLoginWrite: Promise<void> | undefined

// Keyed panels share only completion of the outstanding site-wide save.

function beginWebLoginWrite() {
  let resolve!: () => void
  const gate = new Promise<void>(done => { resolve = done })
  pendingWebLoginWrite = gate
  return () => {
    if (pendingWebLoginWrite === gate) pendingWebLoginWrite = undefined
    resolve()
  }
}
</script>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useDirectoryFetch } from './useDirectoryFetch'

const apiFetch = useDirectoryFetch()
const props = defineProps<{ integrationId: string }>()
const uri = ref(window.location.origin + '/login/dingtalk/callback')
const enabled = ref(false)
const otherSelected = ref(false)
const busy = ref(false)
const loaded = ref(false)
const needsRead = ref(false)
const message = ref('')
let disposed = false
onBeforeUnmount(() => { disposed = true })

function isSnapshot(body: unknown): body is { ok: true, data: { enabled: boolean, otherSelected: boolean, redirectUri: string | null } } {
  if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) return false
  const data = (body as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return false
  const row = data as { enabled?: unknown, otherSelected?: unknown, redirectUri?: unknown }
  if (typeof row.enabled !== 'boolean' || typeof row.otherSelected !== 'boolean' || (row.enabled && row.otherSelected)) return false
  return row.enabled ? typeof row.redirectUri === 'string' && row.redirectUri.trim().length > 0 : row.redirectUri === null
}

function serverMessage(body: unknown) {
  if (typeof body !== 'object' || body === null) return ''
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return ''
  const text = (error as { message?: unknown }).message
  return typeof text === 'string' ? text.trim() : ''
}

function markUnknown(writing: boolean) {
  needsRead.value = true
  message.value = writing
    ? '保存结果未能确认。请先重新读取，不要重复提交。'
    : '暂时无法确认网页登录配置。请重新读取。'
}

async function request(value?: string | null) {
  if (busy.value) return
  const writing = value !== undefined
  if (writing && (pendingWebLoginWrite || needsRead.value || !loaded.value || otherSelected.value)) return
  busy.value = true
  const releaseWrite = writing ? beginWebLoginWrite() : undefined
  try {
    if (!writing && pendingWebLoginWrite) {
      await pendingWebLoginWrite
      if (disposed) return
    }
    const path = '/api/admin/directory/integrations/' + encodeURIComponent(props.integrationId) + '/web-login'
    const response = await apiFetch(path, writing ? {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirectUri: value }),
    } : {})
    const body: unknown = await response.json().catch(() => null)
    if (writing && (response.status === 400 || response.status === 409)) {
      message.value = serverMessage(body) || '未能保存，请检查后重试。'
      return
    }

    if (response.ok && isSnapshot(body)) {
      enabled.value = body.data.enabled
      otherSelected.value = body.data.otherSelected
      if (typeof body.data.redirectUri === 'string') uri.value = body.data.redirectUri
      loaded.value = true
      needsRead.value = false
      message.value = enabled.value ? '当前应用已用于网页登录。' : '当前应用未用于网页登录。'
      return
    }
    markUnknown(writing)
  } catch {
    markUnknown(writing)
  } finally {
    releaseWrite?.()
    busy.value = false
  }
}
function save(value: string | null) { void request(value) }
function retry() { void request() }
function openPanel(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open && (!loaded.value || needsRead.value)) void request()
}
</script>

<style scoped src="./directory-admin.css"></style>
