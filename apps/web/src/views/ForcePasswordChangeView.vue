<template>
  <section class="force-password-page">
    <div class="force-password-card">
      <h1>{{ isZh ? '需要修改密码' : 'Password change required' }}</h1>
      <p class="force-password-subtitle">
        {{
          isZh
            ? `账号 ${accountEmail || '当前用户'} 需要先修改密码后才能继续使用平台。`
            : `Account ${accountEmail || 'current user'} must change its password before continuing.`
        }}
      </p>

      <form class="force-password-form" @submit.prevent="void submit()">
        <div class="force-password-generator">
          <button
            type="button"
            class="force-password-secondary"
            data-testid="generate-password"
            :disabled="copying || submitting || loggingOut"
            @click="generateAndCopy"
          >
            {{ isZh ? '生成并复制随机密码' : 'Generate and copy a random password' }}
          </button>
          <div role="status" class="force-password-feedback">
            <template v-if="copyResult === 'copied'">
              {{ isZh ? '密码已复制。请粘贴到密码管理器保存，再点「保存并继续」。' : 'Password copied. Paste it into your password manager, then choose Save and continue.' }}
            </template>
            <template v-else-if="copyResult === 'manual'">
              {{ isZh ? '浏览器未能自动复制。请显示并选中密码，手动复制后保存。' : 'Automatic copy failed. Select the password to copy and save it manually.' }}
            </template>
            <template v-else-if="copyResult === 'unavailable'">
              {{ isZh ? '此浏览器无法安全生成密码，请按下方要求手动填写。' : 'This browser cannot generate a secure password. Enter one using the requirements below.' }}
            </template>
          </div>
          <button
            v-if="copyResult === 'manual'"
            type="button"
            class="force-password-secondary"
            data-testid="select-password"
            @click="togglePasswordSelection"
          >
            {{ revealed ? (isZh ? '隐藏密码' : 'Hide password') : (isZh ? '显示并选中密码' : 'Show and select password') }}
          </button>
        </div>
        <label class="force-password-field">
          <span>{{ isZh ? '新密码' : 'New password' }}</span>
          <input
            id="force-password-new"
            ref="passwordInput"
            v-model="password"
            :type="revealed ? 'text' : 'password'"
            autocapitalize="none"
            :spellcheck="false"
            autocomplete="new-password"
            @input="clearCopyFeedback"
            aria-describedby="force-password-requirements"
            :placeholder="isZh ? '至少 8 位，包含大小写字母和数字' : 'At least 8 characters with upper/lowercase letters and numbers'"
            required
          />
        </label>

        <div id="force-password-requirements" class="force-password-requirements" data-testid="password-requirements">
          <strong>{{ passwordRequirementCopy.title }}</strong>
          <ul>
            <li v-for="item in passwordRequirementCopy.items" :key="item">{{ item }}</li>
          </ul>
        </div>

        <label class="force-password-field">
          <span>{{ isZh ? '确认密码' : 'Confirm password' }}</span>
          <input
            v-model="confirmPassword"
            @input="clearCopyFeedback"
            type="password"
            autocomplete="new-password"
            :placeholder="isZh ? '再次输入密码' : 'Enter the password again'"
            required
          />
        </label>

        <button class="force-password-submit" type="submit" :disabled="submitting || loggingOut">
          {{ submitting ? (isZh ? '提交中...' : 'Submitting...') : (isZh ? '保存并继续' : 'Save and continue') }}
        </button>
      </form>

      <button class="force-password-logout force-password-secondary" type="button" :disabled="submitting || loggingOut" @click="void logout()">
        {{ loggingOut ? (isZh ? '退出中...' : 'Signing out...') : (isZh ? '退出登录' : 'Sign out') }}
      </button>

      <p v-if="error" class="force-password-error">{{ error }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'
import { useFeatureFlags } from '../stores/featureFlags'
import { ROUTE_PATHS } from '../router/types'
import { apiFetch, authHeaders, clearStoredAuthState } from '../utils/api'
import { copyText } from '../utils/clipboard'
import { confirmServerLogout, markLogoutUnconfirmed } from '../utils/logout'
import { generatePassword, getPasswordRequirementCopy } from '../utils/passwordRequirements'

type AuthUserRecord = {
  email?: unknown
  must_change_password?: unknown
  mustChangePassword?: unknown
}

const router = useRouter()
const { isZh } = useLocale()
const auth = useAuth()
const { loadProductFeatures, resolveHomePath } = useFeatureFlags()

const password = ref('')
const confirmPassword = ref('')
const passwordInput = ref<HTMLInputElement | null>(null)
const copying = ref(false)
const revealed = ref(false)
const copyResult = ref<'copied' | 'manual' | 'unavailable' | null>(null)
const submitting = ref(false)
const loggingOut = ref(false)
const error = ref('')
const accountEmail = ref('')
const passwordRequirementCopy = computed(() => getPasswordRequirementCopy(isZh.value ? 'zh' : 'en'))

function clearCopyFeedback() {
  copyResult.value = null
  revealed.value = false
}

async function generateAndCopy() {
  if (copying.value || submitting.value || loggingOut.value) return
  clearCopyFeedback()
  let generated: string
  try {
    generated = generatePassword()
  } catch {
    copyResult.value = 'unavailable'
    return
  }
  password.value = generated
  confirmPassword.value = generated
  error.value = ''
  copying.value = true
  const copied = await copyText(generated)
  copying.value = false
  if (password.value === generated && confirmPassword.value === generated) {
    copyResult.value = copied ? 'copied' : 'manual'
  }
}

async function togglePasswordSelection() {
  revealed.value = !revealed.value
  if (revealed.value) {
    await nextTick()
    passwordInput.value?.focus()
    passwordInput.value?.select()
  }
}

function requiresPasswordChange(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false
  const record = user as AuthUserRecord
  return record.must_change_password === true || record.mustChangePassword === true
}

async function ensureEligibleSession(): Promise<boolean> {
  const token = auth.getToken()
  if (!token) {
    await router.replace(ROUTE_PATHS.LOGIN)
    return false
  }

  const session = await auth.bootstrapSession()
  if (!session.ok) {
    clearStoredAuthState()
    await router.replace(ROUTE_PATHS.LOGIN)
    return false
  }

  const user = auth.getCurrentUser() as AuthUserRecord | null
  accountEmail.value = typeof user?.email === 'string' ? user.email : ''
  if (!requiresPasswordChange(user)) {
    await loadProductFeatures(true, { skipSessionProbe: true }).catch(() => null)
    await router.replace(resolveHomePath())
    return false
  }

  return true
}

async function submit(): Promise<void> {
  if (submitting.value || loggingOut.value) return
  error.value = ''

  if (!password.value || !confirmPassword.value) {
    error.value = isZh.value ? '请填写并确认密码。' : 'Please enter and confirm the new password.'
    return
  }

  if (password.value !== confirmPassword.value) {
    error.value = isZh.value ? '两次输入的密码不一致。' : 'The passwords do not match.'
    return
  }

  submitting.value = true
  try {
    const response = await apiFetch('/api/auth/password/change', {
      method: 'POST',
      body: JSON.stringify({ password: password.value }),
      suppressUnauthorizedRedirect: true,
    })
    const payload = await response.json().catch(() => null)
    const token = typeof payload?.data?.token === 'string' ? payload.data.token : ''

    if (!response.ok || payload?.success !== true || !token) {
      const message =
        typeof payload?.error === 'string'
          ? payload.error
          : typeof payload?.error?.message === 'string'
            ? payload.error.message
            : (isZh.value ? '修改密码失败，请稍后重试。' : 'Failed to change password. Please try again.')
      throw new Error(message)
    }

    auth.setToken(token)
    auth.primeSession({
      success: true,
      data: {
        user: payload?.data?.user ?? null,
        features: payload?.data?.features ?? null,
      },
    })
    await loadProductFeatures(true, { skipSessionProbe: true })
    await router.replace(resolveHomePath())
  } catch (cause) {
    error.value = cause instanceof Error
      ? cause.message
      : (isZh.value ? '修改密码失败，请稍后重试。' : 'Failed to change password. Please try again.')
  } finally {
    submitting.value = false
  }
}

async function logout(): Promise<void> {
  if (loggingOut.value) return
  loggingOut.value = true
  error.value = ''

  const headers = authHeaders(auth.getToken() || undefined)
  const confirmed = confirmServerLogout(() => apiFetch('/api/auth/logout', {
    method: 'POST',
    headers,
    suppressUnauthorizedRedirect: true,
  }))
  auth.clearToken()
  try {
    clearStoredAuthState()
  } catch {
    // Local session cleanup failures must not keep the person on this page.
  }

  try {
    if (!await confirmed) markLogoutUnconfirmed()
    await router.replace(ROUTE_PATHS.LOGIN)
  } finally {
    loggingOut.value = false
  }
}

onMounted(() => {
  void ensureEligibleSession()
})
</script>

<style scoped>
.force-password-page {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
}

.force-password-card {
  width: min(520px, 100%);
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 16px;
  box-shadow: 0 12px 28px rgba(15, 35, 95, 0.08);
  padding: 28px;
  display: grid;
  gap: 18px;
}

.force-password-card h1 {
  font-size: 24px;
  color: #123154;
}

.force-password-subtitle {
  font-size: 14px;
  color: #5f7088;
}

.force-password-form {
  display: grid;
  gap: 14px;
}

.force-password-field {
  display: grid;
  gap: 6px;
}

.force-password-field span {
  font-size: 13px;
  color: #334155;
}

.force-password-field input {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 14px;
}

.force-password-field input:focus {
  outline: none;
  border-color: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.16);
}

.force-password-requirements {
  border: 1px solid #dbeafe;
  border-radius: 10px;
  background: #eff6ff;
  padding: 10px 12px;
  color: #1e3a8a;
  font-size: 13px;
}

.force-password-requirements strong {
  display: block;
  margin-bottom: 6px;
}

.force-password-requirements ul {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 4px;
}

.force-password-submit {
  border: none;
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 14px;
  font-weight: 600;
  color: #fff;
  background: #2563eb;
  cursor: pointer;
}

.force-password-submit:disabled {
  opacity: 0.7;
  cursor: wait;
}

.force-password-feedback {
  font-size: 14px;
  color: #334155;
}

.force-password-generator button {
  width: 100%;
}

.force-password-feedback:not(:empty) {
  margin: 8px 0;
}

.force-password-secondary {
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 14px;
  font-weight: 600;
  color: #334155;
  background: #fff;
  cursor: pointer;
}

.force-password-secondary:hover:not(:disabled) {
  border-color: #94a3b8;
  background: #f8fafc;
}

.force-password-secondary:disabled {
  opacity: 0.7;
  cursor: wait;
}

.force-password-error {
  color: #dc2626;
  font-size: 13px;
}
</style>
