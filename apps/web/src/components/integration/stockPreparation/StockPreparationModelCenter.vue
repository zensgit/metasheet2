<template>
  <section class="qian-models" data-testid="qian-model-center" :aria-label="t('模型配置中心', 'Model settings')">
    <div class="qian-models__row">
      <h3>{{ t('模型连接', 'Model connections') }}</h3>
      <span class="qian-models__hint">
        {{ t('已接入', 'Ready') }} {{ ready.length }} / {{ center.models.length }}
      </span>
    </div>
    <p class="qian-models__hint">{{ t(
      '仅连接服务端预配的可信内网模型。测试使用固定样例，不发送项目数据。',
      'Only trusted internal models configured on the server can connect. Tests use a fixed example, without project data.',
    ) }}</p>
    <ul>
      <li v-for="m in ready" :key="m.id">
        <div class="qian-models__row">
          <div>
            <strong>{{ m.label }}</strong>
            <span v-if="m.id === center.settings.defaultModel" class="qian-models__badge">{{ t('默认', 'Default') }}</span>
            <p class="qian-models__hint">{{ capability(m) }}<template v-if="m.model"> · {{ m.model }}</template></p>
          </div>
          <button
            type="button" :disabled="!!working" :data-testid="'qian-test-' + m.id"
            :aria-label="t('测试连接', 'Test connection') + ' · ' + m.label" @click="run('test', m.id)"
          >{{ testing === m.id ? t('测试中…', 'Testing…') : t('测试连接', 'Test') }}</button>
        </div>
        <div role="status">
          <p v-if="testing === m.id" class="qian-models__hint">{{ t('正在等待模型响应，可能需要一分钟。', 'Waiting for the model. This can take a minute.') }}</p>
          <p v-else-if="results[m.id]" :class="results[m.id].connected ? 'qian-models__ok' : 'qian-models__error'">
            {{ results[m.id].connected ? t('连接成功', 'Connected') : t('连接失败', 'Connection failed') }}
            · {{ number(results[m.id].durationMs) }} ms
          </p>
        </div>
      </li>
    </ul>
    <details v-if="unavailable.length">
      <summary>{{ t('未接入或不可用', 'Other models') }} · {{ unavailable.map(m => m.label).join(' / ') }}</summary>
      <div v-for="m in unavailable" :key="m.id" class="qian-models__row">
        <span>{{ m.label }}</span>
        <span>{{ m.reason === 'blocked' ? t('不可用', 'Blocked') : t('等待服务端接入', 'Not configured on server') }}</span>
      </div>
    </details>
    <form novalidate @submit.prevent="run('save')">
      <h3>{{ t('模型分配', 'Model selection') }}</h3>
      <p class="qian-models__hint">{{ t(
        '保存后对所有备料项目生效。快速查询用于识别看板问题，命中规则时不调用 AI。备用模型仅接管支持的场景。',
        'Changes apply across all stock preparation projects. Quick queries identify board questions. Rule matches skip AI. Fallbacks only cover supported tasks.',
      ) }}</p>
      <div class="qian-models__grid">
        <label v-for="field in fields" :key="field.key">
          {{ field.label }}
          <select v-model="draft[field.key]" :name="field.key" :disabled="!!working || conflict">
            <option v-if="field.key !== 'defaultModel'" :value="null">
              {{ field.key === 'fallbackModel' ? t('不启用', 'Off') : t('跟随默认', 'Use default') }}
            </option>
            <option
              v-for="m in field.options" :key="m.id" :value="m.id"
              :disabled="field.key === 'fallbackModel' && overlaps(m)"
            >{{ m.label }}{{ field.key === 'fallbackModel' && overlaps(m) ? t('（已用）', ' (in use)') : '' }}</option>
          </select>
        </label>
      </div>
      <h3>{{ t('用量上限', 'Token limits') }}</h3>
      <div class="qian-models__grid">
        <label v-for="cap in caps" :key="cap.key">
          {{ cap.label }} <span class="qian-models__hint">tokens</span>
          <input
            v-model="tokens[cap.key]" type="text" inputmode="numeric" :name="cap.key" autocomplete="off"
            :disabled="!!working || conflict" :placeholder="t('继承', 'Inherit') + ' ' + number(center.limits[cap.key])"
          />
          <small>{{ t('部署上限', 'Deployment limit') }} {{ number(center.limits[cap.key]) }}</small>
        </label>
      </div>
      <p class="qian-models__hint">{{ t('按每位用户的共享 AI 用量计入，留空沿用部署上限。', 'Limits apply to each user’s shared AI usage. Leave blank to inherit deployment limits.') }}</p>
      <p v-if="validation" role="alert" class="qian-models__error">{{ validation }}</p>
      <div class="qian-models__actions">
        <button type="button" :disabled="!!working || conflict" @click="restore">{{ t('恢复默认', 'Reset defaults') }}</button>
        <button type="submit" :disabled="!!working || conflict || !dirty || !!validation">
          {{ working === 'save' ? t('正在保存…', 'Saving…') : t('保存配置', 'Save settings') }}
        </button>
      </div>
      <p v-if="dirty && !conflict" class="qian-models__hint">{{ t('还有未保存的修改，切换或关闭将丢弃。', 'Switching modes or closing discards unsaved changes.') }}</p>
      <p v-else-if="updated && !conflict" class="qian-models__hint">{{ t('上次保存', 'Last saved') }} {{ updated }}</p>
    </form>
    <p v-if="error" role="alert" class="qian-models__error">{{ error }}</p>
    <p v-else-if="saved && !dirty" role="status" class="qian-models__ok">{{ t('配置已保存', 'Settings saved') }}</p>
    <button v-if="conflict" type="button" :disabled="!!working" @click="run('refresh')">
      {{ t('放弃修改并刷新', 'Discard edits and reload') }}
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { multitableClient } from '../../../multitable/api/client'
import type { AssistantModel, AssistantModelAdmin, AssistantModelSettings, AssistantModelTest } from '../../../multitable/api/assistantModelCenter'

