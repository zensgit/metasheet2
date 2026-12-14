<template>
  <PageShell width="wide">
    <PageHeader title="简易流程配置" subtitle="按业务需要填写内容、安排人员，即可开始使用" back back-label="返回流程列表" @back="router.push('/approval-templates')" />
    <el-alert v-if="!canManageTemplates" title="你没有流程配置权限" type="warning" :closable="false" />
    <div v-else-if="loading" role="status">正在读取流程配置…</div>
    <div v-else-if="loadError" role="alert">
      <p>{{ loadError }}</p>
      <el-button @click="load">重新读取</el-button>
      <el-button v-if="route.params.id" @click="router.push(`/approval-templates/${route.params.id}/edit`)">进入完整编辑器</el-button>
    </div>
    <div v-else class="simple-flow" data-testid="simple-workflow">
      <p v-if="savedId" class="simple-flow__hint">{{ hasPublishedVersion ? '正在编辑最新配置。发布新版本后用于新发起的批次，正在办理的批次继续使用原版本。' : '正在编辑已保存的草稿，发布后才可发起流程。' }}</p>
      <nav class="simple-flow__nav" aria-label="配置步骤">
        <button v-for="(title, index) in sections" :key="title" type="button" :aria-current="section === index ? 'step' : undefined" :disabled="busy" @click="goTo(index)">
          <span>{{ index + 1 }}</span>{{ title }}
        </button>
      </nav>
      <div v-if="errors.length" ref="errorPanel" class="simple-flow__errors" role="alert" tabindex="-1">
        <p v-for="error in errors" :key="error">{{ error }}</p>
      </div>
      <p v-if="notice" role="status" class="simple-flow__notice">{{ notice }}</p>
      <el-button v-if="conflict" @click="reload">重新读取最新配置</el-button>
      <fieldset :disabled="busy || conflict" class="simple-flow__body">
        <section v-show="section === 0" aria-label="业务信息">
          <fieldset v-if="showPresetChooser" class="simple-flow__presets" :disabled="!canChoosePreset" aria-describedby="simple-flow-preset-hint" data-testid="simple-flow-presets">
            <legend>选择起始流程</legend>
            <p id="simple-flow-preset-hint" class="simple-flow__hint">{{ canChoosePreset ? '先选一个合适的流程，接下来可以调整环节和人员。' : '已开始编辑，可在「安排环节」中继续调整。' }}</p>
            <div class="simple-flow__preset-options">
              <label v-for="option in presets" :key="option.id" class="simple-flow__preset">
                <input type="radio" name="simple-flow-preset" :value="option.id" :checked="preset === option.id" @change="choosePreset(option.id)" />
                <span><strong>{{ option.label }}</strong><span class="simple-flow__preset-description">{{ option.description }}</span></span>
              </label>
            </div>
          </fieldset>
          <label class="simple-flow__label" for="simple-flow-name">流程名称</label>
          <input id="simple-flow-name" v-model="draft.name" maxlength="100" placeholder="例如：设备报修、物品领用、项目验收" data-testid="simple-flow-name" />
          <h2>需要填写什么</h2>
          <p class="simple-flow__hint">直接改成业务中的名称。办理时填写的内容，在发起时可以留空。</p>
          <div v-for="(field, index) in draft.fields" :key="field.id" class="simple-flow__field" data-testid="simple-flow-field">
            <label>内容名称<input v-model="field.label" :aria-label="`第 ${index + 1} 项名称`" maxlength="100" /></label>
            <label>填写方式<select v-model="field.type" :aria-label="`第 ${index + 1} 项填写方式`">
              <option value="text">单行文字</option><option value="textarea">多行文字</option><option value="number">数字</option><option value="date">日期</option><option value="select">下拉选项</option>
            </select></label>
            <label>何时填写<select v-model="field.stage" :aria-label="`第 ${index + 1} 项填写时机`"><option value="request">发起时</option><option value="handling">办理时</option></select></label>
            <label class="simple-flow__check"><input v-model="field.required" type="checkbox" />必填</label>
            <button type="button" :aria-label="`删除第 ${index + 1} 项`" :disabled="draft.fields.length === 1" @click="removeField(field.id)">删除</button>
            <label v-if="field.type === 'select'" class="simple-flow__options">可选内容（每行一个）<textarea v-model="field.optionsText" :aria-label="`第 ${index + 1} 项选项`" rows="3" placeholder="普通\n紧急" /></label>
          </div>
          <button type="button" @click="addField">＋ 添加填写内容</button>
        </section>

        <section v-show="section === 1" aria-label="安排环节">
          <h2>安排环节和人员</h2>
          <p class="simple-flow__hint">环节按顺序进行。每个办理环节都可以单独选择多人如何配合。</p>
          <article v-for="(step, index) in draft.steps" :key="step.id" class="simple-flow__step" data-testid="simple-flow-step">
            <div class="simple-flow__step-title">
              <strong>第 {{ index + 1 }} 环节</strong>
              <div class="simple-flow__reorder">
                <button type="button" :disabled="index === 0" :aria-label="`上移第 ${index + 1} 环节`" @click="moveStep(index, -1)">上移</button>
                <button type="button" :disabled="index === draft.steps.length - 1" :aria-label="`下移第 ${index + 1} 环节`" @click="moveStep(index, 1)">下移</button>
                <button type="button" :disabled="draft.steps.length === 1" :aria-label="`删除第 ${index + 1} 环节`" @click="draft.steps.splice(index, 1)">删除</button>
              </div>
            </div>
            <div class="simple-flow__step-inputs">
              <label>环节名称<input v-model="step.name" :aria-label="`第 ${index + 1} 环节名称`" maxlength="100" /></label>
              <label>需要做什么<select v-model="step.type" :aria-label="`第 ${index + 1} 环节类型`" @change="resetHandlerOptions(step)"><option value="handler">填写并完成办理</option><option value="approval">同意或驳回</option></select></label>
            </div>
            <label class="simple-flow__label">{{ step.type === 'approval' ? '审批人' : '负责人' }}</label>
            <label v-if="step.type === 'handler'" class="simple-flow__check"><input type="checkbox" :checked="step.recipientMode === 'batch_owner'" :disabled="busy || step.workMode === 'serial'" @change="step.recipientMode = ($event.target as HTMLInputElement).checked ? 'batch_owner' : 'fixed'" />来自批次负责人列（由表内下推设置指定）</label>
            <SimpleWorkflowPeoplePicker v-if="step.recipientMode !== 'batch_owner'" v-model="step.userIds" :placeholder="`选择第 ${index + 1} 环节${step.type === 'approval' ? '审批人' : '负责人'}`" :disabled="busy || conflict" @labels="rememberPeople" />
            <fieldset v-if="step.type === 'handler'" class="simple-flow__modes">
              <legend>办理方式</legend>
              <div class="simple-flow__preset-options">
                <label v-for="mode in workModes" :key="mode.id" class="simple-flow__preset" :class="{ 'simple-flow__mode-selected': (step.workMode ?? 'shared') === mode.id }">
                  <input type="radio" :name="`work-mode-${step.id}`" :value="mode.id"
                    :checked="(step.workMode ?? 'shared') === mode.id"
                    :disabled="mode.id === 'serial' && step.recipientMode === 'batch_owner'"
                    @change="chooseMode(step, mode.id)" />
                  <span><strong>{{ mode.label }}</strong><span class="simple-flow__preset-description">{{ mode.description }}</span></span>
                </label>
              </div>
              <p v-if="step.workMode === 'independent'" class="simple-flow__hint"><template v-if="step.recipientMode !== 'batch_owner'">请选择至少两位负责人。</template>每人的答复单独保存在流程里，发起内容保持原样。批量办理时，逐行填写的结果不会覆盖来源表。</p>
              <p v-if="step.recipientMode === 'batch_owner'" class="simple-flow__hint">按来源表分派给本批负责人。串行办理需要手动选人并安排顺序。</p>
              <template v-if="step.workMode === 'serial'">
                <p class="simple-flow__hint">选择至少两位负责人，可调整办理顺序。保存后，每人对应一个办理环节。</p>
                <ol class="simple-flow__people">
                  <li v-for="(id, position) in step.userIds" :key="id">
                    <span>{{ position + 1 }}. {{ people[id] || '已选人员' }}</span>
                    <button type="button" :disabled="position === 0" :aria-label="`上移第 ${position + 1} 位负责人`" @click="movePerson(step, position, -1)">上移</button>
                    <button type="button" :disabled="position === step.userIds.length - 1" :aria-label="`下移第 ${position + 1} 位负责人`" @click="movePerson(step, position, 1)">下移</button>
                  </li>
                </ol>
              </template>
            </fieldset>
            <div v-if="step.type === 'handler'" class="simple-flow__editable">
              <strong>这个环节可以填写</strong>
              <label v-for="field in draft.fields" :key="field.id" class="simple-flow__check">
                <input v-model="step.editableFieldIds" type="checkbox" :value="field.id" />{{ field.label || '未命名内容' }}<span v-if="field.stage === 'handling' && field.required">（必填）</span>
              </label>
              <p class="simple-flow__hint">未勾选的内容只能查看。</p>
            </div>
            <p v-else class="simple-flow__hint">审批人查看填写内容，决定同意或驳回。</p>
          </article>
          <div class="simple-flow__add">
            <button type="button" @click="addStep('approval')">＋ 添加审批环节</button>
            <button type="button" @click="addStep('handler')">＋ 添加办理环节</button>
          </div>
          <h2>全部完成后通知谁</h2>
          <p class="simple-flow__hint">选填。所选人员收到站内抄送，可查看本次流程。</p>
          <SimpleWorkflowPeoplePicker v-model="draft.ccUserIds" placeholder="选择完成后知会的人员（可不选）" :disabled="busy" @labels="rememberPeople" />
        </section>

        <section v-show="section === 2" aria-label="预览并启用">
          <h2>{{ draft.name || '未命名流程' }}</h2>
          <p class="simple-flow__hint">按以下顺序流转；有审批被驳回时结束，不会继续办理或发送完成抄送。</p>
          <ol class="simple-flow__preview" data-testid="simple-flow-preview">
            <li><strong>发起</strong><p>{{ requestFieldSummary }}</p></li>
            <li v-for="step in draft.steps" :key="step.id">
              <strong>{{ step.name }} · {{ step.type === 'approval' ? '审批' : workModeLabel(step) }}</strong>
              <p>{{ step.recipientMode === 'batch_owner' ? '来自批次负责人列' : peopleSummary(step.userIds, step.workMode === 'serial' ? ' → ' : '、') }}</p>
              <p v-if="step.workMode === 'independent'">每人独立提交，全部完成后再进入下一环节。</p>
              <p v-if="step.workMode === 'serial'">依次交给每位负责人。批量回填设置按环节位置保留，增减人员后请核对各环节的回填列。</p>
              <p v-if="step.type === 'handler'">{{ editableSummary(step) }}</p>
            </li>
            <li v-if="draft.ccUserIds.length"><strong>完成通知</strong><p>{{ peopleSummary(draft.ccUserIds) }}</p></li>
            <li><strong>完成</strong></li>
          </ol>
          <p class="simple-flow__hint">启用后，有发起权限的成员可在审批中心选用，也可在多维表记录的“送审”中选择。填写结果保存在流程内。</p>
          <details class="simple-flow__advanced">
            <summary>需要条件分支、角色选人等高级设置</summary>
            <p>先保存当前配置，再进入完整编辑器继续设置。</p>
            <button type="button" @click="save('advanced')">保存并进入高级设置</button>
          </details>
        </section>
      </fieldset>
      <footer class="simple-flow__footer">
        <el-button v-if="section > 0" :disabled="busy" @click="section--">上一步</el-button>
        <el-button v-if="section < 2" type="primary" :disabled="busy" @click="goTo(section + 1)">下一步</el-button>
        <template v-else>
          <el-button :disabled="busy || conflict" @click="save('draft')">保存草稿</el-button>
          <el-button type="primary" :loading="busy" :disabled="conflict" data-testid="simple-flow-enable" @click="save('publish')">{{ published ? '已启用，查看流程' : hasPublishedVersion ? '发布新版本' : '启用流程' }}</el-button>
        </template>
      </footer>
    </div>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter, useRoute } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import PageShell from '../../components/layout/PageShell.vue'
