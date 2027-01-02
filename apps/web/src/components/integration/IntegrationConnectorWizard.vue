<template>
  <div
    v-if="open"
    class="connector-wizard"
    data-testid="connector-wizard"
    role="dialog"
    aria-modal="true"
    :aria-label="bi('连接向导', 'Connect wizard')"
  >
    <header class="connector-wizard__header">
      <h2 class="connector-wizard__title">{{ bi('连接外部系统', 'Connect an external system') }}</h2>
      <button
        type="button"
        class="connector-wizard__button"
        data-testid="connector-wizard-close"
        @click="emit('close')"
      >
        {{ bi('关闭', 'Close') }}
      </button>
    </header>

    <p v-if="errorMessage" class="connector-wizard__error" data-testid="connector-wizard-error" role="alert">
      {{ errorMessage }}
    </p>
    <p v-if="connected" class="connector-wizard__success" data-testid="connector-wizard-connected" role="status">
      {{ bi('已连接', 'Connected') }}
    </p>

    <section
      v-if="!activeKind"
      class="connector-wizard__kinds"
      data-testid="connector-wizard-kinds"
    >
      <p class="connector-wizard__lead">{{ bi('选择要连接的类型。', 'Choose a connector type.') }}</p>
      <div class="connector-wizard__kind-grid">
        <button
          v-for="kind in kindOptions"
          :key="kind.id"
          type="button"
          class="connector-wizard__kind"
          :data-testid="`connector-wizard-kind-${kind.id}`"
          @click="activeKind = kind.id"
        >
          {{ kind.label }}
        </button>
      </div>
    </section>

    <section v-else-if="activeKind === 'sql'" class="connector-wizard__panel">
      <p class="connector-wizard__lead">
        {{ bi('填写数据库连接信息。系统会自动生成内部标识，无需手工填写。', 'Enter the database connection. The identifier is generated automatically.') }}
      </p>
      <form class="connector-wizard__form" @submit.prevent="onSqlPrimary">
        <label class="connector-wizard__field">
          <span>{{ bi('名称', 'Name') }}</span>
          <input v-model.trim="sqlForm.name" data-testid="connector-wizard-sql-name" :disabled="busy || Boolean(sqlSavedSystemId)" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('数据库类型', 'SQL type') }}</span>
          <select v-model="sqlForm.sqlType" data-testid="connector-wizard-sql-type" :disabled="sqlTargetLocked">
            <option value="postgres">PostgreSQL</option>
            <option value="sqlserver">SQL Server</option>
            <option value="mysql">MySQL / MariaDB</option>
          </select>
        </label>
        <label class="connector-wizard__field">
          <span>Host</span>
          <input v-model.trim="sqlForm.host" data-testid="connector-wizard-sql-host" :disabled="sqlTargetLocked" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>Port</span>
          <input v-model.trim="sqlForm.port" data-testid="connector-wizard-sql-port" :disabled="sqlTargetLocked" inputmode="numeric" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('数据库', 'Database') }}</span>
          <input v-model.trim="sqlForm.database" data-testid="connector-wizard-sql-database" :disabled="sqlTargetLocked" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('用户名', 'Username') }}</span>
          <input v-model.trim="sqlForm.username" data-testid="connector-wizard-sql-username" :disabled="sqlTargetLocked" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('密码', 'Password') }}</span>
          <input v-model="sqlForm.password" type="password" data-testid="connector-wizard-sql-password" :disabled="sqlTargetLocked" autocomplete="new-password" />
        </label>

        <p v-if="sqlDataSourceId" class="connector-wizard__note" data-testid="connector-wizard-sql-locked">
          {{ bi(
            '连接信息已保存，不能在这里修改。要改用其他地址，请关闭向导后重新连接。',
            'The connection details are saved and cannot be changed here. To use another address, close this wizard and connect again.',
          ) }}
        </p>
        <div v-if="sqlDataSourceId" class="connector-wizard__objects">
          <label class="connector-wizard__field">
            <span>{{ bi('选择表或视图', 'Pick a table or view') }}</span>
            <select v-model="sqlObject" data-testid="connector-wizard-object" :disabled="busy || Boolean(sqlSavedSystemId)">
              <option value="">{{ bi('请选择', 'Select') }}</option>
              <option v-for="item in sqlObjects" :key="`${item.kind}:${item.name}`" :value="item.name">
                {{ item.name }}{{ item.kind === 'view' ? bi('（视图）', ' (view)') : '' }}
              </option>
            </select>
          </label>
          <button
            v-if="schemaFailed"
            type="button"
            class="connector-wizard__button"
            data-testid="connector-wizard-sql-retry-schema"
            :disabled="busy"
            @click="retrySqlSchema"
          >
            {{ bi('重试列出对象', 'Retry listing objects') }}
          </button>
        </div>

        <div class="connector-wizard__actions">
          <button
            type="submit"
            class="connector-wizard__button connector-wizard__button--primary"
            data-testid="connector-wizard-sql-submit"
            :disabled="busy || connected || sqlUnnamed"
          >
            {{ sqlSubmitLabel }}
          </button>
        </div>
      </form>
    </section>

    <section v-else-if="activeKind === 'http'" class="connector-wizard__panel">
      <p class="connector-wizard__lead">
        {{ bi('填写 HTTP 接口地址和认证方式。', 'Enter the HTTP endpoint and authentication mode.') }}
      </p>
      <p class="connector-wizard__note" data-testid="connector-wizard-http-objects-note">
        {{ bi(
          '对象和路径由实施人员在实施设置中补充。',
          'Objects and paths are added later in implementer settings.',
        ) }}
      </p>
      <p class="connector-wizard__note" data-testid="connector-wizard-http-flow">
        {{ httpFlowCallable
          ? bi('可在流程中使用', 'Can be used in a flow')
          : bi('暂不可在流程中使用', 'Cannot be used in a flow yet') }}
      </p>
      <form class="connector-wizard__form" @submit.prevent="onHttpSubmit">
        <label class="connector-wizard__field">
          <span>{{ bi('名称', 'Name') }}</span>
          <input v-model.trim="httpForm.name" data-testid="connector-wizard-http-name" :disabled="httpLocked" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>Base URL</span>
          <input v-model.trim="httpForm.baseUrl" data-testid="connector-wizard-http-base-url" :disabled="httpLocked" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('认证方式', 'Auth mode') }}</span>
          <select v-model="httpForm.authMode" data-testid="connector-wizard-http-auth-mode" :disabled="httpLocked">
            <option value="apiKey">API Key</option>
            <option value="bearer">Bearer</option>
            <option value="basic">Basic</option>
          </select>
        </label>
        <label v-if="httpForm.authMode === 'apiKey'" class="connector-wizard__field">
          <span>API Key</span>
          <input v-model="httpForm.apiKey" type="password" data-testid="connector-wizard-http-api-key" :disabled="httpLocked" autocomplete="off" />
        </label>
        <label v-else-if="httpForm.authMode === 'bearer'" class="connector-wizard__field">
          <span>Bearer token</span>
          <input v-model="httpForm.bearerToken" type="password" data-testid="connector-wizard-http-bearer" :disabled="httpLocked" autocomplete="off" />
        </label>
        <template v-else>
          <label class="connector-wizard__field">
            <span>{{ bi('用户名', 'Username') }}</span>
            <input v-model.trim="httpForm.username" data-testid="connector-wizard-http-username" :disabled="httpLocked" autocomplete="off" />
          </label>
          <label class="connector-wizard__field">
            <span>{{ bi('密码', 'Password') }}</span>
            <input v-model="httpForm.password" type="password" data-testid="connector-wizard-http-password" :disabled="httpLocked" autocomplete="new-password" />
          </label>
        </template>
        <p v-if="httpSavedSystemId" class="connector-wizard__note" data-testid="connector-wizard-http-locked">
          {{ bi(
            '连接信息已保存，不能在这里修改。要改用其他地址，请关闭向导后重新连接。',
            'The connection details are saved and cannot be changed here. To use another address, close this wizard and connect again.',
          ) }}
        </p>
        <div class="connector-wizard__actions">
          <button
            type="submit"
            class="connector-wizard__button connector-wizard__button--primary"
            data-testid="connector-wizard-http-submit"
            :disabled="busy || connected"
          >
            {{ httpSubmitLabel }}
          </button>
        </div>
      </form>
    </section>

    <section v-else-if="activeKind === 'k3'" class="connector-wizard__panel" data-testid="connector-wizard-k3">
      <p>
        {{ bi(
          'K3 请到专门页面配置。这里不能填写、保存或测试 K3 连接。',
          'Set up K3 on its own page. This wizard cannot fill in, save, or test a K3 connection.',
        ) }}
      </p>
      <a class="connector-wizard__link" :href="K3_FULL_PRESET_HREF" data-testid="connector-wizard-k3-preset-link">
        {{ bi('打开 K3 页面', 'Open the K3 page') }}
      </a>
    </section>

    <section v-else-if="activeKind === 'plm'" class="connector-wizard__panel" data-testid="connector-wizard-plm">
      <p>
        {{ bi(
          'PLM 连接请在现有 PLM 页面完成，本向导不另开表单。',
          'Finish the PLM connection on the existing PLM page. This wizard does not add a new form.',
        ) }}
      </p>
      <a class="connector-wizard__link" :href="PLM_SETUP_HREF" data-testid="connector-wizard-plm-link">
        {{ bi('打开 PLM', 'Open PLM') }}
      </a>
    </section>

    <section v-else-if="activeKind === 'yida'" class="connector-wizard__panel" data-testid="connector-wizard-yida">
      <p>
        {{ bi(
          '宜搭连接请在备料工作台完成，本向导不另开表单。',
          'Finish the Yida connection in stock preparation. This wizard does not add a new form.',
        ) }}
      </p>
      <a class="connector-wizard__link" :href="YIDA_SETUP_HREF" data-testid="connector-wizard-yida-link">
        {{ bi('打开备料工作台', 'Open stock preparation') }}
      </a>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { useFeatureFlags } from '../../stores/featureFlags'
