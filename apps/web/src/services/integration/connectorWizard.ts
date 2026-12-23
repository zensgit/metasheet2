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
  const draft = await testDataSourceDraftConnection(payload)
  if (draft.success !== true) {
    throw new Error(draft.error?.message || 'SQL draft connection test failed')
  }
  await createDataSource(payload)
  return { dataSourceId }
}

export async function loadSqlConnectorObjects(dataSourceId: string): Promise<ConnectorSchemaObject[]> {
  const schema = await getDataSourceSchema(dataSourceId)
  return listConnectorSchemaObjects(schema)
}

export async function bindSqlConnectorSystem(input: {
  name: string
  dataSourceId: string
  object: string
  scope?: IntegrationScope
}): Promise<WorkbenchExternalSystem> {
  const scope = input.scope ?? getDefaultIntegrationScope()
  const system = await upsertWorkbenchExternalSystem({
    ...scope,
    name: trim(input.name),
    kind: SQL_READONLY_SYSTEM_KIND,
    role: 'source',
    status: 'active',
    connectionId: input.dataSourceId,
    config: { object: trim(input.object) },
  })
  await testExternalSystemConnection(system.id, scope)
  return system
}

export async function connectHttpConnector(
  fields: HttpConnectorFields,
  scope: IntegrationScope = getDefaultIntegrationScope(),
): Promise<WorkbenchExternalSystem> {
  const system = await upsertWorkbenchExternalSystem(buildHttpConnectorUpsertPayload(fields, scope))
  await testExternalSystemConnection(system.id, scope)
  return system
}

export async function connectK3Connector(fields: K3ConnectorFields): Promise<IntegrationExternalSystem> {
  const form = buildK3WizardForm(fields)
  const issues = validateK3WiseSetupForm(form)
  if (issues.length > 0) {
    throw new Error(issues[0].message)
  }
  const payloads = buildK3WiseSetupPayloads(form)
  const webApiConfig = payloads.webApi.config
  if (webApiConfig && typeof webApiConfig === 'object' && !Array.isArray(webApiConfig)) {
    const config = webApiConfig as Record<string, unknown>
    config.autoSubmit = false
    config.autoAudit = false
  }
  const system = await upsertIntegrationSystem(payloads.webApi)
  await testIntegrationSystem(system.id, {
    tenantId: form.tenantId.trim() || 'default',
    workspaceId: form.workspaceId.trim() || null,
    skipHealth: !form.healthPath.trim(),
  })
  return system
}
