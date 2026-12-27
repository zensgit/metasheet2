<template>
  <section class="card-decision" data-testid="card-decision-page">
    <div v-if="loading" v-loading="true" class="card-decision__loading" />

    <template v-else-if="loadError">
      <el-alert
        :title="outcomeNote === 'unconfirmed' ? t.decisionOutcomeUnconfirmed : loadError"
        :description="outcomeNote === 'unconfirmed' ? loadError : undefined"
        type="error"
        show-icon
        :closable="false"
        data-testid="card-decision-load-error"
      />
      <el-button
        v-if="canRetrySummaryRead || loadErrorKey === 'identityUnavailable'"
        type="primary"
        size="large"
        class="card-decision__retry"
        data-testid="card-decision-retry"
        @click="retryCurrentDelivery"
      >
        {{ t.retry }}
      </el-button>
    </template>

    <div v-else-if="needsLogin" class="card-decision__login" data-testid="card-decision-login">
      <p class="card-decision__meta">{{ launchMessage || t[loginPromptKey] }}</p>
      <el-button type="primary" size="large" data-testid="card-decision-launch" :disabled="launching" @click="startDingTalkLaunch('manual')">
        {{ t.loginWithDingTalk }}
      </el-button>
    </div>

    <template v-else-if="summary">
      <header class="card-decision__header">
        <h1 data-testid="card-decision-title">{{ summary.approval.title ?? t.titleFallback }}</h1>
        <p v-if="summary.approval.requestNo" class="card-decision__meta">{{ t.requestNo }}{{ summary.approval.requestNo }}</p>
        <p class="card-decision__meta">{{ t.node }}<code class="card-decision__code">{{ summary.nodeKey }}</code></p>
      </header>

      <!-- Terminal / stale states render the REAL ledger state instead of dead buttons. -->
      <el-alert
        v-if="!summary.actionable"
        :title="staleTitle"
        :type="summary.cardState === 'acted' ? 'success' : 'info'"
        show-icon
        :closable="false"
        data-testid="card-decision-stale"
      />

      <el-alert
        v-else-if="attendanceOnly"
        :title="t.handleInAttendance"
        type="info"
        show-icon
        :closable="false"
        data-testid="card-decision-attendance"
      />

      <template v-else>
        <el-alert
          v-if="outcomeNote === 'pending'"
          :title="t.decisionOutcomePending"
          type="info"
          show-icon
          :closable="false"
        />
        <el-alert
          v-if="!summary.viewerIsRecipient"
          :title="t.notRecipient"
          type="warning"
          show-icon
          :closable="false"
        />
        <div class="card-decision__comment">
          <label class="card-decision__label" for="card-decision-comment">
            {{ t.commentLabel }}<span v-if="cardCommentRequired === 'always'">{{ t.commentRequired }}</span><span v-else-if="cardCommentRequired === 'reject_only'">{{ t.commentRequiredOnReject }}</span>
          </label>
          <el-input
            :model-value="comment"
            @update:model-value="summary?.actionable && (comment = $event)"
            type="textarea"
            :rows="3"
            id="card-decision-comment"
            :placeholder="t.commentPlaceholder"
            data-testid="card-decision-comment"
          />
        </div>
        <el-alert
          v-if="submitError"
          :title="submitError"
          type="error"
          show-icon
          :closable="false"
          data-testid="card-decision-submit-error"
        />
        <div class="card-decision__actions">
          <el-button
            type="success"
            size="large"
            :loading="submitting === 'approve'"
            :disabled="centralCancelRoundDecisionUnsupported || submitting !== '' || approveBlocked"
            data-testid="card-decision-approve"
            @click="submit('approve')"
          >
            {{ t.approve }}
          </el-button>
          <el-button
            type="danger"
            size="large"
            :loading="submitting === 'reject'"
            :disabled="centralCancelRoundDecisionUnsupported || submitting !== '' || rejectBlocked"
            data-testid="card-decision-reject"
            @click="submit('reject')"
          >
            {{ t.reject }}
          </el-button>
        </div>
        <p v-if="rejectBlocked" class="card-decision__hint" data-testid="card-decision-reject-hint">
          {{ t.rejectHint }}
        </p>
        <p v-if="approveBlocked" class="card-decision__hint" data-testid="card-decision-approve-hint">
          {{ t.approveHint }}
        </p>
      </template>
    </template>
  </section>
