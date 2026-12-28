<template>
  <section class="qian-editor" data-testid="qian-model-editor" @keydown.esc.stop.prevent="cancel">
    <div class="qian-editor__row">
      <h3 ref="heading" tabindex="-1">
        {{ deleting ? t('删除模型', 'Delete model') : model ? t('编辑模型', 'Edit model') : t('添加模型', 'Add model') }}
      </h3>
      <span>OpenAI {{ t('兼容接口', 'compatible') }}</span>
    </div>
    <template v-if="deleting && model">
      <p>{{ t('确认删除', 'Delete') }} “{{ model.label }}” {{ t('及其 API Key？删除后无法恢复。', 'and its API key? This cannot be undone.') }}</p>
      <div class="qian-editor__row">
        <button type="button" :disabled="busy" @click="cancel">{{ t('取消', 'Cancel') }}</button>
        <button type="button" class="qian-editor__danger" :disabled="busy" @click="submit">
          {{ busy ? t('正在删除…', 'Deleting…') : t('确认删除', 'Confirm deletion') }}
        </button>
      </div>
    </template>
    <form v-else autocomplete="off" novalidate @submit.prevent="submit">
      <p class="qian-editor__note">{{ t(
        '企业自行选择服务商并承担调用费用。公网模型默认关闭。部署管理员须启用平台 AI、允许实际调用并开启公网模型。公网 HTTPS 接口还须通过安全校验并取得企业授权。内网地址须由部署管理员批准。',
        'Your organization chooses and pays the provider. Public models are disabled by default. The deployment administrator must enable platform AI, live requests and public models. Public HTTPS endpoints require safety checks and organization approval. Internal endpoints need deployment approval.',
      ) }}</p>
      <fieldset :disabled="busy">
        <label>
          {{ t('模型名称', 'Display name') }}
          <input
            v-model="label" name="label" maxlength="40" autocomplete="off"
            :placeholder="t('例如，采购问答助手', 'For example, Purchasing assistant')" />
        </label>
        <label>
          Base URL
          <input
            v-model="baseUrl" name="baseUrl" type="url" :spellcheck="false" autocomplete="off"
            autocapitalize="none" maxlength="512" placeholder="https://…/v1" />
        </label>
        <small>{{ t('填写 HTTPS 服务根地址，可含 /v1，不要附带密钥。仅已批准的内网服务可用 HTTP。', 'Enter an HTTPS root URL with an optional /v1 and no credentials. HTTP requires an approved internal service.') }}</small>
        <div class="qian-editor__grid">
          <label>
            {{ t('模型 ID', 'Model ID') }}
            <input
              v-model="modelId" name="model" maxlength="96" :spellcheck="false" autocomplete="off"
              autocapitalize="none" :placeholder="t('服务商的模型标识', 'Provider model ID')" />
          </label>
          <label>
            {{ t('超时（秒）', 'Timeout (s)') }}
            <input v-model="timeout" name="timeoutSeconds" inputmode="numeric" maxlength="3" autocomplete="off" />
          </label>
        </div>
        <label>
          API Key
          <input
            ref="secret" type="password" data-testid="qian-model-key" autocomplete="new-password"
            autocapitalize="none" :spellcheck="false" maxlength="2048"
            :placeholder="keyRequired ? t('请输入密钥', 'Enter API key') : t('已配置，留空保留原密钥', 'Configured. Leave blank to keep the key.')" />
        </label>
        <small>{{ model && keyRequired
          ? t('地址或模型 ID 已更改，请重新输入密钥。', 'The address or model ID changed. Enter the key again.')
          : t('密钥加密保存，保存后无法查看。', 'Keys are encrypted and cannot be viewed after saving.') }}</small>
        <fieldset>
          <legend>{{ t('企业授权范围', 'Organization permissions') }}</legend>
          <div class="qian-editor__checks">
            <label><input v-model="chat" type="checkbox" name="chat" /> {{ t('通用问答', 'Chat') }}</label>
            <label><input v-model="quick" type="checkbox" name="quick" /> {{ t('业务查询语义理解', 'Interpret business questions') }}</label>
          </div>
          <template v-if="publicConsent">
            <div class="qian-editor__grants">
              <label><input v-model="history" type="checkbox" name="history" :disabled="!chat" /> {{ t('多轮对话（最近 3 轮）', 'Chat history (last 3 exchanges)') }}</label>
              <label><input v-model="results" type="checkbox" name="results" :disabled="!chat" /> {{ t('分析采购汇总', 'Analyze purchase summaries') }}</label>
              <label><input v-model="details" type="checkbox" name="details" :disabled="!results" /> {{ t('分析脱敏采购明细', 'Analyze de-identified purchase details') }}</label>
            </div>
            <small>{{ t('语义理解只发送问题。多轮对话和采购分析需启用通用问答。每次向公网发送前，用户须确认范围。', 'Interpretation sends only the question. History and analysis require chat. Users confirm what to send before each public request.') }}</small>
            <label class="qian-editor__approval">
              <input v-model="authorized" name="cloudAuthorized" type="checkbox" />
              <span>{{ t('若为公网服务，我代表企业授权向此地址发送以上勾选的内容', 'For public services, I authorize sending the selected data to this address on behalf of my organization') }}<strong v-if="host"> · {{ host }}</strong></span>
            </label>
          </template>
        </fieldset>
      </fieldset>
      <div class="qian-editor__row">
        <button type="button" :disabled="busy" @click="cancel">{{ t('取消', 'Cancel') }}</button>
        <button type="submit" :disabled="busy">
          {{ busy ? t('正在保存…', 'Saving…') : t('保存模型', 'Save model') }}
        </button>
      </div>
    </form>
    <p v-if="error" class="qian-editor__error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import type { AssistantModel, AssistantModelAdmin, AssistantModelProfile } from '../../../multitable/api/assistantModelCenter'