const props = defineProps<{ center: AssistantModelAdmin }>()
const emit = defineEmits<{
  updated: [center: AssistantModelAdmin]
  denied: []
  saving: [busy: boolean]
}>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const number = (value: number) => value.toLocaleString(locale.value)
const capability = (m: AssistantModel) => m.quick && m.chat ? t('查询和问答', 'Queries and chat')
  : m.quick ? t('仅快速查询', 'Queries only') : t('仅通用问答', 'Chat only')
const updated = computed(() => props.center.updatedAt ? new Date(props.center.updatedAt).toLocaleString(locale.value) : '')
const ready = computed(() => props.center.models.filter(m => m.ready))
const unavailable = computed(() => props.center.models.filter(m => !m.ready))
const fields = computed(() => [
  { key: 'defaultModel', label: t('默认模型', 'Default model'), options: ready.value.filter(m => m.quick && m.chat) },
  { key: 'fallbackModel', label: t('备用模型', 'Fallback model'), options: ready.value },
  { key: 'quickModel', label: t('快速查询', 'Quick queries'), options: ready.value.filter(m => m.quick) },
  { key: 'chatModel', label: t('通用问答', 'General chat'), options: ready.value.filter(m => m.chat) },
] as const)
const caps = computed(() => [
  { key: 'dailyTokens', label: t('每日', 'Daily') },
  { key: 'weeklyTokens', label: t('每周', 'Weekly') },
] as const)

const draft = ref({ ...props.center.settings })
const tokenFields = (s: AssistantModelSettings) => ({
  dailyTokens: String(s.dailyTokens ?? ''), weeklyTokens: String(s.weeklyTokens ?? ''),
})
const tokens = ref(tokenFields(props.center.settings))
const dirty = computed(() => fields.value.some(f => draft.value[f.key] !== props.center.settings[f.key])
  || caps.value.some(c => tokens.value[c.key] !== String(props.center.settings[c.key] ?? '')))
const settings = computed(() => ({
  ...draft.value,
  dailyTokens: tokens.value.dailyTokens ? Number(tokens.value.dailyTokens) : null,
  weeklyTokens: tokens.value.weeklyTokens ? Number(tokens.value.weeklyTokens) : null,
}))
function overlaps(m: AssistantModel) {
  const s = draft.value
  return (m.quick && m.id === (s.quickModel ?? s.defaultModel)) || (m.chat && m.id === (s.chatModel ?? s.defaultModel))
}
const validation = computed(() => {
  for (const field of fields.value) {
    const id = draft.value[field.key]
    if (id === null && field.key !== 'defaultModel') continue
    const model = field.options.find(m => m.id === id)
    if (!model) return t('请重新选择可用模型。', 'Choose an available model.')
    if (field.key === 'fallbackModel' && overlaps(model)) return t('备用模型不能与对应的主模型相同。', 'Choose a different fallback for the same task.')
  }
  for (const cap of caps.value) {
    const raw = tokens.value[cap.key]
    const max = Math.min(2_147_483_647, props.center.limits[cap.key])
    if (raw && (!/^[1-9]\d*$/.test(raw) || Number(raw) > max)) {
      return cap.label + t('上限须为 1 至 ', ' limit must be a whole number from 1 to ') + number(max) + t(' 的整数。', '.')
    }
  }
  const { dailyTokens, weeklyTokens } = settings.value
  if (dailyTokens && weeklyTokens && weeklyTokens < dailyTokens) return t('每周上限不能低于每日上限。', 'The weekly limit must cover the daily limit.')
  return ''
})

type Action = 'test' | 'save' | 'refresh'
const session = readAuthSessionSignature()
const working = ref<Action | null>(null)
const testing = ref('')
const results = ref<Record<string, AssistantModelTest>>({})
const error = ref('')
const conflict = ref(false)
const saved = ref(false)
let active: AbortController | undefined
onBeforeUnmount(() => active?.abort())

