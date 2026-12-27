<template>
  <section class="sql-read-panel" data-testid="sql-read-panel">
    <header class="sql-read-panel__header">
      <div>
        <h2>{{ bi('SQL 只读配置', 'SQL read-only setup') }}</h2>
        <p>{{ systemName }}</p>
      </div>
      <button type="button" data-testid="sql-close" @click="closePanel">{{ bi('关闭', 'Close') }}</button>
    </header>

    <p class="sql-read-panel__steps">{{ bi('选表 → 选列 → 试读 → 保存 → 批准', 'Choose a table → choose columns → test read → save → approve') }}</p>
    <p v-if="!canWrite" class="sql-read-panel__notice" data-testid="sql-readonly-reason">
      {{ bi('你只有查看权限，可以看表和列，但不能试读、保存或批准。请联系有编辑权限的人完成后续操作。', 'You have view-only access. You can inspect tables and columns, but cannot test read, save, or approve. Ask someone with edit access to finish these steps.') }}
    </p>

    <section class="sql-read-panel__section">
      <h3>{{ bi('1. 选择表或视图', '1. Choose a table or view') }}</h3>
      <label class="sql-read-panel__field">
        <span>{{ bi('搜索表，或输入完整的表名（如 dbo.orders），再从下面选用', 'Search tables, or type a full table name (such as dbo.orders), then choose it below') }}</span>
        <input v-model="objectSearch" data-testid="sql-object-search" type="search" />
      </label>
      <p v-if="loadingObjects" data-testid="sql-objects-loading">{{ bi('正在读取表清单…', 'Loading tables…') }}</p>
      <div v-if="objectsFailed" class="sql-read-panel__error" data-testid="sql-objects-error">
        <p>{{ loadErrorText(objectsErrorCode, bi('暂时没有拿到表清单。请检查连接是否可用，然后重试；也可以在上面输入完整的表名，再从下面选用。', 'The table list could not be loaded. Check the connection, then try again. You can also type the full table name above and choose it below.')) }}</p>
        <small>{{ objectsErrorCode }}</small>
        <button type="button" data-testid="sql-objects-retry" @click="loadObjects">{{ bi('重试', 'Try again') }}</button>
      </div>
      <p v-if="objectsTruncated" class="sql-read-panel__notice" data-testid="sql-objects-truncated">
        {{ bi(`表和视图太多，这里只列出了前 ${objects.length} 个。没看到要找的，请在上面输入它的完整名称，再从下面选用。`, `There are too many tables and views to list; these are the first ${objects.length}. If yours is missing, type its full name above and choose it below.`) }}
      </p>
      <label class="sql-read-panel__field">
        <span>{{ bi('表或视图', 'Table or view') }}</span>
        <select v-model="selectedObject" data-testid="sql-object" @change="onObjectChange">
          <option value="">{{ bi('请选择', 'Choose one') }}</option>
          <option v-for="name in unlistedObjects" :key="name" :value="name" :disabled="!isUsableTypedName(name)">
            {{ bi(`按输入的名称使用：${name}`, `Use the typed name: ${name}`) }}{{ typedNameNote(name) }}
          </option>
          <option
            v-for="object in filteredObjects"
            :key="object.name"
            :value="object.name"
            :disabled="!isSupportedSqlObjectName(object.name)"
          >
            {{ object.label && object.label !== object.name ? `${object.label}（${object.name}）` : object.name }}{{ unsupportedNameNote(object.name) }}
          </option>
        </select>
      </label>
    </section>

    <section v-if="selectedObject" class="sql-read-panel__section">
      <h3>{{ bi('2. 选择要读的列', '2. Choose columns to read') }}</h3>
      <p v-if="loadingFields" data-testid="sql-fields-loading">{{ bi('正在读取列…', 'Loading columns…') }}</p>
      <div v-if="fieldsFailed" class="sql-read-panel__error" data-testid="sql-fields-error">
        <p>{{ loadErrorText(fieldsErrorCode, bi('暂时没有拿到列清单。请重试；如果仍然失败，请检查连接。', 'The columns could not be loaded. Try again; if that fails, check the connection.')) }}</p>
        <small>{{ fieldsErrorCode }}</small>
        <button type="button" data-testid="sql-fields-retry" @click="loadFields(selectedObject)">{{ bi('重试', 'Try again') }}</button>
      </div>
      <p v-if="schemaTruncated" class="sql-read-panel__notice" data-testid="sql-schema-truncated">
        {{ bi(`这张表的列太多，只能从前 ${fields.length} 列里选。`, `This table has too many columns to list. You can choose from the first ${fields.length} only.`) }}
      </p>
      <ul v-if="!loadingFields" class="sql-read-panel__field-list" data-testid="sql-field-list">
        <li v-for="field in fields" :key="field.name">
          <label :class="{ 'sql-read-panel__disabled': !isSupportedSqlSourceName(field.name) }">
            <input
              type="checkbox"
              :data-testid="`sql-field-${field.name}`"
              :checked="selectedSources.includes(field.name)"
              :disabled="!isSupportedSqlSourceName(field.name)"
              @change="onFieldToggle(field.name, $event)"
            />
            <span>{{ field.name }}</span>
            <small v-if="field.type">{{ field.type }}</small>
          </label>
          <small v-if="!isSupportedSqlSourceName(field.name)" class="sql-read-panel__notice">
            {{ bi('列名以数字开头，或含中文、空格等特殊字符，暂不支持', 'Column names that start with a digit, or have Chinese characters, spaces or other special characters, are not supported yet') }}
          </small>
        </li>
      </ul>
      <p v-if="!loadingFields && !fieldsFailed && fields.length === 0" data-testid="sql-fields-empty">{{ bi('没有找到这张表的列。请检查表名，或换一张表。', 'No columns were found for this table. Check its name, or choose another table.') }}</p>

      <div v-if="selectedSources.length > 0" class="sql-read-panel__targets">
        <div v-for="(source, index) in selectedSources" :key="source" class="sql-read-panel__target-row">
          <span>{{ source }}</span>
          <label>
            <span>{{ bi('在流程里叫什么', 'Name in the workflow') }}</span>
            <input
              v-model="targetDrafts[source]"
              :data-testid="`sql-target-${index}`"
              :placeholder="isSupportedSqlSourceName(source) ? source : bi('请填写名称', 'Enter a name')"
              @input="onOptionChange"
            />
          </label>
        </div>
      </div>
    </section>

    <section v-if="selectedObject" class="sql-read-panel__section">
      <h3>{{ bi('3. 设置读取方式并试读', '3. Set the read mode and test it') }}</h3>
      <label class="sql-read-panel__field">
        <span>{{ bi('读取方式', 'Read mode') }}</span>
        <select v-model="mode" data-testid="sql-mode" @change="onOptionChange">
          <option value="single_record">{{ bi('按编号查一条', 'Find one record by ID') }}</option>
          <option value="list_page">{{ bi('读出一批', 'Read a batch') }}</option>
        </select>
      </label>
      <label class="sql-read-panel__field">
        <span>{{ bi('编号列', 'ID column') }}（{{ mode === 'single_record' ? bi('必选', 'required') : bi('可选', 'optional') }}）</span>
        <select v-model="keyField" data-testid="sql-key-field" :disabled="loadingFields" @change="onOptionChange">
          <option value="">{{ mode === 'single_record' ? bi('请选择能唯一确定一条数据的列', 'Choose a column that uniquely identifies one record') : bi('不指定', 'None') }}</option>
          <option v-for="field in validKeyFields" :key="field.name" :value="field.name">{{ field.name }}</option>
        </select>
      </label>
      <label v-if="keyField" class="sql-read-panel__field">
        <span>{{ bi('试读编号（仅用于本次试读）', 'Test ID (used only for this test)') }}</span>
        <input v-model="probeKey" data-testid="sql-probe-key" autocomplete="off" @input="onOptionChange" />
      </label>

      <ul v-if="configurationProblems.length > 0" class="sql-read-panel__problems" data-testid="sql-validation">
        <li v-for="problem in configurationProblems" :key="problem">{{ problemText(problem) }}</li>
      </ul>

      <div class="sql-read-panel__actions">
        <button
          type="button"
          data-testid="sql-probe"
          :disabled="probeDisabled"
          :title="!canWrite ? bi('只有查看权限，不能试读', 'View-only access cannot test read') : undefined"
          @click="runProbe"
        >{{ probing ? bi('试读中…', 'Testing…') : bi('试读', 'Test read') }}</button>
        <button
          type="button"
          data-testid="sql-save"
          :disabled="saveDisabled"
          :title="!canWrite ? bi('只有查看权限，不能保存', 'View-only access cannot save') : undefined"
          @click="saveConfig"
        >{{ saving ? bi('保存中…', 'Saving…') : bi('保存', 'Save') }}</button>
      </div>
      <p v-if="!probeResult" class="sql-read-panel__hint" data-testid="sql-probe-required">
        {{ bi('选项有变化时需要重新试读；试读成功后才能保存。', 'Test again after any option changes. Saving is available after a successful test.') }}
      </p>

      <div v-if="probeResult" class="sql-read-panel__result" data-testid="sql-probe-result">
        <p v-if="hasMultipleSingleRecords" class="sql-read-panel__error" data-testid="sql-multiple-warning">
          {{ bi('这个编号对应多条数据，请换一个能唯一确定一条的列', 'This ID matches multiple records. Choose a column that uniquely identifies one record.') }}
        </p>
        <template v-else-if="probeResult.ok">
          <p v-if="probeResult.recordCount === 0" data-testid="sql-probe-empty">{{ bi('能连上，但没有读到数据', 'The connection works, but no data was read.') }}</p>
          <p v-else-if="probeResult.capReached" data-testid="sql-probe-capped">{{ bi(
            `试读成功。试读只读前 ${probeResult.recordCount} 条，数据可能更多。流程默认一次最多读 ${SQL_READ_MAX_ROWS} 条。管理员开启大批量读取后，列表上限为 ${SQL_LARGE_READ_MAX_ROWS} 条，写回行的规则仍为 ${SQL_READ_MAX_ROWS} 条。超过上限会整次失败，请改成按编号查一条，或换一个更小的视图。`,
            `Test succeeded. The test reads only the first ${probeResult.recordCount} records. There may be more. Workflows read up to ${SQL_READ_MAX_ROWS} records at a time by default. If an administrator enables large reads, the list limit rises to ${SQL_LARGE_READ_MAX_ROWS.toLocaleString('en-US')}. Rules that write back to a row stay at ${SQL_READ_MAX_ROWS}. Above the limit the whole read fails. Find one record by ID or use a smaller view.`,
          ) }}</p>
          <p v-else data-testid="sql-probe-count">{{ bi(`试读成功，读到 ${probeResult.recordCount} 条`, `Test succeeded. ${probeResult.recordCount} record(s) read.`) }}</p>
        </template>
        <template v-else>
          <p v-if="probeResult.errorCode === 'READ_SOURCE_SYSTEM_INACTIVE'" class="sql-read-panel__error" data-testid="sql-probe-failed">{{ bi('这个连接已停用。请先启用它，再试读。', 'This connection is disabled. Enable it first, then test again.') }}</p>
          <p v-else class="sql-read-panel__error" data-testid="sql-probe-failed">{{ bi('这次试读没有成功。请检查连接、表和编号，改正后再试。', 'The test read failed. Check the connection, table, and ID, then try again.') }}</p>
          <small data-testid="sql-probe-error-code">{{ probeResult.errorCode }}</small>
        </template>
      </div>
      <div v-if="actionError" class="sql-read-panel__error" data-testid="sql-action-error">
        <p>{{ actionError }}</p>
        <small>{{ actionErrorCode }}</small>
      </div>
    </section>

    <section v-if="savedRow" class="sql-read-panel__section sql-read-panel__saved" data-testid="sql-saved-row">
      <h3>{{ bi('4. 保存和批准', '4. Save and approve') }}</h3>
      <p v-if="savedRow.reused" data-testid="sql-reused">{{ bi('已有内容相同的配置，直接沿用', 'An identical configuration already exists and is being reused.') }}</p>
      <template v-if="savedRow.status === 'approved'">
        <p data-testid="sql-approved">{{ bi('已批准，流程可以使用它。', 'Approved. Workflows can use this configuration.') }}</p>
      </template>
      <template v-else>
        <p data-testid="sql-draft">{{ bi('草稿，尚未批准', 'Draft, not yet approved') }}</p>
        <p>{{ bi('批准后流程才能使用它。', 'Workflows can use it only after approval.') }}</p>
        <button
          type="button"
          data-testid="sql-approve"
          :disabled="!canWrite || approving || saving"
          :title="!canWrite ? bi('只有查看权限，不能批准', 'View-only access cannot approve') : undefined"
          @click="approveConfig"
        >{{ approving ? bi('批准中…', 'Approving…') : bi('批准', 'Approve') }}</button>
      </template>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import {
  approveSqlReadConfig,
  buildSqlReadConfig,
  isSupportedSqlObjectName,
  isSupportedSqlSourceName,
  loadSqlReadFields,
  loadSqlReadObjects,
  probeSqlReadConfig,
  saveSqlReadConfig,
  SQL_READ_MAX_ROWS,
  SQL_LARGE_READ_MAX_ROWS,
  sqlReadErrorCode,
  sqlReadErrorReason,
  validateSqlReadConfig,
  type SqlReadConfigRow,
  type SqlReadField,
  type SqlReadMode,
  type SqlReadObject,
  type SqlReadValidationCode,
} from '../../services/integration/sqlReadConfig'