import { multitableClient } from '../../../multitable/api/client'

const props = defineProps<{
  revision: string
  model: AssistantModel | null
  deleting: boolean
}>()
const emit = defineEmits<{
  cancel: []
  conflict: []
  denied: []
  updated: [center: AssistantModelAdmin]
  saving: [busy: boolean]
}>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const session = readAuthSessionSignature()
const heading = ref<HTMLHeadingElement | null>(null)
const secret = ref<HTMLInputElement | null>(null)
const label = ref(props.model?.label ?? '')
const modelId = ref(props.model?.model ?? '')
const baseUrl = ref(props.model?.custom?.baseUrl ?? '')
const timeout = ref(String(props.model?.custom?.timeoutSeconds ?? 60))
const chat = ref(props.model?.chat ?? true)
const quick = ref(props.model?.quick ?? false)
const history = ref(props.model?.custom?.history ?? false)
const results = ref(props.model?.custom?.results ?? false)
const details = ref(props.model?.custom?.details ?? false)
const authorized = ref(false)
const inputs = [label, modelId, baseUrl, timeout, chat, quick, history, results, details]
const initial = inputs.map(input => input.value)
useWorkbenchDraft(() => !!secret.value?.value || inputs.some((input, i) => input.value !== initial[i]))
const host = computed(() => {
  try { return new URL(baseUrl.value.trim()).host } catch { return '' }
})
const publicConsent = computed(() => /^https:\/\//i.test(baseUrl.value.trim()) &&
  !(props.model?.custom?.scope === 'private' && props.model.custom.baseUrl === baseUrl.value.trim()))
const busy = ref(false)
const error = ref('')
const keyRequired = computed(() => !props.model || props.model.custom?.baseUrl !== baseUrl.value.trim()
  || props.model.model !== modelId.value.trim())
// Keep the initial chat preset until the administrator interacts with a grant.
let grantEdited = false
watch(authorized, () => { grantEdited = true }, { flush: 'sync' })
// A different recipient must never inherit a typed key or a prior grant.
watch([baseUrl, modelId], () => {
  clearKey()
  if (props.model || grantEdited) {
    chat.value = false
    quick.value = false
  }
  history.value = false
  results.value = false
  details.value = false
  authorized.value = false
}, { flush: 'sync' })
watch([chat, quick, history, results, details], () => {
  grantEdited = true
  authorized.value = false
  if (!chat.value) {
    history.value = false
    results.value = false
  }
  if (!results.value) details.value = false
}, { flush: 'sync' })
let controller: AbortController | undefined
onMounted(() => heading.value?.focus())
onBeforeUnmount(() => {
  controller?.abort()
  clearKey()
})

function clearKey() {
  if (secret.value) secret.value.value = ''
}

function cancel() {
  if (busy.value) return
  clearKey()
  emit('cancel')
}

