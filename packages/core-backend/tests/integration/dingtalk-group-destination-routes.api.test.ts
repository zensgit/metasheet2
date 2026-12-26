import express from 'express'
import { membershipAtHomeSql } from '../../src/org/org-membership-at-home'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'

const SHEET_ID = 'sheet_dingtalk_group_routes'
const DESTINATION_ID = 'dt_group_route_1'

function makeDestination(overrides: Record<string, unknown> = {}) {
  return {
    id: DESTINATION_ID,
    name: 'Ops DingTalk Group',
    webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=secret-token&timestamp=123&sign=abc',
    secret: 'SECsecret',
    enabled: true,
    scope: 'sheet',
    sheetId: SHEET_ID,
    createdBy: 'user_1',
    createdAt: '2026-04-22T00:00:00.000Z',
    ...overrides,
  }
}

function makeDelivery(overrides: Record<string, unknown> = {}) {
  return {
    id: 'dgd_route_1',
    destinationId: DESTINATION_ID,
    sourceType: 'manual_test',
    subject: 'MetaSheet DingTalk group test',
    content: 'This is a standard DingTalk group destination test message.',
    success: true,
    httpStatus: 200,
    responseBody: '{"errcode":0,"errmsg":"ok"}',
    createdAt: '2026-04-22T00:01:00.000Z',
    deliveredAt: '2026-04-22T00:01:01.000Z',
    ...overrides,
  }
}

/** What the route tells of `makeDelivery()`: never the text that was sent or the answer to it. */
const DELIVERY_ITEM = {
  id: 'dgd_route_1',
  destinationId: DESTINATION_ID,
  sourceType: 'manual_test',
  success: true,
  httpStatus: 200,
  createdAt: '2026-04-22T00:01:00.000Z',
  deliveredAt: '2026-04-22T00:01:01.000Z',
}
const DELIVERY_ITEM_FOR_MANAGER = { ...DELIVERY_ITEM, subject: 'MetaSheet DingTalk group test' }

function isMembershipQuery(sql: unknown): boolean {
  return String(sql).includes('user_orgs')
}

async function createApp(options: {
  canManageAutomation?: boolean
  authUser?: Record<string, unknown>
  /** Organizations the caller is an active member of; omitted = member of every organization asked about. */
  memberOrgs?: string[]
  serviceOverrides?: Record<string, ReturnType<typeof vi.fn>>
} = {}) {
  vi.resetModules()

  const service = {
    listDestinations: vi.fn(async () => [makeDestination()]),
    createDestination: vi.fn(async () => makeDestination()),
    updateDestination: vi.fn(async () => makeDestination({ name: 'Updated DingTalk Group' })),
    deleteDestination: vi.fn(async () => undefined),
    getDestinationById: vi.fn(async () => makeDestination()),
    listDeliveries: vi.fn(async () => [makeDelivery()]),
    testSend: vi.fn(async () => ({ ok: true })),
    ...options.serviceOverrides,
  }
  const resolveSheetCapabilitiesForUser = vi.fn(async () => ({
    capabilities: { canManageAutomation: options.canManageAutomation ?? true },
  }))
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    const rows = isMembershipQuery(sql) && options.memberOrgs && !options.memberOrgs.includes(String(params?.[1]))
      ? []
      : [{ ok: 1 }]
    return { rows, rowCount: rows.length }
  })

  const authenticate = (req: any, _res: any, next: () => void) => {
    req.user = options.authUser ?? { id: 'user_1', roles: [], perms: ['workflow:write'] }
    next()
  }

  vi.doMock('../../src/middleware/auth', () => ({
    authenticate,
    authMiddleware: authenticate,
    default: authenticate,
  }))
  vi.doMock('../../src/db/db', () => ({ db: {} }))
  vi.doMock('../../src/db/pg', () => ({ query }))
  vi.doMock('../../src/multitable/sheet-capabilities', () => ({
    resolveSheetCapabilitiesForUser,
  }))
  vi.doMock('../../src/multitable/dingtalk-group-destination-service', () => ({
    DingTalkGroupDestinationService: vi.fn(() => service),
  }))

  const { apiTokensRouter } = await import('../../src/routes/api-tokens')

  const app = express()
  app.use(express.json())
  app.use(apiTokensRouter())

  return { app, query, resolveSheetCapabilitiesForUser, service }
}

const WEBHOOK_URL = 'https://oapi.dingtalk.com/robot/send?access_token=secret-token'
const DESTINATION_PATH = `/api/multitable/dingtalk-groups/${DESTINATION_ID}`

