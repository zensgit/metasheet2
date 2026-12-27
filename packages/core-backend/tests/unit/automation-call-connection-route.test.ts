/** The save routes agree on the status of each refusal. */
import express from 'express'
import request from 'supertest'
import { afterEach, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

const SHEET = 'sheet_call'
const pinned = usePinnedServer()

async function mount(code: string) {
  vi.resetModules()
  vi.doMock('../../src/rbac/service', () => ({
    isAdmin: vi.fn().mockResolvedValue(true),
    userHasPermission: vi.fn().mockResolvedValue(true),
    listUserPermissions: vi.fn().mockResolvedValue(['workflow:write', 'multitable:write']),
    invalidateUserPerms: vi.fn(),
    getPermCacheStatus: vi.fn(),
  }))
  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const { AutomationRuleValidationError, setAutomationServiceInstance } = await import('../../src/multitable/automation-service')
  const { univerMetaRouter } = await import('../../src/routes/univer-meta')
  const query = async (sql: string) => (/FROM meta_sheets[\s\S]*WHERE id = \$1/.test(sql)
    ? { rows: [{ id: SHEET, deleted_at: null }], rowCount: 1 }
    : { rows: [], rowCount: 0 })
  vi.spyOn(poolManager, 'get').mockReturnValue({ query, transaction: async (fn: (client: unknown) => unknown) => fn({ query }) } as never)
  const refuse = async () => { throw new AutomationRuleValidationError('refused', code as never) }
  const rule = { id: 'atr_1', sheet_id: SHEET, trigger_type: 'schedule.cron', trigger_config: {}, action_type: 'call_connection', action_config: {}, actions: null, enabled: true }
  setAutomationServiceInstance({ createRule: refuse, updateRule: refuse, getRule: async () => rule } as never)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 'admin_1', role: 'admin', roles: ['admin'], perms: ['workflow:write', 'multitable:write'] }
    next()
  })
  app.use('/api/multitable', univerMetaRouter())
  pinned.setApp(app)
}

afterEach(() => { vi.restoreAllMocks(); vi.resetModules() })

it.each([
  ['CALL_CONNECTION_DISABLED', 403],
  ['CALL_CONNECTION_SCHEDULE_DISABLED', 403],
  ['STEP_OUTPUTS_DISABLED', 403],
  ['ROW_FILL_DISABLED', 403],
  ['ROW_FILL_CREATOR_ONLY', 403],
  ['ROW_FILL_SHARED_CONNECTION', 400],
  ['PROJECT_SHEETS_DISABLED', 403],
  ['CALL_CONNECTION_OPERATION_UNAVAILABLE', 400],
  ['CALL_CONNECTION_USER_UNAUTHORIZED', 400],
  ['CALL_CONNECTION_RULE_OUTDATED', 400],
  ['CALL_CONNECTION_SHEET_NOT_PROJECT', 400],
  ['CALL_CONNECTION_CREATOR_ORG', 400],
  ['CALL_CONNECTION_CHECK_UNAVAILABLE', 400],
  ['VALIDATION_ERROR', 400],
])('%s is answered %i on create and on update', async (code, status) => {
  await mount(code)
  const body = { name: 'x', triggerType: 'schedule.cron', triggerConfig: {}, actions: [{ type: 'call_connection', config: {} }] }
  for (const response of [
    await request(pinned.url()).post(`/api/multitable/sheets/${SHEET}/automations`).send(body),
    await request(pinned.url()).patch(`/api/multitable/sheets/${SHEET}/automations/atr_1`).send({ name: 'y' }),
  ]) {
    expect(response.status).toBe(status)
    expect(response.body).toEqual({ ok: false, error: { code, message: 'refused' } })
  }
})
