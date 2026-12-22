// Pure helpers + orchestration for the typed connector wizard.
// Credential values are never persisted or logged here; blank secret fields are omitted from payloads.
import {
  createDataSource,
  getDataSourceSchema,
  testDataSourceDraftConnection,
} from '../../data-sources/api'
import { buildCreatePayload, type CreateFormState } from '../../data-sources/buildPayload'
import type { DataSourceSchemaInfo, DataSourceType } from '../../data-sources/types'
import {
  buildK3WiseSetupPayloads,
  createDefaultK3WiseSetupForm,
  testIntegrationSystem,
  upsertIntegrationSystem,
  validateK3WiseSetupForm,
  type IntegrationExternalSystem,
  type K3WiseSetupForm,
  type K3WiseWebApiAuthMode,
} from './k3WiseSetup'
import {
  getDefaultIntegrationScope,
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
export const K3_WEBAPI_SYSTEM_KIND = 'erp:k3-wise-webapi'
export const PLM_SETUP_HREF = '/plm'
export const YIDA_SETUP_HREF = '/stock-prep'
export const K3_FULL_PRESET_HREF = '/integrations/k3-wise'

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

export interface K3ConnectorFields {
  webApiName: string
  version: string
  environment: K3WiseSetupForm['environment']
  baseUrl: string
  authMode: K3WiseWebApiAuthMode
  authorityCode: string
  acctId: string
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

export type ConnectorConnectStage = 'draft-test' | 'create' | 'save' | 'test'

export class ConnectorConnectError extends Error {
  readonly stage: ConnectorConnectStage
  readonly savedId?: string

  constructor(stage: ConnectorConnectStage, savedId?: string) {
    super(stage)
    this.name = 'ConnectorConnectError'
    this.stage = stage
    this.savedId = savedId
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

const K3_ISSUE_COPY: Record<string, { zh: string; en: string }> = {
  webApiName: { zh: '请填写名称。', en: 'Name is required.' },
  version: { zh: '请填写版本。', en: 'Version is required.' },
  baseUrl: { zh: '请填写 Base URL。', en: 'Base URL is required.' },
  authorityCode: { zh: '请填写授权码。', en: 'Authority code is required.' },
  acctId: { zh: '请填写账套。', en: 'Account ID is required.' },
  username: { zh: '请填写用户名。', en: 'Username is required.' },
  password: { zh: '请填写密码。', en: 'Password is required.' },
}

export function validateK3ConnectorFields(fields: K3ConnectorFields): ConnectorWizardIssue[] {
  const form = buildK3WizardForm(fields)
  return validateK3WiseSetupForm(form).map((item) => {
    if (item.field === 'baseUrl' && item.message.includes('http or https')) {
      return issue('baseUrl', 'Base URL 须为 http 或 https。', 'Base URL must use http or https.')
    }
    if (item.field === 'baseUrl' && item.message.includes('valid URL')) {
      return issue('baseUrl', 'Base URL 不是有效地址。', 'Base URL is not a valid address.')
    }
    const copy = K3_ISSUE_COPY[item.field]
    if (copy) return issue(item.field, copy.zh, copy.en)
    return issue(item.field, '请检查 K3 连接信息。', 'Check the K3 connection details.')
  })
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
  } = {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    name: trim(fields.name),
    kind: HTTP_SYSTEM_KIND,
    role: 'source',
    status: 'active',
    config: { baseUrl: trim(fields.baseUrl) },
  }
  const credentials = buildHttpConnectorCredentials(fields)
  if (credentials) payload.credentials = credentials
  return payload
}

export function buildK3WizardForm(fields: K3ConnectorFields): K3WiseSetupForm {
  const form = createDefaultK3WiseSetupForm()
  form.webApiName = trim(fields.webApiName) || form.webApiName
  form.version = trim(fields.version)
  form.environment = fields.environment
  form.baseUrl = trim(fields.baseUrl)
  form.webApiAuthMode = fields.authMode
  form.authorityCode = fields.authMode === 'authority-code' ? fields.authorityCode : ''
  form.acctId = fields.authMode === 'login' ? trim(fields.acctId) : ''
  form.username = fields.authMode === 'login' ? trim(fields.username) : ''
  form.password = fields.authMode === 'login' ? fields.password : ''
  form.autoSubmit = false
  form.autoAudit = false
  form.sqlEnabled = false
  return form
}

export async function createSqlDataSourceAfterDraftTest(fields: SqlConnectorFields): Promise<{ dataSourceId: string }> {
  const dataSourceId = buildConnectorDataSourceId(fields.name)
  const payload = buildSqlCreatePayload(fields, dataSourceId)
  let draft
  try {
    draft = await testDataSourceDraftConnection(payload)
  } catch {
    throw new ConnectorConnectError('draft-test')
  }
  if (draft.success !== true) {
    throw new ConnectorConnectError('draft-test')
  }
  try {
    await createDataSource(payload)
  } catch {
    throw new ConnectorConnectError('create')
  }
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
    })
  } catch {
    throw new ConnectorConnectError('save')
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
  } catch {
    throw new ConnectorConnectError('save')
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

export async function saveK3Connector(fields: K3ConnectorFields): Promise<IntegrationExternalSystem> {
  const form = buildK3WizardForm(fields)
  const issues = validateK3WiseSetupForm(form)
  if (issues.length > 0) {
    throw new ConnectorConnectError('save')
  }
  const payloads = buildK3WiseSetupPayloads(form)
  const webApiConfig = payloads.webApi.config
  if (webApiConfig && typeof webApiConfig === 'object' && !Array.isArray(webApiConfig)) {
    const config = webApiConfig as Record<string, unknown>
    config.autoSubmit = false
    config.autoAudit = false
  }
  try {
    return await upsertIntegrationSystem(payloads.webApi)
  } catch {
    throw new ConnectorConnectError('save')
  }
}

export async function testSavedK3Connector(system: IntegrationExternalSystem, fields: K3ConnectorFields): Promise<void> {
  const form = buildK3WizardForm(fields)
  try {
    const result = await testIntegrationSystem(system.id, {
      tenantId: form.tenantId.trim() || 'default',
      workspaceId: form.workspaceId.trim() || null,
      skipHealth: !form.healthPath.trim(),
    })
    if (result.ok === false) throw new ConnectorConnectError('test', system.id)
  } catch (error) {
    if (error instanceof ConnectorConnectError) throw error
    throw new ConnectorConnectError('test', system.id)
  }
}

export async function connectK3Connector(fields: K3ConnectorFields): Promise<IntegrationExternalSystem> {
  const system = await saveK3Connector(fields)
  await testSavedK3Connector(system, fields)
  return system
}
