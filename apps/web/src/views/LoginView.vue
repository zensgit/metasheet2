<template>
  <section class="login-page">
    <div class="login-card">
      <header class="login-header">
        <div class="login-header__content">
          <h1>{{ text.title }}</h1>
          <p>{{ text.subtitle }}</p>
        </div>
        <label v-if="!accountLocaleEnabled()" class="login-locale">
          <span class="login-locale__label">{{ text.language }}</span>
          <select
            class="login-locale__select"
            data-testid="locale-switcher"
            :value="locale"
            @change="onLocaleChange"
          >
            <option value="en">English</option>
            <option value="zh-CN">中文</option>
          </select>
        </label>
      </header>

      <p v-if="logoutUnconfirmed" class="login-hint" data-testid="logout-unconfirmed">{{ text.logoutUnconfirmed }}</p>
      <p v-if="accessDenied" class="login-error" role="alert">{{ text.accessDenied }}</p>
      <p v-else-if="hasStoredToken" class="login-hint">{{ text.sessionUnavailable }}</p>

      <form class="login-form" @submit.prevent="onSubmit">
        <label class="login-field">
          <span>{{ text.identifier }}</span>
          <input
            v-model="identifier"
            type="text"
            autocomplete="username"
            required
            :placeholder="text.identifierPlaceholder"
          />
        </label>

        <label class="login-field">
          <span>{{ text.password }}</span>
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            required
            :placeholder="text.passwordPlaceholder"
          />
        </label>

        <p v-if="errorMessage" class="login-error">{{ errorMessage }}</p>

        <button class="login-submit" type="submit" :disabled="submitting || containerLoginInProgress">
          {{ submitting ? text.submitting : text.submit }}
        </button>

        <div v-if="dingtalkAvailable" class="login-divider">
          <span>{{ text.alternative }}</span>
        </div>

        <button
          v-if="dingtalkAvailable"
          class="login-dingtalk"
          type="button"
          :disabled="dingtalkSubmitting || containerLoginInProgress"
          @click="onLaunchDingTalk"
        >
          {{ dingtalkSubmitting ? text.dingtalkSubmitting : text.dingtalkSubmit }}
        </button>

        <p v-if="dingtalkErrorMessage" class="login-error">{{ dingtalkErrorMessage }}</p>
        <p v-else-if="dingtalkStatusMessage" class="login-hint">{{ dingtalkStatusMessage }}</p>
        <p v-if="containerLoginInProgress" class="login-hint" data-testid="dingtalk-container-login-progress">{{ text.dingtalkContainerLoggingIn }}</p>
      </form>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../composables/useAuth'
import { ROUTE_PATHS } from '../router/types'
import { useLocale } from '../composables/useLocale'
import { useFeatureFlags } from '../stores/featureFlags'
import { normalizePostLoginRedirect } from '../utils/authRedirect'
import { apiFetch, clearStoredAuthState } from '../utils/api'
import { readErrorMessage } from '../utils/error'
import { ensureDingTalkJsApi, isDingTalkContainer, requestContainerAuthCode } from '../utils/dingtalkContainer'
import { accountLocaleEnabled } from '../utils/localePreference'
import { consumeLogoutUnconfirmed, hasExplicitLogout } from '../utils/logout'
import {
  DINGTALK_LOGIN_ENV_REQUIREMENTS,
  DINGTALK_REDIRECT_URI_REQUIREMENT,
  formatDingTalkLoginEnvList,
  readDingTalkMissingEnv,
  requirementForDingTalkReason,
  type DingTalkLoginEnvRequirement,
} from '../utils/dingtalkLoginConfig'

interface AuthUserPayload {
  role?: unknown
  roles?: unknown
  permissions?: unknown
  must_change_password?: unknown
  mustChangePassword?: unknown
}

interface AuthFeaturePayload {
  mode?: unknown
  attendance?: unknown
  workflow?: unknown
  attendanceAdmin?: unknown
  attendanceImport?: unknown
  plm?: unknown
}

interface DingTalkRuntimeStatus {
  configured?: unknown
  available?: unknown
  corpId?: unknown
  allowedCorpIds?: unknown
  requireGrant?: unknown
  autoLinkEmail?: unknown
  autoProvision?: unknown
  unavailableReason?: unknown
  missingEnv?: unknown
}

