<template>
  <section v-if="locked" aria-label="目录同步">
    <p role="alert">登录状态已变化或失效，请刷新页面重新验证目录访问权限。</p>
    <button type="button" @click="reloadPage">刷新页面</button>
  </section>
  <DirectoryManagementView v-else />
</template>

<script setup lang="ts">
import { onScopeDispose, provide, ref } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature, readStoredToken } from '../../composables/authPrincipal'
import DirectoryManagementView from '../../views/DirectoryManagementView.vue'
import { directorySessionGuard } from './useDirectoryFetch'

function useDirectorySessionLock() {
  const entry = readAuthSessionSignature()
  const locked = ref(!readStoredToken() || entry === 'invalid')
  if (locked.value) return locked

  // Only a fresh route entry can run the admin guard again.
  function checkSession() {
    if (entry !== readAuthSessionSignature()) locked.value = true
  }

  // Check before dispatch and before a late response can affect the active login.
  provide(directorySessionGuard, () => {
    checkSession()
    if (locked.value) throw new Error('登录状态已变化，请重新打开目录同步')
  })

  const unsubscribe = onAuthSessionSwitch(checkSession)
  window.addEventListener('storage', checkSession)
  window.addEventListener('focus', checkSession)
  onScopeDispose(() => {
    unsubscribe()
    window.removeEventListener('storage', checkSession)
    window.removeEventListener('focus', checkSession)
  })
  return locked
}

const locked = useDirectorySessionLock()

function reloadPage() {
  window.location.reload()
}
</script>