const props = defineProps<{
  systemId: string
  systemName: string
  canWrite: boolean
  workspaceId?: string | null
  /** Called after every approval that went through, also when this panel has moved on or is closed by then. */
  afterApprove?: () => void
}>()

const emit = defineEmits<{
  (e: 'saved', row: SqlReadConfigRow): void
  (e: 'approved', row: SqlReadConfigRow): void
  (e: 'close'): void
}>()

const { locale } = useLocale()
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const scope = computed(() => ({ workspaceId: props.workspaceId ?? null }))
const objects = ref<SqlReadObject[]>([])
const objectsTruncated = ref(false)
const objectSearch = ref('')
const selectedObject = ref('')
const fields = ref<SqlReadField[]>([])
const schemaTruncated = ref(false)
const selectedSources = ref<string[]>([])
const targetDrafts = ref<Record<string, string>>({})
const mode = ref<SqlReadMode>('single_record')
const keyField = ref('')
const probeKey = ref('')
const loadingObjects = ref(false)
const loadingFields = ref(false)
const objectsFailed = ref(false)
const fieldsFailed = ref(false)
const objectsErrorCode = ref('')
const fieldsErrorCode = ref('')
const probing = ref(false)
const saving = ref(false)
const approving = ref(false)
const probeResult = ref<{ ok: boolean; recordCount: number; matched: number; capReached: boolean; errorCode: string } | null>(null)
const savedRow = ref<SqlReadConfigRow | null>(null)
const actionError = ref('')
const actionErrorCode = ref('')
let alive = true
let revision = 0
let objectsRequest = 0
let fieldsRequest = 0