import PageHeader from '../../components/layout/PageHeader.vue'
import SimpleWorkflowPeoplePicker from '../../approvals/components/SimpleWorkflowPeoplePicker.vue'
import { createTemplate, getTemplate, publishTemplate, updateTemplate } from '../../approvals/api'
import { useApprovalPermissions } from '../../approvals/permissions'
import { describeTemplateAuthoringError } from '../../approvals/templateAuthoringErrors'
import { buildSimpleWorkflow, newSimpleWorkflow, simpleHandlerMode, simpleWorkflowFromTemplate, SIMPLE_WORKFLOW_POLICY, simpleWorkflowId, simpleWorkflowPresetSteps, validateSimpleWorkflow, type SimpleHandlerWorkMode, type SimpleWorkflowPreset, type SimpleWorkflowStep } from '../../approvals/simpleWorkflow'

const router = useRouter()
const route = useRoute()
const { canManageTemplates } = useApprovalPermissions()
const sections = ['业务信息', '安排环节', '预览并启用']
const workModes = [
  { id: 'serial', label: '串行办理', description: '按指定顺序通知，上一位完成后再交给下一位。' },
  { id: 'independent', label: '独立并行', description: '同时通知，各自填写和提交，全员完成后继续。' },
  { id: 'shared', label: '多人共同办理', description: '一起填写一份结果，每个人都需确认完成。也适合单人办理。' },
] as const
const presets = [
  { id: 'direct', label: '直接办理', description: '发起后直接交给负责人办理。' },
  { id: 'approve_then_handle', label: '先审批后办理', description: '审批同意后，再交给负责人办理。' },
] as const
const section = ref(0)
const draft = ref(newSimpleWorkflow())
const draftSnapshot = computed(() => JSON.stringify(draft.value))
const savedSnapshot = ref('')
const presetSnapshot = ref('')
const preset = ref<SimpleWorkflowPreset>('direct')
const savedId = ref('')
const revision = ref('')
const hasPublishedVersion = ref(false)
const loading = ref(false)
const loadError = ref('')
const conflict = ref(false)
let generation = 0
const publishedSnapshot = ref('')
const published = computed(() => publishedSnapshot.value === draftSnapshot.value)
const busy = ref(false)
const errors = ref<string[]>([])
const errorPanel = ref<HTMLElement | null>(null)
const notice = ref('')
const people = ref<Record<string, string>>({})
const dirty = computed(() => draftSnapshot.value !== savedSnapshot.value)
const showPresetChooser = computed(() => !route.params.id && !savedId.value)
const canChoosePreset = computed(() => showPresetChooser.value && !busy.value && !conflict.value && draftSnapshot.value === presetSnapshot.value)
const requestFieldSummary = computed(() => draft.value.fields.filter(field => field.stage === 'request').map(field => `${field.label}${field.required ? '（必填）' : ''}`).join('、') || '填写申请信息')