type ServiceMethod =
  | 'listDestinations' | 'createDestination' | 'updateDestination'
  | 'deleteDestination' | 'testSend' | 'getDestinationById' | 'listDeliveries'

/** The four writes a caller can address to an organization, and the first service method each one reaches. */
const ORG_WRITES: Array<{
  name: string
  method: ServiceMethod
  status: number
  send: (app: express.Express, orgId: string) => request.Test
}> = [
  {
    name: 'create',
    method: 'createDestination',
    status: 201,
    send: (app, orgId) => request(app)
      .post('/api/multitable/dingtalk-groups')
      .send({ name: 'Org group', webhookUrl: WEBHOOK_URL, scope: 'org', orgId }),
  },
  {
    name: 'update',
    method: 'updateDestination',
    status: 200,
    send: (app, orgId) => request(app).patch(DESTINATION_PATH).query({ orgId }).send({ enabled: false }),
  },
  {
    name: 'delete',
    method: 'deleteDestination',
    status: 204,
    send: (app, orgId) => request(app).delete(DESTINATION_PATH).query({ orgId }),
  },
  {
    name: 'test-send',
    method: 'testSend',
    status: 204,
    send: (app, orgId) => request(app).post(`${DESTINATION_PATH}/test-send`).query({ orgId }).send({ subject: 'S', content: 'B' }),
  },
]
/** Every operation a caller can address to an organization: the reads and the four writes. */
const ORG_OPERATIONS: typeof ORG_WRITES = [
  {
    name: 'list',
    method: 'listDestinations',
    status: 200,
    send: (app, orgId) => request(app).get('/api/multitable/dingtalk-groups').query({ orgId }),
  },
  ...ORG_WRITES,
  {
    name: 'deliveries',
    method: 'getDestinationById',
    status: 200,
    send: (app, orgId) => request(app).get(`${DESTINATION_PATH}/deliveries`).query({ orgId }),
  },
]

function orgServiceOverrides(orgId: string) {
  const destination = () => makeDestination({ scope: 'org', sheetId: undefined, orgId, createdBy: 'someone_else' })
  return {
    listDestinations: vi.fn(async () => [destination()]),
    createDestination: vi.fn(async () => destination()),
    updateDestination: vi.fn(async () => destination()),
    getDestinationById: vi.fn(async () => destination()),
  }
}

const ADMIN = { id: 'admin_1', role: 'admin' }

