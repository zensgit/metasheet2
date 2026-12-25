<template>
  <PageShell width="default">
    <div data-testid="connector-catalog">
      <PageHeader
        :title="bi('数据工厂', 'Data Factory')"
        :subtitle="bi(
          '查看已连接的系统，测试是否可用，并选择要连接的系统。',
          'See connected systems, test them, and connect a new one.',
        )"
      >
        <template #actions>
          <button
            type="button"
            class="connector-catalog__button connector-catalog__button--primary"
            data-testid="connector-catalog-add"
            @click="openWizard(null)"
          >{{ bi('新增连接', 'Add connection') }}</button>
          <router-link
            class="connector-catalog__link"
            data-testid="connector-catalog-advanced"
            to="/integrations/workbench/advanced"
          >{{ bi('实施设置', 'Implementer settings') }}</router-link>
          <router-link
            class="connector-catalog__link"
            to="/help/integration"
          >{{ bi('帮助', 'Help') }}</router-link>
        </template>
      </PageHeader>

      <p v-if="loadError" class="connector-catalog__error">{{ loadError }}</p>
      <p v-else-if="adaptersFailed" class="connector-catalog__error" data-testid="connector-catalog-adapters-failed">
        {{ bi('没能确认各连接支持哪些功能，「设置读取」等入口可能没有显示。', 'Could not check what each connection supports, so entries such as "Set up a read" may be missing.') }}
        <button type="button" class="connector-catalog__button" data-testid="connector-catalog-adapters-retry" @click="retryAdapters">{{ bi('重试', 'Retry') }}</button>
      </p>

      <div
        v-if="!loading && !loadError && systems.length === 0"
        class="connector-catalog__empty"
        data-testid="connector-catalog-empty"
      >{{ bi('尚未连接任何系统。点「新增连接」开始。', 'No systems are connected yet. Use Add connection to start.') }}</div>

      <div
        v-else-if="systems.length > 0"
        class="connector-catalog__cards"
        data-testid="connector-catalog-cards"
      >
        <IntegrationConnectorCard
          v-for="system in systems"
          :key="system.id"
          :system="system"
          :operations="operationsBySystemId[system.id] || []"
          :flow-callable="flowCallable(system.kind)"
          :read-setup="adapterReadSetup(system.kind)"
          :operations-status="approvedConfigsState"
          :write-block-reason="writeBlockReason(system)"
          :testing="testingId === system.id"
          :acting="actingId === system.id || sharingIds.has(system.id)"
          :shared="sharedBySystemId.get(system.id)"
          :can-write="auth.hasPermission('integration:write')"
          :test-message="testMessages[system.id] || ''"
          :action-message="actionMessages[system.id] || ''"
          @test="testConnection(system.id)"
          @disable="setSystemStatus(system, 'inactive')"
          @enable="setSystemStatus(system, 'active')"
          @delete="deleteSystem(system)"
          @rename="(name: string) => onRename(system, name)"
          @configure-read="openReadSetup(system.id)"
          @share="setSystemSharing(system, true)"
          @unshare="setSystemSharing(system, false)"
        />
      </div>

      <IntegrationSqlReadConfigPanel
        v-if="readSetupSystem"
        :key="readSetupSystem.id"
        ref="readSetupForm"
        :system-id="readSetupSystem.id"
        :system-name="connectorName(readSetupSystem)"
        :workspace-id="scope.workspaceId"
        :can-write="auth.hasPermission('integration:write')"
        :after-approve="refresh"
        @close="readSetupId = null"
      />

      <IntegrationConnectorWizard
        ref="wizardForm"
        :open="wizardOpen"
        :initial-kind="wizardKind"
        @close="closeWizard"
        @persisted="onWizardPersisted"
        @saved="onWizardSaved"
      />
    </div>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch, type ComponentPublicInstance, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PageShell from '../components/layout/PageShell.vue'
import PageHeader from '../components/layout/PageHeader.vue'
import IntegrationConnectorCard from '../components/integration/IntegrationConnectorCard.vue'
import IntegrationSqlReadConfigPanel from '../components/integration/IntegrationSqlReadConfigPanel.vue'
import IntegrationConnectorWizard from '../components/integration/IntegrationConnectorWizard.vue'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'
import {
  CONNECTOR_NAME_CONFLICT_CODE,
  CONNECTOR_NAME_CONFLICT_COPY,
} from '../services/integration/connectorWizard'
import {
  deleteWorkbenchExternalSystem,
  externalSystemScopeWriteBlock,
  fetchIntegrationHubOverview,
  getDefaultIntegrationScope,
  integrationApiErrorCode,
  listConnectionSharing,
  listIntegrationAdapters,
  shareWorkbenchExternalSystem,
  testExternalSystemConnection,
  unshareWorkbenchExternalSystem,
  upsertWorkbenchExternalSystem,
  type IntegrationAdapterMetadata,
  type IntegrationHubSystem,
  type IntegrationScope,
} from '../services/integration/workbench'
import {
  listReadSourceConfigs,
  type ReadSourceConfigRow,
} from '../services/integration/readSourceConfigs'

