// Pure helpers + orchestration for the typed connector wizard.
// Credential values are never persisted or logged here; blank secret fields are omitted from payloads.
import {
  createDataSource,
  getDataSourceSchema,
} from '../../data-sources/api'
import { apiFetch } from '../../utils/api'
import { buildCreatePayload, type CreateFormState } from '../../data-sources/buildPayload'
import type { DataSourceSchemaInfo, DataSourceType } from '../../data-sources/types'
import {
  externalSystemScopeWriteBlock,
  getDefaultIntegrationScope,
  integrationApiErrorCode,
  listWorkbenchExternalSystems,
  testExternalSystemConnection,
  upsertWorkbenchExternalSystem,
  type IntegrationScope,
  type WorkbenchExternalSystem,
} from './workbench'

export const CONNECTOR_WIZARD_KINDS = ['sql', 'http', 'k3', 'plm', 'yida'] as const
export type ConnectorWizardKind = (typeof CONNECTOR_WIZARD_KINDS)[number]

export const SQL_CONNECTOR_TYPES = ['postgres', 'sqlserver', 'mysql'] as const
export type SqlConnectorType = (typeof SQL_CONNECTOR_TYPES)[number]

export const HTTP_AUTH_MODES = ['apiKey', 'bearer', 'basic'] as const
export type HttpAuthMode = (typeof HTTP_AUTH_MODES)[number]

export const CONNECTOR_DATA_SOURCE_ID_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
export const SQL_READONLY_SYSTEM_KIND = 'data-source:sql-readonly'
export const HTTP_SYSTEM_KIND = 'http'
export const PLM_SETUP_HREF = '/plm'
export const YIDA_SETUP_HREF = '/stock-prep'
export const K3_FULL_PRESET_HREF = '/integrations/k3-wise'

/** Server code for a same-scope name clash. The insert writes nothing. */
export const CONNECTOR_NAME_CONFLICT_CODE = 'EXTERNAL_SYSTEM_NAME_CONFLICT'

export const CONNECTOR_NAME_CONFLICT_COPY = {
  zh: '已有同名连接，请换一个名称。',
  en: 'A connection with this name already exists. Choose another name.',
} as const

export interface SqlConnectorFields {
  name: string
  sqlType: SqlConnectorType
  host: string
  port: string
  database: string
  username: string
  password: string
}

export interface HttpConnectorFields {
  name: string
  baseUrl: string
  authMode: HttpAuthMode
  apiKey: string
  bearerToken: string
  username: string
  password: string
}

export interface ConnectorSchemaObject {
  name: string
  kind: 'table' | 'view'
}

export interface ConnectorWizardIssue {
  field: string
  zh: string
  en: string
}

/** `unnamed`: the data source was created, but the answer does not say under which id, so nothing can be bound to it. */
export type ConnectorConnectStage = 'draft-test' | 'create' | 'unnamed' | 'save' | 'test'

export type ConnectorDraftFailure = 'forbidden' | 'unavailable' | 'rejected'

export class ConnectorConnectError extends Error {
  readonly stage: ConnectorConnectStage
  readonly savedId?: string
  readonly code?: string
  readonly draftFailure?: ConnectorDraftFailure

  constructor(stage: ConnectorConnectStage, savedId?: string, code?: string, draftFailure?: ConnectorDraftFailure) {
    super(stage)
    this.name = 'ConnectorConnectError'
    this.stage = stage
    this.savedId = savedId
    this.code = code
    this.draftFailure = draftFailure
  }
}

function trim(value: string): string {
  return value.trim()
}

function shortSuffix(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let suffix = ''
  for (let i = 0; i < 6; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return suffix
}

function slugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
}

export function isConnectorDataSourceId(value: string): boolean {
  return CONNECTOR_DATA_SOURCE_ID_PATTERN.test(value)
}