const matchingObjects = computed(() => {
  const query = objectSearch.value.trim().toLocaleLowerCase()
  return objects.value.filter((object) => `${object.name} ${object.label ?? ''}`.toLocaleLowerCase().includes(query))
})
const filteredObjects = computed(() => objects.value.filter((object) => (
  object.name === selectedObject.value || matchingObjects.value.includes(object)
)))
// A table can also be named by hand: the list covers one schema, can be cut short, and can fail to load.
const unlistedObjects = computed(() => {
  const typed = objectSearch.value.trim()
  // `sales.orders` is a name of its own although it is found inside `presales.orders`, and so is `Sales.orders` next
  // to `sales.orders`; `dbo.ord` is half of a listed one.
  const complete = isUsableTypedName(typed) && !objects.value.some((object) => object.name.startsWith(typed))
  const offered = matchingObjects.value.length === 0 || objectsTruncated.value || complete
  return [...new Set([offered ? typed : '', selectedObject.value])].filter((name) => (
    name && !objects.value.some((object) => object.name === name)
  ))
})
const validKeyFields = computed(() => fields.value.filter((field) => isSupportedSqlSourceName(field.name)))
const currentConfig = computed(() => buildSqlReadConfig({
  systemId: props.systemId,
  object: selectedObject.value,
  mode: mode.value,
  keyField: keyField.value,
  fieldMap: selectedSources.value.map((source) => ({ source, target: targetDrafts.value[source] ?? '' })),
}))
const configurationProblems = computed(() => validateSqlReadConfig(
  currentConfig.value,
  fields.value.map((field) => field.name),
))
// The server answers several matches with ok:false and the number of rows it found.
const hasMultipleSingleRecords = computed(() => mode.value === 'single_record'
  && (probeResult.value?.matched ?? 0) > 1)