type ConnectorWizardKind = 'sql' | 'http' | 'k3' | 'plm' | 'yida'

const CONNECT_KINDS: readonly ConnectorWizardKind[] = ['sql', 'http', 'k3', 'plm', 'yida']

const { locale } = useLocale()
const route = useRoute()
const router = useRouter()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

type ApprovedConfigsState = 'loading' | 'ready' | 'failed'

const scope = ref<IntegrationScope>(getDefaultIntegrationScope())
const systems = ref<IntegrationHubSystem[]>([])
const approvedConfigs = ref<ReadSourceConfigRow[]>([])
const approvedConfigsState = ref<ApprovedConfigsState>('loading')
const adapters = ref<IntegrationAdapterMetadata[] | null>(null)
const adaptersFailed = ref(false)
const auth = useAuth()
const readSetupId = ref<string | null>(null)
const readSetupSystem = computed(() => systems.value.find((system) => system.id === readSetupId.value) ?? null)
const loading = ref(false)
const loadError = ref('')
const wizardOpen = ref(false)
const wizardKind = ref<ConnectorWizardKind | null>(null)
const readSetupForm = ref<ComponentPublicInstance | null>(null)
const wizardForm = ref<ComponentPublicInstance | null>(null)
const testingId = ref<string | null>(null)
const actingId = ref<string | null>(null)
const testMessages = ref<Record<string, string>>({})
/** Absent: this person has nothing to decide about sharing the system. */
const sharedBySystemId = ref<ReadonlyMap<string, boolean>>(new Map())
const sharingIds = ref<ReadonlySet<string>>(new Set())
const actionMessages = ref<Record<string, string>>({})

let requestId = 0

const operationsBySystemId = computed(() => {
  const grouped: Record<string, ReadSourceConfigRow[]> = {}
  for (const row of approvedConfigs.value) {
    if (row.status !== 'approved') continue
    if (!row.systemId) continue
    if (!grouped[row.systemId]) grouped[row.systemId] = []
    grouped[row.systemId].push(row)
  }
  return grouped
})

function parseConnectKind(value: unknown): ConnectorWizardKind | null {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return null
  return (CONNECT_KINDS as readonly string[]).includes(raw) ? raw as ConnectorWizardKind : null
}

/** Both forms open below the cards, which can be out of sight. */
async function showForm(form: Ref<ComponentPublicInstance | null>): Promise<void> {
  await nextTick()
  const element: HTMLElement | undefined = form.value?.$el
  element?.scrollIntoView?.({ block: 'start' })
  element?.querySelector?.<HTMLElement>('button')?.focus({ preventScroll: true })
}

function openReadSetup(systemId: string): void {
  readSetupId.value = systemId
  void showForm(readSetupForm)
}

function openWizard(kind: ConnectorWizardKind | null): void {
  wizardKind.value = kind
  wizardOpen.value = true
  void showForm(wizardForm)
}

function closeWizard(): void {
  wizardOpen.value = false
  if (route.query.connect != null) {
    const query = { ...route.query }
    delete query.connect
    void router.replace({ path: route.path, query })
  }
  void refresh()
}

function applyConnectQuery(): void {
  const kind = parseConnectKind(route.query.connect)
  if (kind) openWizard(kind)
}

async function refresh(): Promise<void> {
  const ticket = ++requestId
  loading.value = true
  loadError.value = ''
  adaptersFailed.value = false
  const currentScope = getDefaultIntegrationScope()
  scope.value = currentScope

  try {
    const overview = await fetchIntegrationHubOverview(currentScope)
    if (ticket !== requestId) return
    systems.value = overview.systems
  } catch {
    if (ticket !== requestId) return
    systems.value = []
    loadError.value = bi('无法加载已连接的系统。', 'Could not load connected systems.')
    approvedConfigs.value = []
    approvedConfigsState.value = 'failed'
    adapters.value = null
    loading.value = false
    return
  }

  void loadSharing(ticket, currentScope)
  void loadAdapters(ticket)
  approvedConfigsState.value = 'loading'
  try {
    const rows = await listReadSourceConfigs(currentScope, { status: 'approved' })
    if (ticket !== requestId) return
    approvedConfigs.value = rows.filter((row) => row.status === 'approved')
    approvedConfigsState.value = 'ready'
  } catch {
    if (ticket !== requestId) return
    approvedConfigs.value = []
    approvedConfigsState.value = 'failed'
  } finally {
    if (ticket === requestId) loading.value = false
  }
}