import {
  ConnectorConnectError,
  CONNECTOR_NAME_CONFLICT_CODE,
  CONNECTOR_NAME_CONFLICT_COPY,
  createSqlDataSourceAfterDraftTest,
  HTTP_SYSTEM_KIND,
  K3_FULL_PRESET_HREF,
  loadSqlConnectorObjects,
  PLM_SETUP_HREF,
  saveHttpConnector,
  saveSqlConnectorSystem,
  sqlConnectorNameTaken,
  testSavedConnectorSystem,
  validateHttpConnectorFields,
  validateSqlConnectorFields,
  YIDA_SETUP_HREF,
  type ConnectorSchemaObject,
  type ConnectorWizardIssue,
  type ConnectorWizardKind,
  type HttpAuthMode,
  type HttpConnectorFields,
  type SqlConnectorFields,
  type SqlConnectorType,
} from '../../services/integration/connectorWizard'
import { listIntegrationAdapters } from '../../services/integration/workbench'

const props = defineProps<{
  open: boolean
  initialKind?: ConnectorWizardKind | null
}>()

const emit = defineEmits<{
  close: []
  persisted: []
  saved: []
}>()

const { isZh } = useLocale()
const { hasFeature } = useFeatureFlags()

function bi(zh: string, en: string): string {
  return isZh.value ? zh : en
}