const router = useRouter()
const route = useRoute()
const { getToken, setToken, primeSession, isSessionForbidden } = useAuth()
const hasStoredToken = Boolean(getToken())
const accessDenied = ref(hasStoredToken && isSessionForbidden())
const logoutUnconfirmed = ref(consumeLogoutUnconfirmed())
const { locale, isZh, setLocale } = useLocale()
const { loadProductFeatures, resolveHomePath } = useFeatureFlags()

const identifier = ref('')
const password = ref('')
const submitting = ref(false)
const errorMessage = ref('')
const dingtalkAvailable = ref(false)
const dingtalkSubmitting = ref(false)
const containerLoginInProgress = ref(false)
const dingtalkErrorMessage = ref('')
const dingtalkStatus = ref<DingTalkRuntimeStatus | null>(null)

const text = computed(() => {
  if (isZh.value) {
    return {
      title: '登录 MetaSheet',
      subtitle: '输入账号密码后进入系统。',
      identifier: '账号',
      password: '密码',
      language: '语言',
      identifierPlaceholder: '邮箱、手机号或登录名',
      passwordPlaceholder: '请输入密码',
      submit: '登录',
      submitting: '登录中...',
      alternative: '或者',
      dingtalkSubmit: '使用钉钉登录',
      dingtalkSubmitting: '跳转到钉钉中...',
      dingtalkContainerLoggingIn: '正在通过钉钉登录…',
      failed: '登录失败，请检查账号或密码。',
      authUnavailable: '系统暂时无法登录，请过一会儿再试。',
      accessDenied: '此账号无权访问 MetaSheet，请联系管理员。',
      sessionUnavailable: '暂时无法确认您的登录。请过一会儿刷新页面；登录如果还有效，就不用重新输入密码。',
      logoutUnconfirmed: '已退出本设备的登录，但服务器未确认退出。如果使用的是共用电脑，请修改密码，或请管理员结束您的会话。',
      networkError: '登录失败，请稍后再试。',
      dingtalkUnavailable: '钉钉登录暂不可用，请稍后重试。',
      dingtalkMissingUrl: '未获取到钉钉登录地址。',
      dingtalkCorpBlocked: '钉钉企业白名单未放行，请联系管理员检查 DINGTALK_CORP_ID 与 DINGTALK_ALLOWED_CORP_IDS。',
      dingtalkClientIdMissing: '缺少服务端配置 DINGTALK_CLIENT_ID（或 DINGTALK_APP_KEY），请联系管理员配置钉钉登录。',
      dingtalkClientSecretMissing: '缺少服务端配置 DINGTALK_CLIENT_SECRET（或 DINGTALK_APP_SECRET），请联系管理员配置钉钉登录。',
      dingtalkRedirectUriMissing: '缺少服务端配置 DINGTALK_REDIRECT_URI，请联系管理员填写与钉钉开放平台一致的登录回调地址。',
    }
  }
  return {
    title: 'Sign in to MetaSheet',
    subtitle: 'Use your account credentials to continue.',
    identifier: 'Account',
    password: 'Password',
    language: 'Language',
    identifierPlaceholder: 'Email, mobile, or username',
    passwordPlaceholder: 'Enter password',
    submit: 'Sign in',
    submitting: 'Signing in...',
    alternative: 'or',
    dingtalkSubmit: 'Continue with DingTalk',
    dingtalkSubmitting: 'Redirecting to DingTalk...',
    dingtalkContainerLoggingIn: 'Signing in with DingTalk…',
    failed: 'Sign-in failed. Check your account or password.',
    authUnavailable: 'Sign-in is temporarily unavailable. Please try again in a moment.',
    accessDenied: 'This account does not have access to MetaSheet. Contact your administrator.',
    sessionUnavailable: 'Your sign-in could not be checked right now. Refresh the page in a moment: if it is still valid, there is no need to enter your password again.',
    logoutUnconfirmed: 'You are signed out on this device, but the server did not confirm sign-out. On a shared computer, change your password or ask an administrator to end your sessions.',
    networkError: 'Sign-in failed. Please try again.',
    dingtalkUnavailable: 'DingTalk login is unavailable right now.',
    dingtalkMissingUrl: 'No DingTalk login URL was returned.',
    dingtalkCorpBlocked: 'Ask an administrator to check DINGTALK_CORP_ID against DINGTALK_ALLOWED_CORP_IDS; the corporate allowlist blocks DingTalk login.',
    dingtalkClientIdMissing: 'Ask an administrator to configure DINGTALK_CLIENT_ID (or DINGTALK_APP_KEY) for DingTalk login.',
    dingtalkClientSecretMissing: 'Ask an administrator to configure DINGTALK_CLIENT_SECRET (or DINGTALK_APP_SECRET) for DingTalk login.',
    dingtalkRedirectUriMissing: 'Ask an administrator to configure DINGTALK_REDIRECT_URI to match the login callback URL in DingTalk.',
  }
})

