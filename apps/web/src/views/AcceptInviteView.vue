<template>
  <section class="invite-page">
    <div class="invite-card">
      <template v-if="loadingPreview">
        <h1>邀请处理中</h1>
        <p class="invite-subtitle">正在校验邀请链接，请稍候。</p>
      </template>

      <template v-else-if="loginRequired && preview">
        <h1>密码已设置</h1>
        <p class="invite-subtitle">没能自动进入系统。请点「前往登录」，用邮箱 {{ preview.user.email }} 和新密码登录。</p>
        <a :href="preview.onboarding.loginUrl">前往登录</a>
      </template>

      <template v-else-if="preview">
        <h1>{{ preview.onboarding.welcomeTitle || '欢迎加入 MetaSheet' }}</h1>
        <p class="invite-subtitle">
          账号 {{ preview.user.email }} 已准备就绪。请设置首次登录密码并完成初始化。
        </p>

        <div class="invite-summary">
          <div>
            <strong>推荐入口</strong>
            <span>{{ preview.onboarding.homePath }}</span>
          </div>
          <div>
            <strong>登录入口</strong>
            <span>{{ preview.onboarding.loginUrl }}</span>
          </div>
        </div>

        <div v-if="preview.onboarding.checklist.length" class="invite-checklist">
          <strong>首次登录检查项</strong>
          <ul>
            <li v-for="item in preview.onboarding.checklist" :key="item">{{ item }}</li>
          </ul>
        </div>

        <form class="invite-form" @submit.prevent="void submit()">
          <label class="invite-field">
            <span>姓名</span>
            <input
              v-model.trim="name"
              type="text"
              autocomplete="name"
              placeholder="可选：首次登录时补充姓名"
            />
          </label>

          <label class="invite-field">
            <span>新密码</span>
            <input
              id="invite-new-password"
              v-model="password"
              type="password"
              autocomplete="new-password"
              aria-describedby="invite-password-requirements"
              placeholder="至少 8 位，包含大小写字母和数字"
              required
            />
          </label>

          <div id="invite-password-requirements" class="invite-password-requirements" data-testid="password-requirements">
            <strong>{{ passwordRequirementCopy.title }}</strong>
            <ul>
              <li v-for="item in passwordRequirementCopy.items" :key="item">{{ item }}</li>
            </ul>
          </div>

          <label class="invite-field">
            <span>确认密码</span>
            <input
              v-model="confirmPassword"
              type="password"
              autocomplete="new-password"
              placeholder="再次输入密码"
              required
            />
          </label>

          <button class="invite-submit" type="submit" :disabled="submitting">
            {{ submitting ? '提交中...' : '完成初始化并登录' }}
          </button>
        </form>
      </template>

      <template v-else>
        <h1>{{ linkProblem.title }}</h1>
        <p class="invite-subtitle" data-testid="invite-link-problem">{{ linkProblem.text }}</p>
        <a v-if="linkProblem.signIn" :href="signInUrl">前往登录</a>
      </template>

      <p v-if="error" class="invite-error">
        {{ error }}
        <a v-if="error === OUTCOME_UNKNOWN" :href="signInUrl">前往登录</a>
      </p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../composables/useAuth'
import { useFeatureFlags } from '../stores/featureFlags'
import { ROUTE_PATHS } from '../router/types'
import { getApiBase } from '../utils/api'
import { describePasswordPolicyReasons } from '../utils/createUserValidationCopy'
import { getPasswordRequirementCopy } from '../utils/passwordRequirements'

type InvitePreview = {
  user: {
    id: string
    email: string
    name: string | null
    isActive: boolean
  }
  onboarding: {
    presetId: string | null
    productMode: 'platform' | 'attendance' | 'plm-workbench'
    homePath: string
    loginPath: string
    loginUrl: string
    acceptInvitePath: string
    acceptInviteUrl: string
    welcomeTitle: string
    checklist: string[]
    inviteMessage: string
  }
}

const route = useRoute()
const router = useRouter()
const flags = useFeatureFlags()
const { setToken, primeSession } = useAuth()

