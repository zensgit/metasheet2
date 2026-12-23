<template>
  <section class="batch-config-proposal" data-testid="batch-config-proposal">
    <p>{{ tr('方案尚未启用。载入后核对人员与结果列，再保存配置。', 'The proposal is not active yet. After loading, check the people and result columns, then save the configuration.') }}</p>
    <p v-if="publication === 'loading'" role="status">{{ tr('正在读取当前已发布流程…', 'Reading the current published workflow…') }}</p>
    <p v-else-if="publication === 'unavailable'" role="alert" data-testid="batch-config-proposal-publication">{{ tr('当前已发布流程不可用或与方案不一致。请核对权限和流程后再载入，系统不会自动改绑。', 'The current published workflow is unavailable or no longer matches the proposal. Check access and the workflow before loading. Nothing is rebound automatically.') }}</p>
    <p v-else-if="definitionDiffers" role="alert" data-testid="batch-config-proposal-definition">{{ tr('方案记录的已发布版本与当前流程不一致。请按当前已发布流程核对。保存时使用当前版本，不会静默改绑到旧版本。', 'The proposal recorded a different published version from the current workflow. Review the current publication. Saving uses the current version and does not silently rebind the old one.') }}</p>
    <ul v-if="publication === 'ready'" data-testid="batch-config-proposal-route">
      <li v-for="line in lines" :key="line.nodeKey">
        <strong>{{ line.nodeName }}</strong>
        <span v-if="line.staticUserIds.length" data-testid="batch-config-proposal-people">{{ tr('指定成员：', 'Named people: ') }}{{ staticNames(line.staticUserIds) }}</span>
        <span v-for="(note, index) in line.explanations" :key="index">{{ note }}</span>
      </li>
    </ul>
    <p v-if="unresolvedNames" role="alert" data-testid="batch-config-proposal-names">
      {{ tr('有指定成员的姓名还没核对成功。请确认你有权查看这些成员，然后重试。姓名未齐前不能确认，也不能保存。', 'Some named people are still unresolved. Check that you can view these members, then retry. Acknowledgement and saving stay off until every static name resolves.') }}
      <MtButton data-testid="batch-config-proposal-names-retry" @click="retryNames">{{ tr('重新核对姓名', 'Retry name lookup') }}</MtButton>
    </p>
    <p v-if="showDynamicRule" data-testid="batch-config-proposal-dynamic">{{ tr('上级、负责人等动态人员和条件分支，需在填入记录后用「试跑选中记录」核对。', 'Dynamic people (managers, owners, and similar) and conditional branches must be checked with “Rehearse selected records” after records are filled in.') }}</p>
    <p v-if="fieldProblems.length" role="alert" data-testid="batch-config-proposal-fields">{{ fieldProblemText }}</p>
    <p v-if="advisoryText" role="status" data-testid="batch-config-proposal-fields-advisory">{{ advisoryText }}</p>
    <p v-if="missingHandlerCount > 0" role="alert" data-testid="batch-config-proposal-handlers">{{ tr(`方案有 ${missingHandlerCount} 个当前流程里没有的办理环节。载入后需要手动移除，不会自动改绑。`, `The proposal has ${missingHandlerCount} handler step${missingHandlerCount === 1 ? '' : 's'} that are not in the current workflow. After loading, remove them yourself. Nothing is rebound automatically.`) }}</p>
    <p v-if="loadBlocked" role="alert" data-testid="batch-config-proposal-dirty">{{ tr('当前有未保存的修改，未载入方案，以免覆盖。重新读取会放弃这些修改；仅保留表结构会先要求确认。', 'Unsaved edits are still here, so the proposal was not loaded. Reload discards those edits. Keeping only the table structure asks you to confirm first.') }}</p>
    <MtButton data-testid="batch-config-proposal-load" :variant="loaded ? 'ghost' : 'primary'" @click="emit('load')">{{ loaded ? tr('已载入当前表单', 'Loaded into this form') : tr('载入方案设置', 'Load proposed settings') }}</MtButton>
    <label v-if="loaded">
      <input data-testid="batch-config-proposal-ack" type="checkbox" :checked="acknowledged" :disabled="!identitiesReady" @change="onAck" />
      {{ tr('我已核对当前已发布流程、已解析的指定成员姓名和动态办理规则。', 'I have reviewed the current published workflow, the resolved static names, and the dynamic rules.') }}
    </label>
    <p v-else data-testid="batch-config-proposal-unloaded">{{ tr('请先载入并核对，或选择仅保留表结构。在此之前不能保存，以免未核对就清掉方案。', 'Load and review the proposal, or keep only the table structure. Saving stays off until then so the proposal is not cleared unseen.') }}</p>
    <p v-if="structureArmed" role="alert" data-testid="batch-config-proposal-structure-warn">{{ tr('这会放弃未保存的设置，并清除待审方案，只保留已安装的表结构。请再确认一次。', 'This discards unsaved settings and the pending proposal, keeping only the installed table structure. Confirm again.') }}</p>
    <MtButton data-testid="batch-config-proposal-structure" @click="emit('keep-structure')">{{ structureArmed ? tr('确认仅保留表结构', 'Confirm structure only') : tr('仅保留表结构', 'Keep table structure only') }}</MtButton>
  </section>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { resolveApprovalDirectoryUsers } from '../../approvals/api'