</template>

<script lang="ts">
// In-flight decisions can outlive this page. Share only completion, never a previous summary.
const pendingDecisions = new Set<{ id: string; session: string; done: Promise<void> }>()
</script>

<script setup lang="ts">
// A-3 (one-tap lock #3594 §5): minimal mobile decision page for the DingTalk approval card.
// Deep link carries ONLY ?d=<deliveryId>&t=<HMAC token>; the page resolves everything through the
// card-delivery endpoints (cardDecision.ts) and MUST NOT call the raw per-instance action route —
// direct calls would bypass the ledger card_state writeback + channel attribution (tripwire spec).
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED,
  fetchApprovalCardSummary,
  launchDingTalkLoginForDecision,
  submitApprovalCardDecision,
  UnreadableApprovalCardSummary,
  type ApprovalCardActionError,
  type ApprovalCardSummary,
} from '../../approvals/cardDecision'
import { useAuth } from '../../composables/useAuth'
import { onAuthPrincipalChange, readAuthSessionSignature } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { isGatewayInterferenceError, isNetworkUnavailableError } from '../../utils/networkErrors'
import { CARD_EN, CARD_ZH, type CardOwnErrorKey } from './approvalCardDecisionLabels'

const route = useRoute()
const auth = useAuth()
// Each visit owns its async work, even when navigation returns to the same link (A → B → A).
let cardVisit = 0
onBeforeUnmount(() => { cardVisit++ })

// O-8 / F8-1: this page follows the shell locale (module-scope `useLocale()` singleton); its copy
// lives in approvalCardDecisionLabels.ts. Its own error copy is kept as a label KEY (a server
// message is kept verbatim except for the central cancel-round refusal), so locale switches re-render it.
const { isZh } = useLocale()
const t = computed(() => (isZh.value ? CARD_ZH : CARD_EN))

const loading = ref(true)
const loadErrorKey = ref<CardOwnErrorKey | ''>('')
const loadErrorServerMessage = ref('')
const loadError = computed(() =>
  loadErrorServerMessage.value || (loadErrorKey.value ? t.value[loadErrorKey.value] : ''),
)
const canRetrySummaryRead = ref(false)
const attendanceOnly = ref(false)
const outcomeNote = ref<'unconfirmed' | 'pending' | null>(null)
// Lock §5: unauthenticated deep link auto-launches DingTalk OAuth ONCE per delivery; a bounce-back
// still unauthenticated (cancelled/failed OAuth) renders a manual retry button instead of looping.
const needsLogin = ref(false)
let loginSession = ''
let pendingLoginVisit: number | null = null
const loginPromptKey = ref<'loginRequired' | 'sessionExpired'>('loginRequired')
const launchMessage = ref('')
const launching = ref(false)
const summary = ref<ApprovalCardSummary | null>(null)
let summarySession = ''
const comment = ref('')
const submitting = ref<'' | 'approve' | 'reject'>('')
const submitErrorKey = ref<CardOwnErrorKey | ''>('')
const submitErrorServerMessage = ref('')
const centralCancelRoundDecisionUnsupported = computed(() => submitErrorKey.value === 'centralCancelRoundDecisionUnsupported')
const submitError = computed(() =>
  submitErrorServerMessage.value || (submitErrorKey.value ? t.value[submitErrorKey.value] : ''),
)

const deliveryId = computed(() => (typeof route.query.d === 'string' ? route.query.d : ''))
const token = computed(() => (typeof route.query.t === 'string' ? route.query.t : ''))