describe('DingTalk group destination routes', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('rejects sheet-scoped list access without automation permission before calling the service', async () => {
    const { app, service, resolveSheetCapabilitiesForUser } = await createApp({ canManageAutomation: false })

    const response = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ sheetId: SHEET_ID })
      .expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN' },
    })
    expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1')
    expect(service.listDestinations).not.toHaveBeenCalled()
  })

  it('creates a sheet-scoped destination and redacts webhook credentials and robot secret', async () => {
    const { app, service } = await createApp()

    const response = await request(app)
      .post('/api/multitable/dingtalk-groups')
      .send({
        name: 'Ops DingTalk Group',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=secret-token',
        secret: 'SECsecret',
        sheetId: SHEET_ID,
      })
      .expect(201)

    expect(service.createDestination).toHaveBeenCalledWith('user_1', expect.objectContaining({
      name: 'Ops DingTalk Group',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=secret-token',
      secret: 'SECsecret',
      sheetId: SHEET_ID,
    }))
    expect(response.body.ok).toBe(true)
    expect(response.body.data.webhookUrl).toContain('access_token=***')
    expect(response.body.data.webhookUrl).toContain('timestamp=***')
    expect(response.body.data.webhookUrl).toContain('sign=***')
    expect(response.body.data.webhookUrl).not.toContain('secret-token')
    expect(response.body.data.hasSecret).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(response.body.data, 'secret')).toBe(false)
  })

  it('creates an organization-scoped destination only for admins', async () => {
    const { app, service } = await createApp({
      authUser: { id: 'admin_1', roles: ['admin'], perms: ['workflow:write'] },
      serviceOverrides: {
        createDestination: vi.fn(async () => makeDestination({
          scope: 'org',
          sheetId: undefined,
          orgId: 'org_1',
          createdBy: 'admin_1',
        })),
      },
    })

    const response = await request(app)
      .post('/api/multitable/dingtalk-groups')
      .send({
        name: 'Org Ops DingTalk Group',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=secret-token',
        scope: 'org',
        orgId: 'org_1',
      })
      .expect(201)

    expect(service.createDestination).toHaveBeenCalledWith('admin_1', expect.objectContaining({
      name: 'Org Ops DingTalk Group',
      scope: 'org',
      orgId: 'org_1',
    }))
    expect(response.body.data.scope).toBe('org')
    expect(response.body.data.orgId).toBe('org_1')
  })

  it('rejects organization-scoped destination creation for non-admins', async () => {
    const { app, service } = await createApp()

    await request(app)
      .post('/api/multitable/dingtalk-groups')
      .send({
        name: 'Org Ops DingTalk Group',
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=secret-token',
        scope: 'org',
        orgId: 'org_1',
      })
      .expect(403)

    expect(service.createDestination).not.toHaveBeenCalled()
  })

  it('lists an organization catalog with private destinations for active org members', async () => {
    const { app, service, query } = await createApp({
      serviceOverrides: {
        listDestinations: vi.fn(async () => [
          makeDestination({ id: 'dt_private', scope: 'private', sheetId: undefined }),
          makeDestination({ id: 'dt_org_1', scope: 'org', sheetId: undefined, orgId: 'org_1' }),
          makeDestination({ id: 'dt_org_2', scope: 'org', sheetId: undefined, orgId: 'org_2' }),
        ]),
      },
    })

    const response = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId: 'org_1' })
      .expect(200)

    expect(query).toHaveBeenCalledWith(
      `SELECT 1
     FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.user_id = $1 AND uo.org_id = $2 AND uo.is_active = true AND u.is_active = true
       AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
     LIMIT 1`,
      ['user_1', 'org_1'],
    )
    expect(service.listDestinations).toHaveBeenCalledWith('user_1', undefined, 'org_1')
    expect(response.body.data.destinations.map((item: { id: string }) => item.id)).toEqual(['dt_private', 'dt_org_1'])
  })

  it(
    'DT-HARDEN-03 P3: responds 200 with a corrupt row flagged instead of hanging when one ' +
    'destination has undecryptable credentials',
    async () => {
      // Mirrors what DingTalkGroupDestinationService.listDestinations now returns for a row
      // whose ciphertext fails to decrypt (wrong-key backfill / key rotation / corruption):
      // rowToDestination flags it rather than throwing, so this shape reaching the route is
      // the real contract, not a hypothetical. Before the P3 fix the route had no try/catch
      // and a throwing decrypt inside Array.map hung the response entirely — this proves the
      // route still answers, the corrupt row is flagged, and the good row is untouched.
      const { app, service } = await createApp({
        serviceOverrides: {
          listDestinations: vi.fn(async () => [
            makeDestination({ id: 'dt_good' }),
            makeDestination({
              id: 'dt_corrupt',
              webhookUrl: '',
              secret: undefined,
              credentialUnreadable: true,
            }),
          ]),
        },
      })

      const response = await request(app)
        .get('/api/multitable/dingtalk-groups')
        .query({ sheetId: SHEET_ID })
        .expect(200)

      expect(service.listDestinations).toHaveBeenCalled()
      const byId = Object.fromEntries(
        (response.body.data.destinations as Array<Record<string, unknown>>).map((d) => [d.id, d]),
      )
      expect(byId.dt_good.credentialUnreadable).toBeUndefined()
      expect(byId.dt_good.webhookUrl).toContain('access_token=***')
      expect(byId.dt_corrupt.credentialUnreadable).toBe(true)
      expect(byId.dt_corrupt.hasSecret).toBe(false)
      expect(String(byId.dt_corrupt.webhookUrl)).not.toContain('enc:')
    },
  )

  it.each([
    ['PATCH', `/api/multitable/dingtalk-groups/${DESTINATION_ID}`, 'updateDestination'],
    ['DELETE', `/api/multitable/dingtalk-groups/${DESTINATION_ID}`, 'deleteDestination'],
    ['GET', `/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`, 'getDestinationById'],
    ['POST', `/api/multitable/dingtalk-groups/${DESTINATION_ID}/test-send`, 'testSend'],
  ])('rejects %s %s without automation permission before calling %s', async (method, path, serviceMethod) => {
    const { app, service } = await createApp({ canManageAutomation: false })

    const requestBuilder = request(app)[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](path).query({ sheetId: SHEET_ID })
    if (method === 'PATCH') requestBuilder.send({ enabled: false })
    if (method === 'POST') requestBuilder.send({ subject: 'Test', content: 'Body' })

    const response = await requestBuilder.expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN' },
    })
    expect(service[serviceMethod as keyof typeof service]).not.toHaveBeenCalled()
  })

  it('lists delivery history for an authorized sheet-scoped destination', async () => {
    const { app, service } = await createApp()

    const response = await request(app)
      .get(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`)
      .query({ sheetId: SHEET_ID, limit: '999' })
      .expect(200)

    expect(service.getDestinationById).toHaveBeenCalledWith(DESTINATION_ID)
    expect(service.listDeliveries).toHaveBeenCalledWith(DESTINATION_ID, 200)
    expect(response.body).toEqual({
      ok: true,
      data: { deliveries: [DELIVERY_ITEM_FOR_MANAGER] },
    })
  })

  it.each([['1.9', 1], ['0.5', 50], ['-3', 1], ['many', 50]])('asks for a whole number of deliveries when the limit is %s', async (limit, asked) => {
    const { app, service } = await createApp()

    await request(app).get(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`).query({ sheetId: SHEET_ID, limit }).expect(200)

    expect(service.listDeliveries).toHaveBeenCalledWith(DESTINATION_ID, asked)
  })

  it('test-sends an authorized sheet-scoped destination', async () => {
    const { app, service } = await createApp()

    await request(app)
      .post(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/test-send`)
      .query({ sheetId: SHEET_ID })
      .send({ subject: 'Route test', content: 'Body' })
      .expect(204)

    expect(service.testSend).toHaveBeenCalledWith(
      DESTINATION_ID,
      'user_1',
      { subject: 'Route test', content: 'Body' },
      SHEET_ID,
      undefined,
    )
  })

  it('lists delivery history for an organization destination shared with the caller org', async () => {
    const { app, service, query } = await createApp({
      serviceOverrides: {
        getDestinationById: vi.fn(async () => makeDestination({
          scope: 'org',
          sheetId: undefined,
          orgId: 'org_1',
        })),
      },
    })

    await request(app)
      .get(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`)
      .query({ limit: '20' })
      .expect(200)

    expect(query).toHaveBeenCalledWith(
      `SELECT 1
     FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.user_id = $1 AND uo.org_id = $2 AND uo.is_active = true AND u.is_active = true
       AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
     LIMIT 1`,
      ['user_1', 'org_1'],
    )
    expect(service.listDeliveries).toHaveBeenCalledWith(DESTINATION_ID, 20)
  })

  describe('organization-level groups need an active membership of that organization', () => {
    // The service assertion comes first: a refusal only counts when the operation was not started.
    it.each(ORG_OPERATIONS)('$name: an administrator who is not a member of the named organization is refused', async ({ method, send }) => {
      const { app, service } = await createApp({
        authUser: ADMIN,
        memberOrgs: ['org_1'],
        serviceOverrides: orgServiceOverrides('org_2'),
      })

      const response = await send(app, 'org_2')

      expect(service[method]).not.toHaveBeenCalled()
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
    })

    it.each([
      ['no orgId', {}],
      ['the orgId of another organization', { orgId: 'org_1' }],
    ])('deliveries: the organization of the group decides when the request carries %s', async (_label, requestQuery) => {
      const { app, service } = await createApp({
        authUser: ADMIN,
        memberOrgs: ['org_1'],
        serviceOverrides: orgServiceOverrides('org_2'),
      })

      const response = await request(app).get(`${DESTINATION_PATH}/deliveries`).query(requestQuery)

      expect(service.listDeliveries).not.toHaveBeenCalled()
      expect(service.getDestinationById).toHaveBeenCalledWith(DESTINATION_ID)
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
    })

    it.each([
      ['role', { role: 'admin' }],
      ['roles', { roles: ['admin'] }],
      ['isAdmin', { isAdmin: true }],
      ['is_admin', { is_admin: true }],
      ['permissions *', { permissions: ['*'] }],
      ['permissions admin', { permissions: ['admin'] }],
      ['perms dingtalk:admin', { perms: ['dingtalk:admin'] }],
    ])('update: the same rule holds for an administrator recognized by %s', async (_label, shape) => {
      const { app, service } = await createApp({
        authUser: { id: 'admin_1', ...shape },
        memberOrgs: ['org_1'],
        serviceOverrides: orgServiceOverrides('org_2'),
      })

      const response = await request(app).patch(DESTINATION_PATH).query({ orgId: 'org_2' }).send({ enabled: false })

      expect(service.updateDestination).not.toHaveBeenCalled()
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
    })

    it('an administrator who is a member performs all six operations on that organization', async () => {
      const { app, service } = await createApp({
        authUser: ADMIN,
        memberOrgs: ['org_1'],
        serviceOverrides: orgServiceOverrides('org_1'),
      })

      for (const { send, status } of ORG_OPERATIONS) {
        await send(app, 'org_1').expect(status)
      }

      expect(service.listDestinations).toHaveBeenCalledWith('admin_1', undefined, 'org_1')
      expect(service.createDestination).toHaveBeenCalledWith('admin_1', expect.objectContaining({ scope: 'org', orgId: 'org_1' }))
      expect(service.updateDestination).toHaveBeenCalledWith(DESTINATION_ID, 'admin_1', { enabled: false }, undefined, 'org_1')
      expect(service.deleteDestination).toHaveBeenCalledWith(DESTINATION_ID, 'admin_1', undefined, 'org_1')
      expect(service.testSend).toHaveBeenCalledWith(DESTINATION_ID, 'admin_1', { subject: 'S', content: 'B' }, undefined, 'org_1')
      expect(service.listDeliveries).toHaveBeenCalledWith(DESTINATION_ID, 50)
    })

    it('a member who is no administrator reads the list and how the sends went, but nothing that was sent', async () => {
      const { app } = await createApp({ memberOrgs: ['org_1'], serviceOverrides: orgServiceOverrides('org_1') })

      const list = await request(app).get('/api/multitable/dingtalk-groups').query({ orgId: 'org_1' }).expect(200)
      const deliveries = await request(app).get(`${DESTINATION_PATH}/deliveries`).query({ orgId: 'org_1' }).expect(200)

      expect(list.body.data.destinations).toHaveLength(1)
      expect(deliveries.body.data.deliveries).toEqual([DELIVERY_ITEM])
    })

    it('an administrator of the organization also reads the subject', async () => {
      const { app } = await createApp({ authUser: ADMIN, memberOrgs: ['org_1'], serviceOverrides: orgServiceOverrides('org_1') })

      const deliveries = await request(app).get(`${DESTINATION_PATH}/deliveries`).query({ orgId: 'org_1' }).expect(200)

      expect(deliveries.body.data.deliveries).toEqual([DELIVERY_ITEM_FOR_MANAGER])
    })

    it.each(ORG_WRITES)('$name: a member who is no administrator is refused by role, before any membership query', async ({ method, send }) => {
      const { app, service, query } = await createApp({ memberOrgs: ['org_1'], serviceOverrides: orgServiceOverrides('org_1') })

      const response = await send(app, 'org_1')

      expect(service[method]).not.toHaveBeenCalled()
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin role required' } })
      expect(query.mock.calls.filter(([sql]) => isMembershipQuery(sql))).toEqual([])
    })

    it.each([
      ['sheet-level', { scope: 'sheet', sheetId: SHEET_ID }, { sheetId: SHEET_ID }],
      ['private', { scope: 'private', sheetId: undefined, createdBy: ADMIN.id }, {}],
    ])('%s groups need no organization membership', async (_label, destinationFields, scopeFields) => {
      const destination = makeDestination(destinationFields)
      const { app, service, query } = await createApp({
        authUser: ADMIN,
        memberOrgs: [],
        serviceOverrides: {
          listDestinations: vi.fn(async () => [destination]),
          createDestination: vi.fn(async () => destination),
          updateDestination: vi.fn(async () => destination),
          getDestinationById: vi.fn(async () => destination),
        },
      })

      await request(app).get('/api/multitable/dingtalk-groups').query(scopeFields).expect(200)
      await request(app)
        .post('/api/multitable/dingtalk-groups')
        .send({ name: 'Group', webhookUrl: WEBHOOK_URL, scope: destinationFields.scope, ...scopeFields })
        .expect(201)
      await request(app).patch(DESTINATION_PATH).query(scopeFields).send({ enabled: false }).expect(200)
      await request(app).post(`${DESTINATION_PATH}/test-send`).query(scopeFields).send({ subject: 'S', content: 'B' }).expect(204)
      await request(app).get(`${DESTINATION_PATH}/deliveries`).query(scopeFields).expect(200)
      await request(app).delete(DESTINATION_PATH).query(scopeFields).expect(204)

      for (const method of ['listDestinations', 'createDestination', 'updateDestination', 'testSend', 'listDeliveries', 'deleteDestination'] as const) {
        expect(service[method]).toHaveBeenCalledTimes(1)
      }
      expect(query.mock.calls.filter(([sql]) => isMembershipQuery(sql))).toEqual([])
    })

    it('scope=org without orgId stays a validation error', async () => {
      const { app, service } = await createApp({ authUser: ADMIN, memberOrgs: [] })

      const response = await request(app)
        .post('/api/multitable/dingtalk-groups')
        .send({ name: 'Org group', webhookUrl: WEBHOOK_URL, scope: 'org' })
        .expect(400)

      expect(response.body.error.code).toBe('VALIDATION_ERROR')
      expect(service.createDestination).not.toHaveBeenCalled()
    })
  })
})
