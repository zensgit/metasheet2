<template>
  <Teleport to="body">
    <dialog ref="panel" class="workflow-links" aria-labelledby="workflow-links-title" data-testid="workflow-links-dialog" @cancel.prevent="close">
      <header>
        <div>
          <small>{{ tr('表设置', 'Sheet settings') }} · {{ sheetName }}</small>
          <h2 id="workflow-links-title">{{ tr('关联流程', 'Linked workflows') }}</h2>
        </div>
        <MtIconButton :disabled="saving" :aria-label="tr('关闭', 'Close')" @click="close">×</MtIconButton>
      </header>
      <div class="workflow-links__body">
        <p>{{ tr('选择本表允许发起的流程。办理人和顺序由流程模板决定，修改关联只影响之后发起的批次。', 'Choose workflows for this sheet. Templates control handlers and order. Changes apply to future batches.') }}</p>
        <p>{{ tr('关联流程后，新批次改用「发起流程」，不再使用「批次下推与办理设置」里的分组、负责人和结果列。', 'Once a workflow is linked, new batches use Start workflow. The grouping, owner and result columns in Batch workflow settings no longer apply.') }}</p>
        <p v-if="loading" role="status">{{ tr('正在读取关联…', 'Loading links…') }}</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <fieldset v-if="settings" :disabled="saving || loading">
          <div class="workflow-links__row">
            <select v-model="candidate" data-testid="workflow-link-template" @change="notice = ''" :aria-label="tr('已发布的流程', 'Published workflows')">
              <option value="">{{ tr('选择已发布的流程', 'Choose a published workflow') }}</option>
              <option v-for="item in choices" :key="item.id" :value="item.id">{{ item.name || tr('未命名流程', 'Untitled workflow') }}</option>
            </select>
            <MtButton :disabled="!candidate || settings.links.length >= 20" data-testid="workflow-link-add" @click="add">{{ tr('添加关联', 'Link workflow') }}</MtButton>
            <MtButton @click="refresh">{{ tr('刷新流程', 'Refresh workflows') }}</MtButton>
            <a v-if="canDesign" target="_blank" rel="noopener" href="/approval-templates/quick-start">{{ tr('新建流程', 'New workflow') }}</a>
          </div>
          <p v-if="templates.length >= 200">{{ tr('可选列表展示前 200 个已发布流程。', 'The first 200 published workflows are listed.') }}</p>
          <p v-if="!settings.links.length">{{ tr('本表暂未关联流程。', 'This sheet has no linked workflows.') }}</p>
          <article v-for="(link, i) in settings.links" :key="link.templateId" data-testid="workflow-link">
            <div class="workflow-links__row">
              <strong>{{ link.name || tr('不可用的流程', 'Unavailable workflow') }}</strong>
              <a v-if="canDesign && !link.unavailable" :href="'/approval-templates/' + encodeURIComponent(link.templateId) + '/edit'" target="_blank" rel="noopener">{{ tr('编辑流程', 'Edit workflow') }}</a>
              <MtButton size="sm" data-testid="workflow-link-remove" @click="settings.links.splice(i, 1); notice = ''">{{ tr('移除关联', 'Unlink') }}</MtButton>
            </div>
            <p v-if="link.unavailable" role="alert">{{ tr('请检查发布状态和权限。若流程人员或环节已变化，请先移除关联，再重新添加并配置岗位。', 'Check publication and permissions. If handlers or steps changed, unlink and add the workflow again to reassign roles.') }}</p>
            <template v-else>
              <p v-if="!nodes.get(link.templateId)?.length">{{ tr('按已发布的流程办理。要按岗位回到原表填写，请在流程设计中添加指定多人独立并行、全部提交的办理环节。', 'Uses the published workflow. For role-specific sheet entry, configure an independent step where all fixed handlers submit.') }}</p>
              <p v-else>{{ tr('可选环节回到原表分岗填写。未勾选的环节沿用流程中的独立答复。', 'Choose which steps write to this sheet. Unchecked steps keep responses in the workflow.') }}</p>
              <section v-for="step in nodes.get(link.templateId)" :key="step.key">
                <label>
                  <input type="checkbox" data-testid="workflow-link-bind" :checked="isBound(link, step.key)" @change="toggleStep(link, step)" />
                  {{ step.name }} · {{ tr('按岗位填写原表', 'Fill the sheet by role') }}
                </label>
                <div class="workflow-links__posts">
                  <div v-for="(post, index) in link.posts.filter(item => item.nodeKey === step.key)" :key="post.userId" class="workflow-links__post">
                    <strong>{{ getResolvedUserName(post.userId) || tr(`办理人 ${index + 1}（姓名暂不可用）`, `Handler ${index + 1} (name unavailable)`) }}</strong>
                    <label>{{ tr('岗位名称', 'Role name') }}
                      <input v-model.trim="post.label" data-testid="workflow-post-name" maxlength="60" :placeholder="tr('例如采购、仓库', 'e.g. Procurement')" />
                    </label>
                    <div v-for="(bound, fieldIndex) in post.fields" :key="bound.id" class="workflow-links__row">
                      <span>{{ fieldNames.get(bound.id) || tr('已不可用的列', 'Unavailable column') }}</span>
                      <label><input v-model="bound.required" type="checkbox" data-testid="workflow-post-required" />{{ tr('必填', 'Required') }}</label>
                      <MtIconButton :aria-label="tr('移除此列', 'Remove column')" @click="post.fields.splice(fieldIndex, 1)">×</MtIconButton>
                    </div>
                    <select data-testid="workflow-post-field" :aria-label="tr('添加可填写列', 'Add writable column')" :disabled="post.fields.length >= 20" @change="bindField(link, post, $event)">
                      <option value="">{{ tr('添加可填写列', 'Add writable column') }}</option>
                      <option v-for="field in availableFields(link)" :key="field.id" :value="field.id">{{ field.name }}</option>
                    </select>
                  </div>
                </div>
              </section>
              <div v-if="incompatible(link)" role="alert">
                {{ tr('流程的环节或人员已变化，请重新分配岗位和列。', 'Workflow steps or handlers changed. Reassign roles and columns.') }}
                <MtButton @click="link.posts = []">{{ tr('清除岗位设置', 'Reset role settings') }}</MtButton>
              </div>
            </template>
          </article>
        </fieldset>
      </div>
      <footer>
        <span v-if="problem || notice" role="status" data-testid="workflow-links-notice">{{ problem || notice }}</span>
        <MtButton v-if="!settings || error" :disabled="loading || saving" @click="load">{{ tr('重新读取', 'Reload') }}</MtButton>
        <MtButton :disabled="saving" @click="close">{{ tr('取消', 'Cancel') }}</MtButton>
        <MtButton variant="primary" data-testid="workflow-links-save" :disabled="loading || saving || !settings || !!problem || (!changed && !candidate)" @click="save">
          {{ tr('保存关联', 'Save links') }}
        </MtButton>
      </footer>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import { useApprovalPermissions } from '../../approvals/permissions'