// Lock-5 §1.3 / gate CR-3 — both sides now derive from the EFFECTIVE node requirement the server
// resolved at THIS delivery's node (it joins the frozen runtime graph for exactly this). The
// three-valued field is optional so an older server degrades to the shipped reject-only reading.
const cardCommentRequired = computed<'never' | 'reject_only' | 'always'>(() => {
  const resolved = summary.value?.approval.commentRequired
  if (resolved) return resolved
  return (summary.value?.approval.rejectCommentRequired ?? true) ? 'reject_only' : 'never'
})
const rejectBlocked = computed(() =>
  cardCommentRequired.value !== 'never' && comment.value.trim().length === 0,
)
const approveBlocked = computed(() =>
  cardCommentRequired.value === 'always' && comment.value.trim().length === 0,
)

const staleTitle = computed(() => {
  const s = summary.value
  if (!s) return ''
  if (s.cardState === 'acted') {
    const acted = s.actedAction === 'approve' ? t.value.approve : s.actedAction === 'reject' ? t.value.reject : s.actedAction ?? ''
    return isZh.value ? `该待办已处理（${acted}）。` : `This task has already been handled (${acted}).`
  }
  if (s.approval.status !== 'pending') return t.value.staleClosed
  // outcome_unknown deliberately NOT here (PR #4046 Phase B): such a card MAY have been
  // delivered, so while its instance is pending the server marks it actionable and this stale
  // branch never renders; if it is non-actionable for another reason the generic 已流转 message
  // below is the accurate one — not "未成功投递".
  if (s.sendStatus === 'pending' || s.sendStatus === 'failed') return t.value.staleUndelivered
  if (s.cardState === 'expired') return t.value.staleExpired
  return t.value.staleMoved
})

function cardErrorOf(error: unknown): ApprovalCardActionError | null {
  const holder = error as { cardError?: ApprovalCardActionError }
  return holder?.cardError ?? null
}

function isMissingDelivery(cardError: ApprovalCardActionError | null): boolean {
  return cardError?.status === 404 && cardError.code === 'APPROVAL_CARD_DELIVERY_NOT_FOUND'
}

function outcomeMayBeUnknown(error: unknown, cardError: ApprovalCardActionError | null): boolean {
  const status = cardError?.status ?? 0
  // A gateway-intercepted request (#6867: reset, or the server's answer replaced by a gateway page)
  // never delivered a readable answer either, so the service may still have committed it.
  return isNetworkUnavailableError(error) || isGatewayInterferenceError(error)
    || error instanceof UnreadableApprovalCardSummary
    || status === 408 || status >= 500
}

function clearCard(): void {
  attendanceOnly.value = false
  summary.value = null
  summarySession = ''
  loginSession = ''
  comment.value = ''
  outcomeNote.value = null
  submitErrorKey.value = ''
  submitErrorServerMessage.value = ''
  loadErrorServerMessage.value = ''
  launchMessage.value = ''
}

function handleExpiredSession(clearCachedToken = true): void {
  // A manual reread may finish before an obsolete sign-in request settles.
  if (launching.value) {
    launching.value = false
    cardVisit++
  }
  clearCard()
  // apiFetch clears only the credential it sent. A newer sign-in can read this card on demand.
  if (auth.getToken()) {
    needsLogin.value = false
    loadErrorKey.value = 'sessionChanged'
    canRetrySummaryRead.value = true
    return
  }
  if (clearCachedToken) auth.clearToken()
  loadErrorKey.value = ''
  canRetrySummaryRead.value = false
  loginSession = readAuthSessionSignature()
  loginPromptKey.value = 'sessionExpired'
  needsLogin.value = true
}

function launchGuardKey(): string {
  return `approval-card-launch-attempted:${deliveryId.value}`
}

function alreadyAttempted(): boolean {
  try {
    if (window.sessionStorage.getItem(launchGuardKey()) === '1') return true
  } catch { /* check the history entry below */ }
  return window.history.state?.approvalCardLaunch === deliveryId.value
}

