<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useAccountLocale } from '../composables/useAccountLocale'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'

type Selection = 'browser' | 'zh-CN' | 'en'

const auth = useAuth()
const { isZh } = useLocale()
const { choice, state, save, refresh } = useAccountLocale()
const selected = ref<Selection>(choice.value ?? 'browser')
const saved = ref(false)
const sessionRevision = ref(0)

const account = computed(() => {
  // The session cache itself is not reactive; its change signal is.
  void auth.accountDisplayChange.value
  void sessionRevision.value
  const user = auth.getCurrentUser()
  const name = typeof user?.name === 'string' ? user.name.trim() : ''
  const email = typeof user?.email === 'string' ? user.email.trim() : ''
  return { name, email }
})
const canEdit = computed(() => state.value === 'ready' || state.value === 'save-error')
const changed = computed(() => selected.value !== (choice.value ?? 'browser'))

watch(choice, (value) => { selected.value = value ?? 'browser' })
watch(selected, () => { saved.value = false })

watch(state, (next) => {
  // Another tab can change the account without navigating this mounted view.
  if (next === 'loading' && !auth.getCurrentUser()) {
    void auth.bootstrapSession(false, { keepSessionOnFailure: true })
  }
  if (next !== 'idle') return
  sessionRevision.value++
  selected.value = 'browser'
  saved.value = false
}, { flush: 'sync' })

async function saveSelection() {
  if (!canEdit.value || !changed.value) return
  const revision = sessionRevision.value
  saved.value = false
  const ok = await save(selected.value === 'browser' ? null : selected.value)
  if (revision === sessionRevision.value && ok) saved.value = true
}
</script>