import type { HandlerNodeConfig } from '../../types/approval'
import type { MetaApprovalTemplateSummary, MetaField } from '../types'
import { isFieldAlwaysReadOnly, isFieldHumanWriteLocked, isPropertyHiddenField } from '../utils/field-permissions'
import type { MultitableApiClient } from '../api/client'
import { getWorkflowLinks, saveWorkflowLinks, type WorkflowLink, type WorkflowLinkSettings, type WorkflowPost } from '../api/batch-workflow-links'
import { MtButton, MtIconButton } from '../ui'

const props = defineProps<{ sheetId: string; sheetName: string; client: MultitableApiClient; fields: MetaField[] }>()
const emit = defineEmits<{ (event: 'close'): void; (event: 'saved', count: number): void }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const { canManageTemplates: canDesign } = useApprovalPermissions()
const panel = ref<HTMLDialogElement>()
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const settings = ref<WorkflowLinkSettings>()
const templates = shallowRef<MetaApprovalTemplateSummary[]>([])
const candidate = ref('')
// What the server sent, before the published versions are read: a version published since then still has to be saved.
// `unavailable` counts, because unlinking a broken link and adding the workflow again is how it is repaired.
const baseline = ref('')
const snapshot = (links: WorkflowLink[]) => JSON.stringify(links.map(({ templateId, definitionId, posts, unavailable }) => ({ templateId, definitionId, posts, unavailable: !!unavailable })))
const changed = computed(() => !!settings.value && snapshot(settings.value.links) !== baseline.value)
type Step = { key: string; name: string; users: string[] }
const nodes = ref(new Map<string, Step[]>())
const choices = computed(() => templates.value.filter(item => (!item.status || item.status === 'published') && !settings.value?.links.some(link => link.templateId === item.id)))
const eligible = computed(() => props.fields.filter(field =>
  ['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect'].includes(field.type)
  && !isFieldAlwaysReadOnly(field) && !isFieldHumanWriteLocked(field) && !isPropertyHiddenField(field)))