function resetDraft(s: AssistantModelSettings) {
  draft.value = { ...s }
  tokens.value = tokenFields(s)
  saved.value = false
  error.value = ''
}
function restore() {
  resetDraft({
    defaultModel: 'deepseek-495', quickModel: null, chatModel: null,
    fallbackModel: null, dailyTokens: null, weeklyTokens: null,
  })
}

async function run(action: Action, id = '') {
  if (working.value || (action === 'save' && (conflict.value || !dirty.value || validation.value))) return
  if (action === 'test' && !ready.value.some(m => m.id === id)) return
  if (session === 'invalid' || session !== readAuthSessionSignature()) return emit('denied')
  active = new AbortController()
  const { signal } = active
  working.value = action
  error.value = ''
  saved.value = false
  if (action === 'save') emit('saving', true)
  const timeout = setTimeout(() => active?.abort(), action === 'test' ? 75_000 : 25_000)
  try {
    if (action === 'test') {
      testing.value = id
      delete results.value[id]
      const result = await multitableClient.testAssistantModel(id, signal)
      if (signal.aborted) return
      if (session !== readAuthSessionSignature()) return emit('denied')
      results.value[id] = result
      return
    }
    const center = action === 'save'
      ? await multitableClient.saveAssistantModelCenter(props.center.revision, settings.value, signal)
      : await multitableClient.assistantModelCenter(signal)
    if (signal.aborted) return
    if (session !== readAuthSessionSignature() || !center.canManage) return emit('denied')
    emit('updated', center)
    resetDraft(center.settings)
    conflict.value = false
    saved.value = action === 'save'
    results.value = {}
  } catch (e) {
    const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
    if (session !== readAuthSessionSignature() || status === 401 || status === 403) return emit('denied')
    if (status === 409 || (action === 'save' && status !== 429)) conflict.value = true
    error.value = status === 429 ? t('请求过多或额度不足，请稍后再试。', 'Rate limit or quota reached. Try later.')
      : status === 409 ? t('配置已变更，请刷新后重试。', 'Settings changed. Reload before editing.')
        : action === 'save' ? t('保存结果未确认，请刷新核对配置。', 'Save could not be confirmed. Reload to verify.')
          : action === 'test' ? t('测试失败，请检查服务端连接。', 'Test failed. Check the server connection.')
            : t('刷新失败，请稍后重试。', 'Could not reload. Try later.')
  } finally {
    clearTimeout(timeout)
    if (action === 'save') emit('saving', false)
    testing.value = ''
    working.value = null
  }
}
</script>

<style scoped>
.qian-models { color: var(--ms-text-1); line-height: 1.5; overflow-wrap: anywhere; }
.qian-models :is(h3, p, ul) { margin: 0; }
.qian-models h3 { font-size: var(--ms-font-size-section-title); }
.qian-models p, .qian-models summary, .qian-models small { font-size: 12px; }
.qian-models :is(small, .qian-models__hint, details) { color: var(--ms-text-2); }
.qian-models__row, .qian-models__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ms-space-2);
}
.qian-models__row > div { min-width: 0; }
.qian-models__row button { flex: none; }
.qian-models ul {
  padding: 0;
  list-style: none;
  margin-block: var(--ms-space-2);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
}
.qian-models li { padding: var(--ms-space-2) var(--ms-space-3); }
.qian-models li + li { border-top: 1px solid var(--ms-border-light); }
.qian-models__badge {
  display: inline-block;
  font-size: 12px;
  margin-left: var(--ms-space-2);
  padding-inline: var(--ms-space-2);
  background: var(--ms-bg-page);
  color: var(--ms-color-primary);
  border-radius: var(--ms-radius-sm);
}
.qian-models summary { cursor: pointer; }
.qian-models details .qian-models__row { padding: var(--ms-space-1) 0; }
.qian-models form h3 { margin-top: var(--ms-space-4); }
.qian-models__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
  gap: var(--ms-space-2) var(--ms-space-3);
  margin-block: var(--ms-space-2);
}
.qian-models label { min-width: 0; }
.qian-models :is(input, select, button) {
  box-sizing: border-box;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  font: inherit;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
}
.qian-models :is(input, select) { display: block; width: 100%; margin-block: var(--ms-space-1); }
.qian-models button { cursor: pointer; }
.qian-models :disabled { opacity: .6; cursor: default; }
.qian-models :is(input, select, button, summary):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.qian-models__actions { margin: var(--ms-space-3) 0 var(--ms-space-2); flex-wrap: wrap; }
.qian-models button[type="submit"] { background: var(--ms-color-primary); border-color: var(--ms-color-primary); color: white; }
.qian-models .qian-models__ok { color: var(--ms-color-success); }
.qian-models .qian-models__error { color: var(--ms-color-danger); }
</style>