// Only the sharing controls need this; the cards neither wait for it nor fail with it.
async function loadSharing(ticket: number, currentScope: IntegrationScope): Promise<void> {
  const listed = await listConnectionSharing(currentScope).catch(() => [])
  if (ticket !== requestId) return
  sharedBySystemId.value = new Map(listed.flatMap(({ id, shared }): [string, boolean][] => (typeof shared === 'boolean' ? [[id, shared]] : [])))
}

// Only what failed: the cards already shown stay.
function retryAdapters(): void {
  void loadAdapters(requestId)
}

async function loadAdapters(ticket: number): Promise<void> {
  const listed = await listIntegrationAdapters().catch(() => null)
  if (ticket !== requestId) return
  adapters.value = Array.isArray(listed) ? listed : null
  adaptersFailed.value = adapters.value === null
}

function flowCallable(kind: string): boolean {
  const listed = adapters.value
  if (!listed) return false
  return listed.some((item) => item.kind === kind && item.automationCallable === true)
}

function adapterReadSetup(kind: string): IntegrationAdapterMetadata['readSetup'] {
  const listed = adapters.value
  if (!listed) return undefined
  return listed.find((item) => item.kind === kind)?.readSetup
}

function systemWorkspace(system: IntegrationHubSystem): string | null {
  const value = system.technical?.workspaceId
  return typeof value === 'string' ? value : null
}

/** The rule is the shared one; its own text speaks of a workspace box that this page does not have. */
function writeBlockReason(system: IntegrationHubSystem): string {
  const workspaceId = systemWorkspace(system)
  if (!externalSystemScopeWriteBlock({ workspaceId }, scope.value)) return ''
  return workspaceId === null
    ? bi('这条连接属于整个组织，在这里不能改名、停用或删除。要改的话，请打开「实施设置」，把工作区清空后再操作。', 'This connection belongs to the whole organization and cannot be renamed, disabled or deleted here. To change it, open Implementer settings and clear the workspace first.')
    : bi('这条连接属于另一个工作区，在这里不能改名、停用或删除。', 'This connection belongs to another workspace and cannot be renamed, disabled or deleted here.')
}

function connectorRole(system: IntegrationHubSystem): 'source' | 'target' | 'bidirectional' {
  if (system.role === 'source' || system.role === 'target' || system.role === 'bidirectional') {
    return system.role
  }
  return 'source'
}

function connectorName(system: IntegrationHubSystem): string {
  const name = typeof system.name === 'string' ? system.name.trim() : ''
  return name || system.id
}

function isInUseDeleteError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'status' in error && (error as { status?: number }).status === 409)
}

function approvedReadLabel(row: ReadSourceConfigRow): string {
  const named = row as ReadSourceConfigRow & { name?: unknown }
  if (typeof named.name === 'string' && named.name.trim()) return named.name.trim()
  if (typeof row.object === 'string' && row.object.trim()) return row.object.trim()
  return bi('未命名读取', 'Unnamed read')
}

function disableConfirmCopy(system: IntegrationHubSystem): { zh: string; en: string } {
  const name = connectorName(system)
  const effectZh = '停用后，已批准的读取会被拒绝；备料的拉取仍会读它。'
  const effectEn = 'After you disable it, approved reads will be rejected; stock preparation pulls still read from it.'
  if (approvedConfigsState.value !== 'ready') {
    return {
      zh: `停用「${name}」？没能查到使用情况。${effectZh}`,
      en: `Disable "${name}"? Could not check what is using it. ${effectEn}`,
    }
  }
  const labels = (operationsBySystemId.value[system.id] ?? []).map(approvedReadLabel)
  const shown = labels.slice(0, 5)
  const rest = labels.length - shown.length
  const moreZh = rest > 0 ? `，等 ${rest} 条` : ''
  const moreEn = rest > 0 ? `, and ${rest} more` : ''
  const usageZh = labels.length === 0
    ? '当前没有已批准的读取在用它。'
    : `正在使用它的已批准读取：${shown.join('、')}${moreZh}。`
  const usageEn = labels.length === 0
    ? 'No approved reads use it right now.'
    : `Approved reads using it: ${shown.join(', ')}${moreEn}.`
  return {
    zh: `停用「${name}」？${usageZh}${effectZh}`,
    en: `Disable "${name}"? ${usageEn} ${effectEn}`,
  }
}

