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
          <input v-model.trim="sqlForm.name" data-testid="connector-wizard-sql-name" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('数据库类型', 'SQL type') }}</span>
          <select v-model="sqlForm.sqlType" data-testid="connector-wizard-sql-type">
            <option value="postgres">PostgreSQL</option>
            <option value="sqlserver">SQL Server</option>
            <option value="mysql">MySQL / MariaDB</option>
          </select>
        </label>
        <label class="connector-wizard__field">
          <span>Host</span>
          <input v-model.trim="sqlForm.host" data-testid="connector-wizard-sql-host" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>Port</span>
          <input v-model.trim="sqlForm.port" data-testid="connector-wizard-sql-port" inputmode="numeric" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('数据库', 'Database') }}</span>
          <input v-model.trim="sqlForm.database" data-testid="connector-wizard-sql-database" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('用户名', 'Username') }}</span>
          <input v-model.trim="sqlForm.username" data-testid="connector-wizard-sql-username" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('密码', 'Password') }}</span>
          <input v-model="sqlForm.password" type="password" data-testid="connector-wizard-sql-password" autocomplete="new-password" />
        </label>

        <div v-if="sqlDataSourceId" class="connector-wizard__objects">
          <label class="connector-wizard__field">
            <span>{{ bi('选择表或视图', 'Pick a table or view') }}</span>
            <select v-model="sqlObject" data-testid="connector-wizard-object">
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
            :disabled="busy || connected"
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
      <form class="connector-wizard__form" @submit.prevent="onHttpSubmit">
        <label class="connector-wizard__field">
          <span>{{ bi('名称', 'Name') }}</span>
          <input v-model.trim="httpForm.name" data-testid="connector-wizard-http-name" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>Base URL</span>
          <input v-model.trim="httpForm.baseUrl" data-testid="connector-wizard-http-base-url" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('认证方式', 'Auth mode') }}</span>
          <select v-model="httpForm.authMode" data-testid="connector-wizard-http-auth-mode">
            <option value="apiKey">API Key</option>
            <option value="bearer">Bearer</option>
            <option value="basic">Basic</option>
          </select>
        </label>
        <label v-if="httpForm.authMode === 'apiKey'" class="connector-wizard__field">
          <span>API Key</span>
          <input v-model="httpForm.apiKey" type="password" data-testid="connector-wizard-http-api-key" autocomplete="off" />
        </label>
        <label v-else-if="httpForm.authMode === 'bearer'" class="connector-wizard__field">
          <span>Bearer token</span>
          <input v-model="httpForm.bearerToken" type="password" data-testid="connector-wizard-http-bearer" autocomplete="off" />
        </label>
        <template v-else>
          <label class="connector-wizard__field">
            <span>{{ bi('用户名', 'Username') }}</span>
            <input v-model.trim="httpForm.username" data-testid="connector-wizard-http-username" autocomplete="off" />
          </label>
          <label class="connector-wizard__field">
            <span>{{ bi('密码', 'Password') }}</span>
            <input v-model="httpForm.password" type="password" data-testid="connector-wizard-http-password" autocomplete="new-password" />
          </label>
        </template>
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

    <section v-else-if="activeKind === 'k3'" class="connector-wizard__panel">
      <p class="connector-wizard__lead">
        {{ bi('填写 K3 WISE 连接信息。高级路径请到完整预设页配置。', 'Enter K3 WISE connection details. Advanced paths stay on the full preset page.') }}
      </p>
      <p>
        <a class="connector-wizard__link" :href="K3_FULL_PRESET_HREF" data-testid="connector-wizard-k3-preset-link">
          {{ bi('打开完整 K3 预设', 'Open full K3 preset') }}
        </a>
      </p>
      <form class="connector-wizard__form" @submit.prevent="onK3Submit">
        <label class="connector-wizard__field">
          <span>{{ bi('名称', 'Name') }}</span>
          <input v-model.trim="k3Form.webApiName" data-testid="connector-wizard-k3-name" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('版本', 'Version') }}</span>
          <input v-model.trim="k3Form.version" data-testid="connector-wizard-k3-version" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('环境', 'Environment') }}</span>
          <select v-model="k3Form.environment" data-testid="connector-wizard-k3-environment">
            <option value="test">test</option>
            <option value="uat">uat</option>
            <option value="staging">staging</option>
            <option value="production">production</option>
            <option value="other">other</option>
          </select>
        </label>
        <label class="connector-wizard__field">
          <span>Base URL</span>
          <input v-model.trim="k3Form.baseUrl" data-testid="connector-wizard-k3-base-url" autocomplete="off" />
        </label>
        <label class="connector-wizard__field">
          <span>{{ bi('认证方式', 'Auth mode') }}</span>
          <select v-model="k3Form.authMode" data-testid="connector-wizard-k3-auth-mode">
            <option value="authority-code">{{ bi('授权码', 'Authority code') }}</option>
            <option value="login">{{ bi('账套登录', 'Login') }}</option>
          </select>
        </label>
        <label v-if="k3Form.authMode === 'authority-code'" class="connector-wizard__field">
          <span>{{ bi('授权码', 'Authority code') }}</span>
          <input v-model="k3Form.authorityCode" type="password" data-testid="connector-wizard-k3-authority-code" autocomplete="off" />
        </label>
        <template v-else>
          <label class="connector-wizard__field">
            <span>Acct ID</span>
            <input v-model.trim="k3Form.acctId" data-testid="connector-wizard-k3-acct-id" autocomplete="off" />
          </label>
          <label class="connector-wizard__field">
            <span>{{ bi('用户名', 'Username') }}</span>
            <input v-model.trim="k3Form.username" data-testid="connector-wizard-k3-username" autocomplete="off" />
          </label>
          <label class="connector-wizard__field">
            <span>{{ bi('密码', 'Password') }}</span>
            <input v-model="k3Form.password" type="password" data-testid="connector-wizard-k3-password" autocomplete="new-password" />
          </label>
        </template>
        <div class="connector-wizard__actions">
          <button
            type="submit"
            class="connector-wizard__button connector-wizard__button--primary"
            data-testid="connector-wizard-k3-submit"
            :disabled="busy || connected"
          >
            {{ k3SubmitLabel }}
          </button>
        </div>
      </form>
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
import {
  ConnectorConnectError,
  createSqlDataSourceAfterDraftTest,
  K3_FULL_PRESET_HREF,
  loadSqlConnectorObjects,
  PLM_SETUP_HREF,
  saveHttpConnector,
  saveK3Connector,
  saveSqlConnectorSystem,
  testSavedConnectorSystem,
  testSavedK3Connector,
  validateHttpConnectorFields,
  validateK3ConnectorFields,
  validateSqlConnectorFields,
  YIDA_SETUP_HREF,
  type ConnectorSchemaObject,
  type ConnectorWizardIssue,
  type ConnectorWizardKind,
  type HttpAuthMode,
  type HttpConnectorFields,
  type K3ConnectorFields,
  type SqlConnectorFields,
  type SqlConnectorType,
} from '../../services/integration/connectorWizard'
import type { IntegrationExternalSystem } from '../../services/integration/k3WiseSetup'
import type { K3WiseWebApiAuthMode } from '../../services/integration/k3WiseSetup'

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