const kindOptions = computed(() => [
  { id: 'sql' as const, label: bi('SQL 数据库', 'SQL database') },
  { id: 'http' as const, label: bi('HTTP 接口', 'HTTP API') },
  { id: 'k3' as const, label: 'K3 WISE' },
  ...(hasFeature('multiOrgStrict') ? [] : [{ id: 'plm' as const, label: 'PLM' }]),
  { id: 'yida' as const, label: bi('宜搭', 'Yida') },
])

const activeKind = ref<ConnectorWizardKind | null>(null)
const busy = ref(false)
const connected = ref(false)
const errorMessage = ref('')
const schemaFailed = ref(false)
const sqlDataSourceId = ref('')
// The data source was created and its id is not known. Another attempt would create a second one.
const sqlUnnamed = ref(false)
const sqlSavedSystemId = ref('')
const httpSavedSystemId = ref('')
const httpFlowCallable = ref(false)
const sqlObject = ref('')
const sqlObjects = ref<ConnectorSchemaObject[]>([])

const sqlForm = reactive<SqlConnectorFields>({
  name: '',
  sqlType: 'postgres' as SqlConnectorType,
  host: '',
  port: '',
  database: '',
  username: '',
  password: '',
})

const httpForm = reactive<HttpConnectorFields>({
  name: '',
  baseUrl: '',
  authMode: 'apiKey' as HttpAuthMode,
  apiKey: '',
  bearerToken: '',
  username: '',
  password: '',
})