/**
 * Build a conservative data-source id from the operator-facing name.
 * ASCII slugs keep letters, digits and hyphens. A short suffix is always appended so
 * repeating the same display name after an unfinished connect does not collide.
 * Non-ASCII or empty names use the `ds` base.
 */
export function buildConnectorDataSourceId(name: string): string {
  const slug = slugFromName(name)
  const base = slug && isConnectorDataSourceId(slug) ? slug : 'ds'
  const id = `${base}-${shortSuffix()}`
  return isConnectorDataSourceId(id) ? id : `ds-${Date.now().toString(36).slice(-6)}`
}

function parsePort(value: string): number | '' | undefined {
  const normalized = trim(value)
  if (!normalized) return undefined
  const parsed = Number(normalized)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : ''
}

function issue(field: string, zh: string, en: string): ConnectorWizardIssue {
  return { field, zh, en }
}

function httpUrlIssue(value: string, field: string): ConnectorWizardIssue | null {
  const normalized = trim(value)
  if (!normalized) return issue(field, '请填写 Base URL。', 'Base URL is required.')
  try {
    const url = new URL(normalized)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return issue(field, 'Base URL 须为 http 或 https。', 'Base URL must use http or https.')
    }
  } catch {
    return issue(field, 'Base URL 不是有效地址。', 'Base URL is not a valid address.')
  }
  return null
}

export function validateSqlConnectorFields(fields: SqlConnectorFields): ConnectorWizardIssue[] {
  const issues: ConnectorWizardIssue[] = []
  if (!trim(fields.name)) issues.push(issue('name', '请填写名称。', 'Name is required.'))
  if (!(SQL_CONNECTOR_TYPES as readonly string[]).includes(fields.sqlType)) {
    issues.push(issue('sqlType', '请选择数据库类型。', 'Choose a database type.'))
  }
  if (!trim(fields.host)) issues.push(issue('host', '请填写主机。', 'Host is required.'))
  if (trim(fields.port) && parsePort(fields.port) === '') {
    issues.push(issue('port', '端口须为正整数。', 'Port must be a positive integer.'))
  }
  if (!trim(fields.database)) issues.push(issue('database', '请填写数据库。', 'Database is required.'))
  if (!trim(fields.username)) issues.push(issue('username', '请填写用户名。', 'Username is required.'))
  if (!fields.password) issues.push(issue('password', '请填写密码。', 'Password is required.'))
  return issues
}

export function validateHttpConnectorFields(fields: HttpConnectorFields): ConnectorWizardIssue[] {
  const issues: ConnectorWizardIssue[] = []
  if (!trim(fields.name)) issues.push(issue('name', '请填写名称。', 'Name is required.'))
  const urlIssue = httpUrlIssue(fields.baseUrl, 'baseUrl')
  if (urlIssue) issues.push(urlIssue)
  if (!(HTTP_AUTH_MODES as readonly string[]).includes(fields.authMode)) {
    issues.push(issue('authMode', '请选择认证方式。', 'Choose an authentication mode.'))
    return issues
  }
  if (fields.authMode === 'apiKey' && !trim(fields.apiKey)) {
    issues.push(issue('apiKey', '请填写 API Key。', 'API Key is required.'))
  } else if (fields.authMode === 'bearer' && !trim(fields.bearerToken)) {
    issues.push(issue('bearerToken', '请填写 Bearer token。', 'Bearer token is required.'))
  } else if (fields.authMode === 'basic') {
    if (!trim(fields.username)) issues.push(issue('username', '请填写用户名。', 'Username is required.'))
    if (!fields.password) issues.push(issue('password', '请填写密码。', 'Password is required.'))
  }
  return issues
}

export function buildSqlCreateFormState(fields: SqlConnectorFields, dataSourceId: string): CreateFormState {
  return {
    id: dataSourceId,
    name: trim(fields.name),
    type: fields.sqlType as DataSourceType,
    host: trim(fields.host),
    server: '',
    port: parsePort(fields.port),
    database: trim(fields.database),
    username: trim(fields.username),
    password: fields.password,
    baseURL: '',
    apiKey: '',
    readOnly: true,
  }
}