const dingtalkStatusMessage = computed(() => (
  dingtalkAvailable.value || dingtalkStatus.value?.configured === false
    ? ''
    : readDingTalkStatusMessage(dingtalkStatus.value)
))

// #6467: when the server reports more than one missing login variable, name all of them so the
// operator can set everything before a single backend restart. One missing item keeps the
// per-reason sentence below; only names from the closed list in dingtalkLoginConfig render.
function describeMissingDingTalkEnv(missingEnv: readonly DingTalkLoginEnvRequirement[]): string {
  const zh = isZh.value
  const list = formatDingTalkLoginEnvList(missingEnv, zh)
  const needsRedirect = missingEnv.includes(DINGTALK_REDIRECT_URI_REQUIREMENT)
  if (zh) {
    return needsRedirect
      ? `缺少服务端配置 ${list}，请联系管理员配置钉钉登录；DINGTALK_REDIRECT_URI 须与钉钉开放平台的登录回调地址一致。`
      : `缺少服务端配置 ${list}，请联系管理员配置钉钉登录。`
  }
  return needsRedirect
    ? `Ask an administrator to configure ${list} for DingTalk login; DINGTALK_REDIRECT_URI must match the login callback URL in DingTalk.`
    : `Ask an administrator to configure ${list} for DingTalk login.`
}

function readDingTalkStatusMessage(status: DingTalkRuntimeStatus | null): string {
  const reason = typeof status?.unavailableReason === 'string' ? status.unavailableReason : null
  if (reason === 'corp_not_allowed') return text.value.dingtalkCorpBlocked
  const missingEnv = readDingTalkMissingEnv(status?.missingEnv)
  // #7073: every login variable is missing, so DingTalk login was never set up on this server
  // (password-only installs). The public login page stays quiet: this is an administrator
  // diagnostic, not something a person signing in can act on. The names stay available to
  // administrators in the directory integration page's DingTalk login check (#6467). A
  // partial configuration (one or two variables set) still shows its hint below, because
  // the operator is evidently trying to enable DingTalk login.
  if (missingEnv.length === DINGTALK_LOGIN_ENV_REQUIREMENTS.length) return ''
  if (requirementForDingTalkReason(reason) && missingEnv.length > 1) {
    return describeMissingDingTalkEnv(missingEnv)
  }
  if (reason === 'missing_client_id') return text.value.dingtalkClientIdMissing
  if (reason === 'missing_client_secret') return text.value.dingtalkClientSecretMissing
  if (reason === 'missing_redirect_uri') return text.value.dingtalkRedirectUriMissing
  if (status && status.available === false) {
    return text.value.dingtalkUnavailable
  }
  return ''
}

function extractUserRoles(user: AuthUserPayload | null): string[] {
  if (!user) return []
  if (Array.isArray(user.roles)) {
    return user.roles.filter((item): item is string => typeof item === 'string')
  }
  if (typeof user.role === 'string' && user.role.trim().length > 0) {
    return [user.role.trim()]
  }
  return []
}

function extractUserPermissions(user: AuthUserPayload | null): string[] {
  if (!user) return []
  if (!Array.isArray(user.permissions)) return []
  return user.permissions.filter((item): item is string => typeof item === 'string')
}

function requiresPasswordChange(user: AuthUserPayload | null): boolean {
  return user?.must_change_password === true || user?.mustChangePassword === true
}