// Once a request has gone out, what the form shows is what it was sent with.
const sqlTargetLocked = computed(() => busy.value || sqlUnnamed.value || Boolean(sqlDataSourceId.value))
const httpLocked = computed(() => busy.value || Boolean(httpSavedSystemId.value))

const sqlSubmitLabel = computed(() => {
  if (busy.value) return bi('处理中…', 'Working…')
  if (!sqlDataSourceId.value) return bi('测试并创建', 'Test and create')
  if (sqlSavedSystemId.value) return bi('再测连接', 'Test again')
  return bi('完成连接', 'Finish connect')
})

const httpSubmitLabel = computed(() => {
  if (busy.value) return bi('处理中…', 'Working…')
  if (httpSavedSystemId.value) return bi('再测连接', 'Test again')
  return bi('连接', 'Connect')
})

// Moves on whenever the wizard closes or starts over; a request that began under an earlier number must not touch the
// form that replaced it.
let session = 0

function resetState(): void {
  activeKind.value = kindOptions.value.find(kind => kind.id === props.initialKind)?.id ?? null
  busy.value = false
  connected.value = false
  errorMessage.value = ''
  schemaFailed.value = false
  sqlDataSourceId.value = ''
  sqlUnnamed.value = false
  sqlSavedSystemId.value = ''
  httpSavedSystemId.value = ''
  httpFlowCallable.value = false
  sqlObject.value = ''
  sqlObjects.value = []
  Object.assign(sqlForm, {
    name: '',
    sqlType: 'postgres',
    host: '',
    port: '',
    database: '',
    username: '',
    password: '',
  })
  Object.assign(httpForm, {
    name: '',
    baseUrl: '',
    authMode: 'apiKey',
    apiKey: '',
    bearerToken: '',
    username: '',
    password: '',
  })
  if (activeKind.value === 'http') void refreshHttpFlowCallable()
}

let httpFlowTicket = 0

async function refreshHttpFlowCallable(): Promise<void> {
  const ticket = ++httpFlowTicket
  httpFlowCallable.value = false
  try {
    const adapters = await listIntegrationAdapters()
    if (ticket !== httpFlowTicket) return
    httpFlowCallable.value = adapters.some((item) => item.kind === HTTP_SYSTEM_KIND && item.automationCallable === true)
  } catch {
    if (ticket !== httpFlowTicket) return
    httpFlowCallable.value = false
  }
}

watch(activeKind, (kind) => {
  if (kind === 'http') void refreshHttpFlowCallable()
})

watch(
  () => [props.open, props.initialKind] as const,
  ([open]) => {
    session += 1
    if (open) resetState()
  },
  { immediate: true },
)

function fail(zh: string, en: string): void {
  // Keep the surface values-free: adapter/API error text can contain hosts or credential hints.
  errorMessage.value = bi(zh, en)
}