const probeDisabled = computed(() => !props.canWrite
  || probing.value
  || saving.value
  || loadingFields.value
  || configurationProblems.value.length > 0
  || Boolean(keyField.value && !probeKey.value.trim()))
const saveDisabled = computed(() => !props.canWrite
  || saving.value
  || probing.value
  || probeResult.value?.ok !== true
  || hasMultipleSingleRecords.value
  || configurationProblems.value.length > 0)

const PROBLEM_TEXT: Record<SqlReadValidationCode, { zh: string; en: string }> = {
  system_required: { zh: '连接信息缺失，请关闭后重新打开。', en: 'Connection details are missing. Close and reopen this panel.' },
  object_required: { zh: '请先选择表。', en: 'Choose a table first.' },
  object_invalid: { zh: '这张表的名称暂不支持，请换一张表。', en: 'This table name is not supported. Choose another table.' },
  mode_invalid: { zh: '读取方式不正确，请重新选择。', en: 'Choose a valid read mode.' },
  key_required: { zh: '按编号查一条时，必须选择编号列。', en: 'Finding one record by ID requires an ID column.' },
  key_invalid: { zh: '编号列的名称暂不支持，请换一列。', en: 'This ID column name is not supported. Choose another column.' },
  key_not_listed: { zh: '编号列不在表清单里，请重新选择。', en: 'The ID column is not in the table. Choose it again.' },
  fields_required: { zh: '请至少选择一列。', en: 'Choose at least one column.' },
  fields_too_many: { zh: '最多选择 50 列，请减少选择。', en: 'Choose no more than 50 columns.' },
  source_invalid: { zh: '所选列的名称暂不支持，请换一列。', en: 'A chosen column name is not supported. Choose another column.' },
  source_not_listed: { zh: '所选列已经变化，请重新选择。', en: 'The available columns changed. Choose them again.' },
  target_required: { zh: '请填写每一列在流程里的名称。', en: 'Enter a workflow name for every chosen column.' },
  target_invalid: { zh: '流程里的名称须以字母或下划线开头，只含字母、数字和下划线，最长 64 个字符。', en: 'Workflow names must start with a letter or underscore, contain only letters, digits, and underscores, and be at most 64 characters.' },
  target_reserved: { zh: '这个流程名称是系统保留字，请换一个。', en: 'This workflow name is reserved. Choose another name.' },
  target_duplicate: { zh: '流程里的名称不能重复，请修改重复项。', en: 'Workflow names must be unique. Change the duplicates.' },
}