function confirmDisable(system: IntegrationHubSystem): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true
  const copy = disableConfirmCopy(system)
  return window.confirm(bi(copy.zh, copy.en))
}

async function setSystemStatus(system: IntegrationHubSystem, status: 'active' | 'inactive'): Promise<void> {
  if (writeBlockReason(system)) return
  if (status === 'inactive' && !confirmDisable(system)) return
  actingId.value = system.id
  actionMessages.value = { ...actionMessages.value, [system.id]: '' }
  try {
    await upsertWorkbenchExternalSystem({
      ...scope.value,
      id: system.id,
      name: connectorName(system),
      kind: system.kind,
      role: connectorRole(system),
      status,
    })
    await refresh()
  } catch {
    actionMessages.value = {
      ...actionMessages.value,
      [system.id]: status === 'inactive'
        ? bi('停用失败。', 'Could not disable this connection.')
        : bi('启用失败。', 'Could not enable this connection.'),
    }
  } finally {
    actingId.value = null
  }
}

function confirmDelete(system: IntegrationHubSystem): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true
  return window.confirm(bi(
    `删除连接「${connectorName(system)}」？仍被使用时请先在实施设置里解除引用。`,
    `Delete connection "${connectorName(system)}"? If it is still in use, remove those references in implementer settings first.`,
  ))
}

async function renameSystem(system: IntegrationHubSystem, name: string): Promise<void> {
  const next = name.trim()
  if (!next) return
  if (writeBlockReason(system)) return
  actingId.value = system.id
  actionMessages.value = { ...actionMessages.value, [system.id]: '' }
  try {
    await upsertWorkbenchExternalSystem({
      tenantId: scope.value.tenantId,
      workspaceId: scope.value.workspaceId,
      id: system.id,
      name: next,
      kind: system.kind,
      role: connectorRole(system),
      // No status: this page's copy may be older than somebody else's decision to disable the connection.
    })
    await refresh()
  } catch (error) {
    actionMessages.value = {
      ...actionMessages.value,
      [system.id]: integrationApiErrorCode(error) === CONNECTOR_NAME_CONFLICT_CODE
        ? bi(CONNECTOR_NAME_CONFLICT_COPY.zh, CONNECTOR_NAME_CONFLICT_COPY.en)
        : bi('改名失败。', 'Could not rename this connection.'),
    }
  } finally {
    actingId.value = null
  }
}

function onRename(system: IntegrationHubSystem, name: string): void {
  void renameSystem(system, name)
}

async function deleteSystem(system: IntegrationHubSystem): Promise<void> {
  if (writeBlockReason(system)) return
  if (!confirmDelete(system)) return
  actingId.value = system.id
  actionMessages.value = { ...actionMessages.value, [system.id]: '' }
  try {
    await deleteWorkbenchExternalSystem(system.id, scope.value)
    await refresh()
  } catch (error) {
    actionMessages.value = {
      ...actionMessages.value,
      [system.id]: isInUseDeleteError(error)
        ? bi('这个连接仍被使用，请先在实施设置里解除引用。', 'This connection is still in use. Remove those references in implementer settings first.')
        : bi('删除失败。', 'Could not delete this connection.'),
    }
  } finally {
    actingId.value = null
  }
}

function confirmSharing(system: IntegrationHubSystem, shared: boolean): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true
  const name = connectorName(system)
  return window.confirm(shared
    ? bi(
      `开启共享「${name}」？本租户内有集成读权限、又能编辑自动化规则的成员，只能在规则里使用由你批准的读取；读取数据时使用你的数据库账号，但不能直接查询你的数据库。`,
      `Share "${name}"? Members of this tenant who have integration read permission and can edit automation rules can use only the reads you approved, and only in rules. Reads use your database account; those members cannot query your database directly.`,
    )
    : bi(
      `取消共享「${name}」？其他成员用到这个连接的规则会停止。重新共享后，那些规则也要各自重新保存一次才能继续。`,
      `Stop sharing "${name}"? Rules owned by other members that use this connection will stop. After you share it again, each of those rules must be saved again before it can continue.`,
    ))
}