function rememberLaunch(): boolean {
  try {
    window.sessionStorage.setItem(launchGuardKey(), '1')
    if (window.sessionStorage.getItem(launchGuardKey()) === '1') return true
  } catch { /* an ordinary Back can recreate the page even when session storage is full */ }
  try {
    window.history.replaceState({ ...window.history.state, approvalCardLaunch: deliveryId.value }, '')
    return window.history.state?.approvalCardLaunch === deliveryId.value
  } catch {
    return false
  }
}

async function startDingTalkLaunch(source: 'auto' | 'manual'): Promise<void> {
  if (loading.value || launching.value || !deliveryId.value || !token.value) return
  const visit = cardVisit
  const requestSession = readAuthSessionSignature()
  if (requestSession !== loginSession) {
    handleExpiredSession(false)
    return
  }
  if (!rememberLaunch() && source === 'auto') {
    needsLogin.value = true
    return
  }
  launching.value = true
  launchMessage.value = ''
  const result = await launchDingTalkLoginForDecision(
    route.fullPath,
    () => visit === cardVisit && requestSession === readAuthSessionSignature(),
  )
  if (visit !== cardVisit) return
  launching.value = false
  if (requestSession !== readAuthSessionSignature()) {
    handleExpiredSession(false)
    return
  }
  if (result.ok) {
    pendingLoginVisit = visit
  } else {
    needsLogin.value = true
    launchMessage.value = result.message ?? ''
  }
}

function retryCurrentDelivery(): void {
  if (loading.value) return
  if (loadErrorKey.value === 'identityUnavailable') void load('retry')
  else if (canRetrySummaryRead.value) void readSummary()
}

async function load(reason: 'open' | 'retry' | 'return' = 'open') {
  loading.value = true
  loadErrorKey.value = ''
  loadErrorServerMessage.value = ''
  canRetrySummaryRead.value = false
  needsLogin.value = false
  if (!deliveryId.value || !token.value) {
    loading.value = false
    loadErrorKey.value = 'invalidLink'
    return
  }
  // Lock §5: session check BEFORE any api call — missing session drives the DingTalk launch flow
  // directly (never the generic /login page).
  const visit = cardVisit
  const initialToken = auth.getToken()
  const refreshIdentity = reason !== 'open'
  const cachedUserId = () => auth.getCurrentUserId(false, { cacheOnly: true }).catch(() => null)
  // A retry or a return from sign-in asks the server again, even when an identity is cached.
  let userId = refreshIdentity ? null : await cachedUserId()
  if (visit !== cardVisit) return
  if (!userId && initialToken && auth.getToken() === initialToken && (refreshIdentity || !auth.getCurrentUser())) {
    // Read the status and identity from one session check, even when the failure isn't cached.
    const { ok, status } = await auth.bootstrapSession(refreshIdentity).catch(() => ({ ok: false, status: 0 }))
    if (ok && auth.getToken() === initialToken) userId = await cachedUserId()
    if (visit !== cardVisit) return
    if (auth.getToken() === initialToken && !ok && (status === 0 || status === 408 || status === 429 || status >= 500)) {
      loadErrorKey.value = 'identityUnavailable'
      loading.value = false
      return
    }
  }
  if (!userId) {
    loading.value = false
    const currentToken = auth.getToken()
    if (currentToken && (initialToken !== currentToken || auth.getCurrentUser())) {
      handleExpiredSession()
      return
    }
    loginSession = readAuthSessionSignature()
    if (reason !== 'return' && !alreadyAttempted()) {
      await startDingTalkLaunch('auto')
      if (!needsLogin.value) return // navigating away
    } else {
      needsLogin.value = true
    }
    return
  }
  try {
    window.sessionStorage.removeItem(launchGuardKey())
  } catch { /* storage unavailable */ }
  try {
    if (window.history.state?.approvalCardLaunch === deliveryId.value) {
      // Vue Router merges its cached state on the next push. Deleting the field can revive it.
      window.history.replaceState({ ...window.history.state, approvalCardLaunch: null }, '')
    }
  } catch { /* a failed cleanup must not block the signed-in read */ }
  await readSummary()
}