function validate(profile: AssistantModelProfile) {
  if (!profile.label || profile.label.length > 40) return t('请填写 1 至 40 字的模型名称。', 'Enter a name of 1–40 characters.')
  try {
    const url = new URL(profile.baseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[@%?#\\\s]/.test(profile.baseUrl)) throw new Error()
  } catch {
    return t('请检查服务地址，不得包含凭据、参数或片段。', 'Enter a valid service URL without credentials, a query or a fragment.')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/.test(profile.model)) {
    return t('请填写有效的模型 ID，最多 96 字。', 'Enter a valid model ID up to 96 characters.')
  }
  if (!/^\d+$/.test(timeout.value) || profile.timeoutSeconds < 5 || profile.timeoutSeconds > 120) {
    return t('超时时间应为 5 至 120 秒的整数。', 'Enter a timeout of 5–120 whole seconds.')
  }
  if (!profile.quick && !profile.chat) return t('请至少选择一个使用场景。', 'Select at least one use.')
  if (keyRequired.value && !secret.value?.value) return t('请填写 API Key。', 'Enter an API key.')
  if (secret.value?.value && !/^[!-~]{1,2048}$/.test(secret.value.value)) {
    return t('请检查密钥格式，不得包含空格。', 'Check the key format. Spaces are not allowed.')
  }
  if (publicConsent.value && !authorized.value) return t('请核对服务地址并确认企业授权。', 'Check the endpoint and confirm your organization’s authorization.')
  return ''
}

async function submit() {
  if (busy.value || (props.model && !props.model.custom)) return
  if (session === 'invalid' || session !== readAuthSessionSignature()) return emit('denied')
  const profile = {
    label: label.value.trim(), model: modelId.value.trim(), baseUrl: baseUrl.value.trim(),
    timeoutSeconds: Number(timeout.value), quick: quick.value, chat: chat.value,
    history: publicConsent.value && history.value, results: publicConsent.value && results.value,
    details: publicConsent.value && details.value, cloudAuthorized: publicConsent.value && authorized.value,
  }
  if (!props.deleting) {
    error.value = validate(profile)
    if (error.value) return
  }
  error.value = ''
  busy.value = true
  emit('saving', true)
  controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => controller?.abort(), 25_000)
  try {
    // Keep the write-only key out of Vue state, events, URLs and persistence.
    const request = props.deleting && props.model
      ? multitableClient.deleteAssistantModel(props.model.id, props.revision, signal)
      : props.model
        ? multitableClient.updateAssistantModel(props.model.id, props.revision, profile, secret.value?.value || undefined, signal)
        : multitableClient.createAssistantModel(props.revision, profile, secret.value?.value ?? '', signal)
    clearKey()
    const center = await request
    if (signal.aborted) return emit('conflict')
    if (session !== readAuthSessionSignature() || !center.canManage) return emit('denied')
    emit('updated', center)
  } catch (e) {
    const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
    const code = e && typeof e === 'object' && 'code' in e ? e.code : undefined
    if (session !== readAuthSessionSignature() || status === 401 || status === 403) return emit('denied')
    if (code === 'MODEL_IN_USE') {
      error.value = t('请先解除此模型的分配并保存配置。', 'Remove this model from the assignments and save the settings first.')
    } else if (status === 400) {
      error.value = code === 'MODEL_KEY_REQUIRED' ? t('请重新输入 API Key。', 'Re-enter the API key.')
        : t('请检查模型资料、使用场景和服务地址，修正后重新填写密钥。', 'Check the model, use and endpoint, then re-enter the key.')
    } else if (status === 429) {
      error.value = t('请求过多，请稍后重试。', 'Too many requests. Try again later.')
    } else {
      emit('conflict')
    }
  } finally {
    clearTimeout(timer)
    clearKey()
    busy.value = false
    emit('saving', false)
  }
}
</script>

<style scoped>
.qian-editor { line-height: 1.5; }
.qian-editor__row, .qian-editor__checks { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ms-space-3); }
.qian-editor__row { justify-content: space-between; }
.qian-editor__row > span, .qian-editor small, .qian-editor__note { color: var(--ms-text-2); font-size: 12px; }
.qian-editor h3 { margin: 0; outline: none; font-size: var(--ms-font-size-section-title); }
.qian-editor fieldset { padding: 0; min-width: 0; margin: var(--ms-space-3) 0; border: 0; }
.qian-editor legend { padding: 0; margin-bottom: var(--ms-space-1); }
.qian-editor input:not([type=checkbox]), .qian-editor button {
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  font: inherit;
  box-sizing: border-box;
}
.qian-editor input:not([type=checkbox]) { display: block; width: 100%; margin: var(--ms-space-1) 0 var(--ms-space-2); }
.qian-editor__checks label, .qian-editor__grants label, .qian-editor__approval { display: flex; align-items: flex-start; gap: var(--ms-space-1); }
.qian-editor input[type=checkbox] {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  margin: 2px 3px 2px 0;
  padding: 0;
  accent-color: var(--ms-color-primary);
}
.qian-editor__checks label, .qian-editor__grants label { min-height: 24px; cursor: pointer; }
.qian-editor__grants { display: grid; margin-block: var(--ms-space-2); gap: var(--ms-space-1); }
.qian-editor__approval { margin-top: var(--ms-space-2); padding: var(--ms-space-2); background: var(--ms-bg-page); border-radius: var(--ms-radius-sm); overflow-wrap: anywhere; }
.qian-editor__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: var(--ms-space-2); }
.qian-editor .qian-editor__grid { margin-top: var(--ms-space-2); }
.qian-editor button { cursor: pointer; }
.qian-editor button[type=submit] { background: var(--ms-color-primary); color: white; border-color: var(--ms-color-primary); }
.qian-editor .qian-editor__danger { background: var(--ms-color-danger); color: white; border-color: var(--ms-color-danger); }
.qian-editor__error { color: var(--ms-color-danger); }
.qian-editor :disabled { opacity: .65; cursor: default; }
.qian-editor :is(input, button):focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
</style>