export function buildSqlCreatePayload(fields: SqlConnectorFields, dataSourceId = buildConnectorDataSourceId(fields.name)) {
  return buildCreatePayload(buildSqlCreateFormState(fields, dataSourceId))
}

export function listConnectorSchemaObjects(schema: DataSourceSchemaInfo): ConnectorSchemaObject[] {
  const qualify = (item: { name?: string; schema?: string }): string => {
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name) return ''
    const schemaName = typeof item.schema === 'string' ? item.schema.trim() : ''
    return schemaName ? `${schemaName}.${name}` : name
  }
  const tables = (schema.tables ?? [])
    .map((item) => ({ name: qualify(item), kind: 'table' as const }))
    .filter((item) => item.name.length > 0)
  const views = (schema.views ?? [])
    .map((item) => ({ name: qualify(item), kind: 'view' as const }))
    .filter((item) => item.name.length > 0)
  return [...tables, ...views]
}

export function buildHttpConnectorCredentials(fields: HttpConnectorFields): Record<string, string> | undefined {
  const credentials: Record<string, string> = {}
  if (fields.authMode === 'apiKey') {
    const apiKey = trim(fields.apiKey)
    if (apiKey) credentials.apiKey = apiKey
  } else if (fields.authMode === 'bearer') {
    const bearerToken = trim(fields.bearerToken)
    if (bearerToken) credentials.bearerToken = bearerToken
  } else {
    const username = trim(fields.username)
    if (username) credentials.username = username
    if (fields.password) credentials.password = fields.password
  }
  return Object.keys(credentials).length > 0 ? credentials : undefined
}

export function buildHttpConnectorUpsertPayload(fields: HttpConnectorFields, scope: IntegrationScope = getDefaultIntegrationScope()) {
  const payload: {
    tenantId?: string
    workspaceId?: string | null
    name: string
    kind: string
    role: 'source'
    status: 'active'
    config: { baseUrl: string }
    credentials?: Record<string, string>
    createOnly: true
  } = {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    name: trim(fields.name),
    kind: HTTP_SYSTEM_KIND,
    role: 'source',
    status: 'active',
    config: { baseUrl: trim(fields.baseUrl) },
    createOnly: true,
  }
  const credentials = buildHttpConnectorCredentials(fields)
  if (credentials) payload.credentials = credentials
  return payload
}

/**
 * Same-scope name clash after trimming. Comparison is exact, including case.
 * A row the current scope cannot write (the list's tenant-wide fallback, or
 * another workspace) is not the same scope, so it does not count.
 */
export function hasSameScopeConnectorName(
  name: string,
  systems: ReadonlyArray<Pick<WorkbenchExternalSystem, 'name' | 'workspaceId'>>,
  scope: IntegrationScope,
): boolean {
  const wanted = trim(name)
  if (!wanted) return false
  return systems.some((system) => {
    const existing = typeof system.name === 'string' ? system.name.trim() : ''
    return existing === wanted && externalSystemScopeWriteBlock(system, scope) === ''
  })
}

/**
 * Look up the current scope's systems before a SQL data source is created.
 * If the list cannot be read, return false and let the later insert's 409
 * stop a real clash — do not block creation on a failed lookup.
 */
export async function sqlConnectorNameTaken(
  name: string,
  scope: IntegrationScope = getDefaultIntegrationScope(),
): Promise<boolean> {
  try {
    const systems = await listWorkbenchExternalSystems(scope)
    return hasSameScopeConnectorName(name, systems, scope)
  } catch {
    return false
  }
}

function throwConnectorSaveError(error: unknown): never {
  const code = integrationApiErrorCode(error)
  if (code === CONNECTOR_NAME_CONFLICT_CODE) {
    throw new ConnectorConnectError('save', undefined, code)
  }
  throw new ConnectorConnectError('save')
}