function problemText(problem: SqlReadValidationCode): string {
  const text = PROBLEM_TEXT[problem]
  return bi(text.zh, text.en)
}

function unsupportedNameNote(name: string): string {
  if (isSupportedSqlObjectName(name)) return ''
  return bi(' — 表名太长、以数字开头，或含中文、空格等特殊字符，暂不支持', ' — table names that are too long, start with a digit, or have Chinese characters, spaces or other special characters are not supported yet')
}

// Rules take full names only: which table a bare one means is up to the connection's own settings.
function isUsableTypedName(name: string): boolean {
  return isSupportedSqlObjectName(name) && name.includes('.')
}

function typedNameNote(name: string): string {
  if (isUsableTypedName(name)) return ''
  return bi(' — 请写成“前缀.表名”，如 dbo.orders；太长、以数字开头，或含中文、空格等特殊字符的，暂不支持', ' — write it as prefix.table, such as dbo.orders; names that are too long, start with a digit, or have Chinese characters, spaces or other special characters are not supported yet')
}

function clearActionError(): void {
  actionError.value = ''
  actionErrorCode.value = ''
}

function onOptionChange(): void {
  revision += 1
  probeResult.value = null
  savedRow.value = null
  clearActionError()
}

async function loadObjects(): Promise<void> {
  const request = ++objectsRequest
  loadingObjects.value = true
  objectsFailed.value = false
  objectsErrorCode.value = ''
  try {
    const result = await loadSqlReadObjects(props.systemId, scope.value)
    if (!alive || request !== objectsRequest) return
    objects.value = result.objects
    objectsTruncated.value = result.truncated
  } catch (error) {
    if (!alive || request !== objectsRequest) return
    objectsFailed.value = true
    objectsErrorCode.value = sqlReadErrorCode(error)
  } finally {
    if (alive && request === objectsRequest) loadingObjects.value = false
  }
}

