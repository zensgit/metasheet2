// External data-source connector store (UI-1..UI-4: list / create / update / credential rotation / delete / test).
import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  createDataSource,
  deleteDataSource,
  getDataSource,
  getDataSourceSchema,
  getDataSourceTableInfo,
  listDataSources,
  previewDataSourceRows,
  rotateDataSourceCredentials,
  testDataSourceConnection,
  testDataSourceDraftConnection,
  updateDataSource,
} from '../data-sources/api'
import type {
  CreateDataSourcePayload,
  DataSourceDetail,
  DataSourceListItem,
  DataSourceLoadFailedItem,
  DataSourceSchemaInfo,
  DataSourceSelectPayload,
  DataSourceSelectResult,
  DataSourceDraftTestResult,
  DataSourceTableInfo,
  DataSourceTestResult,
  RotateDataSourceCredentialsPayload,
  UpdateDataSourcePayload,
} from '../data-sources/types'
import { describeDeleteFailure } from '../data-sources/deleteRefusalCopy'
import { RESEAL_RESTART_REQUIRED_NOTICE } from '../data-sources/loadFailedCopy'

const CREATED_WITHOUT_ID = '数据源已创建，但服务器没有返回它的编号。请在列表里核对编号后再使用，不要重复新建。'

function tableDetailKey(id: string, table: string, schema?: string): string {
  return `${id}:${schema ? `${schema}.` : ''}${table}`
}