function draftFailureForStatus(status: number): ConnectorDraftFailure {
  if (status === 403) return 'forbidden'
  if (status >= 500) return 'unavailable'
  return 'rejected'
}

/** The draft test's own answer. The response body is never kept: the screen must not repeat it. */
async function assertSqlDraftConnection(payload: ReturnType<typeof buildSqlCreatePayload>): Promise<void> {
  let res: Response
  try {
    res = await apiFetch('/api/data-sources/test', { method: 'POST', body: JSON.stringify(payload) })
  } catch {
    throw new ConnectorConnectError('draft-test', undefined, undefined, 'unavailable')
  }
  if (!res.ok) throw new ConnectorConnectError('draft-test', undefined, undefined, draftFailureForStatus(res.status))
  const body = await res.json().catch(() => null) as { data?: { success?: unknown } } | null
  if (body?.data?.success !== true) throw new ConnectorConnectError('draft-test', undefined, undefined, 'rejected')
}

export async function createSqlDataSourceAfterDraftTest(fields: SqlConnectorFields): Promise<{ dataSourceId: string }> {
  const payload = buildSqlCreatePayload(fields)
  await assertSqlDraftConnection(payload)
  // What follows refers to the source by the id the server gave it, which need not be the one asked for.
  const dataSourceId = await createDataSource(payload).catch(() => {
    throw new ConnectorConnectError('create')
  })
  if (!dataSourceId) throw new ConnectorConnectError('unnamed')
  return { dataSourceId }
}

export async function loadSqlConnectorObjects(dataSourceId: string): Promise<ConnectorSchemaObject[]> {
  const schema = await getDataSourceSchema(dataSourceId)
  return listConnectorSchemaObjects(schema)
}

export async function saveSqlConnectorSystem(input: {
  name: string
  dataSourceId: string
  object: string
  scope?: IntegrationScope
}): Promise<WorkbenchExternalSystem> {
  const scope = input.scope ?? getDefaultIntegrationScope()
  try {
    return await upsertWorkbenchExternalSystem({
      ...scope,
      name: trim(input.name),
      kind: SQL_READONLY_SYSTEM_KIND,
      role: 'source',
      status: 'active',
      connectionId: input.dataSourceId,
      config: { object: trim(input.object) },
      createOnly: true,
    })
  } catch (error) {
    throwConnectorSaveError(error)
  }
}

export async function testSavedConnectorSystem(
  systemId: string,
  scope: IntegrationScope = getDefaultIntegrationScope(),
): Promise<void> {
  try {
    const result = await testExternalSystemConnection(systemId, scope)
    if (result.ok === false) throw new ConnectorConnectError('test', systemId)
  } catch (error) {
    if (error instanceof ConnectorConnectError) throw error
    throw new ConnectorConnectError('test', systemId)
  }
}

export async function bindSqlConnectorSystem(input: {
  name: string
  dataSourceId: string
  object: string
  scope?: IntegrationScope
}): Promise<WorkbenchExternalSystem> {
  const system = await saveSqlConnectorSystem(input)
  await testSavedConnectorSystem(system.id, input.scope ?? getDefaultIntegrationScope())
  return system
}

export async function saveHttpConnector(
  fields: HttpConnectorFields,
  scope: IntegrationScope = getDefaultIntegrationScope(),
): Promise<WorkbenchExternalSystem> {
  try {
    return await upsertWorkbenchExternalSystem(buildHttpConnectorUpsertPayload(fields, scope))
  } catch (error) {
    throwConnectorSaveError(error)
  }
}

export async function connectHttpConnector(
  fields: HttpConnectorFields,
  scope: IntegrationScope = getDefaultIntegrationScope(),
): Promise<WorkbenchExternalSystem> {
  const system = await saveHttpConnector(fields, scope)
  await testSavedConnectorSystem(system.id, scope)
  return system
}