async function readSummary() {
  loading.value = true
  canRetrySummaryRead.value = false
  loadErrorKey.value = ''
  loadErrorServerMessage.value = ''
  const visit = cardVisit
  const requestSession = readAuthSessionSignature()
  if (summarySession && summarySession !== requestSession) clearCard()
  try {
    // A return visit needs a fresh summary after its earlier submission settles.
    const earlier = [...pendingDecisions].find(item => item.id === deliveryId.value && item.session === requestSession)
    if (earlier) {
      await earlier.done
      if (visit !== cardVisit) return
      if (requestSession !== readAuthSessionSignature()) return handleExpiredSession()
    }
    const result = await fetchApprovalCardSummary(deliveryId.value, token.value)
    if (visit !== cardVisit) return
    if (requestSession !== readAuthSessionSignature()) {
      handleExpiredSession()
      return
    }
    summary.value = result
    summarySession = requestSession
    if (outcomeNote.value === 'unconfirmed') outcomeNote.value = summary.value.actionable ? 'pending' : null
  } catch (error) {
    if (visit !== cardVisit) return
    const cardError = cardErrorOf(error)
    if (requestSession !== readAuthSessionSignature() || cardError?.status === 401) handleExpiredSession()
    else if (isMissingDelivery(cardError)) loadErrorKey.value = 'linkExpired'
    else {
      // An initial refusal belongs to its reader even when no summary was returned.
      summarySession = requestSession
      canRetrySummaryRead.value = outcomeMayBeUnknown(error, cardError) || cardError?.status === 429
      if (cardError?.message) loadErrorServerMessage.value = cardError.message
      else loadErrorKey.value = 'loadFailed'
    }
  } finally {
    if (visit === cardVisit) loading.value = false
  }
}

async function submit(decision: 'approve' | 'reject') {
  if (!summary.value?.actionable || attendanceOnly.value || centralCancelRoundDecisionUnsupported.value) return
  if (submitting.value || loading.value || outcomeNote.value === 'unconfirmed') return
  const visit = cardVisit
  const requestSession = readAuthSessionSignature()
  if (summarySession !== requestSession) {
    handleExpiredSession()
    return
  }
  outcomeNote.value = null
  submitErrorKey.value = ''
  submitErrorServerMessage.value = ''
  submitting.value = decision
  const id = deliveryId.value
  const request = submitApprovalCardDecision(id, token.value, decision, comment.value.trim() || undefined)
  const pending = { id, session: requestSession, done: request.then(() => undefined, () => undefined) }
  pendingDecisions.add(pending)
  try {
    const result = await request
    if (visit !== cardVisit) return
    if (requestSession !== readAuthSessionSignature()) {
      handleExpiredSession()
      return
    }
    summary.value = result
  } catch (error) {
    if (visit !== cardVisit) return
    const cardError = cardErrorOf(error)
    if (requestSession !== readAuthSessionSignature() || cardError?.status === 401) {
      handleExpiredSession()
      return
    }
    if (isMissingDelivery(cardError)) {
      clearCard()
      loadErrorKey.value = 'linkExpired'
      return
    }
    // A stale/terminal response carries the REAL summary — render it instead of a dead form.
    if (cardError?.summary) {
      summary.value = cardError.summary
    } else if (outcomeMayBeUnknown(error, cardError)) {
      // The service may have committed before the response was lost. Only reread the delivery.
      outcomeNote.value = 'unconfirmed'
      await readSummary()
      return
    }
    if (cardError?.status === 409 && cardError.code === ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED) {
      if (!cardError.summary) submitErrorKey.value = 'centralCancelRoundDecisionUnsupported'
      else if (cardError.summary.actionable) attendanceOnly.value = true
      return
    }
    if (typeof cardError?.message === 'string') submitErrorServerMessage.value = cardError.message
    else submitErrorKey.value = 'submitFailed'
  } finally {
    pendingDecisions.delete(pending)
    if (visit === cardVisit) submitting.value = ''
  }
}