async function loadFields(object: string): Promise<void> {
  const request = ++fieldsRequest
  loadingFields.value = true
  fieldsFailed.value = false
  fieldsErrorCode.value = ''
  try {
    const result = await loadSqlReadFields(props.systemId, object, scope.value)
    if (!alive || request !== fieldsRequest) return
    fields.value = result.fields
    schemaTruncated.value = result.truncated
  } catch (error) {
    if (!alive || request !== fieldsRequest) return
    fieldsFailed.value = true
    fieldsErrorCode.value = sqlReadErrorCode(error)
  } finally {
    if (alive && request === fieldsRequest) loadingFields.value = false
  }
}

/** The server answers with this code when the connection does not let this account read, whatever the reason. */
function loadErrorText(code: string, otherwise: string): string {
  return code === 'CONNECTION_CANONICAL_UNAVAILABLE' || code === 'CONNECTION_LEGACY_UNAVAILABLE'
    ? bi('你的账号读不了这个连接，多半是因为它属于别人。请连接的所有者来设置读取；如果它就是你的，请联系管理员。', 'Your account cannot read this connection, most likely because it belongs to someone else. Ask its owner to set up the read. If it is yours, contact an administrator.')
    : otherwise
}

function onObjectChange(): void {
  onOptionChange()
  fieldsRequest += 1
  loadingFields.value = false
  fields.value = []
  schemaTruncated.value = false
  selectedSources.value = []
  targetDrafts.value = {}
  keyField.value = ''
  probeKey.value = ''
  if (selectedObject.value) void loadFields(selectedObject.value)
}

function onFieldToggle(source: string, event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  if (!isSupportedSqlSourceName(source) || !fields.value.some((field) => field.name === source)) return
  onOptionChange()
  if (checked && !selectedSources.value.includes(source)) {
    selectedSources.value = [...selectedSources.value, source]
    targetDrafts.value = { ...targetDrafts.value, [source]: source }
  } else if (!checked) {
    selectedSources.value = selectedSources.value.filter((entry) => entry !== source)
    const nextTargets = { ...targetDrafts.value }
    delete nextTargets[source]
    targetDrafts.value = nextTargets
  }
}

async function runProbe(): Promise<void> {
  if (probeDisabled.value) return
  const ticket = revision
  const config = currentConfig.value
  const key = probeKey.value
  probing.value = true
  clearActionError()
  try {
    const result = await probeSqlReadConfig(props.systemId, config, key, scope.value)
    if (!alive || ticket !== revision) return
    probeResult.value = {
      ok: result?.ok === true,
      recordCount: result?.recordCount ?? 0,
      matched: result?.recordCount ?? result?.containers?.primary?.arrayLength ?? 0,
      capReached: result?.capReached === true,
      errorCode: result?.errorCode ?? 'READ_SOURCE_PROBE_FAILED',
    }
  } catch (error) {
    if (!alive || ticket !== revision) return
    probeResult.value = {
      ok: false,
      recordCount: 0,
      matched: 0,
      capReached: false,
      errorCode: sqlReadErrorCode(error),
    }
  } finally {
    if (alive) probing.value = false
  }
}