import { MtButton } from '../ui'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { reviewWorkflowRecipients, type WorkflowReviewNode } from '../utils/batch-config-reuse'

// Same batch size as the shared directory reader. This review does not use that
// cache: a confirmed 401/403 stays null there for the whole session, so retry
// could not see a permission that was fixed, and a name from another session
// would count as this review.
const DIRECTORY_CHUNK = 50

type FieldProblemRow = { name: string; problem: 'missing' | 'type' }

const props = defineProps<{
  loaded: boolean
  loadBlocked: boolean
  acknowledged: boolean
  structureArmed: boolean
  publication: 'loading' | 'ready' | 'unavailable'
  definitionDiffers: boolean
  nodes: WorkflowReviewNode[]
  fieldProblems: FieldProblemRow[]
  advisoryProblems?: FieldProblemRow[]
  missingHandlerCount: number
}>()
const emit = defineEmits<{
  (event: 'load'): void
  (event: 'update:acknowledged', value: boolean): void
  (event: 'update:identities-ready', value: boolean): void
  (event: 'keep-structure'): void
}>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const lines = computed(() => reviewWorkflowRecipients(props.nodes, isZh.value))
const showDynamicRule = computed(() => lines.value.some((line) => line.nodeType !== 'cc' && line.explanations.length > 0)
  || props.nodes.some((node) => node?.type === 'condition'))