const fieldNames = computed(() => new Map(eligible.value.map(field => [field.id, field.name])))
let generation = 0

function availableFields(link: WorkflowLink) {
  const used = new Set(link.posts.flatMap(post => post.fields.map(field => field.id)))
  return eligible.value.filter(field => !used.has(field.id))
}
function bindField(link: WorkflowLink, post: WorkflowPost, event: Event) {
  const select = event.target as HTMLSelectElement
  const selected = availableFields(link).find(field => field.id === select.value)
  if (post.fields.length < 20 && selected) {
    post.fields.push({ id: selected.id, type: selected.type, required: true })
  }
  select.value = ''
}
const isBound = (link: WorkflowLink, key: string) => link.posts.some(post => post.nodeKey === key)
function toggleStep(link: WorkflowLink, step: Step) {
  if (isBound(link, step.key)) link.posts = link.posts.filter(post => post.nodeKey !== step.key)
  else link.posts.push(...step.users.map(userId => ({ nodeKey: step.key, userId, label: '', fields: [] })))
}
function incompatible(link: WorkflowLink) {
  const steps = nodes.value.get(link.templateId) ?? []
  const expected = steps.filter(step => isBound(link, step.key)).flatMap(step => step.users.map(userId => [step.key, userId]))
  return expected.length !== link.posts.length || expected.some(([key, id]) => !link.posts.some(post => post.nodeKey === key && post.userId === id))
}
const problem = computed(() => {
  for (const link of settings.value?.links ?? []) {
    if (link.unavailable || incompatible(link)) return tr('请检查不可用的流程或岗位。', 'Check unavailable workflows or roles.')
    if (link.posts.length > 50) return tr('每个流程最多 50 个岗位。', 'Use up to 50 roles per workflow.')
    const used = new Set<string>()
    for (const post of link.posts) {
      if (!getResolvedUserName(post.userId)) return tr('请核对办理人姓名，无法读取时请刷新。', 'Check handler names. Refresh if unavailable.')
      if (!post.label.trim() || !post.fields.length) return tr('请为每位办理人填写岗位名称并选择可填写列。', 'Name each role and choose writable columns.')
      for (const field of post.fields) {
        if (!eligible.value.some(item => item.id === field.id && (!field.type || item.type === field.type)) || used.has(field.id)) {
          return tr('请移除重复或不可用的列。', 'Remove duplicate or unavailable columns.')
        }
        used.add(field.id)
      }
    }
  }
  return ''
})

async function inspect(link: WorkflowLink, own: number) {
  if (link.unavailable) return
  const { template, definitionId } = await props.client.getBatchWorkflowTemplate(props.sheetId, link.templateId)
  if (own !== generation) return
  const steps: Step[] = []
  for (const node of template.approvalGraph.nodes) {
    const config = node.config as HandlerNodeConfig | undefined
    const users = config?.assigneeSources
    if (node.type !== 'handler' || config?.handlerWorkMode !== 'independent' || config.handlerMode !== 'all'
      || users?.length !== 1 || users[0].kind !== 'static_user' || users[0].userIds.length < 2) continue
    steps.push({ key: node.key, name: node.name || tr('办理环节', 'Handler step'), users: users[0].userIds })
  }
  ensureUserNamesResolved(steps.flatMap(step => step.users))
  nodes.value.set(link.templateId, steps)
  link.name = template.name || link.name
  link.definitionId = definitionId
}

async function load() {
  if (saving.value || loading.value) return
  const own = ++generation
  settings.value = undefined
  error.value = ''
  notice.value = ''
  loading.value = true
  try {
    const data = await getWorkflowLinks(props.sheetId, () => own === generation)
    if (own !== generation) return
    settings.value = data
    baseline.value = snapshot(data.links)
    await refresh(own)
  } catch {
    if (own === generation) error.value = tr('读取关联流程失败，请检查权限后重试。', 'Cannot read workflow links. Check access and retry.')
  } finally {
    if (own === generation) loading.value = false
  }
}

async function refresh(initial?: number | MouseEvent) {
  if (!settings.value || saving.value || (loading.value && typeof initial !== 'number')) return
  const own = typeof initial === 'number' ? initial : ++generation
  loading.value = true
  error.value = ''
  notice.value = ''
  candidate.value = ''
  try {
    const list = await props.client.listApprovalTemplates({ status: 'published', pageSize: 200 })
    if (own !== generation) return
    templates.value = list.data
    await Promise.all(settings.value.links.map(link => inspect(link, own)))
  } catch {
    if (own === generation) error.value = tr('无法读取已发布版本，请刷新流程。', 'Could not load published versions. Refresh workflows.')
  } finally {
    if (own === generation) loading.value = false
  }
}