function persistAuthContext(user: AuthUserPayload | null, features: AuthFeaturePayload | null): void {
  if (typeof localStorage === 'undefined') return

  const roles = extractUserRoles(user)
  const permissions = extractUserPermissions(user)

  if (roles.length > 0) {
    localStorage.setItem('user_roles', JSON.stringify(roles))
  } else {
    localStorage.removeItem('user_roles')
  }

  if (permissions.length > 0) {
    localStorage.setItem('user_permissions', JSON.stringify(permissions))
  } else {
    localStorage.removeItem('user_permissions')
  }

  if (features && typeof features === 'object') {
    localStorage.setItem('metasheet_features', JSON.stringify(features))
    if (typeof features.mode === 'string' && features.mode.trim().length > 0) {
      localStorage.setItem('metasheet_product_mode', features.mode)
    }
  }
}

function onLocaleChange(event: Event): void {
  const target = event.target as HTMLSelectElement | null
  if (!target) return
  setLocale(target.value)
}

async function onSubmit(): Promise<void> {
  errorMessage.value = ''
  submitting.value = true

  try {
    const response = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: identifier.value.trim(),
        password: password.value,
      }),
    }).catch(() => null)
    if (!response) {
      errorMessage.value = text.value.networkError
      return
    }

    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload?.success) {
      errorMessage.value = payload?.code === 'AUTH_UNAVAILABLE'
        ? text.value.authUnavailable
        : readErrorMessage(payload, response.status >= 500 ? text.value.networkError : text.value.failed)
      return
    }

    const token = payload?.data?.token
    if (typeof token !== 'string' || token.trim().length === 0) {
      errorMessage.value = text.value.failed
      return
    }

    const userPayload = (payload?.data?.user ?? null) as AuthUserPayload | null
    const featurePayload = (payload?.data?.features ?? null) as AuthFeaturePayload | null
    const passwordChangeRequired = requiresPasswordChange(userPayload)

    setToken(token)
    primeSession({
      success: true,
      data: {
        user: payload?.data?.user ?? null,
        features: payload?.data?.features ?? null,
      },
    })

    persistAuthContext(
      userPayload,
      featurePayload,
    )

    if (passwordChangeRequired) {
      await router.replace(ROUTE_PATHS.FORCE_PASSWORD_CHANGE)
      return
    }

    await loadProductFeatures(true, { skipSessionProbe: true })

    const redirect = normalizePostLoginRedirect(route.query.redirect)
    await router.replace(redirect || resolveHomePath())
  } catch {
    errorMessage.value = text.value.networkError
    clearStoredAuthState()
  } finally {
    submitting.value = false
  }
}

async function probeDingTalkLogin(): Promise<DingTalkRuntimeStatus | null> {
  dingtalkStatus.value = null
  try {
    const response = await apiFetch('/api/auth/dingtalk/launch?probe=1', {
      method: 'GET',
      suppressUnauthorizedRedirect: true,
    })
    const payload = await response.json().catch(() => null)
    const status = (payload?.data ?? null) as DingTalkRuntimeStatus | null
    dingtalkAvailable.value = response.ok && payload?.success === true && status?.available === true
    dingtalkStatus.value = response.ok && payload?.success === true
      ? status ?? { available: false }
      : { available: false }
    return status
  } catch {
    dingtalkAvailable.value = false
    dingtalkStatus.value = { available: false }
    return null
  }
}

// E2b (e2-container-shell design-lock §2 E2b): auto 免登 inside a DingTalk
// container. FAIL-SOFT — any failure leaves the normal login UI in place.
async function attemptContainerLogin(corpId?: string): Promise<boolean> {
  try {
    await ensureDingTalkJsApi()
    const authCode = await requestContainerAuthCode(corpId)
    const response = await apiFetch('/api/auth/login/dingtalk/container', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authCode }),
      suppressUnauthorizedRedirect: true,
    })
    const payload = await response.json().catch(() => null)
    if (response.status === 403) accessDenied.value = true
    if (!response.ok || !payload?.success) return false
    const token = payload?.data?.token
    if (typeof token !== 'string' || token.trim().length === 0) return false
    const userPayload = (payload?.data?.user ?? null) as AuthUserPayload | null
    const featurePayload = (payload?.data?.features ?? null) as AuthFeaturePayload | null
    setToken(token)
    primeSession({ success: true, data: { user: userPayload, features: featurePayload } })
    persistAuthContext(userPayload, featurePayload)
    await loadProductFeatures(true, { skipSessionProbe: true })
    await router.replace(normalizePostLoginRedirect(route.query.redirect) || resolveHomePath())
    return true
  } catch {
    return false
  }
}