const staticUserIds = computed(() => {
  const ids: string[] = []
  for (const line of lines.value) {
    for (const id of line.staticUserIds) {
      if (id && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
})
const localNames = ref<Record<string, string>>({})
let nameRequestGeneration = 0
let disposed = false
let sessionSignature = readAuthSessionSignature()
function resolvedStaticName(id: string): string {
  const name = localNames.value[id]
  return typeof name === 'string' ? name.trim() : ''
}
// Only the static ids still on screen count. Dynamic rules and a review that
// is still loading have no static ids, so they are not unresolved people.
const resolvedStaticNames = computed(() => staticUserIds.value.map((id) => ({
  id,
  name: resolvedStaticName(id),
})))
const identitiesReady = computed(() => resolvedStaticNames.value.every((entry) => entry.name.length > 0))
const unresolvedNames = computed(() => resolvedStaticNames.value.some((entry) => entry.name.length === 0))
const identitySignature = computed(() => resolvedStaticNames.value.map((entry) => `${entry.id}\0${entry.name}`).join('\n'))
function problemParts(problems: readonly FieldProblemRow[]) {
  const missing = problems.filter((problem) => problem.problem === 'missing').map((problem) => problem.name)
  const changed = problems.filter((problem) => problem.problem === 'type').map((problem) => problem.name)
  return [
    missing.length ? tr(`缺少列：${missing.join('、')}`, `Missing columns: ${missing.join(', ')}`) : '',
    changed.length ? tr(`类型已变化：${changed.join('、')}`, `Type changed: ${changed.join(', ')}`) : '',
  ].filter(Boolean)
}
const fieldProblemText = computed(() => {
  const parts = problemParts(props.fieldProblems)
  if (props.loaded) {
    return tr(
      `当前表单仍引用无法保存的列。${parts.join('；')}。这些绑定会保留到你改掉它们，不会自动丢掉。`,
      `This form still references columns that cannot be saved. ${parts.join('; ')}. Those bindings stay until you change them and are not dropped automatically.`,
    )
  }
  return tr(
    `方案引用的列无法直接使用。${parts.join('；')}。请补回或修正后再载入保存，不会自动丢掉这些绑定。`,
    `The proposal’s columns cannot be used as they are. ${parts.join('; ')}. Restore or correct them before loading and saving. Bindings are not dropped automatically.`,
  )
})
const advisoryText = computed(() => {
  const problems = props.advisoryProblems ?? []
  if (!problems.length) return ''
  const parts = problemParts(problems)
  return tr(
    `原方案里的列问题只作提醒，不阻止保存你改好的表单。${parts.join('；')}。保存使用你留下的绑定，不会自动丢掉。`,
    `Problems in the original proposal are advisory after you edit the form. ${parts.join('; ')}. Saving uses the bindings you leave in place and does not drop them automatically.`,
  )
})
function staticNames(ids: string[]) {
  return ids.map((id) => resolvedStaticName(id) || tr('姓名待核对', 'Name unavailable')).join(isZh.value ? '、' : ', ')
}
function onAck(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.checked && !identitiesReady.value) {
    input.checked = false
    return
  }
  emit('update:acknowledged', input.checked)
}
function dropAcknowledgement() {
  if (props.acknowledged) emit('update:acknowledged', false)
}
function replyIsCurrent(generation: number, signature: string): boolean {
  if (disposed || generation !== nameRequestGeneration) return false
  if (signature === readAuthSessionSignature()) return true
  localNames.value = {}
  dropAcknowledgement()
  return false
}
function clearNamesForNewLookup() {
  localNames.value = {}
}
async function resolveLocalNames(ids: readonly string[], generation: number, signature: string) {
  const found = new Map<string, string>()
  try {
    for (let index = 0; index < ids.length; index += DIRECTORY_CHUNK) {
      if (!replyIsCurrent(generation, signature)) return
      const chunk = ids.slice(index, index + DIRECTORY_CHUNK)
      const rows = await resolveApprovalDirectoryUsers(chunk)
      if (!replyIsCurrent(generation, signature)) return
      for (const row of rows) {
        const name = typeof row?.name === 'string' ? row.name.trim() : ''
        if (!row?.id || !name) continue
        found.set(row.id, name)
      }
    }
  } catch {
    // 401/403 and every other failure stay unresolved. Nothing is cached here,
    // so the next retry calls the directory again.
    return
  }
  if (!replyIsCurrent(generation, signature)) return
  const current = staticUserIds.value
  if (current.length !== ids.length || current.some((id, index) => id !== ids[index])) return
  const next: Record<string, string> = {}
  for (const id of current) {
    const name = found.get(id)
    if (name) next[id] = name
  }
  localNames.value = next
}
function requestCurrentNames() {
  const generation = ++nameRequestGeneration
  const signature = readAuthSessionSignature()
  const ids = [...staticUserIds.value]
  clearNamesForNewLookup()
  if (disposed || !ids.length || signature !== readAuthSessionSignature()) return
  void resolveLocalNames(ids, generation, signature)
}
function retryNames() {
  requestCurrentNames()
}
function syncSession() {
  if (disposed) return
  const next = readAuthSessionSignature()
  if (next === sessionSignature) return
  sessionSignature = next
  nameRequestGeneration += 1
  localNames.value = {}
  dropAcknowledgement()
}
const stopSession = onAuthSessionSwitch(syncSession)
function onStorage() {
  syncSession()
}
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
onScopeDispose(() => {
  disposed = true
  nameRequestGeneration += 1
  stopSession()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
})
watch(staticUserIds, () => {
  requestCurrentNames()
}, { immediate: true })
watch(identitiesReady, (ready) => {
  emit('update:identities-ready', ready)
}, { immediate: true })
watch(identitySignature, (next, previous) => {
  if (previous === undefined || next === previous || !props.acknowledged) return
  emit('update:acknowledged', false)
})
</script>
<style scoped>
.batch-config-proposal { margin-block: 12px; padding: 12px; border: 1px solid var(--el-border-color); border-radius: 8px; }
.batch-config-proposal p, .batch-config-proposal li { font-size: 13px; line-height: 1.6; }
.batch-config-proposal ul { padding-inline-start: 18px; }
.batch-config-proposal label { display: flex; align-items: flex-start; gap: 6px; margin-block: 8px; }
.batch-config-proposal .mt-button { margin: 8px 8px 0 0; }
</style>
