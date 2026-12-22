import { describe, expect, it } from 'vitest'
import {
  buildConnectorDataSourceId,
  buildHttpConnectorCredentials,
  buildHttpConnectorUpsertPayload,
  buildK3WizardForm,
  buildSqlCreatePayload,
  CONNECTOR_DATA_SOURCE_ID_PATTERN,
  isConnectorDataSourceId,
  listConnectorSchemaObjects,
  validateHttpConnectorFields,
  validateK3ConnectorFields,
  validateSqlConnectorFields,
} from '../src/services/integration/connectorWizard'

describe('buildConnectorDataSourceId', () => {
  it('slugs an ASCII name and appends a short suffix', () => {
    const id = buildConnectorDataSourceId('ERP Main DB')
    expect(id).toMatch(/^erp-main-db-[a-z0-9]{6}$/)
    expect(isConnectorDataSourceId(id)).toBe(true)
    expect(buildConnectorDataSourceId('ERP Main DB')).not.toBe(id)
  })

  it('falls back to ds- plus a short suffix when the name has no ASCII slug', () => {
    const id = buildConnectorDataSourceId('客户库')
    expect(id.startsWith('ds-')).toBe(true)
    expect(id).toMatch(CONNECTOR_DATA_SOURCE_ID_PATTERN)
  })

  it('never emits a leading or trailing hyphen', () => {
    expect(buildConnectorDataSourceId('---Orders---')).toMatch(/^orders-[a-z0-9]{6}$/)
    expect(CONNECTOR_DATA_SOURCE_ID_PATTERN.test(buildConnectorDataSourceId('  '))).toBe(true)
  })
})

describe('SQL create payload', () => {
  it('omits a blank password and keeps readOnly true', () => {
    const payload = buildSqlCreatePayload({
      name: 'Orders',
      sqlType: 'postgres',
      host: 'db.internal',
      port: '5432',
      database: 'erp',
      username: 'reader',
      password: '',
    }, 'orders')
    expect(payload.id).toBe('orders')
    expect(payload.options).toEqual({ readOnly: true })
    expect(payload.credentials).toEqual({ username: 'reader' })
    expect(payload.credentials).not.toHaveProperty('password')
    expect(JSON.stringify(payload)).not.toContain('"password"')
  })
})

describe('HTTP credentials', () => {
  it('omits blank secrets and does not send empty strings', () => {
    expect(buildHttpConnectorCredentials({
      name: 'API',
      baseUrl: 'https://api.example.test',
      authMode: 'apiKey',
      apiKey: '',
      bearerToken: '',
      username: '',
      password: '',
    })).toBeUndefined()

    const payload = buildHttpConnectorUpsertPayload({
      name: 'API',
      baseUrl: 'https://api.example.test',
      authMode: 'bearer',
      apiKey: 'unused',
      bearerToken: '',
      username: '',
      password: '',
    }, { tenantId: 'default', workspaceId: null })
    expect(payload.config).toEqual({ baseUrl: 'https://api.example.test' })
    expect(payload.kind).toBe('http')
    expect(payload.role).toBe('source')
    expect(payload).not.toHaveProperty('credentials')
  })

  it('sends only the matching non-blank credential keys', () => {
    expect(buildHttpConnectorCredentials({
      name: 'API',
      baseUrl: 'https://api.example.test',
      authMode: 'basic',
      apiKey: '',
      bearerToken: '',
      username: 'svc',
      password: 'secret-value',
    })).toEqual({ username: 'svc', password: 'secret-value' })
  })
})

describe('K3 wizard form', () => {
  it('starts from defaults and keeps autoSubmit, autoAudit, and sqlEnabled false', () => {
    const form = buildK3WizardForm({
      webApiName: 'K3 Plant',
      version: '15.1',
      environment: 'test',
      baseUrl: 'https://k3.example.test',
      authMode: 'authority-code',
      authorityCode: 'code-value',
      acctId: '',
      username: '',
      password: '',
    })
    expect(form.webApiName).toBe('K3 Plant')
    expect(form.tokenPath).toBe('/K3API/Token/Create')
    expect(form.loginPath).toBe('/K3API/Login')
    expect(form.autoSubmit).toBe(false)
    expect(form.autoAudit).toBe(false)
    expect(form.sqlEnabled).toBe(false)
  })
})

