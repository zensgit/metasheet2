<template>
  <dialog
    ref="dialog" class="sp-rotation" data-testid="sp-rotation" :aria-label="bi('更换凭据', 'Change credentials')"
    @keydown.stop @cancel.prevent="emit('close')"
  >
    <header>
      <h3>{{ bi('更换凭据', 'Change credentials') }}</h3>
      <span>
        {{ target.appType }} · {{ target.formUuid }}
        <template v-if="!generation"> · {{ bi(`当前第 ${target.credentialGeneration} 代`, `Current generation ${target.credentialGeneration}`) }}</template>
      </span>
    </header>
    <section v-if="generation" ref="nextSteps" role="status" tabindex="-1" data-testid="sp-rotation-success">
      <strong>{{ bi(`本次更换已完成（第 ${generation} 代）。请核对列表中的最新代数，再处理对账。`,
        `Change confirmed for generation ${generation}. Check the latest generation in the list, then review reconciliation.`) }}</strong>
      <ol>
        <li>{{ bi('如有对账中断或密钥泄露，请先联系实施人员，按项目重新对账。先计数，核对后登记已有记录，全部完成后再推送。不要续跑旧任务。',
          'If reconciliation stopped or a secret leaked, work with the implementation team to reconcile each project from the start. Count, check, then register existing records. Finish before pushing.') }}
          <StockPreparationYidaReconciliationSteps :target-ref="target.targetRef" />
        </li>
        <li>{{ bi('有未用批准的行，须先撤销原批准或等它到期，才能重新批准。先只推送一行，到宜搭核对表单、执行人和内容，确认无误后再继续。',
          'Revoke any unused approval or wait for it to expire before approving that row again. Push just one row and verify the form, executor and values in YiDa before continuing.') }}</li>
        <li>{{ bi('确认无人再使用旧连接后，建议手动撤销。系统不会自动撤销。',
          'Once no one needs the old saved connection, revoke it manually. It was not revoked automatically.') }}</li>
      </ol>
      <button type="button" data-testid="sp-rotation-done" @click="emit('close')">{{ bi('返回列表', 'Back to list') }}</button>
    </section>
    <template v-else>
      <div class="sp-rotation__row">
        <label>{{ bi('1 选择已保存的连接', '1 Choose a saved connection') }}
          <select v-model="connectionId" data-testid="sp-rotation-connection" :disabled="!!pending || !connections.length">
            <option value="">{{ bi('请选择同一应用的连接', 'Choose a connection for this app') }}</option>
            <option v-for="item in connections" :key="item.connectionId" :value="item.connectionId">
              {{ item.name }} · {{ item.executorHint }}
            </option>
          </select>
        </label>
        <button type="button" data-testid="sp-rotation-reload" :disabled="!!pending" @click="reload">
          {{ pending === 'list' ? bi('正在读取…', 'Loading…') : bi('刷新连接列表', 'Refresh connections') }}
        </button>
      </div>
      <p v-if="!connections.length && !pending && !error">
        {{ bi('此应用没有可用连接。请返回列表，在「编辑」或「关联本表」里新增宜搭连接。',
          'No connection for this app. Go back and add a YiDa connection under Edit or Link this sheet.') }}
      </p>
      <div class="sp-rotation__row">
        <button type="button" data-testid="sp-rotation-test" :disabled="!connectionId || !!pending" @click="test">
          {{ pending === 'test' ? bi('测试中…', 'Testing…') : bi('2 测试连接并读取本表单字段', '2 Test and read this form’s fields') }}
        </button>
        <span v-if="tested" role="status">{{ bi('已读到字段，请在 15 分钟内提交。', 'Fields read. Submit within 15 minutes.') }}</span>
      </div>
      <label>{{ bi('3 重新输入完整的钉钉执行人 ID', '3 Re-enter the full DingTalk executor ID') }}
        <input
          ref="executor" data-testid="sp-rotation-executor" type="password" maxlength="128" autocomplete="off"
          autocapitalize="off" spellcheck="false" :disabled="!tested || !!pending" @input="editExecutor"
        >
      </label>
      <div class="sp-rotation__impact">
        <p>{{ bi('本表单所有未使用的批准都会失效，每一行都要重新批准。正在进行的对账会中断。',
          'All unused approvals for this form will expire. Approve every row again. Any running reconciliation will stop.') }}</p>
        <p>{{ bi('如有中断，请先重新对账，完成后再推送，否则可能重复创建。先只推送一行，到宜搭核对无误再继续。',
          'If interrupted, restart and finish reconciliation first to avoid duplicates. Then push only one row and check it in YiDa before continuing.') }}</p>
        <p>{{ bi('更换后，旧版后端会拒绝使用这张表单，不会误发。数据库迁移不能再回退。',
          'Older backends will refuse this form, preventing misdelivery. Database migrations cannot be rolled back after the change.') }}</p>
      </div>
      <label class="sp-rotation__check">
        <input v-model="confirmed" type="checkbox" data-testid="sp-rotation-confirm" :disabled="!complete || !!pending">
        {{ bi('我已核对以上影响，并确认新执行人能看到整张表单的所有记录。',
          'I understand these effects and have checked that the new executor can see every row in this form.') }}
      </label>
      <p v-if="error" ref="errorNote" role="alert" tabindex="-1" data-testid="sp-rotation-error">{{ bi(...error) }}</p>
      <footer>
        <button type="button" data-testid="sp-rotation-cancel" :disabled="pending === 'submit'" @click="emit('close')">{{ bi('取消', 'Cancel') }}</button>
        <button type="button" class="primary" data-testid="sp-rotation-submit" :disabled="!canSubmit" @click="submit">
          {{ pending === 'submit' ? bi('正在更换…', 'Changing…') : commandId ? bi('重试原请求', 'Retry same request') : bi('确认更换', 'Confirm change') }}
        </button>
      </footer>
    </template>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { yidaRotationFailure } from '../../../services/integration/yidaCredentialRotation'