async function load() {
  const own = ++generation
  busy.value = false
  savedId.value = ''; revision.value = ''; publishedSnapshot.value = ''; hasPublishedVersion.value = false
  errors.value = []; loadError.value = ''; notice.value = ''; conflict.value = false; section.value = 0
  draft.value = newSimpleWorkflow(route.query.batchOwners === '1')
  preset.value = 'direct'
  savedSnapshot.value = draftSnapshot.value
  presetSnapshot.value = savedSnapshot.value
  loading.value = false
  const id = typeof route.params.id === 'string' ? route.params.id : ''
  if (!id || !canManageTemplates.value) return
  loading.value = true
  try {
    const template = await getTemplate(id)
    if (own !== generation) return
    const decoded = simpleWorkflowFromTemplate(template)
    if (!decoded || template.id !== id) {
      loadError.value = template.status === 'archived' ? '此流程已停用，请在流程详情中启用后再编辑。' : '此流程包含简易配置暂不支持的设置，请使用完整编辑器。'
      return
    }
    if (!template.revision) throw new Error('Template revision missing')
    draft.value = decoded; savedId.value = id; revision.value = template.revision
    savedSnapshot.value = JSON.stringify(decoded)
    hasPublishedVersion.value = !!template.activeVersionId
    if (template.status === 'published' && template.activeVersionId === template.latestVersionId) publishedSnapshot.value = savedSnapshot.value
  } catch {
    if (own === generation) loadError.value = '无法读取流程配置，请核对权限后重试。'
  } finally { if (own === generation) loading.value = false }
}
watch([() => route.params.id, canManageTemplates], load, { immediate: true })