<template>
  <div class="profile">
    <div class="profile-inner">
      <header class="page-heading">
        <p class="eyebrow">{{ isZh ? '账户' : 'ACCOUNT' }}</p>
        <h1>{{ isZh ? '个人资料' : 'Personal profile' }}</h1>
        <p>{{ isZh ? '查看账户信息并管理你的显示偏好。' : 'View your account and manage your display preferences.' }}</p>
      </header>

      <section class="card account-card" :aria-label="isZh ? '当前账户' : 'Current account'">
        <div class="avatar" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="8" r="3.5" stroke="currentColor" stroke-width="1.7"/><path d="M5.5 19c.5-3.2 2.9-5 6.5-5s6 1.8 6.5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
        </div>
        <div class="account-details">
          <p class="field-caption">{{ isZh ? '当前账户' : 'CURRENT ACCOUNT' }}</p>
          <p class="account-name">{{ account.name || account.email || (isZh ? '已登录账户' : 'Signed-in account') }}</p>
          <p v-if="account.name && account.email" class="account-email">{{ account.email }}</p>
        </div>
      </section>

      <section class="card settings-card" aria-labelledby="language-title">
        <div class="section-heading">
          <div class="section-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.6"/><path d="M4.5 12h15M12 4c2.1 2.2 3.2 5 3.2 8s-1.1 5.8-3.2 8c-2.1-2.2-3.2-5-3.2-8S9.9 6.2 12 4Z" stroke="currentColor" stroke-width="1.6"/></svg>
          </div>
          <div>
            <h2 id="language-title">{{ isZh ? '显示语言' : 'Display language' }}</h2>
            <p>{{ isZh ? '语言设置会跟随你的账户，在其他设备上生效。' : 'Your language preference follows your account across devices.' }}</p>
          </div>
        </div>

        <form @submit.prevent="saveSelection">
          <label for="profile-language">{{ isZh ? '语言' : 'Language' }}</label>
          <select id="profile-language" v-model="selected" :disabled="!canEdit" aria-describedby="language-help">
            <option value="browser">{{ isZh ? '跟随浏览器' : 'Follow browser' }}</option>
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
          <p id="language-help" class="help">{{ isZh ? '跟随浏览器时，语言由当前设备决定。' : 'Follow browser uses the language preferred by this device.' }}</p>

          <div v-if="state === 'load-error'" class="notice error" role="alert">
            <span>{{ isZh ? '无法读取语言设置。' : 'Language settings could not be loaded.' }}</span>
            <button class="retry" type="button" @click="refresh">{{ isZh ? '重试' : 'Try again' }}</button>
          </div>
          <p v-else-if="state === 'save-error' && changed" class="notice error" role="alert">
            {{ isZh ? '未能保存，请重试。' : 'Your changes could not be saved. Please try again.' }}
          </p>
          <div class="actions">
            <button class="save" type="submit" :disabled="!canEdit || !changed">
              {{ state === 'saving' ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存更改' : 'Save changes') }}
            </button>
            <span v-if="saved" class="success" role="status">{{ isZh ? '更改已保存' : 'Changes saved' }}</span>
          </div>
        </form>
      </section>
    </div>
  </div>
</template>

<style scoped>
.profile { min-height: 100%; padding: 40px 24px 64px; color: #17233b; background: #f6f8fb; }
.profile-inner { max-width: 760px; margin: 0 auto; }
.page-heading { margin-bottom: 26px; }
.eyebrow, .field-caption { margin: 0 0 7px; color: #65758d; font-size: 11px; font-weight: 700; letter-spacing: .08em; }
h1 { margin: 0; font-size: 28px; line-height: 1.25; letter-spacing: -.025em; }
.page-heading > p:last-child { margin: 9px 0 0; color: #65758d; font-size: 14px; line-height: 1.5; }
.card { border: 1px solid #e1e7ef; border-radius: 12px; background: #fff; box-shadow: 0 3px 12px rgba(24, 45, 75, .04); }
.account-card { display: flex; align-items: center; gap: 16px; padding: 20px 24px; margin-bottom: 16px; }
.avatar, .section-icon { flex: none; display: grid; place-items: center; color: #3866a6; background: #edf4ff; }
.avatar { width: 48px; height: 48px; border-radius: 50%; }
.avatar svg { width: 25px; height: 25px; }
.account-details { min-width: 0; }
.account-name, .account-email { overflow-wrap: anywhere; }
.account-name { margin: 0; font-size: 16px; font-weight: 650; line-height: 1.4; }
.account-email { margin: 3px 0 0; color: #65758d; font-size: 13px; line-height: 1.4; }
.settings-card { padding: 24px; }
.section-heading { display: flex; gap: 14px; align-items: flex-start; }
.section-icon { width: 38px; height: 38px; border-radius: 10px; }
.section-icon svg { width: 21px; height: 21px; }
h2 { margin: 0; font-size: 17px; line-height: 1.4; }
.section-heading p { margin: 5px 0 0; color: #65758d; font-size: 13px; line-height: 1.5; }
form { margin-top: 24px; padding-top: 22px; border-top: 1px solid #edf0f5; }
label { display: block; margin-bottom: 8px; font-size: 13px; font-weight: 650; }
select { box-sizing: border-box; width: 100%; max-width: 360px; height: 44px; padding: 0 12px; border: 1px solid #cbd5e1; border-radius: 7px; color: #17233b; background: #fff; font: inherit; font-size: 14px; }
select:disabled { color: #78869a; background: #f5f7fa; }
.help { margin: 8px 0 0; color: #65758d; font-size: 12px; line-height: 1.5; }
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
button { min-height: 44px; font: inherit; cursor: pointer; }
.save { padding: 0 17px; border: 0; border-radius: 7px; color: white; background: #285da8; font-size: 13px; font-weight: 650; }
.save:disabled { cursor: default; opacity: .5; }
select:focus-visible, button:focus-visible { outline: 3px solid #8eb8f3; outline-offset: 2px; }
.notice { margin: 18px 0 0; font-size: 13px; line-height: 1.5; }
.error { color: #ad3039; }
.retry { margin-left: 8px; padding: 0; border: 0; color: #285da8; background: none; text-decoration: underline; }
.success { color: #23744c; font-size: 13px; }
@media (max-width: 480px) {
  .profile { padding: 24px 16px 48px; }
  h1 { font-size: 24px; }
  .account-card, .settings-card { padding: 18px; }
  .account-card { gap: 12px; }
  .avatar { width: 42px; height: 42px; }
  .section-heading { gap: 10px; }
  select { font-size: 16px; }
  .actions .save { width: 100%; }
}
</style>