/** True only when the selected workflow is now in the list. */
async function add(): Promise<boolean> {
  const item = choices.value.find(choice => choice.id === candidate.value)
  if (!item || !settings.value || loading.value || settings.value.links.length >= 20) return false
  const own = ++generation
  const link = { templateId: item.id, definitionId: '', name: item.name ?? '', posts: [] }
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    await inspect(link, own)
    if (own !== generation) return false
    settings.value.links.push(link)
    candidate.value = ''
    return true
  } catch {
    if (own === generation) error.value = tr('流程不可用，请刷新后重试。', 'Workflow unavailable. Refresh and retry.')
    return false
  } finally {
    if (own === generation) loading.value = false
  }
}

async function save() {
  if (!settings.value || problem.value || loading.value || saving.value) return
  // A workflow that is selected but not yet added is what the manager means to link. Saving without it
  // would report success for a list that does not contain it.
  if (candidate.value) {
    const id = candidate.value
    if (settings.value.links.length >= 20) {
      notice.value = tr('每张表最多关联 20 个流程，请先移除一个再添加。', 'A sheet can link up to 20 workflows. Unlink one first.')
      return
    }
    if (!await add()) return
    if (nodes.value.get(id)?.length) {
      notice.value = tr('已添加，尚未保存。此流程可以按岗位填写原表，请核对岗位设置，再点击「保存关联」。', 'Added but not saved yet. This workflow can fill the sheet by role. Review the role settings, then save again.')
      return
    }
    if (problem.value) return
  }
  if (!changed.value) return
  const own = ++generation
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const { length } = settings.value.links
    await saveWorkflowLinks(props.sheetId, settings.value, () => own === generation)
    if (own === generation) emit('saved', length)
  } catch (reason) {
    if (own === generation) error.value = (reason as { status?: number }).status === 409
      ? tr('关联或流程版本已变化，请重新读取后核对。', 'Links or published versions changed. Reload and review.')
      : tr('无法保存，请检查权限、岗位和列设置后重试。', 'Could not save. Check permissions, roles and columns.')
  } finally {
    if (own === generation) saving.value = false
  }
}
function close() {
  if (!saving.value) emit('close')
}
onMounted(() => {
  if (panel.value?.showModal) panel.value.showModal()
  else panel.value?.setAttribute('open', '')
  void load()
})
onBeforeUnmount(() => { ++generation; panel.value?.close?.() })
</script>

<style scoped>
.workflow-links { margin: auto; width: min(820px, calc(100% - 32px)); padding: 0; border: 1px solid var(--ms-border); border-radius: 12px; color: var(--ms-text-1); background: var(--ms-bg-card); }
.workflow-links::backdrop { background: rgb(0 0 0 / 32%); }
header, footer, .workflow-links__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
header, footer { padding: 14px 18px; border-bottom: 1px solid var(--ms-border); justify-content: space-between; }
h2 { margin: 3px 0 0; font-size: 18px; }
footer { border-top: 1px solid var(--ms-border); justify-content: flex-end; }
footer span { margin-inline-end: auto; font-size: 13px; }
.workflow-links__body { max-height: 62dvh; overflow: auto; padding: 12px 18px; }
fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
article { padding: 12px; border: 1px solid var(--ms-border); margin-top: 12px; border-radius: 8px; overflow-wrap: anywhere; }
article strong { margin-inline-end: auto; }
section { padding-block: 8px; }
.workflow-links__posts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 10px; }
.workflow-links__post { background: var(--el-fill-color-light); padding: 12px; margin-top: 10px; display: grid; gap: 8px; border-radius: 6px; align-content: start; }
.workflow-links__post label { display: flex; align-items: center; gap: 6px; }
.workflow-links__post span { flex: 1; min-width: 0; }
select, input:not([type=checkbox]) { border: 1px solid var(--ms-border); border-radius: 5px; padding: 7px; background: var(--ms-bg-card); color: inherit; min-width: 0; max-width: 100%; }
input:not([type=checkbox]) { flex: 1; }
p { margin-block: 4px 10px; line-height: 1.6; }
p, small { color: var(--ms-text-2); }
a { color: var(--ms-color-primary); }
[role=alert] { color: var(--ms-color-danger); }
</style>