function bi(zh: string, en: string): string {
  return isZh.value ? zh : en
}

const kindOptions = computed(() => [
  { id: 'sql' as const, label: bi('SQL 数据库', 'SQL database') },
  { id: 'http' as const, label: bi('HTTP 接口', 'HTTP API') },
  { id: 'k3' as const, label: 'K3 WISE' },
  { id: 'plm' as const, label: 'PLM' },
  { id: 'yida' as const, label: bi('宜搭', 'Yida') },
])

const activeKind = ref<ConnectorWizardKind | null>(null)
const busy = ref(false)
const connected = ref(false)
const errorMessage = ref('')
const schemaFailed = ref(false)
const sqlDataSourceId = ref('')
const sqlSavedSystemId = ref('')
const httpSavedSystemId = ref('')
const k3SavedSystem = ref<IntegrationExternalSystem | null>(null)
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

const k3Form = reactive<K3ConnectorFields>({
  webApiName: 'K3 WISE WebAPI',
  version: '',
  environment: 'test',
  baseUrl: '',
  authMode: 'authority-code' as K3WiseWebApiAuthMode,
  authorityCode: '',
  acctId: '',
  username: '',
  password: '',
})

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

const k3SubmitLabel = computed(() => {
  if (busy.value) return bi('处理中…', 'Working…')
  if (k3SavedSystem.value) return bi('再测连接', 'Test again')
  return bi('连接', 'Connect')
})

function resetState(): void {
  activeKind.value = props.initialKind ?? null
  busy.value = false
  connected.value = false
  errorMessage.value = ''
  schemaFailed.value = false
  sqlDataSourceId.value = ''
  sqlSavedSystemId.value = ''
  httpSavedSystemId.value = ''
  k3SavedSystem.value = null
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
  Object.assign(k3Form, {
    webApiName: 'K3 WISE WebAPI',
    version: '',
    environment: 'test',
    baseUrl: '',
    authMode: 'authority-code',
    authorityCode: '',
    acctId: '',
    username: '',
    password: '',
  })
}