export const useDataSourcesStore = defineStore('dataSources', () => {
  const items = ref<DataSourceListItem[]>([])
  // Sources that exist but the server could not load. Kept APART from `items` on purpose: every
  // consumer of `items` may treat an entry as a usable source; these are not.
  const loadFailed = ref<DataSourceLoadFailedItem[]>([])
  const loading = ref(false)
  const error = ref<string | null>(null)
  // A non-error status line (e.g. credentials saved but a restart is needed to take effect).
  const notice = ref<string | null>(null)
  const testing = ref<Record<string, boolean>>({})
  const testResults = ref<Record<string, DataSourceTestResult>>({})
  const schemaLoading = ref<Record<string, boolean>>({})
  const tableInfoLoading = ref<Record<string, boolean>>({})
  const previewLoading = ref<Record<string, boolean>>({})
  const schemas = ref<Record<string, DataSourceSchemaInfo>>({})
  const tableDetails = ref<Record<string, DataSourceTableInfo>>({})
  const schemaErrors = ref<Record<string, string>>({})
  const previewResults = ref<Record<string, DataSourceSelectResult>>({})
  const previewErrors = ref<Record<string, string>>({})

  // The sources created here, by the id the server gave them. In strict organization mode the server lists the first 200
  // and a new one comes last: what the list does not reach is read by its id, or nobody could test or edit it.
  const created = new Map<string, DataSourceListItem>()

  /** As the server has it. As it was last seen when that cannot be read, and not at all once the server says there is none. */
  async function readCreated(id: string): Promise<DataSourceListItem | undefined> {
    try {
      const { name, type, connected, referenceCount } = await getDataSource(id)
      created.set(id, { id, name, type, connected, ...(referenceCount === undefined ? {} : { referenceCount }) })
    } catch (e) {
      if ([403, 404].includes((e as { status?: number }).status ?? 0)) created.delete(id)
    }
    return created.get(id)
  }

  async function fetchAll(): Promise<void> {
    loading.value = true
    error.value = null
    let listed = items.value
    try {
      let nextLoadFailed: DataSourceLoadFailedItem[] = []
      listed = await listDataSources({ onLoadFailed: (entries) => { nextLoadFailed = entries } })
      loadFailed.value = nextLoadFailed
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to load data sources'
    }
    const shown = new Set([...listed, ...loadFailed.value].map(item => item.id))
    const beyond = [...created.keys()].filter(id => !shown.has(id))
    if (beyond.length > 0) listed = [...listed, ...(await Promise.all(beyond.map(readCreated))).filter(item => item !== undefined)]
    items.value = listed
    loading.value = false
  }

  /** Create then refresh. Returns true on success; on failure sets `error` and returns false. */
  async function create(payload: CreateDataSourcePayload): Promise<boolean> {
    error.value = null
    try {
      const id = await createDataSource(payload)
      if (id) created.set(id, { id, name: payload.name, type: payload.type, connected: false })
      await fetchAll()
      if (!id) error.value = CREATED_WITHOUT_ID
      return true
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to create data source'
      return false
    }
  }

  async function loadDetail(id: string): Promise<DataSourceDetail | null> {
    error.value = null
    try {
      return await getDataSource(id)
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to load data source'
      return null
    }
  }

  /** Update non-secret config then refresh. Credential rotation is not part of UI-3. */
  async function update(id: string, payload: UpdateDataSourcePayload): Promise<boolean> {
    error.value = null
    try {
      await updateDataSource(id, payload)
      const remainingResults = { ...testResults.value }
      delete remainingResults[id]
      testResults.value = remainingResults
      await fetchAll()
      return true
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to update data source'
      return false
    }
  }

  /**
   * Rotate write-only credentials then refresh. Blank fields are omitted by the payload builder.
   * The same call re-seals a source the server could not load; when the server saved the
   * credentials but needs a restart to bring the source live, `notice` says so.
   */
  async function rotateCredentials(id: string, payload: RotateDataSourceCredentialsPayload): Promise<boolean> {
    error.value = null
    notice.value = null
    try {
      const result = await rotateDataSourceCredentials(id, payload)
      if (result?.restartRequired === true) notice.value = RESEAL_RESTART_REQUIRED_NOTICE
      const remainingResults = { ...testResults.value }
      delete remainingResults[id]
      testResults.value = remainingResults
      await fetchAll()
      return true
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to update data source credentials'
      return false
    }
  }

  /** Delete then refresh. Returns true on success; on failure sets `error` and returns false. */
  async function remove(id: string): Promise<boolean> {
    error.value = null
    try {
      await deleteDataSource(id)
      // Gone from here on, also when the list cannot be read again.
      created.delete(id)
      items.value = items.value.filter(item => item.id !== id)
      loadFailed.value = loadFailed.value.filter(item => item.id !== id)
      const remainingResults = { ...testResults.value }
      delete remainingResults[id]
      testResults.value = remainingResults
      await fetchAll()
      return true
    } catch (e) {
      // The referential 409 is rewritten into the count + where to go clear it; every other
      // failure keeps the server's own message, exactly as before.
      error.value = describeDeleteFailure(e)
      return false
    }
  }

  function isTesting(id: string): boolean {
    return testing.value[id] === true
  }

  async function testConnection(id: string): Promise<boolean> {
    error.value = null
    testing.value = { ...testing.value, [id]: true }
    try {
      const result = await testDataSourceConnection(id)
      testResults.value = { ...testResults.value, [id]: result }
      await fetchAll()
      return result.success
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to test data source'
      return false
    } finally {
      const remaining = { ...testing.value }
      delete remaining[id]
      testing.value = remaining
    }
  }

  // test-before-save: stateless proxy to the ephemeral connection-test endpoint. Returns the result
  // for the caller to render form-locally; keeps NO store state (no source/id exists yet).
  async function testDraftConnection(payload: CreateDataSourcePayload): Promise<DataSourceDraftTestResult> {
    return testDataSourceDraftConnection(payload)
  }

  function isSchemaLoading(id: string): boolean {
    return schemaLoading.value[id] === true
  }

  function isPreviewLoading(id: string): boolean {
    return previewLoading.value[id] === true
  }

  function isTableInfoLoading(key: string): boolean {
    return tableInfoLoading.value[key] === true
  }

  function clearPreviewError(id: string): void {
    previewErrors.value = { ...previewErrors.value, [id]: '' }
  }

  async function loadSchema(id: string): Promise<DataSourceSchemaInfo | null> {
    schemaErrors.value = { ...schemaErrors.value, [id]: '' }
    clearPreviewError(id)
    schemaLoading.value = { ...schemaLoading.value, [id]: true }
    try {
      const schema = await getDataSourceSchema(id)
      schemas.value = { ...schemas.value, [id]: schema }
      return schema
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to load data source schema'
      schemaErrors.value = { ...schemaErrors.value, [id]: message }
      previewErrors.value = { ...previewErrors.value, [id]: message }
      return null
    } finally {
      const remaining = { ...schemaLoading.value }
      delete remaining[id]
      schemaLoading.value = remaining
    }
  }

  async function loadTableInfo(id: string, table: string, schema?: string): Promise<DataSourceTableInfo | null> {
    const key = tableDetailKey(id, table, schema)
    schemaErrors.value = { ...schemaErrors.value, [id]: '' }
    tableInfoLoading.value = { ...tableInfoLoading.value, [key]: true }
    try {
      const detail = await getDataSourceTableInfo(id, table, schema)
      tableDetails.value = { ...tableDetails.value, [key]: detail }
      return detail
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to load data source table info'
      schemaErrors.value = { ...schemaErrors.value, [id]: message }
      return null
    } finally {
      const remaining = { ...tableInfoLoading.value }
      delete remaining[key]
      tableInfoLoading.value = remaining
    }
  }

  async function previewRows(id: string, payload: DataSourceSelectPayload): Promise<DataSourceSelectResult | null> {
    clearPreviewError(id)
    previewLoading.value = { ...previewLoading.value, [id]: true }
    try {
      const result = await previewDataSourceRows(id, payload)
      previewResults.value = { ...previewResults.value, [id]: result }
      return result
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to preview data source rows'
      previewErrors.value = { ...previewErrors.value, [id]: message }
      return null
    } finally {
      const remaining = { ...previewLoading.value }
      delete remaining[id]
      previewLoading.value = remaining
    }
  }

  return {
    items,
    loadFailed,
    loading,
    error,
    notice,
    testing,
    testResults,
    schemaLoading,
    tableInfoLoading,
    previewLoading,
    schemas,
    tableDetails,
    schemaErrors,
    previewResults,
    previewErrors,
    isTesting,
    isSchemaLoading,
    isTableInfoLoading,
    isPreviewLoading,
    clearPreviewError,
    tableDetailKey,
    fetchAll,
    create,
    loadDetail,
    update,
    rotateCredentials,
    remove,
    testConnection,
    testDraftConnection,
    loadSchema,
    loadTableInfo,
    previewRows,
  }
})