import { YidaInitializationClientError, type createYidaInitializationClient, type YidaInitializationState,
  type YidaSavedConnection } from '../../../services/integration/yidaInitialization'
import type { YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { randomUuid } from '../../../utils/uuid'
import StockPreparationYidaReconciliationSteps from './StockPreparationYidaReconciliationSteps.vue'

const props = defineProps<{
  target: YidaOwnerTarget
  state: YidaInitializationState
  sessionClient: () => ReturnType<typeof createYidaInitializationClient>
}>()
const emit = defineEmits<{ busy: [value: boolean]; rotated: []; close: [] }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const dialog = ref<HTMLDialogElement>(), executor = ref<HTMLInputElement>(), nextSteps = ref<HTMLElement>()
const lifetime = new AbortController()
const { signal } = lifetime
const connections = shallowRef<readonly YidaSavedConnection[]>([])
const connectionId = ref(''), tested = ref(false), confirmed = ref(false), complete = ref(false)
const pending = ref<'list' | 'test' | 'submit'>()
const error = shallowRef<readonly [string, string]>()
const errorNote = ref<HTMLElement>()
watch(error, message => { if (message) errorNote.value?.focus() }, { flush: 'post' })
let testedAt = 0
const generation = ref<number>()
const commandId = ref('')
const canSubmit = computed(() => !pending.value && !generation.value && tested.value && complete.value && confirmed.value)
const dirty = computed(() => !generation.value && !!connectionId.value)
const unresolved = computed(() => pending.value === 'submit' || !!commandId.value)
defineExpose({ dirty, unresolved })

// Only the input holds the full executor. No copy in the settings draft or in the retry state.
function edited() {
  commandId.value = ''
  error.value = undefined
}
function editExecutor() {
  edited()
  complete.value = !!executor.value?.value.trim()
  confirmed.value = false
}
function resetTest() {
  tested.value = false
  if (executor.value) executor.value.value = ''
  editExecutor()
}
watch(connectionId, resetTest, { flush: 'sync' })
watch(confirmed, edited, { flush: 'sync' })
onMounted(() => {
  dialog.value?.showModal()
  void reload()
})
onBeforeUnmount(() => {
  lifetime.abort()
  if (executor.value) executor.value.value = ''
  dialog.value?.close()
})

async function reload() {
  if (pending.value) return
  connectionId.value = ''
  connections.value = []
  edited()
  pending.value = 'list'
  try {
    const list = await props.sessionClient().listConnections(signal)
    if (!signal.aborted) connections.value = list.filter(item => item.appType === props.target.appType)
  } catch (reason) {
    if (!signal.aborted) error.value = reason instanceof YidaInitializationClientError && !reason.replyLost
      ? yidaRotationFailure(reason.code) : ['未能读取连接。请刷新连接列表。', 'Could not load connections. Refresh the connections list.']
  } finally { pending.value = undefined }
}

async function test() {
  if (pending.value || !connectionId.value) return
  resetTest()
  pending.value = 'test'
  const { appType, formUuid } = props.target
  try {
    const result = await props.sessionClient().testConnection({
      commandId: props.state.commandId, mode: 'saved', connectionId: connectionId.value, form: { appType, formUuid },
    }, signal)
    if (signal.aborted) return
    if (result.outcome !== 'ok') {
      error.value = ['未能取得钉钉令牌。请核对连接和网络后重新测试。', 'Could not get a DingTalk token. Check the connection and network, then test again.']
    } else if (result.formRead?.outcome !== 'ok') {
      error.value = ['未能读取本表单字段。请核对执行人的表单权限后重新测试。', 'Could not read this form’s fields. Check the executor’s access and test again.']
    } else {
      testedAt = Date.now()
      tested.value = true
    }
  } catch (reason) {
    if (!signal.aborted) error.value = reason instanceof YidaInitializationClientError && !reason.replyLost
      ? yidaRotationFailure(reason.code) : ['测试结果未确认。请重新测试连接。', 'Test result unknown. Test the connection again.']
  } finally { pending.value = undefined }
}

async function submit() {
  if (!canSubmit.value || !executor.value || props.target.credentialUnavailable) return
  // The server checks its own clock and material. Even after expiry, allow a lost
  // reply to be recovered with the original command before requesting another test.
  if (!commandId.value && Date.now() - testedAt > 15 * 60 * 1000) {
    resetTest()
    error.value = yidaRotationFailure('YIDA_INITIALIZATION_CONNECTION_TEST_REQUIRED')
    return
  }
  pending.value = 'submit'
  emit('busy', true)
  error.value = undefined
  try {
    commandId.value ||= randomUuid()
    const result = await props.sessionClient().rotateCredentials({
      commandId: commandId.value, targetRef: props.target.targetRef, expectedGeneration: props.target.credentialGeneration ?? 1,
      connectionId: connectionId.value, executor: executor.value.value, confirm: true,
    }, signal)
    if (signal.aborted) return
    generation.value = result.credentialGeneration
    resetTest()
    emit('rotated')
    void nextTick(() => nextSteps.value?.focus())
  } catch (reason) {
    if (signal.aborted) return
    if (commandId.value && (!(reason instanceof YidaInitializationClientError) || reason.replyLost)) {
      error.value = ['未收到可确认的结果。请保持输入不变，点「重试原请求」核对，勿重复更换。',
        'The result is unknown. Leave the inputs unchanged and retry the same request to check it.']
    } else {
      commandId.value = ''
      const code = reason instanceof YidaInitializationClientError ? reason.code : ''
      if (code === 'YIDA_INITIALIZATION_CONNECTION_TEST_REQUIRED' || code === 'YIDA_INITIALIZATION_CONNECTION_REVOKED') resetTest()
      error.value = yidaRotationFailure(code)
    }
  } finally {
    pending.value = undefined
    if (!signal.aborted && !generation.value) emit('busy', false)
  }
}
</script>

<style scoped>
.sp-rotation {
  box-sizing: border-box; width: min(540px, 94vw); max-height: 90dvh; padding: var(--ms-space-4);
  border: 1px solid var(--ms-border-light); border-radius: var(--ms-radius-lg); background: var(--ms-bg-card);
  color: var(--ms-text-1); font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; overscroll-behavior: contain;
}
.sp-rotation[open], .sp-rotation section { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--ms-space-3); }
.sp-rotation::backdrop { background: color-mix(in srgb, var(--ms-text-1) 36%, transparent); }
.sp-rotation h3 { margin: 0; font-size: var(--ms-font-size-section-title); }
.sp-rotation p, .sp-rotation ol { margin: 0; }
.sp-rotation li + li, .sp-rotation__impact p + p { margin-top: var(--ms-space-1); }
.sp-rotation span { font-size: 13px; color: var(--ms-text-2); }
.sp-rotation label { display: grid; gap: var(--ms-space-1); min-width: 0; }
.sp-rotation__row, .sp-rotation footer { display: flex; align-items: center; gap: var(--ms-space-2); flex-wrap: wrap; }
.sp-rotation__row label { flex: 1 1 240px; }
.sp-rotation__row button { align-self: end; }
.sp-rotation__impact { padding: var(--ms-space-3); border-radius: var(--ms-radius-md); background: var(--ms-bg-page); }
.sp-rotation .sp-rotation__check { display: flex; align-items: baseline; gap: var(--ms-space-2); }
.sp-rotation footer { justify-content: flex-end; }
</style>