function choosePreset(next: SimpleWorkflowPreset) {
  if (!canChoosePreset.value || next === preset.value) return
  const batchOwners = draft.value.steps.some(step => step.recipientMode === 'batch_owner')
  draft.value.steps = simpleWorkflowPresetSteps(next, batchOwners)
  preset.value = next
  presetSnapshot.value = draftSnapshot.value
}

async function reload() {
  if (busy.value) return
  if (dirty.value || conflict.value) {
    try { await ElMessageBox.confirm('重新读取会替换当前填写内容。请先记录需要保留的修改。', '重新读取配置', { confirmButtonText: '重新读取', cancelButtonText: '继续查看', type: 'warning' }) }
    catch { return }
  }
  await load()
}

function rememberPeople(users: { id: string; name: string }[]) {
  for (const user of users) people.value[user.id] = user.name
}
function peopleSummary(ids: string[], separator = '、') {
  return ids.map(id => people.value[id] || '已选人员').join(separator) || '尚未选择负责人'
}
function workModeLabel(step: SimpleWorkflowStep) {
  const selected = simpleHandlerMode(step)
  return workModes.find(mode => mode.id === selected)?.label ?? '办理'
}
function resetHandlerOptions(step: SimpleWorkflowStep) {
  if (step.type !== 'approval') return
  step.recipientMode = 'fixed'
  delete step.workMode
}
function chooseMode(step: SimpleWorkflowStep, mode: SimpleHandlerWorkMode) {
  if (busy.value || conflict.value || step.type !== 'handler' || (mode === 'serial' && step.recipientMode === 'batch_owner')) return
  if (mode === 'shared') delete step.workMode
  else step.workMode = mode
}
function movePerson(step: SimpleWorkflowStep, index: number, delta: number) {
  const target = index + delta
  if (busy.value || conflict.value || step.workMode !== 'serial' || target < 0 || target >= step.userIds.length) return
  ;[step.userIds[index], step.userIds[target]] = [step.userIds[target], step.userIds[index]]
}
function editableSummary(step: SimpleWorkflowStep) {
  const fields = draft.value.fields.filter(field => step.editableFieldIds.includes(field.id))
  return fields.length ? `填写：${fields.map(field => `${field.label}${field.stage === 'handling' && field.required ? '（必填）' : ''}`).join('、')}` : '查看内容后完成办理'
}
function addField() {
  draft.value.fields.push({ id: simpleWorkflowId('field'), label: '', type: 'text', stage: 'request', required: false, optionsText: '' })
}
function removeField(id: string) {
  draft.value.fields = draft.value.fields.filter(field => field.id !== id)
  for (const step of draft.value.steps) step.editableFieldIds = step.editableFieldIds.filter(fieldId => fieldId !== id)
}
function addStep(type: SimpleWorkflowStep['type']) {
  draft.value.steps.push({ id: simpleWorkflowId('step'), name: type === 'approval' ? '审批' : '办理', type, userIds: [], editableFieldIds: type === 'handler' ? draft.value.fields.filter(field => field.stage === 'handling').map(field => field.id) : [] })
}
function moveStep(index: number, delta: number) {
  const steps = draft.value.steps
  if (index + delta < 0 || index + delta >= steps.length) return
  ;[steps[index], steps[index + delta]] = [steps[index + delta], steps[index]]
}
async function showErrors(messages: string[]) {
  errors.value = messages
  await nextTick()
  errorPanel.value?.focus()
}
function goTo(target: number) {
  const messages = target <= section.value ? [] : validateSimpleWorkflow(draft.value, target === 1 ? 'fields' : undefined)
  if (messages.length) { void showErrors(messages); return }
  errors.value = []
  section.value = target
}
async function save(action: 'draft' | 'publish' | 'advanced') {
  if (busy.value || loading.value || loadError.value || conflict.value || !canManageTemplates.value) return
  const messages = validateSimpleWorkflow(draft.value)
  if (messages.length) { await showErrors(messages); return }
  if (action === 'publish' && published.value) { await router.push(`/approval-templates/${savedId.value}`); return }
  busy.value = true
  errors.value = []
  notice.value = ''
  let destination = ''
  const wasNew = !savedId.value
  const own = generation
  try {
    const payload = buildSimpleWorkflow(draft.value)
    if (!savedId.value || dirty.value) {
      const saved = savedId.value ? await updateTemplate(savedId.value, {
        name: payload.name, formSchema: payload.formSchema, approvalGraph: payload.approvalGraph, expectedRevision: revision.value,
      }) : await createTemplate(payload)
      if (own !== generation) return
      if (!saved.revision) throw new Error('Template revision missing')
      savedId.value = saved.id
      revision.value = saved.revision
      savedSnapshot.value = JSON.stringify(draft.value)
    }
    if (action === 'publish') {
      await publishTemplate(savedId.value, { policy: { ...SIMPLE_WORKFLOW_POLICY }, expectedRevision: revision.value })
      if (own !== generation) return
      publishedSnapshot.value = savedSnapshot.value
      notice.value = '流程已启用，可在审批中心或记录送审中选用。'
      destination = `/approval-templates/${savedId.value}`
    } else if (action === 'advanced') {
      destination = `/approval-templates/${savedId.value}/edit`
    } else {
      notice.value = hasPublishedVersion.value ? '草稿已保存，发布新版本后生效。当前启用版本继续可用。' : '草稿已保存，尚未启用。可以继续调整后启用流程。'
      if (wasNew) destination = `/approval-templates/${savedId.value}/simple-edit`
    }
  } catch (error) {
    if (own !== generation) return
    conflict.value = !!error && typeof error === 'object' && 'code' in error && error.code === 'APPROVAL_TEMPLATE_REVISION_CONFLICT'
    const fallback = savedId.value && !dirty.value
      ? '草稿已保存，但流程未启用。请重试；仍失败时可进入高级设置查看发布校验。'
      : '保存失败，请重试。当前填写内容已保留。'
    await showErrors([describeTemplateAuthoringError(error, fallback)])
  } finally {
    if (own === generation) busy.value = false
  }
  if (destination) {
    if (wasNew && action === 'draft') await router.replace(destination)
    else await router.push(destination)
  }
}

