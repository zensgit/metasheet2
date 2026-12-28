<template>
  <section class="qian-chat" data-testid="qian-chat" :aria-label="t('通用问答', 'General chat')">
    <section v-if="disabled" class="qian-chat__empty">
      <strong>{{ t('还没有可用的问答模型', 'No chat model available') }}</strong>
      <p>{{ t('看板常用问题仍可使用。', 'You can still use the common board questions.') }}</p>
      <template v-if="canManage">
        <p>{{ t('请添加或选择可用的通用问答模型，并保存配置。', 'Add or choose an available chat model and save the settings.') }}</p>
        <button type="button" @click="emit('configure')">{{ t('去配置模型', 'Configure a model') }}</button>
      </template>
      <p v-else>{{ t('请联系本企业管理员配置模型。', 'Contact your organization administrator to configure a model.') }}</p>
    </section>
    <template v-else>
      <div class="qian-chat__bar">
        <div>
          <strong v-if="loading" role="status">{{ t('正在加载模型配置，可以先输入问题。', 'Loading model settings. You can draft your question now.') }}</strong>
          <strong v-else>{{ modelLabel || t('模型信息暂不可用', 'Model details unavailable') }}</strong>
          <p v-if="fallbackLabel" class="qian-chat__hint">{{ t('可用备用模型', 'Fallback model') }} · {{ fallbackLabel }}</p>
        </div>
        <button type="button" :disabled="!draft && !turns.length && !pending && !error" @click="clear">
          {{ t('清空对话', 'Clear chat') }}
        </button>
      </div>
      <p class="qian-chat__hint">
        {{ t('可解释概念、起草文案。模型看不到看板数据，也不会执行操作。请勿输入客户资料或凭据。',
          'Ask for explanations or drafts. The model cannot see board data or perform actions. Avoid customer data and credentials.') }}
      </p>
      <p v-if="!loading" class="qian-chat__hint">
        {{ cloudModelId && !cloudHistory ? t('公网模型仅接收本次问题，不附带历史对话。', 'Public chat sends only this question. Previous messages stay here.')
          : t('追问会附上最近 3 轮对话。切换功能或关闭面板时清空。', 'Follow-ups include the last 3 exchanges. Switching modes or closing clears this chat.') }}
      </p>
      <div v-if="turns.length" class="qian-chat__log" role="log" :aria-label="t('本次对话', 'Conversation')">
        <article v-for="(turn, i) in turns" :key="i">
          <p class="qian-chat__question">{{ turn.question }}</p>
          <strong>{{ t('小千', 'Qian') }}</strong>
          <p class="qian-chat__answer" data-testid="chat-answer">{{ turn.answer }}</p>
        </article>
      </div>
      <form class="qian-chat__form" @submit.prevent="send">
        <label>
          {{ turns.length && (!cloudModelId || cloudHistory) ? t('继续追问', 'Follow up') : t('输入问题', 'Your question') }}
          <textarea
            ref="editor" v-model="draft" rows="3" maxlength="400" :readonly="pending"
            :placeholder="t('例如，BOM 改版是什么意思？', 'For example, what is a BOM revision?')"
            @keydown.enter="enter" @input="error = ''; consent = false"
          />
        </label>
        <label v-if="cloudModelId" class="qian-chat__consent">
          <input v-model="consent" type="checkbox" :disabled="pending || !draft.trim()" />
          <span>
            {{ t('同意将本次问题', 'Send my question') }}{{ cloudHistory && turns.length
              ? t('和最近 ' + Math.min(3, turns.length) + ' 轮对话', ' and the last ' + Math.min(3, turns.length) + ' exchange(s)') : '' }}{{ t('发送给公网模型', ' to the public model') }}
            <strong>{{ modelLabel }} · {{ cloudHost }}</strong>
          </span>
        </label>
        <div class="qian-chat__bar">
          <span>{{ draft.length }} / 400</span>
          <button type="submit" :disabled="loading || pending || !draft.trim() || draft.length > 400 || (!!cloudModelId && !consent)">
            {{ pending ? t('等待回复…', 'Waiting…') : t('发送', 'Send') }}
          </button>
        </div>
        <p role="status">
          <template v-if="pending">
            {{ t('小千正在思考，有时需要几分钟。清空对话即可停止等待。', 'Qian is thinking. This can take a few minutes. Clear the chat to stop waiting.') }}
          </template>
          <template v-else>{{ error }}</template>
        </p>
      </form>
    </template>
  </section>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { useLocale } from '../../../composables/useLocale'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { multitableClient } from '../../../multitable/api/client'

const props = defineProps<{
  prefill: string
  modelLabel?: string
  loading?: boolean
  disabled?: boolean
  canManage?: boolean
  cloudModelId?: string
  cloudHost?: string
  cloudHistory?: boolean
  fallbackLabel?: string | null
  sheetId: string
  checkAccess: (signal: AbortSignal) => Promise<string | null>
}>()
const emit = defineEmits<{ configure: [] }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const draft = ref(props.prefill)
useWorkbenchDraft(() => !!draft.value.trim())
const turns = shallowRef<{ question: string; answer: string }[]>([])
const editor = ref<HTMLTextAreaElement | null>(null)
const pending = ref(false)
const consent = ref(false)
const error = ref('')
const session = readAuthSessionSignature()
let tenant: string | null = null
let active: AbortController | null = null