const loadingPreview = ref(true)
const submitting = ref(false)
const loginRequired = ref(false)
const error = ref('')
const preview = ref<InvitePreview | null>(null)
const name = ref('')
const password = ref('')
const confirmPassword = ref('')
const passwordRequirementCopy = getPasswordRequirementCopy('zh')
const signInUrl = router.resolve(ROUTE_PATHS.LOGIN).href

// The server's sentences are English and for logs: this page reads only its status, codes and reasons.
const LINK_INCOMPLETE = { title: '邀请无效', text: '邀请链接不完整。请重新复制整个链接，或联系管理员重新发送。', signIn: false }
const LINK_INVALID = { title: '邀请无效', text: '这个邀请链接已失效或不完整。如果您已经设置过密码，请直接登录；没有的话，请联系管理员重新发送邀请。', signIn: true }
const LINK_NO_ACCOUNT = { title: '找不到受邀的账号', text: '这个账号可能已被删除。请联系管理员核对后，重新发送邀请。', signIn: false }
const LINK_CLOSED = { title: '这个邀请链接不能再用了', text: '如果您用它设置过密码，请直接登录；没有的话，请联系管理员重新发送邀请。', signIn: true }
const LINK_UNCHECKED = { title: '暂时打不开邀请', text: '没能核对这个邀请链接，链接本身可能没有问题。请稍后刷新页面再试。', signIn: false }
const OUTCOME_UNKNOWN = '不确定密码有没有设置成功。请先用新密码登录试试；登录不了，再回到这里重试。'
const LINK_PROBLEM: Record<number, typeof LINK_INVALID> = { 400: LINK_INVALID, 404: LINK_NO_ACCOUNT, 409: LINK_CLOSED }
const linkProblem = ref(LINK_INVALID)

function currentInviteToken(): string {
  const token = Array.isArray(route.query.token) ? route.query.token[0] : route.query.token
  return typeof token === 'string' ? token.trim() : ''
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>
  } catch {
    return {}
  }
}

async function loadPreview(): Promise<void> {
  loadingPreview.value = true
  error.value = ''
  preview.value = null

  const token = currentInviteToken()
  if (!token) {
    linkProblem.value = LINK_INCOMPLETE
    loadingPreview.value = false
    return
  }

  try {
    const response = await fetch(`${getApiBase()}/api/auth/invite/preview?token=${encodeURIComponent(token)}`)
    const payload = await readJson(response)
    const data = response.ok && payload.success === true && payload.data && typeof payload.data === 'object'
      ? payload.data as InvitePreview
      : null
    if (!data) {
      // Only the server's own refusal says anything about the link; a proxy's error page does not.
      linkProblem.value = (payload.success === false && LINK_PROBLEM[response.status]) || LINK_UNCHECKED
      return
    }

    preview.value = data
    name.value = data.user.name || ''
  } catch {
    linkProblem.value = LINK_UNCHECKED
  } finally {
    loadingPreview.value = false
  }
}

/** Why the password was not set, for every answer but the one that asks for an ordinary sign-in. */
function refuse(status: number, payload: Record<string, unknown>): void {
  const nested = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : {}
  const code = payload.code ?? nested.code
  const details = payload.details ?? nested.details
  const reasons = payload.reasons ?? nested.reasons
  const retryable = details && typeof details === 'object' ? (details as Record<string, unknown>).retryable : undefined
  if (Array.isArray(reasons) && reasons.length) {
    error.value = `密码不符合要求：${describePasswordPolicyReasons(reasons, 'zh', Array.isArray(details) ? details : []).join('；')}。`
  } else if (retryable === true) {
    error.value = '系统正忙，密码还没有设置。请稍后再试一次。'
  } else if (payload.success !== false || status >= 500) {
    // No readable refusal, or a failure that may have come after the password was stored.
    error.value = OUTCOME_UNKNOWN
  } else if (code === 'ACCOUNT_PENDING_ACTIVATION' || code === 'ACCOUNT_ACTIVATION_INVALID') {
    error.value = '这个账号还没有启用，暂时不能设置密码。请联系管理员。'
  } else if (LINK_PROBLEM[status] && code !== 'INVITE_TARGET_UPDATE_MISMATCH') {
    // Used, replaced or expired while the form was open: the link itself is the problem.
    linkProblem.value = LINK_PROBLEM[status]
    preview.value = null
  } else {
    error.value = '密码没有设置成功。请稍后再试；一直这样，请联系管理员。'
  }
}