async function confirmLeave() {
  if (busy.value) return false
  if (!dirty.value) return true
  try {
    await ElMessageBox.confirm('当前配置还未保存，离开后需要重新填写。', '离开配置', { confirmButtonText: '离开', cancelButtonText: '继续配置', type: 'warning' })
    return true
  } catch { return false }
}
onBeforeRouteLeave(confirmLeave)
onBeforeRouteUpdate(confirmLeave)
function beforeUnload(event: BeforeUnloadEvent) {
  if (dirty.value || busy.value) { event.preventDefault(); event.returnValue = '' }
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => { generation++; window.removeEventListener('beforeunload', beforeUnload) })
</script>

<style scoped>
.simple-flow { max-width: 900px; margin: 0 auto; color: var(--ms-text-1, #243146); }
.simple-flow__nav { display: flex; gap: 8px; margin: 24px 0; }
.simple-flow__nav button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; }
.simple-flow__nav [aria-current="step"] { color: var(--ms-color-primary, #3370ff); border-color: currentColor; background: var(--ms-bg-page, #f5f7fb); }
.simple-flow__nav span { font-weight: 700; }
.simple-flow__body { min-width: 0; margin: 0; padding: 24px; border: 1px solid var(--ms-border, #dce2eb); border-radius: 12px; background: var(--ms-bg-card, #fff); }
.simple-flow h2 { margin: 24px 0 8px; font-size: 18px; }
.simple-flow h2:first-child { margin-top: 0; }
.simple-flow label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; min-width: 0; }
.simple-flow__label { margin: 12px 0 8px; }
.simple-flow input:not([type="checkbox"]):not([type="radio"]), .simple-flow select, .simple-flow textarea { width: 100%; min-width: 0; box-sizing: border-box; border: 1px solid var(--ms-border, #dce2eb); border-radius: 6px; padding: 9px 10px; font: inherit; color: inherit; background: var(--ms-bg-card, #fff); }
.simple-flow button { border: 1px solid var(--ms-border, #dce2eb); padding: 8px 12px; border-radius: 6px; background: var(--ms-bg-card, #fff); color: inherit; font: inherit; cursor: pointer; }
.simple-flow button:disabled { opacity: .45; cursor: default; }
.simple-flow__hint { margin: 8px 0 16px; color: var(--ms-text-2, #526078); font-size: 14px; line-height: 1.6; }
.simple-flow__presets { min-width: 0; margin: 0 0 20px; padding: 0; border: 0; }
.simple-flow__presets legend { padding: 0; font-weight: 700; }
.simple-flow__modes { min-width: 0; margin: 18px 0 0; padding: 0; border: 0; font-size: 14px; }
.simple-flow__modes legend { padding: 0; margin-bottom: 8px; font-weight: 700; }
.simple-flow__modes label:has(input:disabled) { opacity: .6; }
.simple-flow__people { padding: 0; }
.simple-flow__people li { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.simple-flow__people span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.simple-flow__preset-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 10px; }
.simple-flow label.simple-flow__preset { flex-direction: row; align-items: start; gap: 8px; padding: 12px; border: 1px solid var(--ms-border, #dce2eb); border-radius: 8px; }
.simple-flow label.simple-flow__mode-selected { border-color: var(--ms-color-primary, #3370ff); background: var(--ms-bg-page, #f5f7fb); }
.simple-flow__preset input { accent-color: var(--ms-color-primary, #3370ff); }
.simple-flow__preset-description { display: block; margin-top: 4px; color: var(--ms-text-2, #526078); }
.simple-flow__field { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) auto auto; gap: 10px; align-items: end; padding: 16px 0; border-bottom: 1px solid var(--ms-border-light, #edf0f5); margin-bottom: 12px; }
.simple-flow label.simple-flow__check { flex-direction: row; align-items: center; gap: 6px; padding: 9px 0; }
.simple-flow__options { grid-column: 1 / -1; }
.simple-flow__step { padding: 20px; margin: 16px 0; border: 1px solid var(--ms-border, #dce2eb); border-radius: 8px; }
.simple-flow__step-title, .simple-flow__add, .simple-flow__reorder { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.simple-flow__step-title { justify-content: space-between; }
.simple-flow__step-inputs { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 16px 0; }
.simple-flow__editable { margin-top: 18px; font-size: 14px; }
.simple-flow__editable strong { display: block; margin-bottom: 6px; }
.simple-flow__preview { padding-left: 28px; }
.simple-flow__preview li { padding: 12px; margin-bottom: 8px; border-left: 3px solid var(--ms-color-primary, #3370ff); background: var(--ms-bg-page, #f5f7fb); overflow-wrap: anywhere; }
.simple-flow__preview p { margin: 8px 0 0; font-size: 14px; }
.simple-flow__advanced { margin-top: 24px; font-size: 14px; }
.simple-flow__advanced summary { cursor: pointer; }
.simple-flow__footer { display: flex; justify-content: flex-end; gap: 10px; padding: 20px 0; }
.simple-flow__errors { background: #fff0ef; color: #9d231e; padding: 12px 18px; border-radius: 8px; margin-bottom: 16px; }
.simple-flow__errors p { margin: 6px 0; }
.simple-flow__notice { color: #196b45; background: #effbf4; padding: 12px; }
@media (max-width: 600px) {
  .simple-flow__body { padding: 16px; }
  .simple-flow__field { grid-template-columns: 1fr 1fr; }
  .simple-flow__step { padding: 12px; }
  .simple-flow__step-inputs { grid-template-columns: 1fr; }
  .simple-flow__nav button { padding: 8px 4px; font-size: 13px; gap: 4px; }
}
</style>