function sharingFailureCopy(error: unknown, shared: boolean): { zh: string; en: string } {
  const code = integrationApiErrorCode(error)
  if (code === 'CONNECTION_SHARING_DISABLED') {
    return { zh: '共享功能未开启。', en: 'Connection sharing is not enabled.' }
  }
  if (code === 'FORBIDDEN') {
    return shared
      ? { zh: '只有连接的所有者可以开启共享。', en: 'Only the connection owner can enable sharing.' }
      : {
        zh: '只有连接的所有者或集成管理员可以取消共享。',
        en: 'Only the connection owner or an integration administrator can stop sharing.',
      }
  }
  return {
    zh: '共享状态暂时不可用，请稍后重试。',
    en: 'Connection sharing is temporarily unavailable. Please try again later.',
  }
}

function sameIntegrationScope(left: IntegrationScope, right: IntegrationScope): boolean {
  return left.tenantId === right.tenantId && (left.workspaceId ?? null) === (right.workspaceId ?? null)
}

async function setSystemSharing(system: IntegrationHubSystem, shared: boolean): Promise<void> {
  if (actingId.value === system.id || sharingIds.value.has(system.id)) return
  if (shared && !auth.hasPermission('integration:write')) return
  if (!confirmSharing(system, shared)) return
  const requestScope = getDefaultIntegrationScope()
  scope.value = requestScope
  sharingIds.value = new Set([...sharingIds.value, system.id])
  actionMessages.value = { ...actionMessages.value, [system.id]: '' }
  const sameScope = () => sameIntegrationScope(requestScope, getDefaultIntegrationScope())
  try {
    if (shared) await shareWorkbenchExternalSystem(system.id, requestScope)
    else await unshareWorkbenchExternalSystem(system.id, requestScope)
    // The old state no longer holds. Offer nothing until the server has said what applies now.
    sharedBySystemId.value = new Map([...sharedBySystemId.value].filter(([id]) => id !== system.id))
    await refresh()
  } catch (error) {
    if (!sameScope()) return
    const copy = sharingFailureCopy(error, shared)
    actionMessages.value = {
      ...actionMessages.value,
      [system.id]: bi(copy.zh, copy.en),
    }
  } finally {
    sharingIds.value = new Set([...sharingIds.value].filter((id) => id !== system.id))
  }
}

async function testConnection(systemId: string): Promise<void> {
  testingId.value = systemId
  testMessages.value = { ...testMessages.value, [systemId]: '' }
  try {
    const result = await testExternalSystemConnection(systemId, scope.value)
    if (result.ok === false) {
      testMessages.value = {
        ...testMessages.value,
        [systemId]: bi('连接测试未通过', 'Connection test failed'),
      }
      await refresh()
      return
    }
    testMessages.value = {
      ...testMessages.value,
      [systemId]: bi('连接可用', 'Connection succeeded'),
    }
    await refresh()
  } catch (error) {
    testMessages.value = {
      ...testMessages.value,
      [systemId]: integrationApiErrorCode(error) === 'CONNECTION_TEST_OWNER_ONLY'
        ? bi('只有连接的所有者能测试这个连接', 'Only the owner of this connection can test it')
        : bi('连接测试未通过', 'Connection test failed'),
    }
  } finally {
    testingId.value = null
  }
}

async function onWizardPersisted(): Promise<void> {
  await refresh()
}

async function onWizardSaved(): Promise<void> {
  closeWizard()
}

onMounted(async () => {
  applyConnectQuery()
  await refresh()
  await nextTick()
  // The cards appear above a wizard that is already open and push it down. Somebody who has moved on is left alone.
  const form: HTMLElement | undefined = wizardForm.value?.$el
  if (wizardOpen.value && form?.contains(document.activeElement)) form.scrollIntoView?.({ block: 'start' })
})

watch(() => route.query.connect, () => {
  applyConnectQuery()
})
</script>

<style scoped>
.connector-catalog__button {
  height: var(--ms-control-height);
  padding: 0 var(--ms-space-3);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
}

.connector-catalog__button--primary {
  background: var(--ms-color-primary);
  border-color: var(--ms-color-primary);
  color: var(--ms-bg-card);
}

.connector-catalog__link {
  color: var(--ms-color-primary);
}

.connector-catalog__error {
  margin: 0 0 var(--ms-space-4);
  color: var(--ms-color-danger);
}

.connector-catalog__empty {
  padding: var(--ms-space-5);
  color: var(--ms-text-2);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
}

.connector-catalog__cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--ms-page-narrow)), 1fr));
  gap: var(--ms-space-3);
}
</style>