describe('connector field validation', () => {
  const sqlFields = {
    name: 'Orders',
    sqlType: 'postgres' as const,
    host: 'db.internal',
    port: '5432',
    database: 'erp',
    username: 'reader',
    password: 'db-secret',
  }

  it('requires SQL name, host, database, username, and password, and rejects a non-integer port', () => {
    expect(validateSqlConnectorFields({ ...sqlFields, database: '' }).map((item) => item.zh)).toEqual(['请填写数据库。'])
    expect(validateSqlConnectorFields({ ...sqlFields, port: 'abc' }).map((item) => item.zh)).toEqual(['端口须为正整数。'])
    expect(validateSqlConnectorFields({ ...sqlFields, password: '' }).map((item) => item.zh)).toEqual(['请填写密码。'])
    expect(validateSqlConnectorFields(sqlFields)).toEqual([])
  })

  it('requires an http or https Base URL and the secret for the chosen HTTP auth mode', () => {
    const httpFields = {
      name: 'Vendor API',
      baseUrl: 'https://api.example.test',
      authMode: 'apiKey' as const,
      apiKey: 'key-value',
      bearerToken: '',
      username: '',
      password: '',
    }
    expect(validateHttpConnectorFields({ ...httpFields, baseUrl: 'ftp://api.example.test' }).map((item) => item.zh))
      .toEqual(['Base URL 须为 http 或 https。'])
    expect(validateHttpConnectorFields({ ...httpFields, apiKey: '' }).map((item) => item.zh)).toEqual(['请填写 API Key。'])
    expect(validateHttpConnectorFields({
      ...httpFields,
      authMode: 'bearer',
      apiKey: '',
      bearerToken: '',
    }).map((item) => item.zh)).toEqual(['请填写 Bearer token。'])
    expect(validateHttpConnectorFields({
      ...httpFields,
      authMode: 'basic',
      apiKey: '',
      username: '',
      password: '',
    }).map((item) => item.zh)).toEqual(['请填写用户名。', '请填写密码。'])
    expect(validateHttpConnectorFields(httpFields)).toEqual([])
  })

  it('requires K3 version, http Base URL, and the credential for the chosen auth mode', () => {
    const k3Fields = {
      webApiName: 'K3 Plant',
      version: '15.1',
      environment: 'test' as const,
      baseUrl: 'https://k3.example.test',
      authMode: 'authority-code' as const,
      authorityCode: 'code-value',
      acctId: '',
      username: '',
      password: '',
    }
    expect(validateK3ConnectorFields({ ...k3Fields, version: '' }).map((item) => item.zh)).toEqual(['请填写版本。'])
    expect(validateK3ConnectorFields({ ...k3Fields, baseUrl: 'k3.example.test' }).map((item) => item.zh))
      .toEqual(['Base URL 不是有效地址。'])
    expect(validateK3ConnectorFields({ ...k3Fields, baseUrl: 'ftp://k3.example.test' }).map((item) => item.zh))
      .toEqual(['Base URL 须为 http 或 https。'])
    expect(validateK3ConnectorFields({ ...k3Fields, authorityCode: '' }).map((item) => item.zh)).toEqual(['请填写授权码。'])
    expect(validateK3ConnectorFields({
      ...k3Fields,
      authMode: 'login',
      authorityCode: '',
      acctId: '',
      username: '',
      password: '',
    }).map((item) => item.zh)).toEqual(['请填写账套。', '请填写用户名。', '请填写密码。'])
    expect(validateK3ConnectorFields(k3Fields)).toEqual([])
  })
})

describe('schema object listing', () => {
  it('lists tables and views by name', () => {
    expect(listConnectorSchemaObjects({
      tables: [{ name: 'orders', schema: 'public' }],
      views: [{ name: 'order_view' }],
    })).toEqual([
      { name: 'public.orders', kind: 'table' },
      { name: 'order_view', kind: 'view' },
    ])
  })
})