function noteIdleCardSession(): void {
  if (loading.value) return
  const visit = cardVisit
  const rendered = summarySession
  // The auth signal can precede the storage write in the same turn.
  queueMicrotask(() => {
    if (visit !== cardVisit || summarySession !== rendered || loading.value) return
    if (!summary.value) {
      if ((rendered && loadErrorKey.value !== 'linkExpired' && rendered !== readAuthSessionSignature())
        || (loadErrorKey.value === 'sessionChanged' && !auth.getToken())
        || ((needsLogin.value || launching.value) && loginSession !== readAuthSessionSignature())) {
        handleExpiredSession(false)
      }
      return
    }
    if (readAuthSessionSignature() === rendered) return
    if (submitting.value) {
      // A new reader must not wait for, or be updated by, the previous reader's decision.
      cardVisit++
      submitting.value = ''
    }
    if (loadErrorKey.value === 'linkExpired') {
      clearCard()
      return
    }
    handleExpiredSession(false)
  })
}

function onLaunchPageShow(event: PageTransitionEvent) {
  if (!event.persisted) return
  if (pendingLoginVisit !== cardVisit) {
    noteIdleCardSession()
    return
  }
  // Only this visit's successful navigation may resume the login flow, once.
  pendingLoginVisit = null
  if (loading.value || submitting.value || launching.value) return
  if (!auth.getToken()) {
    loginSession = readAuthSessionSignature()
    needsLogin.value = true
    return
  }
  void load('return')
}

const stopIdleSession = onAuthPrincipalChange(noteIdleCardSession)
onMounted(() => {
  window.addEventListener('pageshow', onLaunchPageShow)
  window.addEventListener('storage', noteIdleCardSession)
  window.addEventListener('focus', noteIdleCardSession)
  void load()
})
onBeforeUnmount(() => {
  stopIdleSession()
  window.removeEventListener('pageshow', onLaunchPageShow)
  window.removeEventListener('storage', noteIdleCardSession)
  window.removeEventListener('focus', noteIdleCardSession)
})
watch([deliveryId, token], () => {
  cardVisit++
  launching.value = false
  clearCard()
  submitting.value = ''
  loginPromptKey.value = 'loginRequired'
  void load()
}, { flush: 'sync' })
</script>

<style scoped>
.card-decision {
  max-width: 480px;
  margin: 0 auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.card-decision__loading {
  min-height: 200px;
}

.card-decision__retry {
  min-height: 44px;
}

.card-decision__header {
  overflow-wrap: anywhere;
}

.card-decision__header h1 {
  font-size: 18px;
  font-weight: 600;
  margin: 0 0 8px;
}

.card-decision__meta {
  color: var(--el-text-color-secondary);
  font-size: 13px;
  margin: 2px 0;
}

/* UF-8: the card-delivery summary carries only the raw nodeKey (this page deliberately has no
   template-store import — see cardDecision.ts — so there is no node name to resolve without a
   new API call, out of scope for a presentation-only slice); honest <code> fallback names it as
   a machine value instead of plain inline text (design-lock §3.5). */
.card-decision__code {
  font-family: monospace;
  font-size: 12px;
  background: var(--ms-bg-page);
  padding: 1px 4px;
  border-radius: var(--ms-radius-sm);
}

.card-decision__label {
  display: block;
  font-size: 13px;
  color: var(--el-text-color-secondary);
  margin-bottom: 6px;
}

.card-decision__actions {
  display: flex;
  gap: 12px;
  position: sticky;
  bottom: 0;
  padding: 8px 0 calc(8px + env(safe-area-inset-bottom));
  background: var(--el-bg-color);
}

.card-decision__actions .el-button {
  flex: 1;
  min-height: 44px;
}

.card-decision__hint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  margin: 0;
}
</style>