async function saveConfig(): Promise<void> {
  if (saveDisabled.value) return
  const ticket = revision
  saving.value = true
  clearActionError()
  try {
    const result = await saveSqlReadConfig(currentConfig.value, scope.value)
    if (!alive || ticket !== revision) return
    savedRow.value = result
    emit('saved', result)
  } catch (error) {
    if (!alive || ticket !== revision) return
    actionError.value = sqlReadErrorReason(error) === 'content_retired'
      ? bi('同样内容的读取以前停用过，不能再用。请改动一处（例如换一列或改列名）后再保存。', 'A read with the same content was retired before and cannot be used again. Change one thing (for example, choose another column or rename one), then save again.')
      : bi('配置还没有保存。请检查所选列和流程名称后再试；如果仍然失败，请联系管理员。', 'The configuration was not saved. Check the columns and workflow names, then try again. Contact an administrator if it still fails.')
    actionErrorCode.value = sqlReadErrorCode(error)
  } finally {
    if (alive) saving.value = false
  }
}

async function approveConfig(): Promise<void> {
  const row = savedRow.value
  if (!row || !props.canWrite || approving.value || saving.value || row.status === 'approved') return
  const ticket = revision
  const { afterApprove } = props
  approving.value = true
  clearActionError()
  try {
    const result = await approveSqlReadConfig(row, scope.value)
    afterApprove?.()
    if (!alive || ticket !== revision) return
    savedRow.value = result
    emit('approved', result)
  } catch (error) {
    if (!alive || ticket !== revision) return
    actionError.value = bi('暂时没有批准成功。请稍后重试；如果仍然失败，请联系管理员。', 'Approval did not complete. Try again shortly, or contact an administrator if it still fails.')
    actionErrorCode.value = sqlReadErrorCode(error)
  } finally {
    if (alive) approving.value = false
  }
}

function closePanel(): void {
  if (alive) emit('close')
}

watch(() => [props.systemId, props.workspaceId ?? null], () => {
  revision += 1
  fieldsRequest += 1
  loadingFields.value = false
  objects.value = []
  objectsTruncated.value = false
  selectedObject.value = ''
  fields.value = []
  selectedSources.value = []
  targetDrafts.value = {}
  keyField.value = ''
  probeKey.value = ''
  probeResult.value = null
  savedRow.value = null
  clearActionError()
  void loadObjects()
})

onMounted(() => {
  void loadObjects()
})

onBeforeUnmount(() => {
  alive = false
  revision += 1
})
</script>

<style scoped>
.sql-read-panel {
  display: grid;
  gap: 16px;
  max-width: 860px;
  padding: 20px;
  color: #1f2937;
  background: #fff;
  border: 1px solid #dbe2ea;
  border-radius: 10px;
}
.sql-read-panel__header,
.sql-read-panel__actions,
.sql-read-panel__target-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sql-read-panel__header h2,
.sql-read-panel__header p,
.sql-read-panel__section h3,
.sql-read-panel__section p {
  margin: 0 0 8px;
}
.sql-read-panel__steps,
.sql-read-panel__hint,
.sql-read-panel__notice {
  color: #5b6472;
}
.sql-read-panel__section {
  display: grid;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid #edf0f4;
}
.sql-read-panel__field {
  display: grid;
  gap: 5px;
  max-width: 560px;
}
.sql-read-panel__field input,
.sql-read-panel__field select,
.sql-read-panel__target-row input {
  min-height: 34px;
  padding: 5px 8px;
  border: 1px solid #bdc7d3;
  border-radius: 5px;
}
.sql-read-panel__field-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.sql-read-panel__field-list label {
  display: flex;
  gap: 7px;
  align-items: center;
}
.sql-read-panel__targets {
  display: grid;
  gap: 8px;
}
.sql-read-panel__target-row {
  justify-content: flex-start;
}
.sql-read-panel__target-row > span {
  min-width: 150px;
  font-family: monospace;
}
.sql-read-panel__target-row label {
  display: grid;
  gap: 4px;
  flex: 1;
}
.sql-read-panel__actions {
  justify-content: flex-start;
}
.sql-read-panel button {
  padding: 7px 14px;
  cursor: pointer;
}
.sql-read-panel button:disabled,
.sql-read-panel__disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.sql-read-panel__error,
.sql-read-panel__problems {
  color: #a4262c;
}
.sql-read-panel__problems {
  margin: 0;
  padding-left: 20px;
}
.sql-read-panel__result {
  padding: 10px;
  background: #f5f7fa;
  border-radius: 6px;
}
.sql-read-panel__saved {
  background: #f7faf8;
}
</style>