async function submit(): Promise<void> {
  if (submitting.value || loginRequired.value) return
  error.value = ''

  const token = currentInviteToken()
  if (!password.value.trim() || !confirmPassword.value) {
    error.value = '请填写并确认密码。'
    return
  }

  if (password.value !== confirmPassword.value) {
    error.value = '两次输入的密码不一致。'
    return
  }
  // The server would store it without them, and the sign-in page would then refuse what was typed here.
  if (password.value !== password.value.trim()) {
    error.value = '密码的开头和结尾不能有空格。'
    return
  }

  const signInByHand = (): void => {
    loginRequired.value = true
    password.value = ''
    confirmPassword.value = ''
  }
  let accepted = false
  submitting.value = true
  try {
    const response = await fetch(`${getApiBase()}/api/auth/invite/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        password: password.value,
        name: name.value || undefined,
      }),
    })

    const payload = await readJson(response)
    const data = payload.data && typeof payload.data === 'object'
      ? payload.data as Record<string, unknown>
      : {}
    const acceptedToken = typeof data.token === 'string' ? data.token : ''

    accepted = (response.ok && payload.success === true) || payload.code === 'INVITE_ACCEPTED_LOGIN_REQUIRED'
    if (!accepted) {
      refuse(response.status, payload)
      return
    }
    if (!acceptedToken) {
      signInByHand()
      return
    }

    setToken(acceptedToken)
    primeSession({
      success: true,
      data: {
        user: data.user,
        features: data.features,
      },
    })
    await flags.loadProductFeatures(true)

    const onboarding = data.onboarding && typeof data.onboarding === 'object'
      ? data.onboarding as { homePath?: string }
      : {}
    await router.replace(onboarding.homePath || flags.resolveHomePath())
  } catch {
    if (accepted) signInByHand()
    else error.value = OUTCOME_UNKNOWN
  } finally {
    submitting.value = false
  }
}

onMounted(() => {
  void loadPreview()
})
</script>

<style scoped>
.invite-page {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
}

.invite-card {
  width: min(560px, 100%);
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 16px;
  padding: 24px;
  display: grid;
  gap: 16px;
}

.invite-card h1 {
  margin: 0;
  font-size: 24px;
}

.invite-subtitle {
  margin: 0;
  color: #6b7280;
}

.invite-summary {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.invite-summary > div,
.invite-checklist {
  border-radius: 12px;
  background: #f8fafc;
  padding: 12px 14px;
  display: grid;
  gap: 6px;
}

.invite-summary strong,
.invite-checklist strong {
  color: #111827;
}

.invite-summary span,
.invite-checklist li {
  color: #4b5563;
  font-size: 14px;
}

.invite-checklist ul {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 6px;
}

.invite-form {
  display: grid;
  gap: 12px;
}

.invite-field {
  display: grid;
  gap: 6px;
}

.invite-field span {
  font-size: 13px;
  color: #374151;
}

.invite-field input {
  height: 40px;
  border: 1px solid #d1d5db;
  border-radius: 10px;
  padding: 0 12px;
  font-size: 14px;
}

.invite-password-requirements {
  border: 1px solid #dbeafe;
  border-radius: 10px;
  background: #eff6ff;
  color: #1e3a8a;
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  font-size: 13px;
}

.invite-password-requirements ul {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 4px;
}

.invite-submit {
  height: 42px;
  border: 0;
  border-radius: 10px;
  background: #2563eb;
  color: #fff;
  cursor: pointer;
}

.invite-submit:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.invite-error {
  margin: 0;
  color: #dc2626;
  font-size: 13px;
}

@media (max-width: 720px) {
  .invite-summary {
    grid-template-columns: 1fr;
  }
}
</style>