function failIssue(issue: ConnectorWizardIssue | undefined): boolean {
  if (!issue) return false
  fail(issue.zh, issue.en)
  return true
}

function connectError(error: unknown): ConnectorConnectError | null {
  return error instanceof ConnectorConnectError ? error : null
}

function isNameConflict(error: unknown): boolean {
  return connectError(error)?.code === CONNECTOR_NAME_CONFLICT_CODE
}

function failNameConflict(): void {
  fail(CONNECTOR_NAME_CONFLICT_COPY.zh, CONNECTOR_NAME_CONFLICT_COPY.en)
}

async function retrySqlSchema(): Promise<void> {
  if (!sqlDataSourceId.value) return
  const started = session
  busy.value = true
  errorMessage.value = ''
  try {
    const objects = await loadSqlConnectorObjects(sqlDataSourceId.value)
    if (started !== session) return
    sqlObjects.value = objects
    schemaFailed.value = false
  } catch {
    if (started !== session) return
    schemaFailed.value = true
    fail(
      '数据源已创建，但列出表和视图失败，可重试。',
      'Data source was created, but listing tables and views failed. You can retry.',
    )
  } finally {
    if (started === session) busy.value = false
  }
}

async function onSqlPrimary(): Promise<void> {
  const started = session
  errorMessage.value = ''
  if (!sqlDataSourceId.value) {
    if (failIssue(validateSqlConnectorFields(sqlForm)[0])) return
    busy.value = true
    try {
      const taken = await sqlConnectorNameTaken(sqlForm.name)
      if (started !== session) return
      if (taken) {
        failNameConflict()
        return
      }
      const created = await createSqlDataSourceAfterDraftTest({ ...sqlForm })
      if (started !== session) return
      sqlDataSourceId.value = created.dataSourceId
      sqlForm.password = ''
      await retrySqlSchema()
    } catch (error) {
      if (started !== session) return
      if (isNameConflict(error)) {
        failNameConflict()
      } else {
        const failure = connectError(error)
        if (failure?.stage === 'unnamed') {
          sqlUnnamed.value = true
          sqlForm.password = ''
          fail('数据源已创建，但没有拿到它的编号，尚未绑定。请到数据源列表核对编号，不要重复创建。', 'The data source was created, but the answer does not say its ID, so nothing was bound. Check the ID in the data source list and do not create it again.')
        } else if (failure?.stage === 'create') fail('连接测试已通过，但创建数据源失败。', 'The connection test passed, but creating the data source failed.')
        else if (failure?.draftFailure === 'forbidden') fail('你没有新建数据库连接的权限，尚未保存。请联系管理员。', 'You do not have permission to create a database connection. Nothing was saved. Ask an administrator.')
        else if (failure?.draftFailure === 'unavailable') fail('服务没能完成测试，尚未保存。请稍后再试。', 'The service could not run the test. Nothing was saved. Try again later.')
        else fail('连接测试未通过，尚未保存。请检查地址、端口、账号和密码。', 'The connection test did not pass. Nothing was saved. Check the address, port, account and password.')
      }
    } finally {
      if (started === session) busy.value = false
    }
    return
  }

  if (sqlSavedSystemId.value) {
    busy.value = true
    try {
      await testSavedConnectorSystem(sqlSavedSystemId.value)
      finishTest(started)
    } catch {
      failTest(started)
    } finally {
      if (started === session) busy.value = false
    }
    return
  }

  if (!sqlObject.value) {
    fail('请选择一张表或视图。', 'Pick a table or view.')
    return
  }
  busy.value = true
  try {
    const system = await saveSqlConnectorSystem({
      name: sqlForm.name,
      dataSourceId: sqlDataSourceId.value,
      object: sqlObject.value,
    })
    emit('persisted')
    if (started !== session) return
    sqlSavedSystemId.value = system.id
    await testSavedConnectorSystem(system.id)
    finishTest(started)
  } catch (error) {
    if (started !== session) {
      emit('persisted')
    } else if (isNameConflict(error)) {
      failNameConflict()
    } else if (connectError(error)?.stage === 'test' || sqlSavedSystemId.value) {
      failTest(started)
    } else {
      fail('保存 SQL 只读连接失败。', 'Saving the SQL read-only connection failed.')
    }
  } finally {
    if (started === session) busy.value = false
  }
}