async function bootstrapLogin(): Promise<void> {
  const status = await probeDingTalkLogin()
  if (!isDingTalkContainer() || hasExplicitLogout()) return
  const existing = getToken()
  if (typeof existing === 'string' && existing.trim().length > 0) return
  containerLoginInProgress.value = true
  try {
    await attemptContainerLogin(typeof status?.corpId === 'string' ? status.corpId : undefined)
  } finally {
    containerLoginInProgress.value = false
  }
}

async function onLaunchDingTalk(): Promise<void> {
  dingtalkErrorMessage.value = ''
  dingtalkSubmitting.value = true

  try {
    const redirectPath = normalizePostLoginRedirect(route.query.redirect)
    const query = redirectPath ? `?redirect=${encodeURIComponent(redirectPath)}` : ''
    const response = await apiFetch(`/api/auth/dingtalk/launch${query}`, {
      method: 'GET',
      suppressUnauthorizedRedirect: true,
    })
    const payload = await response.json().catch(() => null)

    if (!response.ok || !payload?.success) {
      dingtalkErrorMessage.value = readErrorMessage(payload, text.value.dingtalkUnavailable)
      return
    }

    const launchUrl = typeof payload?.data?.url === 'string' ? payload.data.url : ''
    if (!launchUrl) {
      dingtalkErrorMessage.value = text.value.dingtalkMissingUrl
      return
    }

    window.location.href = launchUrl
  } catch (error) {
    dingtalkErrorMessage.value = readErrorMessage(error, text.value.dingtalkUnavailable)
  } finally {
    dingtalkSubmitting.value = false
  }
}

onMounted(() => {
  void bootstrapLogin()
})
</script>

<style scoped>
.login-page {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
  background: linear-gradient(160deg, #f3f6fb 0%, #eef5ff 40%, #f9fcff 100%);
}

.login-card {
  width: min(420px, 100%);
  border-radius: 14px;
  border: 1px solid #dfe7f4;
  background: #fff;
  box-shadow: 0 12px 28px rgba(15, 35, 95, 0.08);
  padding: 24px;
  display: grid;
  gap: 18px;
}

.login-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.login-header__content {
  display: grid;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.login-header h1 {
  font-size: 24px;
  line-height: 1.2;
  color: #123154;
}

.login-header p {
  font-size: 14px;
  color: #5f7088;
}

.login-locale {
  display: inline-grid;
  gap: 4px;
  justify-items: end;
  flex: 0 0 auto;
}

.login-locale__label {
  font-size: 12px;
  color: #64748b;
}

.login-locale__select {
  min-width: 120px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 6px 8px;
  font-size: 13px;
  color: #334155;
  background: #fff;
}

.login-locale__select:focus {
  outline: none;
  border-color: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.16);
}

.login-form {
  display: grid;
  gap: 14px;
}

.login-field {
  display: grid;
  gap: 6px;
}

.login-field span {
  font-size: 13px;
  color: #334155;
}

.login-field input {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 14px;
}

.login-field input:focus {
  outline: none;
  border-color: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.16);
}

.login-error {
  color: #c0392b;
  font-size: 13px;
}

.login-hint {
  margin: 0;
  color: #5f7088;
  font-size: 13px;
  line-height: 1.5;
}

.login-submit {
  border: none;
  border-radius: 8px;
  padding: 10px 14px;
  background: #2070d8;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.login-submit:disabled {
  opacity: 0.6;
  cursor: default;
}

.login-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  color: #6b7c93;
  font-size: 12px;
}

.login-divider::before,
.login-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: #d9e4f2;
}

.login-dingtalk {
  border: 1px solid #0089ff;
  border-radius: 8px;
  padding: 10px 14px;
  background: #f3f9ff;
  color: #0067c7;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.login-dingtalk:disabled {
  opacity: 0.6;
  cursor: default;
}

@media (max-width: 400px) {
  .login-page,
  .login-card {
    padding: 16px;
  }

  .login-locale__select,
  .login-field input {
    min-width: 0;
  }
}
</style>
