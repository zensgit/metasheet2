<template>
  <section class="qian-models" data-testid="qian-model-center" :aria-label="t('模型配置中心', 'Model settings')">
    <p v-if="center.revision === 'initial'" class="qian-models__empty">{{ t(
      '首次保存后，企业将停用原有的本地语义识别和采购简报模型。只改用量上限或只添加连接也会生效。恢复默认或删除连接都不会重新启用原有模型。',
      'The first save stops use of the previous local models for query interpretation and purchasing briefs, even if you only change limits or add a connection. Resetting defaults or deleting connections will not reactivate them.',
    ) }}</p>
    <StockPreparationModelEditor
      v-if="editor" :revision="center.revision" :model="editor.model" :deleting="editor.deleting"
      @cancel="editor = null" @saving="emit('saving', $event)" @denied="emit('denied')"
      @updated="profileChanged" @conflict="profileConflict"
    />
    <template v-else>
      <div class="qian-models__row">
        <h3>{{ t('企业模型连接', 'Organization model connections') }}</h3>
        <button
          type="button" class="qian-models__add" data-testid="qian-add-model" :disabled="locked || full"
          @click="edit(null)"
        >{{ t('添加模型', 'Add model') }}</button>
      </div>
      <p v-if="!connections.length" class="qian-models__empty">
        {{ t('尚未配置企业模型。添加兼容 OpenAI 的服务和 API Key，再为本企业分配模型。看板常用问题仍可使用。',
          'No organization model configured. Add an OpenAI-compatible service and API key, then assign the model. Common board questions still work.') }}
      </p>
      <p v-else class="qian-models__hint">
        {{ t('测试连接只发送固定样例，可能产生费用。分配前请核对服务商和授权范围。', 'Tests send a fixed sample and may incur charges. Check the provider and permissions before assignment.') }}
      </p>
      <p v-if="full" class="qian-models__hint">{{ t('企业最多可添加 12 个模型。', 'An organization can have up to 12 models.') }}</p>
      <p v-if="notice" role="status" class="qian-models__ok">{{ notice }}</p>
      <p v-if="dirty" class="qian-models__hint">{{ t('请先保存分配或放弃修改，再管理模型。', 'Save or discard pending assignments before managing models.') }}</p>
      <template v-for="group in groups" :key="group.kind">
        <template v-if="group.models.length">
          <h4 v-if="group.kind === 'trial'">{{ t('个人专属试用', 'Personal trial') }}</h4>
          <p v-if="group.kind === 'trial'" class="qian-models__hint">{{ t(
            '仅你的测试账号可使用，不能分配给企业成员。',
            'Available only to your test account. These models cannot be assigned to other members.',
          ) }}</p>
          <ul>
            <li v-for="m in group.models" :key="m.id">
              <div class="qian-models__row">
                <div>
                  <strong>{{ m.label }}</strong>
                  <span v-if="m.id === center.settings.defaultModel" class="qian-models__badge">{{ t('默认', 'Default') }}</span>
                  <p class="qian-models__hint">{{ capability(m) }}<template v-if="m.model"> · {{ m.model }}</template></p>
                </div>
                <button
                  v-if="m.ready" type="button" :disabled="!!working || conflict" :data-testid="'qian-test-' + m.id"
                  :aria-label="t('测试连接', 'Test connection') + ' · ' + m.label" @click="run('test', m.id)"
                >{{ testing === m.id ? t('测试中…', 'Testing…') : t('测试连接', 'Test') }}</button>
              </div>
              <div v-if="m.custom" class="qian-models__row">
                <span class="qian-models__hint">{{ scopeLabel(m.custom.scope) }} · {{ m.custom.timeoutSeconds }} s · {{ t('密钥已配置', 'Key saved') }}</span>
                <div class="qian-models__links">
                  <button
                    type="button" :disabled="locked || assigned(m.id)" :aria-label="t('编辑', 'Edit') + ' · ' + m.label"
                    :data-testid="'qian-edit-' + m.id" @click="edit(m)">{{ t('编辑', 'Edit') }}</button>
                  <button
                    type="button" :disabled="locked || assigned(m.id)" :aria-label="t('删除', 'Delete') + ' · ' + m.label"
                    :data-testid="'qian-delete-' + m.id" @click="edit(m, true)">{{ t('删除', 'Delete') }}</button>
                </div>
              </div>
              <p v-if="m.custom?.scope === 'cloud' && !m.custom.cloudAuthorized" class="qian-models__hint">
                {{ assigned(m.id) ? t('请先取消分配，再编辑并确认企业公网授权。', 'Unassign this model, then edit it to confirm public access.')
                  : t('请编辑并确认企业公网授权。', 'Edit this model to confirm public access.') }}
              </p>
              <p v-else-if="!m.ready" class="qian-models__hint">{{ m.custom?.scope === 'unapproved'
                ? t('内网地址尚未获批准，仅可保存。请联系部署管理员。', 'Internal address awaiting approval. Contact the deployment administrator.')
                : t('当前不可用，请核对服务配置与使用策略。', 'Unavailable. Check service settings and access policy.') }}</p>
              <p v-if="m.custom && assigned(m.id)" class="qian-models__hint">{{ t('编辑或删除前请先取消分配并保存。', 'Remove assignments and save before editing or deleting.') }}</p>
              <div role="status">
                <p v-if="testing === m.id" class="qian-models__hint">{{ t('正在等待模型响应，可能需要一分钟。', 'Waiting for the model. This can take a minute.') }}</p>
                <p v-else-if="results[m.id]" :class="results[m.id].connected ? 'qian-models__ok' : 'qian-models__error'">
                  {{ results[m.id].connected ? t('连接成功', 'Connected') : t('连接失败', 'Connection failed') }}
                  · {{ number(results[m.id].durationMs) }} ms
                </p>
              </div>
            </li>
          </ul>
        </template>
      </template>
      <form novalidate @submit.prevent="run('save')">
        <h3>{{ t('模型分配', 'Model selection') }}</h3>
        <p class="qian-models__hint">{{ t(
          '保存后对本企业的备料项目生效。公网模型按授权范围使用，每次发送前由提问人确认。若默认模型不支持某个场景，跟随默认时该场景将不调用模型。',
          'Applies to this organization’s stock projects. Users confirm each public request within the authorized scope. Tasks the default model does not support will skip AI when set to follow it.',
        ) }}</p>
        <div class="qian-models__grid">
          <label v-for="field in fields" :key="field.key">
            {{ field.label }}
            <select v-model="draft[field.key]" :name="field.key" :disabled="!!working || conflict">
              <option v-if="field.key !== 'defaultModel'" :value="null">
                {{ field.key === 'fallbackModel' ? t('不启用', 'Off') : t('跟随默认', 'Use default') }}
              </option>
              <option v-if="field.key !== 'fallbackModel'" value="none">{{ t('不使用模型', 'No model') }}</option>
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
        <p v-if="center.revision !== 'initial'" class="qian-models__hint">{{ t(
          '恢复默认并保存会清除模型分配和自定义上限，保留连接，不会重新启用原有的本地模型。',
          'Saving reset defaults clears model assignments and custom limits. Connections remain saved. Previous local models stay disabled.',
        ) }}</p>
        <p v-if="validation" role="alert" class="qian-models__error">{{ validation }}</p>
        <div class="qian-models__actions">
          <button type="button" :disabled="!!working || conflict" @click="restore">{{ t('恢复默认', 'Reset defaults') }}</button>
          <button v-if="dirty" type="button" :disabled="!!working || conflict" @click="resetDraft(center.settings)">{{ t('放弃修改', 'Discard changes') }}</button>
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
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { useLocale } from '../../../composables/useLocale'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import StockPreparationModelEditor from './StockPreparationModelEditor.vue'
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
const capability = (m: AssistantModel) => [
  m.quick && m.chat ? t('查询和问答', 'Queries and chat') : m.quick ? t('仅快速查询', 'Queries only') : t('仅通用问答', 'Chat only'),
  m.custom?.history && t('多轮对话', 'History'),
  m.custom?.results && t('采购汇总', 'Summaries'),
  m.custom?.details && t('脱敏明细', 'De-identified details'),
].filter(Boolean).join(' · ')
const updated = computed(() => props.center.updatedAt ? new Date(props.center.updatedAt).toLocaleString(locale.value) : '')
const connections = computed(() => props.center.models.filter(m => m.custom))
const full = computed(() => connections.value.length >= 12)
const groups = computed(() => [
  { kind: 'enterprise', models: connections.value },
  { kind: 'trial', models: props.center.testOwner ? props.center.models.filter(m => !m.custom && ['qian-chat', 'qian-local'].includes(m.id)) : [] },
])
const ready = computed(() => connections.value.filter(m => m.ready && m.custom?.scope !== 'unapproved'))
function scopeLabel(scope: string) {
  if (scope === 'private') return t('可信内网', 'Internal')
  return scope === 'cloud' ? t('公网', 'Public') : t('未批准', 'Unapproved')
}
const fields = computed(() => [
  { key: 'defaultModel', label: t('默认模型', 'Default model'), options: ready.value.filter(m => m.quick || m.chat) },
  { key: 'fallbackModel', label: t('备用模型', 'Fallback model'), options: ready.value.filter(m => m.custom?.scope === 'private') },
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
useWorkbenchDraft(() => dirty.value)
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
    if (id === 'none' && field.key !== 'fallbackModel') continue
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
const notice = ref('')
const editor = shallowRef<{ model: AssistantModel | null; deleting: boolean } | null>(null)
const locked = computed(() => !!working.value || conflict.value || dirty.value)
function assigned(id: string) {
  return fields.value.some(f => props.center.settings[f.key] === id)
}
function edit(model: AssistantModel | null, deleting = false) {
  if (locked.value || (model ? assigned(model.id) : deleting || full.value)) return
  if (session === 'invalid' || session !== readAuthSessionSignature()) return emit('denied')
  notice.value = ''
  editor.value = { model, deleting }
}
function profileChanged(center: AssistantModelAdmin) {
  const deleting = editor.value?.deleting
  editor.value = null
  emit('updated', center)
  results.value = {}
  resetDraft(center.settings)
  notice.value = deleting ? t('模型已删除。', 'Model deleted.')
    : t('模型已保存。请在下方核对状态和分配。', 'Model saved. Check status and assignments below.')
}
function profileConflict() {
  editor.value = null
  conflict.value = true
  error.value = t('模型配置已变更或保存结果未确认，请刷新核对。', 'Settings changed or the save could not be verified. Reload to check.')
}
let active: AbortController | undefined
onBeforeUnmount(() => active?.abort())

function resetDraft(s: AssistantModelSettings) {
  notice.value = ''
  draft.value = { ...s }
  tokens.value = tokenFields(s)
  saved.value = false
  error.value = ''
}
function restore() {
  resetDraft({
    defaultModel: 'none', quickModel: null, chatModel: null,
    fallbackModel: null, dailyTokens: null, weeklyTokens: null,
  })
}

async function run(action: Action, id = '') {
  if (working.value || (action === 'save' && (conflict.value || !dirty.value || validation.value))) return
  if (action === 'test' && !groups.value.some(group => group.models.some(m => m.ready && m.id === id))) return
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
.qian-models h4 { margin: var(--ms-space-3) 0 var(--ms-space-1); }
.qian-models .qian-models__empty { padding: var(--ms-space-3); background: var(--ms-bg-page); margin-block: var(--ms-space-2); }
.qian-models__row { flex-wrap: wrap; }
.qian-models__links { display: flex; gap: 4px; }
.qian-models__links button { padding: 4px; border: none; color: var(--ms-color-primary); }
.qian-models__links button:last-child { color: var(--ms-color-danger); }
.qian-models button.qian-models__add { color: var(--ms-color-primary); border-color: currentColor; }
.qian-models form h3 { margin-top: var(--ms-space-4); }
.qian-models__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
  gap: var(--ms-space-2) var(--ms-space-3);
  margin-block: var(--ms-space-2);
}
.qian-models label { min-width: 0; }
.qian-models :is(input:where(:not([type=checkbox])), select, button) {
  box-sizing: border-box;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  font: inherit;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
}
.qian-models__grid :is(input, select) { display: block; width: 100%; margin-block: var(--ms-space-1); }
.qian-models button { cursor: pointer; }
.qian-models :disabled { opacity: .6; cursor: default; }
.qian-models :is(input, select, button, summary):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.qian-models__actions { margin: var(--ms-space-3) 0 var(--ms-space-2); flex-wrap: wrap; }
.qian-models button[type="submit"] { background: var(--ms-color-primary); border-color: var(--ms-color-primary); color: white; }
.qian-models .qian-models__ok { color: var(--ms-color-success); }
.qian-models .qian-models__error { color: var(--ms-color-danger); }
</style>