async function onHttpSubmit(): Promise<void> {
  const started = session
  errorMessage.value = ''
  if (!httpSavedSystemId.value && failIssue(validateHttpConnectorFields(httpForm)[0])) return
  busy.value = true
  try {
    if (!httpSavedSystemId.value) {
      const system = await saveHttpConnector({ ...httpForm })
      emit('persisted')
      if (started !== session) return
      httpSavedSystemId.value = system.id
      httpForm.apiKey = ''
      httpForm.bearerToken = ''
      httpForm.password = ''
    }
    await testSavedConnectorSystem(httpSavedSystemId.value)
    finishTest(started)
  } catch (error) {
    if (started !== session) {
      emit('persisted')
    } else if (isNameConflict(error)) {
      failNameConflict()
    } else if (connectError(error)?.stage === 'test' || httpSavedSystemId.value) {
      failTest(started)
    } else {
      fail('HTTP 连接保存失败，尚未保存。', 'Saving the HTTP connection failed. Nothing was saved.')
    }
  } finally {
    if (started === session) busy.value = false
  }
}

// `saved` closes the wizard, so a test that outlived its session only refreshes the list behind it.
function finishTest(started: number): void {
  if (started !== session) {
    emit('persisted')
    return
  }
  connected.value = true
  emit('saved')
}

function failTest(started: number): void {
  if (started === session) {
    fail('已保存，连接测试未通过。可再测。', 'Saved, but the connection test did not pass. You can test again.')
  }
  emit('persisted')
}
</script>

<style scoped>
.connector-wizard {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
  padding: var(--ms-space-4);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
}
.connector-wizard__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ms-space-2);
}
.connector-wizard__title {
  margin: 0;
  font-size: var(--ms-font-size-section-title);
  font-weight: var(--ms-font-weight-title);
  color: var(--ms-text-1);
}
.connector-wizard__lead,
.connector-wizard__note {
  margin: 0;
  color: var(--ms-text-2);
  font-size: var(--ms-font-size-section-title);
}
.connector-wizard__kinds,
.connector-wizard__panel,
.connector-wizard__form,
.connector-wizard__objects {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-3);
}
.connector-wizard__kind-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(var(--ms-space-6), 1fr));
  gap: var(--ms-space-2);
}
.connector-wizard__kind,
.connector-wizard__button {
  padding: var(--ms-space-2) var(--ms-space-3);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
  font-size: var(--ms-font-size-section-title);
}
.connector-wizard__button:disabled {
  cursor: not-allowed;
  color: var(--ms-text-3);
}
.connector-wizard__button--primary {
  border-color: var(--ms-color-primary);
  background: var(--ms-color-primary);
  color: var(--ms-bg-card);
}
.connector-wizard__button--primary:disabled {
  background: var(--ms-border);
  border-color: var(--ms-border);
  color: var(--ms-bg-card);
}
.connector-wizard__field {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-1);
  font-size: var(--ms-font-size-section-title);
  color: var(--ms-text-2);
}
.connector-wizard__field input,
.connector-wizard__field select {
  padding: var(--ms-space-1) var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
}
.connector-wizard__actions {
  display: flex;
  gap: var(--ms-space-2);
}
.connector-wizard__error {
  margin: 0;
  color: var(--ms-color-danger);
  font-size: var(--ms-font-size-section-title);
}
.connector-wizard__success {
  margin: 0;
  color: var(--ms-color-success);
  font-size: var(--ms-font-size-section-title);
}
.connector-wizard__link {
  color: var(--ms-color-primary);
}
</style>
