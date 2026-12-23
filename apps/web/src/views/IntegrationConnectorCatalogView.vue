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
          :testing="testingId === system.id"
          :acting="actingId === system.id"
          :test-message="testMessages[system.id] || ''"
          :action-message="actionMessages[system.id] || ''"
          @test="testConnection(system.id)"
          @disable="setSystemStatus(system, 'inactive')"
          @enable="setSystemStatus(system, 'active')"
          @delete="deleteSystem(system)"
        />
      </div>

      <IntegrationConnectorWizard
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
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PageShell from '../components/layout/PageShell.vue'
import PageHeader from '../components/layout/PageHeader.vue'
import IntegrationConnectorCard from '../components/integration/IntegrationConnectorCard.vue'
import IntegrationConnectorWizard from '../components/integration/IntegrationConnectorWizard.vue'
import { useLocale } from '../composables/useLocale'
import {
  deleteWorkbenchExternalSystem,
  fetchIntegrationHubOverview,
  getDefaultIntegrationScope,
  testExternalSystemConnection,
  upsertWorkbenchExternalSystem,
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

const scope = ref<IntegrationScope>(getDefaultIntegrationScope())
const systems = ref<IntegrationHubSystem[]>([])
const approvedConfigs = ref<ReadSourceConfigRow[]>([])
const loading = ref(false)
const loadError = ref('')
const wizardOpen = ref(false)
const wizardKind = ref<ConnectorWizardKind | null>(null)
const testingId = ref<string | null>(null)
const actingId = ref<string | null>(null)
const testMessages = ref<Record<string, string>>({})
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

function openWizard(kind: ConnectorWizardKind | null): void {
  wizardKind.value = kind
  wizardOpen.value = true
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
    loading.value = false
    return
  }

  try {
    const rows = await listReadSourceConfigs(currentScope, { status: 'approved' })
    if (ticket !== requestId) return
    approvedConfigs.value = rows.filter((row) => row.status === 'approved')
  } catch {
    if (ticket !== requestId) return
    approvedConfigs.value = []
  } finally {
    if (ticket === requestId) loading.value = false
  }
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

async function setSystemStatus(system: IntegrationHubSystem, status: 'active' | 'inactive'): Promise<void> {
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

async function deleteSystem(system: IntegrationHubSystem): Promise<void> {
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
  } catch {
    testMessages.value = {
      ...testMessages.value,
      [systemId]: bi('连接测试未通过', 'Connection test failed'),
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

onMounted(() => {
  applyConnectQuery()
  void refresh()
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