watch(
  () => [props.open, props.initialKind] as const,
  ([open]) => {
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

async function retrySqlSchema(): Promise<void> {
  if (!sqlDataSourceId.value) return
  busy.value = true
  errorMessage.value = ''
  try {
    sqlObjects.value = await loadSqlConnectorObjects(sqlDataSourceId.value)
    schemaFailed.value = false
  } catch {
    schemaFailed.value = true
    fail(
      '数据源已创建，但列出表和视图失败，可重试。',
      'Data source was created, but listing tables and views failed. You can retry.',
    )
  } finally {
    busy.value = false
  }
}

async function onSqlPrimary(): Promise<void> {
  errorMessage.value = ''
  if (!sqlDataSourceId.value) {
    if (failIssue(validateSqlConnectorFields(sqlForm)[0])) return
    busy.value = true
    try {
      const created = await createSqlDataSourceAfterDraftTest({ ...sqlForm })
      sqlDataSourceId.value = created.dataSourceId
      sqlForm.password = ''
      await retrySqlSchema()
    } catch (error) {
      const stage = connectError(error)?.stage
      if (stage === 'create') fail('连接测试已通过，但创建数据源失败。', 'The connection test passed, but creating the data source failed.')
      else fail('连接测试未通过，尚未保存。', 'The connection test did not pass. Nothing was saved.')
    } finally {
      busy.value = false
    }
    return
  }

  if (sqlSavedSystemId.value) {
    busy.value = true
    try {
      await testSavedConnectorSystem(sqlSavedSystemId.value)
      connected.value = true
      emit('saved')
    } catch {
      fail('已保存，连接测试未通过。可再测。', 'Saved, but the connection test did not pass. You can test again.')
      emit('persisted')
    } finally {
      busy.value = false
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
    sqlSavedSystemId.value = system.id
    emit('persisted')
    await testSavedConnectorSystem(system.id)
    connected.value = true
    emit('saved')
  } catch (error) {
    if (connectError(error)?.stage === 'test' || sqlSavedSystemId.value) {
      fail('已保存，连接测试未通过。可再测。', 'Saved, but the connection test did not pass. You can test again.')
      emit('persisted')
    } else {
      fail('保存 SQL 只读连接失败。', 'Saving the SQL read-only connection failed.')
    }
  } finally {
    busy.value = false
  }
}

async function onHttpSubmit(): Promise<void> {
  errorMessage.value = ''
  if (!httpSavedSystemId.value && failIssue(validateHttpConnectorFields(httpForm)[0])) return
  busy.value = true
  try {
    if (!httpSavedSystemId.value) {
      const system = await saveHttpConnector({ ...httpForm })
      httpSavedSystemId.value = system.id
      httpForm.apiKey = ''
      httpForm.bearerToken = ''
      httpForm.password = ''
      emit('persisted')
    }
    await testSavedConnectorSystem(httpSavedSystemId.value)
    connected.value = true
    emit('saved')
  } catch (error) {
    if (connectError(error)?.stage === 'test' || httpSavedSystemId.value) {
      fail('已保存，连接测试未通过。可再测。', 'Saved, but the connection test did not pass. You can test again.')
      emit('persisted')
    } else {
      fail('HTTP 连接保存失败，尚未保存。', 'Saving the HTTP connection failed. Nothing was saved.')
    }
  } finally {
    busy.value = false
  }
}

async function onK3Submit(): Promise<void> {
  errorMessage.value = ''
  if (!k3SavedSystem.value && failIssue(validateK3ConnectorFields(k3Form)[0])) return
  busy.value = true
  try {
    if (!k3SavedSystem.value) {
      k3SavedSystem.value = await saveK3Connector({ ...k3Form })
      k3Form.authorityCode = ''
      k3Form.password = ''
      emit('persisted')
    }
    await testSavedK3Connector(k3SavedSystem.value, { ...k3Form })
    connected.value = true
    emit('saved')
  } catch (error) {
    if (connectError(error)?.stage === 'test' || k3SavedSystem.value) {
      fail('已保存，连接测试未通过。可再测。', 'Saved, but the connection test did not pass. You can test again.')
      emit('persisted')
    } else {
      fail('K3 WISE 连接保存失败，尚未保存。', 'Saving the K3 WISE connection failed. Nothing was saved.')
    }
  } finally {
    busy.value = false
  }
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