onMounted(() => editor.value?.focus())
onBeforeUnmount(() => active?.abort())

watch(() => [props.cloudModelId, props.cloudHost, props.modelLabel, props.cloudHistory, props.disabled, props.sheetId], () => {
  consent.value = false
  if (active || turns.value.length) clear()
}, { flush: 'sync' })

function clear() {
  consent.value = false
  active?.abort()
  active = null
  pending.value = false
  draft.value = ''
  error.value = ''
  turns.value = []
  tenant = null
}

function deny() {
  clear()
  error.value = t('已清空对话，请检查项目权限并重新打开小千。', 'Chat cleared. Check project access and reopen Qian.')
}

function enter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void send()
}

async function send() {
  const question = draft.value.trim()
  const cloudModelId = props.cloudModelId
  if (props.loading || props.disabled || pending.value || !question || draft.value.length > 400 || (cloudModelId && (!consent.value || !props.cloudHost))) return
  consent.value = false
  if (session === 'invalid' || session !== readAuthSessionSignature()) return deny()
  const controller = new AbortController()
  const { signal } = controller
  const sheetId = props.sheetId
  active = controller
  pending.value = true
  error.value = ''
  const timeout = setTimeout(() => {
    controller.abort()
    pending.value = false
    error.value = t('等待超时，问题已保留，请稍后重试。', 'Timed out. Your question is still here. Try again later.')
  }, 255_000)
  signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
  try {
    const before = await props.checkAccess(signal)
    if (signal.aborted) return
    if (!before || (tenant && tenant !== before) || session !== readAuthSessionSignature()) return deny()
    const reply = await multitableClient.chatStockPreparationAssistant(
      sheetId, question, cloudModelId && !props.cloudHistory ? [] : turns.value.slice(-3), signal, cloudModelId,
    )
    if (signal.aborted) return
    const after = await props.checkAccess(signal)
    if (signal.aborted) return
    if (after !== before || session !== readAuthSessionSignature() || props.sheetId !== sheetId) return deny()
    if (reply?.available !== true || typeof reply.answer !== 'string' || !reply.answer.trim() || reply.answer.length > 1200) {
      error.value = t('暂时无法回答，问题已保留，请稍后重试。', 'No answer available. Your question is still here. Try again later.')
      return
    }
    tenant = before
    turns.value = [...turns.value, { question, answer: reply.answer.trim() }]
    draft.value = ''
    await nextTick()
    editor.value?.scrollIntoView?.({ block: 'nearest' })
  } catch (e) {
    if (signal.aborted) return
    const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
    if (session !== readAuthSessionSignature()) return deny()
    if (status === 404 && e && typeof e === 'object' && 'code' in e && e.code === 'CHAT_EXPIRED') {
      error.value = t('本次回复已过期，问题已保留，可重新发送。', 'The reply expired. You can send your question again.')
      return
    }
    if (status === 409) {
      clear()
      error.value = t('模型配置已变更，请重新打开小千。', 'Model settings changed. Reopen Qian.')
      return
    }
    if (status === 401 || status === 403 || status === 404) return deny()
    if (status === 400) {
      error.value = t('请检查问题和对话中是否包含敏感内容，修改或清空后再试。', 'Check the conversation for sensitive details. Edit your question or clear the chat before retrying.')
      return
    }
    error.value = status === 429
      ? t('请求过多或额度不足，请稍后重试。', 'Rate limit or quota reached. Try again later.')
      : t('暂时无法回答，问题已保留，请稍后重试。', 'No answer available. Your question is still here. Try again later.')
  } finally {
    clearTimeout(timeout)
    if (active === controller) {
      pending.value = false
      active = null
    }
  }
}
</script>

<style scoped>
.qian-chat { line-height: 1.55; overflow-wrap: anywhere; }
.qian-chat__consent input[type=checkbox] { width: 16px; height: 16px; flex: 0 0 16px; margin: 2px 0; padding: 0; }
.qian-chat__consent { display: flex; align-items: flex-start; overflow-wrap: anywhere; gap: 6px; margin-block: 8px; }
.qian-chat__empty { margin-block: 16px; }
.qian-chat__bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.qian-chat__hint, .qian-chat__form span { color: var(--ms-text-2); font-size: 12px; }
.qian-chat p { margin: 6px 0; }
.qian-chat__log { margin-block: 16px; }
.qian-chat__question, .qian-chat__answer { white-space: pre-wrap; }
.qian-chat .qian-chat__question {
  margin: 16px 0 12px auto;
  padding: 8px 12px;
  border-radius: 12px 12px 2px 12px;
  background: var(--ms-bg-page);
  width: fit-content;
  max-width: 90%;
  box-sizing: border-box;
}
.qian-chat__form { margin-top: 16px; }
.qian-chat textarea, .qian-chat button {
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  padding: 8px 12px;
  font: inherit;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
}
.qian-chat textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
  margin: 6px 0;
  resize: vertical;
}
.qian-chat button { cursor: pointer; }
.qian-chat button[type="submit"] { background: var(--ms-color-primary); border-color: var(--ms-color-primary); color: white; }
.qian-chat button:disabled { opacity: .55; cursor: default; }
.qian-chat :is(button, textarea):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
</style>
