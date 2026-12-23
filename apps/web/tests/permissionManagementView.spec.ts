import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import PermissionManagementView from '../src/views/PermissionManagementView.vue'
import {
  describePermissionTemplateApply,
  describePermissionWrite,
  describeSelectedPermissionHint,
  permissionUserPayloadUnavailable,
  readPermissionTemplateApplyAcknowledgement,
  readPermissionWriteAcknowledgement,
  readUserPermissionInspection,
} from '../src/views/adminPermissionGrantDisplay'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUser: () => {
      const holder = globalThis as { __permissionPrincipalId?: string }
      return { id: holder.__permissionPrincipalId ?? 'principal-1' }
    },
  }),
}))

async function flushUi(cycles = 8): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function waitForCondition(predicate: () => boolean, attempts = 40): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await flushUi(2)
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('Condition not reached in time')
}

function createJsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

describe('adminPermissionGrantDisplay', () => {
  it('keeps a direct namespaced grant visible when effective readback is empty', () => {
    const inspection = readUserPermissionInspection({
      userId: 'user-1',
      permissions: [],
      isAdmin: false,
      direct: ['crm:read'],
      inherited: ['crm:write'],
      legacy: [],
      effective: [],
      blockedByNamespaceAdmission: ['crm:read', 'crm:write'],
    }, 'user-1')
    expect(inspection.hasSourceBreakdown).toBe(true)
    expect(inspection.direct).toEqual(['crm:read'])
    expect(inspection.effective).toEqual([])
    expect(inspection.blockedByNamespaceAdmission).toContain('crm:read')
  })

  it('does not relabel an old effective-only payload as direct grants', () => {
    const inspection = readUserPermissionInspection({
      userId: 'user-1',
      permissions: ['workflow:read'],
      isAdmin: false,
    }, 'user-1')
    expect(inspection.hasSourceBreakdown).toBe(false)
    expect(inspection.direct).toEqual([])
    expect(inspection.effective).toEqual(['workflow:read'])
  })

  it('explains a grant that persisted but is blocked by namespace admission', () => {
    const inspection = readUserPermissionInspection({
      userId: 'user-1',
      permissions: [],
      direct: ['crm:read'],
      inherited: [],
      legacy: [],
      effective: [],
      blockedByNamespaceAdmission: ['crm:read'],
    }, 'user-1')
    const outcome = describePermissionWrite({
      action: 'grant',
      requestedUserId: 'user-1',
      selectedUserId: 'user-1',
      permission: 'crm:read',
      ok: true,
      inspection,
    })
    expect(outcome.tone).toBe('info')
    expect(outcome.message).toContain('已写入用户 user-1 的直接授予 crm:read')
    expect(outcome.message).toContain('未自动开通准入')
    expect(describeSelectedPermissionHint('crm:read', inspection)).toContain('未生效')
  })

  it('does not treat inherited-only revoke 404 as a silent success', () => {
    const outcome = describePermissionWrite({
      action: 'revoke',
      requestedUserId: 'user-1',
      selectedUserId: 'user-1',
      permission: 'crm:admin',
      ok: false,
      httpStatus: 404,
      errorMessage: 'Permission not found for user',
    })
    expect(outcome.tone).toBe('error')
    expect(outcome.message).toContain('不是用户 user-1 的直接授予')
    expect(outcome.message).toContain('角色继承请到用户管理撤销角色')
  })

  it('does not treat a degraded inspection as verified empty grants', () => {
    const inspection = readUserPermissionInspection({
      userId: 'user-1',
      permissions: [],
      isAdmin: false,
      degraded: true,
      unavailable: true,
      direct: [],
      inherited: [],
      legacy: [],
      effective: [],
      blockedByNamespaceAdmission: [],
    }, 'user-1')
    expect(inspection.degraded).toBe(true)
    expect(inspection.hasSourceBreakdown).toBe(false)
    const outcome = describePermissionWrite({
      action: 'revoke',
      requestedUserId: 'user-1',
      selectedUserId: 'user-1',
      permission: 'workflow:read',
      ok: true,
      inspection,
    })
    expect(outcome.tone).toBe('error')
    expect(outcome.applyInspection).toBe(false)
    expect(outcome.message).toContain('权限来源暂时不可用')
    expect(describeSelectedPermissionHint('workflow:read', inspection)).toContain('权限来源暂时不可用')
  })

  it('does not treat unavailable fail-open arrays as proven grants or absence', () => {
    const inspection = readUserPermissionInspection({
      userId: 'user-1',
      permissions: ['crm:read', 'workflow:read'],
      isAdmin: false,
      unavailable: true,
      direct: ['crm:read'],
      inherited: ['crm:write'],
      legacy: [],
      effective: ['crm:read', 'workflow:read'],
      blockedByNamespaceAdmission: [],
    }, 'user-1')
    expect(inspection.degraded).toBe(true)
    expect(inspection.hasSourceBreakdown).toBe(false)
    expect(inspection.direct).toEqual([])
    expect(inspection.inherited).toEqual([])
    expect(inspection.effective).toEqual([])
    expect(inspection.permissions).toEqual([])
    expect(inspection.blockedByNamespaceAdmission).toEqual([])
    const outcome = describePermissionWrite({
      action: 'revoke',
      requestedUserId: 'user-1',
      selectedUserId: 'user-1',
      permission: 'crm:read',
      ok: true,
      inspection,
    })
    expect(outcome.applyInspection).toBe(false)
    expect(outcome.tone).toBe('error')
    expect(outcome.message).toContain('权限来源暂时不可用')
  })

  it('keeps an in-flight permission write off a later selected user', () => {
    const outcome = describePermissionWrite({
      action: 'grant',
      requestedUserId: 'user-1',
      selectedUserId: 'user-2',
      permission: 'workflow:read',
      ok: true,
      inspection: readUserPermissionInspection({
        userId: 'user-1',
        permissions: ['workflow:read'],
        direct: ['workflow:read'],
        inherited: [],
        legacy: [],
        effective: ['workflow:read'],
        blockedByNamespaceAdmission: [],
      }, 'user-1'),
    })
    expect(outcome.applyInspection).toBe(false)
    expect(outcome.message).toContain('未覆盖当前选中用户 user-2')
  })

  it('does not treat an old empty effective list as a verified grant', () => {
    const inspection = readUserPermissionInspection({
      userId: 'subject-a',
      permissions: [],
      isAdmin: false,
    }, 'subject-a')
    expect(inspection.hasSourceBreakdown).toBe(false)
    expect(inspection.sourceKnown).toBe(false)
    expect(inspection.effective).toEqual([])
    const outcome = describePermissionWrite({
      action: 'grant',
      requestedUserId: 'subject-a',
      selectedUserId: 'subject-a',
      permission: 'crm:read',
      ok: true,
      writeAcknowledged: true,
      inspection,
    })
    expect(outcome.tone).toBe('error')
    expect(outcome.message).not.toContain('且已出现在生效权限中')
    expect(outcome.message).toContain('不能当作已核对成功')
  })

  it('rejects invalid JSON, partial source arrays, and a mismatched subject', () => {
    const invalid = readUserPermissionInspection({}, 'subject-a')
    expect(invalid.degraded).toBe(true)
    expect(invalid.subjectMatched).toBe(false)
    expect(invalid.direct).toEqual([])
    const partial = readUserPermissionInspection({
      userId: 'subject-a',
      permissions: ['crm:read'],
      direct: ['crm:read'],
      isAdmin: false,
    }, 'subject-a')
    expect(partial.hasSourceBreakdown).toBe(false)
    expect(partial.sourceKnown).toBe(false)
    expect(partial.direct).toEqual([])
    expect(partial.effective).toEqual(['crm:read'])
    const wrongSubject = readUserPermissionInspection({
      userId: 'subject-b',
      permissions: ['crm:read'],
      direct: ['crm:read'],
      inherited: [],
      legacy: [],
      effective: ['crm:read'],
      blockedByNamespaceAdmission: [],
      isAdmin: false,
    }, 'subject-a')
    expect(wrongSubject.direct).toEqual([])
    expect(wrongSubject.effective).toEqual([])
    const outcome = describePermissionWrite({
      action: 'grant',
      requestedUserId: 'subject-a',
      selectedUserId: 'subject-a',
      permission: 'crm:read',
      ok: true,
      writeAcknowledged: true,
      inspection: wrongSubject,
    })
    expect(outcome.applyInspection).toBe(false)
    expect(outcome.tone).toBe('error')
    expect(outcome.message).not.toContain('且已出现在生效权限中')
  })

  it('rejects a degraded or incomplete write acknowledgement', () => {
    const degraded = readPermissionWriteAcknowledgement({ success: true, degraded: true }, 'subject-a', 'crm:read')
    expect(degraded.accepted).toBe(false)
    expect(degraded.degraded).toBe(true)
    const missing = readPermissionWriteAcknowledgement({ success: true, userId: 'subject-a' }, 'subject-a', 'crm:read')
    expect(missing.accepted).toBe(false)
    const wrongUser = readPermissionWriteAcknowledgement({
      success: true,
      userId: 'subject-b',
      permission: 'crm:read',
    }, 'subject-a', 'crm:read')
    expect(wrongUser.accepted).toBe(false)
    const accepted = readPermissionWriteAcknowledgement({
      success: true,
      userId: 'subject-a',
      permission: 'crm:read',
    }, 'subject-a', 'crm:read')
    expect(accepted.accepted).toBe(true)
    expect(permissionUserPayloadUnavailable({ degraded: true, permissions: [] })).toBe(true)
    expect(permissionUserPayloadUnavailable({ unavailable: true })).toBe(true)
    expect(permissionUserPayloadUnavailable({ permissions: [] })).toBe(false)
    const template = describePermissionTemplateApply({
      templateName: '现场模板',
      requestedPermissions: ['workflow:read'],
      inspection: readUserPermissionInspection({
        userId: 'subject-a',
        degraded: true,
        unavailable: true,
        permissions: [],
        isAdmin: false,
      }, 'subject-a'),
    })
    expect(template.tone).toBe('error')
    expect(template.message).toContain('回读不可用')
    expect(template.message).not.toContain('补齐权限')

    const missingDirect = describePermissionTemplateApply({
      templateName: '现场模板',
      requestedPermissions: ['workflow:read', 'crm:read'],
      inspection: readUserPermissionInspection({
        userId: 'subject-a',
        direct: ['workflow:read'],
        inherited: [],
        legacy: [],
        effective: ['workflow:read', 'crm:read'],
        blockedByNamespaceAdmission: [],
        permissions: ['workflow:read', 'crm:read'],
        isAdmin: false,
      }, 'subject-a'),
    })
    expect(missingDirect.tone).toBe('error')
    expect(missingDirect.message).toContain('crm:read')
    expect(missingDirect.message).not.toContain('已确认模板')
    expect(missingDirect.message).not.toContain('角色与插件准入未改变')

    const blockedDirect = describePermissionTemplateApply({
      templateName: '现场模板',
      requestedPermissions: ['crm:read'],
      inspection: readUserPermissionInspection({
        userId: 'subject-a',
        direct: ['crm:read'],
        inherited: [],
        legacy: [],
        effective: [],
        blockedByNamespaceAdmission: ['crm:read'],
        permissions: [],
        isAdmin: false,
      }, 'subject-a'),
    })
    expect(blockedDirect.tone).toBe('info')
    expect(blockedDirect.message).toContain('已把模板 现场模板')
    expect(blockedDirect.message).toContain('不能说明插件已经可用')
    expect(blockedDirect.message).toContain('角色和插件准入没有改变')

    const confirmedDirect = describePermissionTemplateApply({
      templateName: '现场模板',
      requestedPermissions: ['workflow:read'],
      inspection: readUserPermissionInspection({
        userId: 'subject-a',
        direct: ['workflow:read'],
        inherited: ['workflow:read'],
        legacy: [],
        effective: ['workflow:read'],
        blockedByNamespaceAdmission: [],
        permissions: ['workflow:read'],
        isAdmin: false,
      }, 'subject-a'),
    })
    expect(confirmedDirect.tone).toBe('info')
    expect(confirmedDirect.message).toContain('角色和插件准入没有改变')
    expect(confirmedDirect.message).not.toContain('不能说明插件已经可用')
    expect(confirmedDirect.message).not.toContain('最终')

    const retainedLegacy = describePermissionWrite({
      action: 'revoke',
      requestedUserId: 'subject-a',
      selectedUserId: 'subject-a',
      permission: 'crm:read',
      ok: true,
      writeAcknowledged: true,
      inspection: readUserPermissionInspection({
        userId: 'subject-a',
        direct: [],
        inherited: ['crm:read'],
        legacy: ['crm:read'],
        effective: ['crm:read'],
        blockedByNamespaceAdmission: [],
        permissions: ['crm:read'],
        isAdmin: false,
      }, 'subject-a'),
    })
    expect(retainedLegacy.tone).toBe('info')
    expect(retainedLegacy.message).toContain('角色继承')
    expect(retainedLegacy.message).toContain('历史授权')
    expect(retainedLegacy.message).not.toContain('生效权限不再包含它')

    const rejected = readPermissionTemplateApplyAcknowledgement({ ok: false }, 'subject-a', 'tpl-1')
    const empty = readPermissionTemplateApplyAcknowledgement({}, 'subject-a', 'tpl-1')
    const degradedAck = readPermissionTemplateApplyAcknowledgement({ ok: true, degraded: true }, 'subject-a', 'tpl-1')
    const acceptedAck = readPermissionTemplateApplyAcknowledgement({
      success: true,
      userId: 'subject-a',
      template: { id: 'tpl-1' },
      permissions: ['workflow:read'],
      isAdmin: false,
    }, 'subject-a', 'tpl-1')
    expect(rejected.accepted).toBe(false)
    expect(empty.accepted).toBe(false)
    expect(degradedAck.accepted).toBe(false)
    expect(degradedAck.degraded).toBe(true)
    expect(acceptedAck.accepted).toBe(true)
    for (const result of [rejected, empty, degradedAck]) {
      expect(result.message).not.toContain('补齐权限')
    }
  })
})

describe('PermissionManagementView grant readback', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    apiFetchMock.mockReset()
    sessionStorage.removeItem('metasheet.adminAuthorizationOperation.pending.v1')
    delete (globalThis as { __permissionPrincipalId?: string }).__permissionPrincipalId
  })

  function mountView(pending?: { targetId: string; clientOperationId: string; principalId?: string }): HTMLDivElement {
    sessionStorage.removeItem('metasheet.adminAuthorizationOperation.pending.v1')
    if (pending) {
      sessionStorage.setItem('metasheet.adminAuthorizationOperation.pending.v1', JSON.stringify({
        formatVersion: 1,
        entries: [{
          principalId: pending.principalId ?? 'principal-1',
          targetId: pending.targetId,
          clientOperationId: pending.clientOperationId,
        }],
      }))
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(PermissionManagementView)
    app.mount(container)
    return container
  }

  function createPermissionApi(options: {
    delayGrant?: Promise<void>
    holdUserAccess?: boolean
    failUserAccessIds?: string[]
    failUserAccessAfter?: number
    degradeReadbackAfterWrite?: boolean
    failReadbackAfterWrite?: boolean
    invalidJsonReadbackAfterWrite?: boolean
    wrongSubjectReadbackAfterWrite?: boolean
    degradedAck?: boolean
    oldEffective?: boolean
    withTemplate?: boolean
    holdCatalogOnRefresh?: Promise<void>
    failCatalogOnRefresh?: boolean
    templateAck?: 'ok-false' | 'degraded' | 'invalid-json'
    legacyEffectiveReadbackAfterWrite?: boolean
    templatePermissions?: string[]
    skipTemplateDirectWrite?: boolean
    delayTemplateApply?: Promise<void>
    throwOnGrant?: boolean
    grantStatus?: number
    grantBody?: Record<string, unknown>
    previewStatus?: number
    previewBody?: Record<string, unknown>
    legacyByUser?: Record<string, string[]>
    templateRoleId?: string | null
    inheritedRolesByUser?: Record<string, unknown>
    legacyRevokeStatus?: number
    legacyRevokeBody?: Record<string, unknown>
    legacyRevokeAck?: 'missing-changed'
    throwOnLegacyRevoke?: boolean
    settleOnLookup?: boolean
    unknownImpact?: boolean
    directByUser?: Record<string, string[]>
    templateSourceChanged?: boolean
    seededReceipts?: Record<string, Record<string, unknown>>
    delayCheck?: Promise<void>
    checkStatus?: number
    checkBody?: Record<string, unknown>
    checkDegraded?: boolean
    checkAllowed?: boolean
    businessChecks?: Array<{
      status?: number
      body?: unknown
      wait?: Promise<void>
      throwError?: boolean
    }>
  } = {}) {
    const state: Record<string, {
      direct: string[]
      inherited: string[]
      effective: string[]
      blocked: string[]
    }> = {
      'user-1': { direct: [], inherited: ['crm:admin'], effective: [], blocked: ['crm:admin'] },
      'user-2': { direct: ['workflow:read'], inherited: [], effective: ['workflow:read'], blocked: [] },
    }
    const calls: string[] = []
    const bodies: Array<Record<string, unknown>> = []
    const pendingAccess: Array<{ userId: string; release: () => void }> = []
    const stats = { userAccessReads: 0 }
    let permissionCatalogReads = 0
    let degradeNextAccess = false
    let failNextAccess = false
    let invalidJsonNextAccess = false
    let wrongSubjectNextAccess = false
    let legacyEffectiveNextAccess = false
    const operationReceipts = new Map<string, Record<string, unknown>>()
    const deferredCommits = new Map<string, Record<string, unknown>>()
    const legacyState: Record<string, string[]> = {}
    for (const [userId, codes] of Object.entries(options.legacyByUser ?? {})) legacyState[userId] = [...codes]
    for (const [userId, codes] of Object.entries(options.directByUser ?? {})) {
      const grants = state[userId]
      if (!grants) continue
      grants.direct = [...codes]
      for (const permission of codes) {
        if (permission.startsWith('crm:')) {
          if (!grants.blocked.includes(permission)) grants.blocked.push(permission)
        } else if (!grants.effective.includes(permission)) {
          grants.effective.push(permission)
        }
      }
    }
    const checkSignals: AbortSignal[] = []
    const businessQueue = [...(options.businessChecks ?? [])]
    const businessRawBodies: string[] = []

    const userPayload = (userId: string) => {
      const grants = state[userId]
      const payload: Record<string, unknown> = {
        userId,
        permissions: grants.effective,
        isAdmin: false,
        direct: grants.direct,
        inherited: grants.inherited,
        legacy: legacyState[userId] ?? [],
        effective: grants.effective,
        blockedByNamespaceAdmission: grants.blocked,
      }
      if (options.inheritedRolesByUser && Object.prototype.hasOwnProperty.call(options.inheritedRolesByUser, userId)) {
        payload.inheritedRoles = options.inheritedRolesByUser[userId]
      }
      return payload
    }

    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const rawUrl = String(input)
      const url = new URL(rawUrl, 'http://localhost')
      const pathname = url.pathname
      const method = (init?.method || 'GET').toUpperCase()
      calls.push(`${method} ${pathname}`)

      if (pathname === '/api/admin/users') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [
              { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true },
              { id: 'user-2', email: 'bravo@example.com', name: 'Bravo', role: 'user', is_active: true },
            ],
          },
        })
      }
      if (pathname === '/api/permissions') {
        permissionCatalogReads += 1
        if (permissionCatalogReads > 1 && options.holdCatalogOnRefresh) await options.holdCatalogOnRefresh
        if (permissionCatalogReads > 1 && options.failCatalogOnRefresh) {
          return createJsonResponse({ error: '加载权限目录失败' }, 500)
        }
        return createJsonResponse({
          data: [
            { code: 'crm:read', name: 'CRM 读取', description: null },
            { code: 'crm:admin', name: 'CRM 管理', description: null },
            { code: 'workflow:read', name: '流程读取', description: null },
          ],
        })
      }
      if (pathname.startsWith('/api/admin/permission-templates') && method === 'GET') {
        if (!options.withTemplate) return createJsonResponse({ data: [] })
        return createJsonResponse({
          data: [{
            id: 'tpl-1',
            name: '现场模板',
            description: '补齐现场权限',
            productMode: 'platform',
            permissions: options.templatePermissions ?? ['workflow:read'],
            presetId: null,
            roleId: options.templateRoleId ?? null,
          }, {
            id: 'tpl-2',
            name: '其他模板',
            description: '另一套权限',
            productMode: 'platform',
            permissions: ['crm:admin'],
            presetId: null,
            roleId: null,
          }],
        })
      }
      const impactFor = (action: { kind?: string; code?: string; templateId?: string }, changed: boolean) => {
        if (options.unknownImpact) {
          return {
            sourceChanges: [],
            admissionChanges: [],
            scopeCleanup: [],
            effectiveBefore: [],
            effectiveAfter: [{ code: 'crm:read', sources: [], effective: true }],
            retainedOtherGrants: [{ code: 'crm:read', sources: [], effective: true }],
            warnings: [],
          }
        }
        const source = action.kind === 'legacy.revoke'
          ? 'legacy'
          : action.kind === 'template.apply'
            ? 'direct'
            : 'direct'
        const operation = action.kind === 'direct.grant' || action.kind === 'template.apply' ? 'assign' : 'revoke'
        const codes = action.kind === 'template.apply'
          ? (options.templatePermissions ?? ['workflow:read'])
          : [String(action.code || '')]
        const assignChanged = action.kind === 'template.apply' && options.templateSourceChanged === false
          ? false
          : changed
        return {
          sourceChanges: codes.filter((code) => code.length > 0).map((code) => ({
            source,
            id: code,
            operation,
            changed: assignChanged,
          })),
          admissionChanges: [],
          scopeCleanup: [],
          effectiveBefore: [],
          effectiveAfter: [],
          retainedOtherGrants: [],
          warnings: [],
        }
      }
      const rememberReceipt = (body: Record<string, unknown>, impact: Record<string, unknown>) => {
        const action = body.action as { kind?: string }
        const receipt = {
          status: 'committed',
          clientOperationId: body.clientOperationId,
          receipt: {
            targetUserId: body.targetUserId,
            action,
            impact,
            resultVersion: 'perm-result-1',
          },
        }
        operationReceipts.set(String(body.clientOperationId), receipt)
        return receipt
      }
      const armReadback = () => {
        if (options.degradeReadbackAfterWrite) degradeNextAccess = true
        if (options.failReadbackAfterWrite) failNextAccess = true
        if (options.invalidJsonReadbackAfterWrite) invalidJsonNextAccess = true
        if (options.wrongSubjectReadbackAfterWrite) wrongSubjectNextAccess = true
        if (options.legacyEffectiveReadbackAfterWrite) legacyEffectiveNextAccess = true
      }
      const mutateAction = (body: Record<string, unknown>) => {
        const action = body.action as { kind?: string; code?: string; templateId?: string }
        const userId = String(body.targetUserId || '')
        if (action.kind === 'direct.grant' || action.kind === 'direct.revoke') {
          const permission = String(action.code || '')
          const grants = state[userId]
          if (!grants) return
          if (action.kind === 'direct.revoke') {
            grants.direct = grants.direct.filter((code) => code !== permission)
            grants.blocked = grants.blocked.filter((code) => code !== permission)
            grants.effective = grants.effective.filter((code) => code !== permission)
            return
          }
          if (!grants.direct.includes(permission)) grants.direct.push(permission)
          if (permission.startsWith('crm:')) {
            grants.blocked = Array.from(new Set([...grants.blocked, permission]))
            grants.effective = grants.effective.filter((code) => code !== permission)
          } else if (!grants.effective.includes(permission)) {
            grants.effective.push(permission)
          }
          return
        }
        if (action.kind === 'template.apply' && !options.skipTemplateDirectWrite) {
          const grants = state[userId]
          const templatePermissions = options.templatePermissions ?? ['workflow:read']
          if (!grants) return
          for (const permission of templatePermissions) {
            if (!grants.direct.includes(permission)) grants.direct.push(permission)
            if (permission.startsWith('crm:')) {
              if (!grants.blocked.includes(permission)) grants.blocked.push(permission)
              grants.effective = grants.effective.filter((code) => code !== permission)
            } else if (!grants.effective.includes(permission)) {
              grants.effective.push(permission)
            }
          }
          return
        }
        if (action.kind === 'legacy.revoke') {
          const permission = String(action.code || '')
          const list = legacyState[userId] ?? []
          legacyState[userId] = list.filter((code) => code !== permission)
        }
      }
      if (method === 'GET' && pathname.startsWith('/api/admin/authorization-operations/')) {
        const clientOperationId = decodeURIComponent(pathname.slice('/api/admin/authorization-operations/'.length))
        const seeded = options.seededReceipts?.[clientOperationId]
        if (seeded) return createJsonResponse(seeded)
        const deferred = deferredCommits.get(clientOperationId)
        if (deferred && options.settleOnLookup) {
          mutateAction(deferred)
          armReadback()
          deferredCommits.delete(clientOperationId)
          return createJsonResponse(rememberReceipt(deferred, impactFor(deferred.action as { kind?: string; code?: string; templateId?: string }, true)))
        }
        const saved = operationReceipts.get(clientOperationId)
        if (!saved) return createJsonResponse({ status: 'unknown_or_pending', clientOperationId })
        return createJsonResponse(saved)
      }
      if ((pathname === '/api/admin/authorization-operations/preview' || pathname === '/api/admin/authorization-operations') && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        bodies.push(body)
        const action = (body.action ?? {}) as { kind?: string; code?: string; templateId?: string }
        const userId = String(body.targetUserId || '')
        const committing = pathname === '/api/admin/authorization-operations'
        if (!committing) {
          if (options.previewStatus) {
            return createJsonResponse(options.previewBody ?? { error: 'preview failed' }, options.previewStatus)
          }
          return createJsonResponse({ expectedVersion: 'perm-preview-1', impact: impactFor(action, true) })
        }
        if (action.kind === 'direct.grant' && options.throwOnGrant) throw new Error('timeout')
        if (action.kind === 'direct.grant' && options.delayGrant) await options.delayGrant
        if (action.kind === 'direct.grant' && options.grantStatus) {
          return createJsonResponse(options.grantBody ?? { error: 'Permission rejected' }, options.grantStatus)
        }
        if (action.kind === 'template.apply' && options.delayTemplateApply) await options.delayTemplateApply
        if (action.kind === 'legacy.revoke' && options.throwOnLegacyRevoke) throw new Error('network down')
        if (action.kind === 'legacy.revoke' && options.legacyRevokeStatus) {
          return createJsonResponse(options.legacyRevokeBody ?? { error: 'Legacy permission conflict' }, options.legacyRevokeStatus)
        }
        if (action.kind === 'direct.revoke') {
          const grants = state[userId]
          const permission = String(action.code || '')
          if (!grants?.direct.includes(permission)) {
            return createJsonResponse({ error: 'Permission not found for user' }, 409)
          }
        }
        if ((action.kind === 'direct.grant' || action.kind === 'direct.revoke') && options.degradedAck) {
          mutateAction(body)
          return createJsonResponse({ success: true, degraded: true, userId, permission: action.code })
        }
        if (action.kind === 'template.apply' && options.templateAck === 'ok-false') return createJsonResponse({ ok: false })
        if (action.kind === 'template.apply' && options.templateAck === 'degraded') return createJsonResponse({ ok: true, degraded: true })
        if (action.kind === 'template.apply' && options.templateAck === 'invalid-json') {
          return { ok: true, status: 200, json: async () => { throw new Error('bad json') } }
        }
        if (action.kind === 'legacy.revoke' && options.legacyRevokeAck === 'missing-changed') {
          return createJsonResponse({ success: true, userId, permission: action.code })
        }
        if (action.kind === 'legacy.revoke') {
          const list = legacyState[userId] ?? []
          if (!list.includes(String(action.code || ''))) return createJsonResponse({ error: 'Legacy permission not found' }, 409)
        }
        if (committing && options.settleOnLookup) {
          deferredCommits.set(String(body.clientOperationId), body)
          return createJsonResponse({ error: 'not ready' }, 500)
        }
        const impact = impactFor(action, true)
        mutateAction(body)
        armReadback()
        return createJsonResponse(rememberReceipt(body, impact))
      }
      if (pathname === '/api/admin/permission-templates/apply' && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { userId?: string; templateId?: string } : {}
        bodies.push(body)
        if (options.delayTemplateApply) await options.delayTemplateApply
        if (options.templateAck === 'ok-false') return createJsonResponse({ ok: false })
        if (options.templateAck === 'degraded') return createJsonResponse({ ok: true, degraded: true })
        if (options.templateAck === 'invalid-json') {
          return {
            ok: true,
            status: 200,
            json: async () => { throw new Error('bad json') },
          }
        }
        if (options.degradeReadbackAfterWrite) degradeNextAccess = true
        if (options.invalidJsonReadbackAfterWrite) invalidJsonNextAccess = true
        if (options.wrongSubjectReadbackAfterWrite) wrongSubjectNextAccess = true
        if (options.legacyEffectiveReadbackAfterWrite) legacyEffectiveNextAccess = true
        const templatePermissions = options.templatePermissions ?? ['workflow:read']
        if (!options.skipTemplateDirectWrite) {
          const grants = state[String(body.userId || '')]
          if (grants) {
            for (const permission of templatePermissions) {
              if (!grants.direct.includes(permission)) grants.direct.push(permission)
              if (permission.startsWith('crm:')) {
                if (!grants.blocked.includes(permission)) grants.blocked.push(permission)
                grants.effective = grants.effective.filter((code) => code !== permission)
              } else if (!grants.effective.includes(permission)) {
                grants.effective.push(permission)
              }
            }
          }
        }
        return createJsonResponse({
          success: true,
          userId: body.userId,
          template: { id: body.templateId },
          permissions: templatePermissions,
          isAdmin: false,
        })
      }
      const userMatch = pathname.match(/^\/api\/permissions\/user\/([^/]+)$/)
      if (userMatch) {
        const userId = decodeURIComponent(userMatch[1])
        stats.userAccessReads += 1
        const captured = options.oldEffective
          ? { userId, permissions: [] as string[], isAdmin: false }
          : userPayload(userId)
        if (options.holdUserAccess) {
          await new Promise<void>((resolve) => {
            pendingAccess.push({ userId, release: resolve })
          })
        }
        if (invalidJsonNextAccess) {
          invalidJsonNextAccess = false
          return {
            ok: true,
            status: 200,
            json: async () => { throw new Error('bad json') },
          }
        }
        if (degradeNextAccess) {
          degradeNextAccess = false
          return createJsonResponse({
            userId,
            permissions: [],
            isAdmin: false,
            degraded: true,
            unavailable: true,
            direct: [],
            inherited: [],
            legacy: [],
            effective: [],
            blockedByNamespaceAdmission: [],
          })
        }
        if (failNextAccess || (options.failUserAccessAfter != null && stats.userAccessReads > options.failUserAccessAfter) || options.failUserAccessIds?.includes(userId)) {
          failNextAccess = false
          return createJsonResponse({ error: '加载用户权限失败' }, 500)
        }
        if (wrongSubjectNextAccess) {
          wrongSubjectNextAccess = false
          return createJsonResponse({ ...captured, userId: 'someone-else' })
        }
        if (legacyEffectiveNextAccess) {
          legacyEffectiveNextAccess = false
          return createJsonResponse({ userId, permissions: ['workflow:read'], isAdmin: false })
        }
        return createJsonResponse(captured)
      }

      if (pathname === '/api/permissions/grant' && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { userId?: string; permission?: string } : {}
        bodies.push(body)
        const userId = String(body.userId || '')
        const permission = String(body.permission || '')
        if (options.throwOnGrant) throw new Error('timeout')
        if (options.delayGrant) await options.delayGrant
        const grants = state[userId]
        if (!grants.direct.includes(permission)) grants.direct.push(permission)
        if (permission.startsWith('crm:')) {
          grants.blocked = Array.from(new Set([...grants.blocked, permission]))
          grants.effective = grants.effective.filter((code) => code !== permission)
        } else if (!grants.effective.includes(permission)) {
          grants.effective.push(permission)
        }
        if (options.degradedAck) return createJsonResponse({ success: true, degraded: true })
        if (options.degradeReadbackAfterWrite) degradeNextAccess = true
        if (options.failReadbackAfterWrite) failNextAccess = true
        if (options.invalidJsonReadbackAfterWrite) invalidJsonNextAccess = true
        if (options.wrongSubjectReadbackAfterWrite) wrongSubjectNextAccess = true
        return createJsonResponse({ success: true, userId, permission })
      }

      if (pathname === '/api/permissions/revoke' && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { userId?: string; permission?: string } : {}
        bodies.push(body)
        const userId = String(body.userId || '')
        const permission = String(body.permission || '')
        const grants = state[userId]
        if (!grants.direct.includes(permission)) {
          return createJsonResponse({ error: 'Permission not found for user' }, 404)
        }
        grants.direct = grants.direct.filter((code) => code !== permission)
        grants.blocked = grants.blocked.filter((code) => code !== permission)
        grants.effective = grants.effective.filter((code) => code !== permission)
        if (options.degradedAck) return createJsonResponse({ success: true, degraded: true })
        if (options.degradeReadbackAfterWrite) degradeNextAccess = true
        if (options.failReadbackAfterWrite) failNextAccess = true
        if (options.invalidJsonReadbackAfterWrite) invalidJsonNextAccess = true
        if (options.wrongSubjectReadbackAfterWrite) wrongSubjectNextAccess = true
        return createJsonResponse({ success: true, userId, permission })
      }

      if (pathname === '/api/permissions/check' && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        bodies.push(body)
        if (init?.signal) checkSignals.push(init.signal)
        if (options.delayCheck) await options.delayCheck
        if (options.checkStatus) {
          return createJsonResponse(options.checkBody ?? { error: 'Cannot check permissions for another user', allowed: true }, options.checkStatus)
        }
        if (options.checkDegraded) {
          return createJsonResponse({
            userId: body.userId,
            permission: body.permission,
            allowed: false,
            degraded: true,
          })
        }
        return createJsonResponse({
          userId: body.userId,
          permission: body.permission,
          allowed: options.checkAllowed === true,
        })
      }

      if (pathname === '/api/permissions/v2/business-check' && method === 'POST') {
        const raw = typeof init?.body === 'string' ? init.body : ''
        businessRawBodies.push(raw)
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
        bodies.push(body)
        const scripted = businessQueue.shift()
        if (scripted?.wait) await scripted.wait
        if (scripted?.throwError) throw new Error('business check down')
        if (!scripted) return createJsonResponse({}, 500)
        return createJsonResponse(scripted.body ?? {}, scripted.status ?? 200)
      }

      if (pathname === '/api/permissions/legacy/revoke' && method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { userId?: string; permission?: string } : {}
        bodies.push(body)
        if (options.throwOnLegacyRevoke) throw new Error('network down')
        const userId = String(body.userId || '')
        const permission = String(body.permission || '')
        if (options.legacyRevokeStatus) {
          return createJsonResponse(options.legacyRevokeBody ?? { error: 'Legacy permission conflict' }, options.legacyRevokeStatus)
        }
        if (options.legacyRevokeAck === 'missing-changed') {
          return createJsonResponse({ success: true, userId, permission })
        }
        const list = legacyState[userId] ?? []
        if (!list.includes(permission)) return createJsonResponse({ error: 'Legacy permission not found' }, 404)
        legacyState[userId] = list.filter((code) => code !== permission)
        if (options.degradeReadbackAfterWrite) degradeNextAccess = true
        if (options.failReadbackAfterWrite) failNextAccess = true
        if (options.invalidJsonReadbackAfterWrite) invalidJsonNextAccess = true
        if (options.wrongSubjectReadbackAfterWrite) wrongSubjectNextAccess = true
        return createJsonResponse({ success: true, userId, permission, changed: true })
      }

      throw new Error(`Unhandled apiFetch call: ${method} ${rawUrl}`)
    })

    return {
      state,
      calls,
      bodies,
      stats,
      pendingAccess,
      checkSignals,
      businessRawBodies,
      releaseOldestAccess() {
        pendingAccess.shift()?.release()
      },
    }
  }

  it('keeps a direct namespaced grant visible after readback even when admission blocks effective permission', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))

    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('暂无直接授予')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-blocked-section"]')?.textContent).toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).toContain('暂无生效权限')

    const select = root.querySelector('[data-testid="permission-select"]') as HTMLSelectElement
    select.value = 'crm:read'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-action-feedback"]')?.textContent?.includes('直接授予 crm:read')))

    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-blocked-section"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('未自动开通准入')
    expect(api.calls.some((call) => call.includes('/namespaces/') || call.includes('admission'))).toBe(false)
  })

  it('refuses inherited-only revoke and does not apply a grant to a later selected user', async () => {
    let release: (() => void) | undefined
    const delayGrant = new Promise<void>((resolve) => { release = resolve })
    const api = createPermissionApi({ delayGrant })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))

    const select = root.querySelector('[data-testid="permission-select"]') as HTMLSelectElement
    select.value = 'crm:admin'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-action-feedback"]')?.textContent?.includes('不是用户 user-1 的直接授予')))

    select.value = 'crm:read'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await flushUi(4)

    const otherUser = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('Bravo'))
    otherUser?.click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-effective-section"]')?.textContent || '').includes('workflow:read'))

    release?.()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-action-feedback"]')?.textContent?.includes('user-1')))
    expect(root.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('未覆盖当前选中用户 user-2')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).toContain('workflow:read')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('crm:read')
    expect(api.state['user-1'].direct).toContain('crm:read')
  })

  it('shows unavailable inspection instead of healthy empty grants', async () => {
    apiFetchMock.mockImplementation(async (input: unknown) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === '/api/admin/users') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [
              { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true },
            ],
          },
        })
      }
      if (pathname === '/api/permissions') return createJsonResponse({ data: [] })
      if (pathname.startsWith('/api/admin/permission-templates')) return createJsonResponse({ data: [] })
      if (pathname.startsWith('/api/permissions/user/')) {
        return createJsonResponse({
          userId: 'user-1',
          permissions: [],
          isAdmin: false,
          degraded: true,
          unavailable: true,
          direct: [],
          inherited: [],
          legacy: [],
          effective: [],
          blockedByNamespaceAdmission: [],
        })
      }
      throw new Error(`Unhandled apiFetch call: ${pathname}`)
    })

    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('暂无直接授予')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('暂无角色继承权限')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('暂无生效权限')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('未读')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('0 项')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('0 项')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('0 项')
    expect(root.textContent).toContain('身份未读')
    expect(root.textContent).not.toContain('普通用户')
  })

  async function selectPermission(root: HTMLElement, code: string): Promise<void> {
    const select = root.querySelector('[data-testid="permission-select"]') as HTMLSelectElement
    select.value = code
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  function clickNamedUser(root: HTMLElement, name: string): void {
    const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.includes(name))
    button?.click()
  }

  async function chooseListedUser(root: HTMLElement, name: string): Promise<void> {
    await waitForCondition(() => Array.from(root.querySelectorAll('.permission-admin__user strong')).some((node) => (node.textContent || '').includes(name)))
    clickNamedUser(root, name)
    await flushUi()
    const reason = root.querySelector('[data-testid="permission-operation-reason"]') as HTMLTextAreaElement | null
    if (reason && reason.value.trim() === '') {
      reason.value = '核对授权'
      reason.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
    }
  }

  async function confirmPermissionMutation(root: ParentNode): Promise<void> {
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-operation-ready"]')))
    ;(root.querySelector('[data-testid="permission-mutation-confirm"]') as HTMLButtonElement).click()
    await flushUi(2)
  }

  async function applyNamedTemplate(root: HTMLElement): Promise<void> {
    const applyButton = root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement
    const templateSelect = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('现场模板')) as HTMLSelectElement
    templateSelect.value = 'tpl-1'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(applyButton.disabled).toBe(false)
    applyButton.click()
    await confirmPermissionMutation(root)
  }

  it('marks a healthy inspection unread after a degraded or failed write readback', async () => {
    const degraded = createPermissionApi({ degradeReadbackAfterWrite: true })
    const degradedRoot = mountView()
    await chooseListedUser(degradedRoot, 'Alpha')
    await waitForCondition(() => (degradedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(degradedRoot, 'Bravo')
    await waitForCondition(() => (degradedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    await selectPermission(degradedRoot, 'workflow:read')
    ;(degradedRoot.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(degradedRoot)
    await waitForCondition(() => Boolean(degradedRoot.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(degradedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('workflow:read')
    expect(degradedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('未读')
    expect(degradedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('权限来源暂时不可用')
    expect(degradedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).not.toContain('生效权限不再包含它')
    expect(degraded.state['user-2'].direct).not.toContain('workflow:read')
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    createPermissionApi({ failReadbackAfterWrite: true })
    const failedRoot = mountView()
    await chooseListedUser(failedRoot, 'Alpha')
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(failedRoot, 'Bravo')
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    await selectPermission(failedRoot, 'workflow:read')
    ;(failedRoot.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(failedRoot)
    await waitForCondition(() => Boolean(failedRoot.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(failedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('workflow:read')
    expect(failedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('未读')
    expect(failedRoot.textContent).not.toContain('普通用户')
  })

  it('marks refresh and selection failures unread instead of keeping the previous grants or an empty list', async () => {
    createPermissionApi({ failUserAccessAfter: 1 })
    const refreshedRoot = mountView()
    await chooseListedUser(refreshedRoot, 'Alpha')
    await waitForCondition(() => (refreshedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    const refresh = Array.from(refreshedRoot.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新'))
    refresh?.click()
    await waitForCondition(() => Boolean(refreshedRoot.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(refreshedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('crm:admin')
    expect(refreshedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).toContain('未读')
    expect(refreshedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('暂无直接授予')
    expect(refreshedRoot.textContent).not.toContain('普通用户')
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    createPermissionApi({ failUserAccessIds: ['user-2'] })
    const selectedRoot = mountView()
    await chooseListedUser(selectedRoot, 'Alpha')
    await waitForCondition(() => (selectedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(selectedRoot, 'Bravo')
    await waitForCondition(() => Boolean(selectedRoot.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(selectedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('crm:admin')
    expect(selectedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('暂无直接授予')
    expect(selectedRoot.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('暂无生效权限')
    expect(selectedRoot.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('0 项')
    expect(selectedRoot.textContent).toContain('身份未读')
    expect(selectedRoot.textContent).not.toContain('普通用户')
  })

  it('keeps an overlapping A to B to A access read on the current generation', async () => {
    const api = createPermissionApi({ holdUserAccess: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => api.pendingAccess.length >= 1)
    api.state['user-1'].inherited = []
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => api.pendingAccess.some((item) => item.userId === 'user-2'))
    clickNamedUser(root, 'Alpha')
    await waitForCondition(() => api.pendingAccess.filter((item) => item.userId === 'user-1').length >= 2)

    api.releaseOldestAccess()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeTruthy()

    const bravo = api.pendingAccess.findIndex((item) => item.userId === 'user-2')
    expect(bravo).toBeGreaterThanOrEqual(0)
    api.pendingAccess.splice(bravo, 1)[0]?.release()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('workflow:read')
    expect(root.textContent).not.toContain('普通用户')

    api.releaseOldestAccess()
    await waitForCondition(() => {
      const inherited = root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || ''
      return inherited.includes('暂无角色继承权限') && !root.querySelector('[data-testid="permission-inspection-unavailable"]')
    })
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
    expect(Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Alpha'))).toBe(true)
  })

  it('does not call an old empty effective readback or a degraded acknowledgement a verified grant', async () => {
    const oldRootApi = createPermissionApi({ oldEffective: true })
    const oldRoot = mountView()
    await chooseListedUser(oldRoot, 'Alpha')
    await waitForCondition(() => (oldRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('未知'))
    expect(oldRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('暂无直接授予')
    expect(oldRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).toContain('未知')
    expect(oldRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('暂无角色继承权限')
    expect(oldRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent).toContain('未知')
    expect(oldRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent).not.toContain('暂无历史授权')
    await selectPermission(oldRoot, 'crm:read')
    ;(oldRoot.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(oldRoot)
    await waitForCondition(() => Boolean(oldRoot.querySelector('[data-testid="permission-action-feedback"]')))
    expect(oldRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).not.toContain('且已出现在生效权限中')
    expect(oldRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('不能当作已核对成功')
    expect(oldRootApi.state['user-1'].direct).toContain('crm:read')
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    createPermissionApi({ degradedAck: true })
    const ackRoot = mountView()
    await chooseListedUser(ackRoot, 'Alpha')
    await waitForCondition(() => (ackRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(ackRoot, 'Bravo')
    await waitForCondition(() => (ackRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    await selectPermission(ackRoot, 'workflow:read')
    ;(ackRoot.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(ackRoot)
    await waitForCondition(() => Boolean(ackRoot.querySelector('[data-testid="permission-inspection-unavailable"]')))
    expect(ackRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('workflow:read')
    expect(ackRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('降级')
    expect(ackRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).not.toContain('生效权限不再包含它')
  })

  it('reads template apply back from the apply button for source, legacy, degraded, invalid, and foreign payloads', async () => {
    const completion = '已把模板 现场模板 的权限写入直接授权。角色和插件准入没有改变。'
    const legacyStatus = '模板已提交，但权限来源回读不完整，不能把当前列表当作已按模板 现场模板 补齐'
    const unavailableStatus = '模板已提交，但权限回读不可用，不能把当前列表当作已按模板 现场模板 补齐'

    async function readTemplate(options: {
      degradeReadbackAfterWrite?: boolean
      invalidJsonReadbackAfterWrite?: boolean
      wrongSubjectReadbackAfterWrite?: boolean
      legacyEffectiveReadbackAfterWrite?: boolean
    }, statusText: string): Promise<HTMLDivElement> {
      if (app) app.unmount()
      if (container) container.remove()
      app = null
      container = null
      apiFetchMock.mockReset()
      const api = createPermissionApi({ withTemplate: true, ...options })
      const root = mountView()
      await chooseListedUser(root, 'Alpha')
      await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
      await selectPermission(root, 'crm:read')
      expect((root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(false)
      const getsBefore = api.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length
      expect(root.querySelector('[data-testid="apply-permission-template-button"]')).toBeTruthy()
      await applyNamedTemplate(root)
      await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').trim() === statusText)
      expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual(['POST /api/admin/authorization-operations'])
      expect(api.calls.some((call) => call === 'POST /api/admin/permission-templates/apply')).toBe(false)
      expect(api.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length).toBe(getsBefore + 1)
      expect(api.calls.filter((call) => call === 'GET /api/permissions/user/user-2')).toEqual([])
      expect(api.calls.some((call) => call === 'POST /api/permissions/grant' || call === 'POST /api/permissions/revoke')).toBe(false)
      expect(root.querySelector('[data-testid="permission-action-feedback"]')).toBeNull()
      return root
    }

    function section(root: HTMLElement, testId: string): string {
      return root.querySelector(`[data-testid="${testId}"]`)?.textContent || ''
    }

    const healthy = await readTemplate({}, completion)
    expect(healthy.querySelector('.permission-admin__status')?.textContent?.trim()).toBe(completion)
    expect(healthy.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeNull()
    expect(section(healthy, 'permission-direct-section')).toContain('workflow:read')
    expect(section(healthy, 'permission-direct-section')).toContain('1 项')
    expect(section(healthy, 'permission-direct-section')).not.toContain('暂无直接授予')
    expect(section(healthy, 'permission-direct-section')).not.toContain('未读')
    expect(section(healthy, 'permission-direct-section')).not.toContain('未知')
    expect(section(healthy, 'permission-inherited-section')).toContain('crm:admin')
    expect(section(healthy, 'permission-inherited-section')).toContain('1 项')
    expect(section(healthy, 'permission-inherited-section')).not.toContain('未读')
    expect(section(healthy, 'permission-effective-section')).toContain('workflow:read')
    expect(section(healthy, 'permission-effective-section')).not.toContain('暂无生效权限')
    expect(healthy.querySelector('.permission-admin__status')?.textContent).not.toContain('插件可用')
    expect(section(healthy, 'permission-blocked-section')).toContain('crm:admin')
    expect(healthy.textContent).toContain('普通用户')
    expect(healthy.textContent).not.toContain('身份未读')
    expect((healthy.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(false)
    expect(healthy.querySelector('[data-testid="grant-permission-button"]')?.textContent).toContain('添加直接授权')
    expect(healthy.querySelector('[data-testid="revoke-permission-button"]')?.textContent).toContain('移除直接授权')
    expect((healthy.querySelector('[data-testid="permission-legacy-details"]') as HTMLDetailsElement).open).toBe(false)
    expect(section(healthy, 'permission-legacy-section')).toContain('暂无历史授权')
    expect((healthy.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).disabled).toBe(false)

    const legacy = await readTemplate({ legacyEffectiveReadbackAfterWrite: true }, legacyStatus)
    expect(legacy.querySelector('.permission-admin__status')?.textContent?.trim()).toBe(legacyStatus)
    expect(legacy.querySelector('.permission-admin__status')?.textContent?.trim()).not.toContain('补齐权限')
    expect(legacy.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeNull()
    expect(section(legacy, 'permission-direct-section')).toContain('未知')
    expect(section(legacy, 'permission-direct-section')).not.toContain('未读')
    expect(section(legacy, 'permission-direct-section')).not.toContain('暂无直接授予')
    expect(section(legacy, 'permission-direct-section')).not.toContain('0 项')
    expect(section(legacy, 'permission-direct-section')).not.toContain('crm:admin')
    expect(section(legacy, 'permission-inherited-section')).toContain('未知')
    expect(section(legacy, 'permission-inherited-section')).not.toContain('crm:admin')
    expect(section(legacy, 'permission-inherited-section')).not.toContain('暂无角色继承权限')
    expect(section(legacy, 'permission-effective-section')).toContain('workflow:read')
    expect(section(legacy, 'permission-effective-section')).toContain('1 项')
    expect(section(legacy, 'permission-effective-section')).not.toContain('未知')
    expect(section(legacy, 'permission-effective-section')).not.toContain('未读')
    expect(section(legacy, 'permission-effective-section')).not.toContain('暂无生效权限')
    expect(legacy.querySelector('[data-testid="permission-blocked-section"]')).toBeNull()
    expect(legacy.textContent).toContain('普通用户')
    expect(legacy.textContent).not.toContain('身份未读')
    expect((legacy.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(false)
    expect((legacy.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).disabled).toBe(false)

    for (const options of [
      { degradeReadbackAfterWrite: true },
      { invalidJsonReadbackAfterWrite: true },
      { wrongSubjectReadbackAfterWrite: true },
    ]) {
      const root = await readTemplate(options, unavailableStatus)
      expect(root.querySelector('.permission-admin__status')?.textContent?.trim()).toBe(unavailableStatus)
      expect(root.querySelector('.permission-admin__status')?.textContent?.trim()).not.toContain('补齐权限')
      expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeTruthy()
      expect(section(root, 'permission-direct-section')).toContain('未读')
      expect(section(root, 'permission-direct-section')).not.toContain('暂无直接授予')
      expect(section(root, 'permission-direct-section')).not.toContain('0 项')
      expect(section(root, 'permission-direct-section')).not.toContain('crm:read')
      expect(section(root, 'permission-direct-section')).not.toContain('crm:admin')
      expect(section(root, 'permission-inherited-section')).toContain('未读')
      expect(section(root, 'permission-inherited-section')).not.toContain('crm:admin')
      expect(section(root, 'permission-legacy-section')).toContain('未读')
      expect(section(root, 'permission-legacy-section')).not.toContain('暂无历史授权')
      expect(section(root, 'permission-effective-section')).toContain('未读')
      expect(section(root, 'permission-effective-section')).not.toContain('workflow:read')
      expect(section(root, 'permission-effective-section')).not.toContain('暂无生效权限')
      expect(root.querySelector('[data-testid="permission-blocked-section"]')).toBeNull()
      expect(root.textContent).toContain('身份未读')
      expect(root.textContent).not.toContain('普通用户')
      expect((root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(true)
      expect((root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it('does not let a stale degraded acknowledgement clear a newer A to B to A inspection', async () => {
    let release: (() => void) | undefined
    const delayGrant = new Promise<void>((resolve) => { release = resolve })
    const api = createPermissionApi({ delayGrant, degradedAck: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => api.calls.some((call) => call === 'POST /api/admin/authorization-operations'))

    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    clickNamedUser(root, 'Alpha')
    await waitForCondition(() => {
      const inherited = root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || ''
      return inherited.includes('crm:admin') && !root.querySelector('[data-testid="permission-inspection-unavailable"]')
    })

    release?.()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeNull()
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('未读')
  })

  it('marks the selected inspection unread when refresh fails before the access read', async () => {
    let releaseCatalog: (() => void) | undefined
    const holdCatalogOnRefresh = new Promise<void>((resolve) => { releaseCatalog = resolve })
    const api = createPermissionApi({ holdCatalogOnRefresh, failCatalogOnRefresh: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await selectPermission(root, 'crm:read')
    const grant = root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement
    expect(grant.disabled).toBe(false)
    const readsBeforeRefresh = api.stats.userAccessReads

    const refresh = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新'))
    refresh?.click()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').toContain('未读')
    expect(grant.disabled).toBe(true)
    expect(api.stats.userAccessReads).toBe(readsBeforeRefresh)

    releaseCatalog?.()
    await flushUi()
    expect(root.querySelector('.permission-admin__status')?.textContent || '').toContain('加载权限目录失败')
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
    expect(grant.disabled).toBe(true)
    expect(api.stats.userAccessReads).toBe(readsBeforeRefresh)
  })

  it('does not let a delayed catalog failure clear a newer A to B to A inspection', async () => {
    let releaseCatalog: (() => void) | undefined
    const holdCatalogOnRefresh = new Promise<void>((resolve) => { releaseCatalog = resolve })
    const api = createPermissionApi({ holdCatalogOnRefresh, failCatalogOnRefresh: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    expect(root.textContent).toContain('普通用户')
    await selectPermission(root, 'crm:read')
    const userLists = () => api.calls.filter((call) => call === 'GET /api/admin/users').length
    const listsBeforeRefresh = userLists()

    const refresh = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新'))
    refresh?.click()
    await waitForCondition(() => (
      userLists() > listsBeforeRefresh
      && Boolean(root.querySelector('[data-testid="permission-inspection-unavailable"]'))
    ))
    expect(root.querySelector('.permission-admin__status')?.textContent || '').not.toContain('加载权限目录失败')
    expect((root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(true)
    const bravo = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('Bravo')) as HTMLButtonElement
    expect(bravo.disabled).toBe(false)
    bravo.click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeNull()

    clickNamedUser(root, 'Alpha')
    await waitForCondition(() => {
      const inherited = root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || ''
      return inherited.includes('crm:admin') && !root.querySelector('[data-testid="permission-inspection-unavailable"]')
    })
    expect(root.textContent).toContain('普通用户')
    await selectPermission(root, 'crm:read')
    expect((root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(false)
    const readsAfterReselect = api.stats.userAccessReads

    releaseCatalog?.()
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('加载权限目录失败'))
    expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeNull()
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').toContain('crm:admin')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('未读')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').toContain('暂无直接授予')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('未读')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('workflow:read')
    expect(root.textContent).toContain('普通用户')
    expect(root.textContent).not.toContain('身份未读')
    expect(Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Alpha'))).toBe(true)
    expect((root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).disabled).toBe(false)
    expect(api.stats.userAccessReads).toBe(readsAfterReselect)
  })

  it('does not announce template completion for a rejected, empty, or degraded acknowledgement', async () => {
    for (const templateAck of ['ok-false', 'invalid-json', 'degraded'] as const) {
      const api = createPermissionApi({ withTemplate: true, templateAck })
      const root = mountView()
      await chooseListedUser(root, 'Alpha')
      await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
      const readsBeforeApply = api.stats.userAccessReads
      await applyNamedTemplate(root)
      await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('模板写入回执'))
      const status = root.querySelector('.permission-admin__status')?.textContent || ''
      expect(status).not.toContain('补齐权限')
      expect(status).not.toContain('已按模板')
      expect(root.querySelector('[data-testid="permission-inspection-unavailable"]')).toBeTruthy()
      expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
      expect((root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).disabled).toBe(true)
      expect(api.calls.some((call) => call === 'POST /api/admin/authorization-operations')).toBe(true)
      expect(api.calls.some((call) => call.includes('/api/admin/permission-templates/apply'))).toBe(false)
      expect(api.stats.userAccessReads).toBe(readsBeforeApply)
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()
    }
  })

  it('shows collapsed historical grants and keeps them distinct from direct and inherited grants', async () => {
    createPermissionApi({ legacyByUser: { 'user-1': ['spreadsheet:share'] } })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-legacy-section"]')?.textContent || '').includes('spreadsheet:share'))
    const details = root.querySelector('[data-testid="permission-legacy-details"]') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.textContent).toContain('历史授权')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).not.toContain('spreadsheet:share')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('spreadsheet:share')
  })

  it('pages 41 users, resets search to page 1, and ignores a late list response', async () => {
    const allUsers = Array.from({ length: 41 }, (_, index) => {
      const number = index + 1
      return {
        id: `user-${number}`,
        email: `user${number}@example.com`,
        name: `Member ${String(number).padStart(2, '0')}`,
        role: 'user',
        is_active: true,
      }
    })
    const seen: string[] = []
    let releasePage2: (() => void) | undefined
    let holdNextPage2 = false
    apiFetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input), 'http://localhost')
      const pathname = url.pathname
      if (pathname === '/api/admin/users') {
        const pageNumber = Number(url.searchParams.get('page') || '1')
        const size = Number(url.searchParams.get('pageSize') || '0')
        const q = url.searchParams.get('q') || ''
        seen.push(`users:${pageNumber}:${size}:${q}`)
        if (pageNumber === 2 && holdNextPage2) {
          holdNextPage2 = false
          await new Promise<void>((resolve) => {
            releasePage2 = resolve
          })
        }
        const filtered = q
          ? allUsers.filter((user) => `${user.name} ${user.email} ${user.id}`.includes(q))
          : allUsers
        const start = (pageNumber - 1) * size
        return createJsonResponse({
          ok: true,
          data: {
            items: filtered.slice(start, start + size),
            total: filtered.length,
            page: pageNumber,
            pageSize: size,
          },
        })
      }
      if (pathname === '/api/permissions') {
        return createJsonResponse({
          data: [
            { code: 'attendance:read', name: 'Attendance Read', description: 'Read attendance records and summaries' },
            { code: 'plugin:made', name: 'Floor only', description: 'Site note' },
            { code: 'mystery:code', name: '', description: null },
          ],
        })
      }
      if (pathname.startsWith('/api/admin/permission-templates')) return createJsonResponse({ data: [] })
      const userMatch = pathname.match(/^\/api\/permissions\/user\/([^/]+)$/)
      if (userMatch) {
        return createJsonResponse({
          userId: decodeURIComponent(userMatch[1] || ''),
          permissions: [],
          isAdmin: false,
          direct: [],
          inherited: [],
          legacy: [],
          effective: [],
          blockedByNamespaceAdmission: [],
        })
      }
      throw new Error(`Unhandled ${pathname}`)
    })

    const root = mountView()
    const listNames = () => Array.from(root.querySelectorAll('.permission-admin__user strong')).map((node) => node.textContent || '')
    await waitForCondition(() => listNames().length === 20 && listNames().includes('Member 01'))
    expect(root.querySelector('[data-testid="user-list-total"]')?.textContent).toContain('41')
    expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 1 / 3 页')
    expect((root.querySelector('[data-testid="user-list-prev"]') as HTMLButtonElement).disabled).toBe(true)
    expect((root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).disabled).toBe(false)
    expect(seen[0]).toBe('users:1:20:')
    expect(listNames()).not.toContain('Member 21')
    clickNamedUser(root, 'Member 01')
    await waitForCondition(() => Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Member 01')))

    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => listNames().includes('Member 21') && listNames().length === 20)
    expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 2 / 3 页')
    expect(listNames()).not.toContain('Member 01')
    expect(Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Member 01'))).toBe(true)
    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => listNames().includes('Member 41') && listNames().length === 1)
    expect((root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).disabled).toBe(true)
    expect((root.querySelector('[data-testid="user-list-prev"]') as HTMLButtonElement).disabled).toBe(false)

    const search = root.querySelector('input[type="search"]') as HTMLInputElement
    search.value = 'Member 05'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    await waitForCondition(() => listNames().length === 1 && listNames()[0] === 'Member 05')
    expect(seen.at(-1)).toBe('users:1:20:Member 05')
    expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 1 / 1 页')
    expect(root.querySelector('[data-testid="user-list-total"]')?.textContent).toContain('1')

    search.value = ''
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    await waitForCondition(() => listNames().includes('Member 01') && listNames().length === 20)
    clickNamedUser(root, 'Member 02')
    await waitForCondition(() => Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Member 02')))
    const seenBeforeLate = seen.length
    holdNextPage2 = true
    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => seen.length > seenBeforeLate && seen[seen.length - 1] === 'users:2:20:')
    expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 1 / 3 页')
    const seenBeforeReturn = seen.length
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    await waitForCondition(() => seen.length > seenBeforeReturn && seen[seen.length - 1] === 'users:1:20:' && listNames().includes('Member 01'))
    releasePage2?.()
    await flushUi(12)
    expect(listNames()).toContain('Member 01')
    expect(listNames()).not.toContain('Member 21')
    expect(Array.from(root.querySelectorAll('h2')).some((heading) => heading.textContent?.includes('Member 02'))).toBe(true)
    expect(root.querySelector('.permission-admin__permission strong')?.textContent).toBe('考勤读取')
    expect(root.textContent).toContain('Floor only')
    expect(root.textContent).toContain('技术明细')
    expect(root.textContent).toContain('attendance:read')
    const articles = Array.from(root.querySelectorAll('.permission-admin__permission'))
    const mystery = articles.find((article) => article.textContent?.includes('mystery:code'))
    const attendance = articles.find((article) => article.textContent?.includes('考勤读取'))
    expect(mystery?.textContent?.match(/mystery:code/g)).toEqual(['mystery:code'])
    expect(mystery?.querySelector('details')).toBeNull()
    expect(attendance?.querySelector('details')?.textContent).toContain('attendance:read')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).toContain('权限码快照')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('∪')
  })

  it('keeps the committed page when the next page request fails', async () => {
    const allUsers = Array.from({ length: 41 }, (_, index) => {
      const number = index + 1
      return {
        id: `user-${number}`,
        email: `user${number}@example.com`,
        name: `Member ${String(number).padStart(2, '0')}`,
        role: 'user',
        is_active: true,
      }
    })
    let failPage2 = false
    apiFetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input), 'http://localhost')
      const pathname = url.pathname
      if (pathname === '/api/admin/users') {
        const pageNumber = Number(url.searchParams.get('page') || '1')
        const size = Number(url.searchParams.get('pageSize') || '20')
        if (failPage2 && pageNumber === 2) {
          return createJsonResponse({ ok: false, error: { message: 'synthetic failure' } }, 500)
        }
        const start = (pageNumber - 1) * size
        return createJsonResponse({
          ok: true,
          data: { items: allUsers.slice(start, start + size), total: allUsers.length, page: pageNumber, pageSize: size },
        })
      }
      if (pathname === '/api/permissions') return createJsonResponse({ data: [] })
      if (pathname.startsWith('/api/admin/permission-templates')) return createJsonResponse({ data: [] })
      const userMatch = pathname.match(/^\/api\/permissions\/user\/([^/]+)$/)
      if (userMatch) {
        return createJsonResponse({
          userId: decodeURIComponent(userMatch[1] || ''),
          permissions: [],
          isAdmin: false,
          direct: [],
          inherited: [],
          legacy: [],
          effective: [],
          blockedByNamespaceAdmission: [],
        })
      }
      throw new Error(`Unhandled ${pathname}`)
    })
    const root = mountView()
    const listNames = () => Array.from(root.querySelectorAll('.permission-admin__user strong')).map((node) => node.textContent || '')
    await waitForCondition(() => listNames().includes('Member 01') && listNames().length === 20)
    failPage2 = true
    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('synthetic failure'))
    expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 1 / 3 页')
    expect(listNames()).toContain('Member 01')
    expect(listNames()).not.toContain('Member 21')
  })

  it('refetches the last valid page when a refresh says the total no longer covers the current page', async () => {
    const allUsers = Array.from({ length: 41 }, (_, index) => {
      const number = index + 1
      return {
        id: `user-${number}`,
        email: `user${number}@example.com`,
        name: `Member ${String(number).padStart(2, '0')}`,
        role: 'user',
        is_active: true,
      }
    })
    const seen: string[] = []
    let shrink = false
    apiFetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input), 'http://localhost')
      const pathname = url.pathname
      if (pathname === '/api/admin/users') {
        const pageNumber = Number(url.searchParams.get('page') || '1')
        const size = Number(url.searchParams.get('pageSize') || '20')
        seen.push(`users:${pageNumber}`)
        if (shrink && pageNumber > 1) {
          return createJsonResponse({ ok: true, data: { items: [], total: 1, page: pageNumber, pageSize: size } })
        }
        const source = shrink ? allUsers.slice(0, 1) : allUsers
        const start = (pageNumber - 1) * size
        return createJsonResponse({
          ok: true,
          data: { items: source.slice(start, start + size), total: source.length, page: pageNumber, pageSize: size },
        })
      }
      if (pathname === '/api/permissions') return createJsonResponse({ data: [] })
      if (pathname.startsWith('/api/admin/permission-templates')) return createJsonResponse({ data: [] })
      const userMatch = pathname.match(/^\/api\/permissions\/user\/([^/]+)$/)
      if (userMatch) {
        return createJsonResponse({
          userId: decodeURIComponent(userMatch[1] || ''),
          permissions: [],
          isAdmin: false,
          direct: [],
          inherited: [],
          legacy: [],
          effective: [],
          blockedByNamespaceAdmission: [],
        })
      }
      throw new Error(`Unhandled ${pathname}`)
    })
    const root = mountView()
    const listNames = () => Array.from(root.querySelectorAll('.permission-admin__user strong')).map((node) => node.textContent || '')
    await waitForCondition(() => listNames().length === 20)
    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="user-list-page"]')?.textContent || '').includes('第 2 / 3 页'))
    ;(root.querySelector('[data-testid="user-list-next"]') as HTMLButtonElement).click()
    await waitForCondition(() => listNames().includes('Member 41'))
    shrink = true
    const refresh = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.trim() === '刷新')
    refresh?.click()
    await waitForCondition(() => (root.querySelector('[data-testid="user-list-page"]')?.textContent || '').includes('第 1 / 1 页'))
    expect(root.querySelector('[data-testid="user-list-total"]')?.textContent).toContain('共 1 人')
    expect(listNames()).toEqual(['Member 01'])
    expect(seen.filter((entry) => entry === 'users:3').length).toBeGreaterThan(0)
    expect(seen.at(-1)).toBe('users:1')
  })

  it('does not call a template applied when a requested direct code is missing', async () => {
    const api = createPermissionApi({ withTemplate: true, skipTemplateDirectWrite: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await applyNamedTemplate(root)
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('不能算全部完成'))
    const status = root.querySelector('.permission-admin__status')?.textContent || ''
    expect(status).toContain('workflow:read')
    expect(status).not.toContain('已确认模板')
    expect(status).not.toContain('角色与插件准入未改变')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('暂无直接授予')
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => call === 'POST /api/admin/permission-templates/apply')).toBe(false)
  })

  it('treats admission-blocked direct grants as a saved direct source without proving the plugin is usable', async () => {
    createPermissionApi({ withTemplate: true, templatePermissions: ['crm:read'] })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await applyNamedTemplate(root)
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('角色和插件准入没有改变'))
    const status = root.querySelector('.permission-admin__status')?.textContent || ''
    expect(status).toContain('不能说明插件已经可用')
    expect(status).not.toContain('插件已可用')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-blocked-section"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-effective-section"]')?.textContent).not.toContain('crm:read')
  })

  it('checks the user and template captured at submission when the selection changes', async () => {
    let release: (() => void) | undefined
    const delayTemplateApply = new Promise<void>((resolve) => { release = resolve })
    const api = createPermissionApi({ withTemplate: true, delayTemplateApply })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await applyNamedTemplate(root)
    await waitForCondition(() => api.calls.includes('POST /api/admin/authorization-operations'))
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    const templateSelect = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('其他模板')) as HTMLSelectElement
    templateSelect.value = 'tpl-2'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    release?.()
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('写入结果未确认'))
    const status = root.querySelector('.permission-admin__status')?.textContent || ''
    expect(status).toContain('未覆盖当前选中用户 user-2')
    expect(status).not.toContain('现场模板')
    expect(status).not.toContain('其他模板')
    expect(status).not.toContain('已把模板')
    const submittedTemplate = api.bodies.find((body) => (
      typeof body.clientOperationId === 'string'
      && (body.action as { kind?: string } | undefined)?.kind === 'template.apply'
    )) as { clientOperationId?: string }
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').toContain(submittedTemplate?.clientOperationId || 'missing-operation')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').not.toContain('crm:admin')
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => call === 'POST /api/admin/permission-templates/apply')).toBe(false)
    expect(api.bodies.at(-1)).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'template.apply', templateId: 'tpl-1' },
      admissionChanges: [],
    })
  })

  it('offers a read-only refresh after an unconfirmed write and does not replay POST', async () => {
    const failed = createPermissionApi({ failReadbackAfterWrite: true })
    const failedRoot = mountView()
    await chooseListedUser(failedRoot, 'Alpha')
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(failedRoot, 'Bravo')
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    await selectPermission(failedRoot, 'workflow:read')
    ;(failedRoot.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(failedRoot)
    await waitForCondition(() => Boolean(failedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    expect(failedRoot.querySelector('.permission-admin__status')?.textContent).toContain('未确认')
    expect(failedRoot.querySelector('.permission-admin__status')?.textContent).toContain('不会再次提交')
    const postsBefore = failed.calls.filter((call) => call.startsWith('POST'))
    clickNamedUser(failedRoot, 'Alpha')
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    expect(failedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')).toBeNull()
    const readsOnAlpha = failed.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length
    clickNamedUser(failedRoot, 'Bravo')
    await waitForCondition(() => Boolean(failedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    expect(failed.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length).toBe(readsOnAlpha)
    const readsBefore = failed.calls.filter((call) => call === 'GET /api/permissions/user/user-2').length
    ;(failedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await waitForCondition(() => failed.calls.filter((call) => call === 'GET /api/permissions/user/user-2').length > readsBefore)
    expect(failed.calls.filter((call) => call.startsWith('POST'))).toEqual(postsBefore)
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const timedOut = createPermissionApi({ throwOnGrant: true })
    const timedRoot = mountView()
    await chooseListedUser(timedRoot, 'Alpha')
    await waitForCondition(() => (timedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    await selectPermission(timedRoot, 'crm:read')
    ;(timedRoot.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(timedRoot)
    await waitForCondition(() => Boolean(timedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    const grantPosts = timedOut.calls.filter((call) => call.startsWith('POST'))
    expect(grantPosts).toEqual([
      'POST /api/admin/authorization-operations/preview',
      'POST /api/admin/authorization-operations',
    ])
    expect(timedOut.calls.some((call) => call === 'POST /api/permissions/grant')).toBe(false)
    const grantReadsBefore = timedOut.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length
    ;(timedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await waitForCondition(() => timedOut.calls.filter((call) => call === 'GET /api/permissions/user/user-1').length > grantReadsBefore)
    expect(timedOut.calls.filter((call) => call.startsWith('POST'))).toEqual(grantPosts)
  })

  it('first GET unknown + healthy snapshot + second GET committed', async () => {
    const api = createPermissionApi({ settleOnLookup: true })
    const original = apiFetchMock.getMockImplementation()
    if (!original) throw new Error('missing fetch mock')
    let operationGets = 0
    const operationIds: string[] = []
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/admin/authorization-operations/')) {
        const clientOperationId = decodeURIComponent(new URL(url, 'http://localhost').pathname.split('/').pop() || '')
        operationIds.push(clientOperationId)
        operationGets += 1
        if (operationGets === 1) {
          return createJsonResponse({ status: 'unknown_or_pending', clientOperationId })
        }
      }
      return original(input, init)
    })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    const posts = api.calls.filter((call) => call.startsWith('POST'))
    expect(posts.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => call === 'POST /api/permissions/grant')).toBe(false)

    ;(root.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await waitForCondition(() => operationGets === 1)
    await flushUi()
    expect(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('crm:read')
    expect(root.textContent).not.toContain('已写入')
    expect(api.state['user-1'].direct).not.toContain('crm:read')
    expect(api.calls.filter((call) => call.startsWith('POST'))).toEqual(posts)

    ;(root.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('crm:read'))
    const feedback = root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || ''
    expect(feedback).toContain('直接授予')
    expect(feedback).toContain('crm:read')
    expect(operationGets).toBe(2)
    expect(operationIds).toEqual([operationIds[0], operationIds[0]])
    expect(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')).toBeNull()
    expect(api.state['user-1'].direct).toEqual(['crm:read'])
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => call === 'POST /api/permissions/grant')).toBe(false)
    expect(api.calls.filter((call) => call.startsWith('POST'))).toEqual(posts)
  })

  it('does not warn when the permission page is mounted without a router', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    createPermissionApi()
    const root = mountView()
    await waitForCondition(() => (root.textContent || '').includes('Alpha'))
    const output = [...warn.mock.calls, ...error.mock.calls].map((call) => call.map(String).join(' ')).join('\n')
    expect(output).not.toMatch(/injection|vue-router|route location/i)
    warn.mockRestore()
    error.mockRestore()
  })

  describe('permission route userId target', () => {
    type HeldAccess = { userId: string; order: number; release: (body: unknown, status?: number) => void }

    function detailHeading(root: ParentNode): string {
      return root.querySelector('.permission-admin__panel--detail h2')?.textContent?.trim() || ''
    }

    function listNames(root: ParentNode): string[] {
      return Array.from(root.querySelectorAll('.permission-admin__user strong')).map((node) => node.textContent?.trim() || '')
    }

    function member(number: number) {
      return {
        id: `user-${number}`,
        email: `user${number}@example.com`,
        name: `Member ${String(number).padStart(2, '0')}`,
        role: 'user',
        is_active: true,
        is_admin: false,
        last_login_at: null,
        created_at: '2026-01-01T00:00:00.000Z',
      }
    }

    async function mountRoutedView(url: string): Promise<{ root: HTMLDivElement; router: Router }> {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
      })
      await router.replace(url)
      await router.isReady()
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp(PermissionManagementView)
      const push = vi.spyOn(router, 'push')
      const replace = vi.spyOn(router, 'replace')
      app.use(router)
      app.mount(container)
      await flushUi()
      expect(push).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
      return { root: container, router }
    }

    function installDeepLinkApi(options: {
      total?: number
      holdUsers?: Promise<void>
      holdAccess?: boolean
      accessResult?: (userId: string, order: number) => { body: unknown; status?: number }
      permissionResult?: (userId: string) => Record<string, unknown>
    } = {}) {
      const total = options.total ?? 41
      const allUsers = Array.from({ length: total }, (_, index) => member(index + 1))
      const calls: string[] = []
      const heldAccess: HeldAccess[] = []
      let accessOrder = 0
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        const method = (init?.method || 'GET').toUpperCase()
        calls.push(`${method} ${url.pathname}`)
        if (method === 'POST') return createJsonResponse({ ok: false }, 500)
        if (url.pathname === '/api/admin/users') {
          if (options.holdUsers) await options.holdUsers
          const pageNumber = Number(url.searchParams.get('page') || '1')
          const size = Number(url.searchParams.get('pageSize') || '20')
          const start = (pageNumber - 1) * size
          return createJsonResponse({
            ok: true,
            data: { items: allUsers.slice(start, start + size), total: allUsers.length, page: pageNumber, pageSize: size },
          })
        }
        const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
        if (accessMatch) {
          const userId = decodeURIComponent(accessMatch[1] || '')
          accessOrder += 1
          const order = accessOrder
          if (options.holdAccess) {
            return new Promise((resolve) => {
              heldAccess.push({
                userId,
                order,
                release: (body, status = 200) => resolve(createJsonResponse(body, status)),
              })
            })
          }
          const result = options.accessResult?.(userId, order) ?? {
            body: { ok: true, data: { user: member(Number(userId.replace('user-', '')) || 0) } },
          }
          return createJsonResponse(result.body, result.status ?? 200)
        }
        if (url.pathname === '/api/permissions') {
          return createJsonResponse({ data: [{ code: 'site:keep', name: '现场保留', description: null }] })
        }
        if (url.pathname.startsWith('/api/admin/permission-templates')) return createJsonResponse({ data: [] })
        const permissionMatch = url.pathname.match(/^\/api\/permissions\/user\/([^/]+)$/)
        if (permissionMatch) {
          const userId = decodeURIComponent(permissionMatch[1] || '')
          return createJsonResponse(options.permissionResult?.(userId) ?? {
            userId,
            permissions: ['site:keep'],
            isAdmin: false,
            direct: ['site:keep'],
            inherited: [],
            legacy: [],
            effective: ['site:keep'],
            blockedByNamespaceAdmission: [],
          })
        }
        throw new Error(`Unhandled apiFetch call: ${method} ${url.pathname}`)
      })
      return { calls, heldAccess }
    }

    it('opens a userId outside the first page and keeps the rest of the route', async () => {
      const api = installDeepLinkApi({
        permissionResult: (userId) => ({
          userId,
          permissions: ['site:keep'],
          isAdmin: false,
          direct: [`direct:${userId}`],
          inherited: [],
          legacy: [],
          effective: [`direct:${userId}`],
          blockedByNamespaceAdmission: [],
        }),
      })
      const { root, router } = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => detailHeading(root) === 'Member 41' && listNames(root).includes('Member 01'))
      expect(listNames(root)).toHaveLength(20)
      expect(listNames(root)).not.toContain('Member 41')
      expect(root.querySelector('[data-testid="user-list-page"]')?.textContent).toContain('第 1 / 3 页')
      expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('direct:user-41')
      expect(api.calls).toContain('GET /api/admin/users/user-41/access')
      expect(api.calls).toContain('GET /api/permissions/user/user-41')
      expect(api.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(router.currentRoute.value.path).toBe('/admin/permissions')
      expect(router.currentRoute.value.hash).toBe('#kept')
      expect(router.currentRoute.value.query.tab).toBe('members')
      expect(router.currentRoute.value.query.userId).toBe('user-41')
    })

    it('follows a later userId without rewriting unrelated query or hash', async () => {
      const api = installDeepLinkApi()
      const { root, router } = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => detailHeading(root) === 'Member 41')
      await router.replace({ path: '/admin/permissions', query: { userId: 'user-22', tab: 'members' }, hash: '#kept' })
      await waitForCondition(() => detailHeading(root) === 'Member 22' && (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('site:keep'))
      expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('site:keep')
      expect(listNames(root)).not.toContain('Member 22')
      expect(api.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(router.currentRoute.value.query).toMatchObject({ userId: 'user-22', tab: 'members' })
      expect(router.currentRoute.value.hash).toBe('#kept')
    })

    it('keeps the target when the user list resolves before or after the identity read', async () => {
      let releaseUsers: (() => void) | undefined
      const holdUsers = new Promise<void>((resolve) => { releaseUsers = resolve })
      const earlyIdentity = installDeepLinkApi({ holdUsers })
      const early = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => detailHeading(early.root) === 'Member 41')
      expect(listNames(early.root)).not.toContain('Member 01')
      releaseUsers?.()
      await waitForCondition(() => listNames(early.root).includes('Member 01'))
      expect(detailHeading(early.root)).toBe('Member 41')
      expect(early.root.querySelector('.permission-admin__user--active')).toBeNull()
      expect(earlyIdentity.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(early.router.currentRoute.value.hash).toBe('#kept')
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()

      const held = installDeepLinkApi({ holdAccess: true })
      const late = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => listNames(late.root).includes('Member 01') && held.heldAccess.length === 1)
      expect(detailHeading(late.root)).toBe('')
      expect(late.root.querySelector('.permission-admin__panel--detail')?.textContent).toContain('请选择用户')
      expect(late.root.querySelector('.permission-admin__user--active')).toBeNull()
      const pending = held.heldAccess[0]
      expect(pending?.userId).toBe('user-41')
      pending?.release({ ok: true, data: { user: member(41) } })
      await waitForCondition(() => detailHeading(late.root) === 'Member 41')
      expect(detailHeading(late.root)).not.toBe('Member 01')
      expect(held.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(late.router.currentRoute.value.query.tab).toBe('members')
    })

    it('ignores stale identity responses when the target changes A to B to A', async () => {
      const api = installDeepLinkApi({
        holdAccess: true,
        permissionResult: (userId) => ({
          userId,
          permissions: [`perm:${userId}`],
          isAdmin: false,
          direct: [`perm:${userId}`],
          inherited: [],
          legacy: [],
          effective: [`perm:${userId}`],
          blockedByNamespaceAdmission: [],
        }),
      })
      const { root, router } = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => api.heldAccess.length === 1)
      await router.replace({ path: '/admin/permissions', query: { userId: 'user-22', tab: 'members' }, hash: '#kept' })
      await waitForCondition(() => api.heldAccess.length === 2)
      await router.replace({ path: '/admin/permissions', query: { userId: 'user-41', tab: 'members' }, hash: '#kept' })
      await waitForCondition(() => api.heldAccess.length === 3)
      const [staleA, staleB, freshA] = api.heldAccess
      expect(api.calls.filter((call) => call.startsWith('GET /api/permissions/user/'))).toEqual([])
      staleA?.release({ ok: true, data: { user: { ...member(41), name: 'Stale 41' } } })
      await flushUi(6)
      expect(detailHeading(root)).not.toBe('Stale 41')
      staleB?.release({ ok: true, data: { user: { ...member(22), name: 'Member 22' } } })
      await flushUi(6)
      expect(detailHeading(root)).not.toBe('Member 22')
      expect(api.calls.some((call) => call === 'GET /api/permissions/user/user-22')).toBe(false)
      freshA?.release({ ok: true, data: { user: { ...member(41), name: 'Fresh 41' } } })
      await waitForCondition(() => detailHeading(root) === 'Fresh 41' && (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('perm:user-41'))
      expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('perm:user-41')
      expect(detailHeading(root)).not.toBe('Stale 41')
      expect(api.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(router.currentRoute.value.query).toMatchObject({ userId: 'user-41', tab: 'members' })
      expect(router.currentRoute.value.hash).toBe('#kept')
    })

    it('does not select the first member for an empty, failed, or foreign target', async () => {
      installDeepLinkApi()
      const empty = await mountRoutedView('/admin/permissions?userId=&tab=members#kept')
      await waitForCondition(() => listNames(empty.root).includes('Member 01'))
      expect(empty.router.currentRoute.value.query.userId ?? '').toBe('')
      expect(detailHeading(empty.root)).toBe('')
      expect(empty.root.querySelector('.permission-admin__panel--detail')?.textContent).toContain('请选择用户')
      expect(empty.root.querySelector('.permission-admin__user--active')).toBeNull()
      expect(empty.root.querySelector('.permission-admin__status')?.textContent).toContain('没有打开指定用户')
      expect(empty.root.querySelector('.permission-admin__status')?.textContent).toContain('列表中的其他人')
      expect(empty.router.currentRoute.value.hash).toBe('#kept')
      expect(empty.router.currentRoute.value.query.tab).toBe('members')
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()

      const failedApi = installDeepLinkApi({
        accessResult: () => ({ body: { ok: false, error: { message: 'missing' } }, status: 404 }),
      })
      const failed = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => (failed.root.querySelector('.permission-admin__status')?.textContent || '').includes('没有打开用户 user-41'))
      expect(listNames(failed.root)).toContain('Member 01')
      expect(detailHeading(failed.root)).toBe('')
      expect(failed.root.querySelector('.permission-admin__user--active')).toBeNull()
      expect(failed.root.textContent).not.toContain('没有打开用户 user-1')
      expect(failedApi.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(failedApi.calls).not.toContain('GET /api/permissions/user/user-41')
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()

      const foreignApi = installDeepLinkApi({
        accessResult: () => ({
          body: { ok: true, data: { user: { ...member(1), name: 'Foreign Alpha' } } },
        }),
      })
      const foreign = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => (foreign.root.querySelector('.permission-admin__status')?.textContent || '').includes('没有打开用户 user-41'))
      expect(detailHeading(foreign.root)).toBe('')
      expect(foreign.root.textContent).not.toContain('Foreign Alpha')
      expect(foreign.root.querySelector('.permission-admin__user--active')).toBeNull()
      expect(listNames(foreign.root)).toContain('Member 01')
      expect(foreignApi.calls.some((call) => call.startsWith('POST'))).toBe(false)
      expect(foreign.router.currentRoute.value.query.tab).toBe('members')
      expect(foreign.router.currentRoute.value.hash).toBe('#kept')
    })

    it('clears a selected target when the query userId becomes empty', async () => {
      installDeepLinkApi()
      const { root, router } = await mountRoutedView('/admin/permissions?userId=user-41&tab=members#kept')
      await waitForCondition(() => detailHeading(root) === 'Member 41')
      await router.replace({ path: '/admin/permissions', query: { userId: '   ', tab: 'members' }, hash: '#kept' })
      await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('没有打开指定用户'))
      expect(detailHeading(root)).toBe('')
      expect(root.querySelector('.permission-admin__user--active')).toBeNull()
      expect(listNames(root)).toContain('Member 01')
      expect(router.currentRoute.value.query.tab).toBe('members')
      expect(router.currentRoute.value.hash).toBe('#kept')
    })
  })

  function checkerResult(root: ParentNode): HTMLElement | null {
    return root.querySelector('[data-testid="permission-checker-result"]')
  }

  async function runChecker(root: HTMLElement, code: string): Promise<void> {
    await selectPermission(root, code)
    ;(root.querySelector('[data-testid="permission-checker-run"]') as HTMLButtonElement).click()
  }

  it('titles the page, keeps direct changes collapsed, and does not check before the button', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    expect(root.querySelector('[data-testid="permission-page-title"]')?.textContent).toBe('权限来源与例外')
    expect(root.querySelector('[data-testid="permission-checker-scope"]')?.textContent).toContain('这一项权限码')
    expect(root.querySelector('[data-testid="permission-checker-scope"]')?.textContent).not.toContain('生效列表')
    const controls = root.querySelector('[data-testid="permission-exception-controls"]') as HTMLDetailsElement
    expect(controls.open).toBe(false)
    expect(controls.textContent).toContain('直接授权与例外')
    expect(controls.textContent).toContain('添加直接授权')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('暂无直接授予')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).toContain('crm:admin')
    expect(checkerResult(root)).toBeNull()
    expect(api.calls.some((call) => call === 'POST /api/permissions/check')).toBe(false)
  })

  it('posts the selected user and code and renders allow or deny only from that response', async () => {
    const allowed = createPermissionApi({ checkAllowed: true })
    const allowedRoot = mountView()
    await chooseListedUser(allowedRoot, 'Alpha')
    await waitForCondition(() => Boolean(allowedRoot.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(allowedRoot, 'crm:read')
    await waitForCondition(() => checkerResult(allowedRoot)?.getAttribute('data-phase') === 'allowed')
    expect(allowed.bodies.at(-1)).toEqual({ userId: 'user-1', permission: 'crm:read' })
    expect(checkerResult(allowedRoot)?.textContent).toContain('用户 user-1 的权限码 crm:read：允许')
    expect(allowed.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual(['POST /api/permissions/check'])
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const denied = createPermissionApi()
    const deniedRoot = mountView()
    await chooseListedUser(deniedRoot, 'Alpha')
    await waitForCondition(() => (deniedRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    clickNamedUser(deniedRoot, 'Bravo')
    await waitForCondition(() => (deniedRoot.querySelector('[data-testid="permission-effective-section"]')?.textContent || '').includes('workflow:read'))
    await runChecker(deniedRoot, 'workflow:read')
    await waitForCondition(() => checkerResult(deniedRoot)?.getAttribute('data-phase') === 'denied')
    expect(denied.bodies.at(-1)).toEqual({ userId: 'user-2', permission: 'workflow:read' })
    expect(checkerResult(deniedRoot)?.textContent).toContain('：不允许')
    expect(checkerResult(deniedRoot)?.textContent).not.toContain('：允许。')
  })

  it('shows forbidden, degraded, and error checks without turning them into allow or deny', async () => {
    const cases: Array<{ options: { checkStatus?: number; checkBody?: Record<string, unknown>; checkDegraded?: boolean }; phase: string; absent: string }> = [
      {
        options: { checkStatus: 403, checkBody: { error: 'Cannot check permissions for another user', allowed: true } },
        phase: 'forbidden',
        absent: '：允许',
      },
      {
        options: { checkDegraded: true },
        phase: 'degraded',
        absent: '：不允许',
      },
      {
        options: { checkStatus: 500, checkBody: { error: 'Failed to check permission', allowed: true } },
        phase: 'error',
        absent: '：允许',
      },
    ]
    for (const entry of cases) {
      createPermissionApi(entry.options)
      const root = mountView()
      await chooseListedUser(root, 'Alpha')
      await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
      await runChecker(root, 'crm:read')
      await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === entry.phase)
      expect(checkerResult(root)?.textContent || '').not.toContain(entry.absent)
      expect(checkerResult(root)?.textContent).toContain('本次没有结论')
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()
    }
  })

  it('drops a late check when the selected user or code changes', async () => {
    let releaseCheck: (() => void) | undefined
    const delayCheck = new Promise<void>((resolve) => { releaseCheck = resolve })
    const api = createPermissionApi({ delayCheck, checkAllowed: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(root, 'crm:read')
    await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === 'pending')
    expect(api.bodies.at(-1)).toEqual({ userId: 'user-1', permission: 'crm:read' })
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    releaseCheck?.()
    await flushUi(8)
    expect(checkerResult(root)).toBeNull()
    expect(root.querySelector('[data-testid="permission-checker"]')?.textContent || '').not.toContain('：允许')
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual(['POST /api/permissions/check'])
  })

  it('drops a late check when the selected permission code changes', async () => {
    let releaseCheck: (() => void) | undefined
    const delayCheck = new Promise<void>((resolve) => { releaseCheck = resolve })
    createPermissionApi({ delayCheck, checkAllowed: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(root, 'crm:read')
    await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === 'pending')
    await selectPermission(root, 'workflow:read')
    releaseCheck?.()
    await flushUi(8)
    expect(checkerResult(root)).toBeNull()
    expect(root.querySelector('[data-testid="permission-checker"]')?.textContent || '').not.toContain('：允许')
  })

  it('does not open the first user until someone chooses one', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await waitForCondition(() => (root.textContent || '').includes('Alpha'))
    expect(root.querySelector('[data-testid="permission-select"]')).toBeNull()
    expect(root.textContent).toContain('请选择用户')
    expect(api.calls.some((call) => call.startsWith('GET /api/permissions/user/'))).toBe(false)
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    expect(api.calls.some((call) => call === 'GET /api/permissions/user/user-1')).toBe(true)
  })

  it('does not write a direct grant or template until the frozen confirmation is accepted', async () => {
    const api = createPermissionApi({ withTemplate: true, templateRoleId: 'role-ref' })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-mutation-summary"]')))
    const summary = root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || ''
    expect(summary).toContain('user-1')
    expect(summary).toContain('crm:read')
    expect(summary).toContain('角色不会改变')
    expect(summary).toContain('准入不会改变')
    ;(root.querySelector('[data-testid="permission-mutation-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual([])
    expect(api.calls.some((call) => call === 'POST /api/permissions/grant' || call === 'POST /api/permissions/revoke')).toBe(false)
    expect(root.querySelector('[data-testid="permission-mutation-dialog"]')).toBeNull()

    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    expect(root.querySelector('[data-testid="permission-operation-ready"]')).toBeNull()
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual([])
    expect(api.state['user-1'].direct).not.toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('crm:read')

    const templateSelect = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('现场模板')) as HTMLSelectElement
    clickNamedUser(root, 'Alpha')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    templateSelect.value = 'tpl-1'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(root.querySelector('[data-testid="permission-template-role-badge"]')?.textContent).toBe('参考角色（不会分配）')
    ;(root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || '').includes('workflow:read'))
    expect(root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent).toContain('参考角色（不会分配）')
    expect(root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent).toContain('角色不会改变')
    templateSelect.value = 'tpl-2'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(root.querySelector('[data-testid="permission-operation-ready"]')).toBeNull()
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual([])
    expect(api.calls.some((call) => call === 'POST /api/admin/permission-templates/apply')).toBe(false)
  })

  it('keeps confirmation focus inside the dialog and cancels on Escape without a write', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    const grant = root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement
    grant.focus()
    grant.click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-mutation-dialog"]')))
    const dialog = root.querySelector('[data-testid="permission-mutation-dialog"]') as HTMLElement
    const shield = root.querySelector('[data-testid="permission-mutation-shield"]')
    expect(shield?.contains(dialog)).toBe(true)
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.contains(document.activeElement)).toBe(true)

    const confirm = root.querySelector('[data-testid="permission-mutation-confirm"]') as HTMLButtonElement
    const cancel = root.querySelector('[data-testid="permission-mutation-cancel"]') as HTMLButtonElement
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(document.activeElement).toBe(confirm)
    cancel.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(document.activeElement).toBe(confirm)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    expect(document.activeElement).toBe(cancel)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushUi()
    expect(root.querySelector('[data-testid="permission-mutation-dialog"]')).toBeNull()
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual([])
    expect(api.calls.some((call) => call === 'POST /api/permissions/grant')).toBe(false)
    expect(document.activeElement).toBe(grant)
  })

  it('links inherited roles and falls back to the roles page when the payload has no role rows', async () => {
    const detailed = createPermissionApi({
      inheritedRolesByUser: {
        'user-1': [
          { roleId: 'role-1', roleName: '现场角色', permissions: ['crm:admin'] },
          { roleId: 'role-orphan', roleName: null, permissions: ['crm:read'] },
        ],
      },
    })
    const detailedRoot = mountView()
    await chooseListedUser(detailedRoot, 'Alpha')
    await waitForCondition(() => Boolean(detailedRoot.querySelector('[data-testid="permission-inherited-role-link"]')))
    const links = Array.from(detailedRoot.querySelectorAll('[data-testid="permission-inherited-role-link"]')) as HTMLAnchorElement[]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/admin/roles?roleId=role-1&userId=user-1',
      '/admin/roles?roleId=role-orphan&userId=user-1',
    ])
    expect(links[0]?.textContent).toContain('现场角色')
    expect(links[1]?.textContent).toContain('未知角色（role-orphan）')
    expect(detailedRoot.querySelector('[data-testid="permission-inherited-generic"]')).toBeNull()
    expect(detailed.calls.some((call) => call.startsWith('POST'))).toBe(false)
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    createPermissionApi()
    const genericRoot = mountView()
    await chooseListedUser(genericRoot, 'Alpha')
    await waitForCondition(() => (genericRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent || '').includes('crm:admin'))
    expect(genericRoot.querySelector('[data-testid="permission-inherited-role-link"]')).toBeNull()
    expect(genericRoot.querySelector('[data-testid="permission-inherited-roles-link"]')?.getAttribute('href')).toBe('/admin/roles')
    expect(genericRoot.querySelector('[data-testid="permission-inherited-users-link"]')?.getAttribute('href')).toBe('/admin/users')
    expect(genericRoot.querySelector('[data-testid="permission-inherited-section"]')?.textContent).not.toContain('role-1')
  })

  it('clears only the legacy field after changed:true and a readback, and keeps surviving sources visible', async () => {
    const api = createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] } })
    api.state['user-1'].direct = ['crm:read']
    api.state['user-1'].inherited = ['crm:read']
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(root.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || '').includes('历史授权'))
    const summary = root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || ''
    expect(summary).toContain('crm:read')
    expect(summary).toContain('平台管理员身份')
    expect(summary).toContain('插件准入')
    expect(summary).toContain('不是整项权限的总撤销')
    expect(summary).not.toContain('users.permissions')
    ;(root.querySelector('[data-testid="permission-mutation-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(api.calls.some((call) => call === 'POST /api/permissions/legacy/revoke')).toBe(false)

    ;(root.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('历史授权'))
    const feedback = root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || ''
    expect(feedback).toContain('crm:read')
    expect(feedback).toContain('直接授权')
    expect(feedback).toContain('角色继承')
    expect(feedback).toContain('平台管理员身份')
    expect(feedback).toContain('这不是整项权限的总撤销')
    expect(feedback).not.toContain('已彻底撤销')
    expect(feedback).not.toContain('users.permissions')
    expect(feedback).not.toContain('changed:true')
    expect(api.bodies.at(-1)).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'legacy.revoke', code: 'crm:read' },
      admissionChanges: [],
    })
    expect(api.calls.some((call) => call.includes('/api/admin/users') && call.startsWith('POST'))).toBe(false)
    expect(root.querySelector('[data-testid="permission-legacy-section"]')?.textContent || '').not.toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="permission-inherited-section"]')?.textContent).toContain('crm:read')
  })

  it('keeps a legacy clear unconfirmed when the receipt or readback cannot prove the change', async () => {
    createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] }, legacyRevokeAck: 'missing-changed' })
    const missingRoot = mountView()
    await chooseListedUser(missingRoot, 'Alpha')
    await waitForCondition(() => Boolean(missingRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(missingRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(missingRoot)
    await waitForCondition(() => (missingRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('不能证明'))
    const missingFeedback = missingRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || ''
    expect(missingFeedback).toContain('crm:read')
    expect(missingFeedback).not.toContain('已清除用户')
    expect(missingRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent).toContain('未读')
    expect(missingRoot.textContent).not.toContain('changed:true')
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const failed = createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] }, legacyRevokeStatus: 409 })
    const failedRoot = mountView()
    await chooseListedUser(failedRoot, 'Alpha')
    await waitForCondition(() => Boolean(failedRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(failedRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(failedRoot)
    await waitForCondition(() => (failedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('409'))
    expect(failedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('没有清除')
    expect(failedRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent).toContain('crm:read')
    expect(failed.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual(['POST /api/admin/authorization-operations'])
    expect(failed.calls.some((call) => call === 'POST /api/permissions/legacy/revoke')).toBe(false)
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const unread = createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] }, failReadbackAfterWrite: true })
    const unreadRoot = mountView()
    await chooseListedUser(unreadRoot, 'Alpha')
    await waitForCondition(() => Boolean(unreadRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(unreadRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(unreadRoot)
    await waitForCondition(() => Boolean(unreadRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    expect(unreadRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent).toContain('未确认')
    expect(unreadRoot.textContent).not.toContain('这不是整项权限的总撤销')
    const posts = unread.calls.filter((call) => call.startsWith('POST'))
    ;(unreadRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await flushUi()
    expect(unread.calls.filter((call) => call.startsWith('POST'))).toEqual(posts)
  })

  it('treats a legacy clear transport failure or HTTP 500 as an unknown result and only rereads', async () => {
    const serverError = createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] }, legacyRevokeStatus: 500 })
    const serverRoot = mountView()
    await chooseListedUser(serverRoot, 'Alpha')
    await waitForCondition(() => Boolean(serverRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(serverRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(serverRoot)
    await waitForCondition(() => (serverRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('未能确认清除结果'))
    const serverFeedback = serverRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || ''
    expect(serverFeedback).toContain('crm:read')
    expect(serverFeedback).not.toContain('没有清除')
    expect(serverFeedback).not.toContain('已清除')
    expect(serverRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent).toContain('未读')
    expect(serverRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')).not.toBeNull()
    const serverPosts = serverError.calls.filter((call) => call.startsWith('POST'))
    expect(serverPosts).toEqual([
      'POST /api/admin/authorization-operations/preview',
      'POST /api/admin/authorization-operations',
    ])
    expect(serverError.calls.some((call) => call === 'POST /api/permissions/legacy/revoke')).toBe(false)
    ;(serverRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await flushUi()
    expect(serverError.calls.filter((call) => call.startsWith('POST'))).toEqual(serverPosts)
    await waitForCondition(() => (serverRoot.querySelector('[data-testid="permission-legacy-section"]')?.textContent || '').includes('crm:read'))
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const dropped = createPermissionApi({ legacyByUser: { 'user-1': ['crm:read'] }, throwOnLegacyRevoke: true })
    const droppedRoot = mountView()
    await chooseListedUser(droppedRoot, 'Alpha')
    await waitForCondition(() => Boolean(droppedRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]')))
    ;(droppedRoot.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(droppedRoot)
    await waitForCondition(() => (droppedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('未能确认清除结果'))
    expect(droppedRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').not.toContain('没有清除')
    expect(droppedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')).not.toBeNull()
    const droppedPosts = dropped.calls.filter((call) => call.startsWith('POST'))
    expect(droppedPosts).toEqual([
      'POST /api/admin/authorization-operations/preview',
      'POST /api/admin/authorization-operations',
    ])
    expect(dropped.calls.some((call) => call === 'POST /api/permissions/legacy/revoke')).toBe(false)
    ;(droppedRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await flushUi()
    expect(dropped.calls.filter((call) => call.startsWith('POST'))).toEqual(droppedPosts)
  })

  it('rejects a late permission for the previous member without a success or a cleared marker', async () => {
    let releaseGrant: (() => void) | undefined
    const delayGrant = new Promise<void>((resolve) => { releaseGrant = resolve })
    const api = createPermissionApi({ delayGrant, grantStatus: 409 })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => api.calls.includes('POST /api/admin/authorization-operations'))
    const submitted = api.bodies.find((body) => typeof body.clientOperationId === 'string') as { clientOperationId?: string; reason?: string }
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    releaseGrant?.()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('写入结果未确认'))
    const feedback = root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || ''
    expect(feedback).toContain('未覆盖当前选中用户 user-2')
    expect(feedback).not.toContain('已写入')
    expect(feedback).not.toContain('已完成')
    expect(feedback).not.toContain('直接授予 crm:read')
    expect(root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('crm:read')
    expect(api.state['user-1'].direct).not.toContain('crm:read')
    expect(api.state['user-2'].direct).not.toContain('crm:read')
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').toContain(submitted?.clientOperationId || 'missing-operation')
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').not.toContain(submitted?.reason || '核对授权')
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => call === 'POST /api/permissions/grant')).toBe(false)
  })

  it('previews four authorization actions once, rejects an overlong reason, and confirms without the old endpoints', async () => {
    let releaseGrant: (() => void) | undefined
    const delayGrant = new Promise<void>((resolve) => { releaseGrant = resolve })
    const api = createPermissionApi({ withTemplate: true, legacyByUser: { 'user-1': ['crm:read'] }, delayGrant })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    const reason = root.querySelector('[data-testid="permission-operation-reason"]') as HTMLTextAreaElement
    reason.value = ''
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-mutation-dialog"]')).toBeNull()
    expect(root.textContent).toContain('需要填写原因')
    expect(api.calls.some((call) => call.startsWith('POST'))).toBe(false)

    const emoji = '\u{1F600}'
    const overlongReason = `${'超'}${emoji.repeat(255)}`
    reason.value = `  ${overlongReason}`
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(root.querySelector('[data-testid="permission-operation-reason-label"]')?.textContent || '').toContain('255')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="permission-mutation-dialog"]')).toBeNull()
    expect(root.textContent).toContain('原因超过 255 个字符，没有提交预览。')
    expect(api.calls.some((call) => call.startsWith('POST'))).toBe(false)
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').not.toContain('超')

    const acceptedReason = `${'秘'}${emoji.repeat(254)}`
    expect(Array.from(acceptedReason)).toHaveLength(255)
    expect(acceptedReason).not.toHaveLength(255)
    reason.value = `  ${acceptedReason}`
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => api.calls.includes('POST /api/admin/authorization-operations'))
    const grantBody = api.bodies.at(-1) as { reason?: string; action?: { kind?: string } }
    expect(grantBody.action?.kind).toBe('direct.grant')
    expect(grantBody.reason).toBe(acceptedReason)
    expect(Array.from(grantBody.reason ?? '')).toHaveLength(255)
    const stored = sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || ''
    expect(stored).not.toContain('秘')
    expect(stored).not.toContain('超')
    expect(stored).not.toContain(grantBody.reason || 'missing-reason')
    releaseGrant?.()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('已写入'))
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => (
      call === 'POST /api/permissions/grant'
      || call === 'POST /api/permissions/revoke'
      || call === 'POST /api/permissions/legacy/revoke'
      || call === 'POST /api/admin/permission-templates/apply'
    ))).toBe(false)

    reason.value = ''
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="revoke-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('已回收'))
    expect(api.bodies.filter((body) => (
      typeof body.clientOperationId === 'string'
      && (body.action as { kind?: string } | undefined)?.kind === 'direct.revoke'
    ))).toHaveLength(1)

    ;(root.querySelector('[data-testid="permission-legacy-clear-crm:read"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('历史授权'))
    expect(api.bodies.filter((body) => (
      typeof body.clientOperationId === 'string'
      && (body.action as { kind?: string } | undefined)?.kind === 'legacy.revoke'
    ))).toHaveLength(1)

    const templateSelect = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('现场模板')) as HTMLSelectElement
    templateSelect.value = 'tpl-1'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    reason.value = '模板原因'
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || '').includes('参考角色（不会分配）'))
    expect(root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent).toContain('角色不会改变')
    expect(root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent).not.toContain('已撤销权限')
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('现场模板'))
    expect(api.bodies.filter((body) => (
      typeof body.clientOperationId === 'string'
      && (body.action as { kind?: string } | undefined)?.kind === 'template.apply'
    ))).toHaveLength(1)
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(4)
  })

  it('keeps a late preview off the next member and rereads a pending operation with GET', async () => {
    let releasePreview: (() => void) | undefined
    const holdPreview = new Promise<void>((resolve) => { releasePreview = resolve })
    const late = createPermissionApi()
    const original = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/authorization-operations/preview')) await holdPreview
      if (!original) throw new Error('missing fetch mock')
      return original(input, init)
    })
    const lateRoot = mountView()
    await chooseListedUser(lateRoot, 'Alpha')
    await waitForCondition(() => Boolean(lateRoot.querySelector('[data-testid="permission-select"]')))
    await selectPermission(lateRoot, 'crm:read')
    ;(lateRoot.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(lateRoot.querySelector('[data-testid="permission-mutation-dialog"]')))
    clickNamedUser(lateRoot, 'Bravo')
    await waitForCondition(() => (lateRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    releasePreview?.()
    await flushUi(6)
    expect(lateRoot.querySelector('[data-testid="permission-operation-ready"]')).toBeNull()
    expect(lateRoot.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').not.toContain('crm:read')
    expect(late.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toEqual([])
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const pending = createPermissionApi({ settleOnLookup: true })
    const pendingRoot = mountView()
    await chooseListedUser(pendingRoot, 'Alpha')
    await waitForCondition(() => Boolean(pendingRoot.querySelector('[data-testid="permission-select"]')))
    await selectPermission(pendingRoot, 'crm:read')
    ;(pendingRoot.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(pendingRoot)
    await waitForCondition(() => Boolean(pendingRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    const posts = pending.calls.filter((call) => call.startsWith('POST'))
    expect(posts.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    ;(pendingRoot.querySelector('[data-testid="permission-unconfirmed-refresh"]') as HTMLButtonElement).click()
    await waitForCondition(() => pending.calls.some((call) => call.startsWith('GET /api/admin/authorization-operations/')))
    await waitForCondition(() => (pendingRoot.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('直接授予'))
    expect(pending.calls.filter((call) => call.startsWith('POST'))).toEqual(posts)
    expect(pending.state['user-1'].direct).toContain('crm:read')
  })

  it('shows an unknown source from the preview and ignores a second confirm click', async () => {
    const api = createPermissionApi({ unknownImpact: true })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || '').includes('来源不明'))
    const summary = root.querySelector('[data-testid="permission-mutation-summary"]')?.textContent || ''
    expect(summary).toContain('仍保留')
    expect(summary).not.toContain('已撤销权限')
    const confirm = root.querySelector('[data-testid="permission-mutation-confirm"]') as HTMLButtonElement
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-operation-ready"]')))
    confirm.click()
    confirm.click()
    await waitForCondition(() => (root.querySelector('[data-testid="permission-action-feedback"]')?.textContent || '').includes('crm:read'))
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
  })

  it('verifies an already held template no-op and lets the next action preview', async () => {
    const api = createPermissionApi({
      withTemplate: true,
      templatePermissions: ['workflow:read'],
      templateSourceChanged: false,
      directByUser: { 'user-1': ['workflow:read'] },
    })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="apply-permission-template-button"]')))
    const templateSelect = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('现场模板')) as HTMLSelectElement
    templateSelect.value = 'tpl-1'
    templateSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="apply-permission-template-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('现场模板'))
    const commit = api.bodies.find((body) => (
      typeof body.clientOperationId === 'string' && (body.action as { kind?: string }).kind === 'template.apply'
    )) as { clientOperationId?: string; reason?: string }
    expect(commit?.reason).toBe('核对授权')
    const stored = sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || ''
    expect(stored).not.toContain(commit?.clientOperationId || 'missing-operation')
    expect(stored).not.toContain('核对授权')
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    const previews = api.calls.filter((call) => call === 'POST /api/admin/authorization-operations/preview')
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => api.calls.filter((call) => call === 'POST /api/admin/authorization-operations/preview').length === previews.length + 1)
    expect(api.calls.filter((call) => call === 'POST /api/admin/authorization-operations')).toHaveLength(1)
    expect(api.calls.some((call) => (
      call === 'POST /api/permissions/grant'
      || call === 'POST /api/admin/permission-templates/apply'
    ))).toBe(false)
  })

  it('recovers a preseeded template receipt with GET only and leaves a role receipt held', async () => {
    const templateOperationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const emptyImpact = {
      admissionChanges: [],
      scopeCleanup: [],
      effectiveBefore: [],
      effectiveAfter: [],
      retainedOtherGrants: [],
      warnings: [],
    }
    const templateApi = createPermissionApi({
      withTemplate: true,
      templatePermissions: ['workflow:read'],
      directByUser: { 'user-1': ['workflow:read'] },
      seededReceipts: {
        [templateOperationId]: {
          status: 'committed',
          clientOperationId: templateOperationId,
          receipt: {
            targetUserId: 'user-1',
            action: { kind: 'template.apply', templateId: 'tpl-1' },
            impact: {
              ...emptyImpact,
              sourceChanges: [{ source: 'direct', id: 'workflow:read', operation: 'assign', changed: false }],
            },
            resultVersion: 'perm-result-1',
          },
        },
      },
    })
    const templateRoot = mountView({ targetId: 'user-1', clientOperationId: templateOperationId })
    await chooseListedUser(templateRoot, 'Alpha')
    await waitForCondition(() => templateApi.calls.includes(`GET /api/admin/authorization-operations/${templateOperationId}`))
    await waitForCondition(() => (templateRoot.querySelector('.permission-admin__status')?.textContent || '').includes('现场模板'))
    expect(templateApi.calls.filter((call) => call.startsWith('POST'))).toEqual([])
    const templateStored = sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || ''
    expect(templateStored).not.toContain(templateOperationId)
    expect(templateStored).not.toContain('reason')
    expect(templateRoot.querySelector('[data-testid="permission-operation-recovery"]')).toBeNull()
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()

    const roleOperationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const roleApi = createPermissionApi({
      seededReceipts: {
        [roleOperationId]: {
          status: 'committed',
          clientOperationId: roleOperationId,
          receipt: {
            targetUserId: 'user-1',
            action: { kind: 'role.assign', roleId: 'role-1' },
            impact: {
              ...emptyImpact,
              sourceChanges: [{ source: 'role', id: 'role-1', operation: 'assign', changed: true }],
            },
            resultVersion: 'perm-result-1',
          },
        },
      },
    })
    const roleRoot = mountView({ targetId: 'user-1', clientOperationId: roleOperationId })
    await chooseListedUser(roleRoot, 'Alpha')
    await waitForCondition(() => (roleRoot.querySelector('[data-testid="permission-operation-recovery-status"]')?.textContent || '').includes('角色或准入'))
    expect(roleApi.calls.filter((call) => call.startsWith('POST'))).toEqual([])
    expect(roleApi.calls).toContain(`GET /api/admin/authorization-operations/${roleOperationId}`)
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').toContain(roleOperationId)
    await waitForCondition(() => Boolean(roleRoot.querySelector('[data-testid="permission-select"]')))
    await selectPermission(roleRoot, 'crm:read')
    const postsBefore = roleApi.calls.filter((call) => call.startsWith('POST'))
    ;(roleRoot.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await flushUi()
    expect(roleApi.calls.filter((call) => call.startsWith('POST'))).toEqual(postsBefore)
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').toContain(roleOperationId)
    ;(roleRoot.querySelector('[data-testid="permission-operation-recovery-reread"]') as HTMLButtonElement).click()
    await flushUi()
    expect(roleApi.calls.filter((call) => call === `GET /api/admin/authorization-operations/${roleOperationId}`).length).toBeGreaterThan(1)
    expect(roleApi.calls.filter((call) => call.startsWith('POST'))).toEqual([])
    expect(sessionStorage.getItem('metasheet.adminAuthorizationOperation.pending.v1') || '').toContain(roleOperationId)
  })

  it('drops the checker result after a mutation, a refresh, and unmount', async () => {
    let releaseGrant: (() => void) | undefined
    const delayGrant = new Promise<void>((resolve) => { releaseGrant = resolve })
    const api = createPermissionApi({ checkAllowed: true, delayGrant })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(root, 'crm:read')
    await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === 'allowed')
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    expect(checkerResult(root)?.getAttribute('data-phase')).toBe('allowed')
    await confirmPermissionMutation(root)
    expect(checkerResult(root)).toBeNull()
    expect(api.checkSignals[0]?.aborted).toBe(true)
    releaseGrant?.()
    await flushUi()

    await runChecker(root, 'crm:read')
    await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === 'allowed')
    const refresh = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('刷新'))
    refresh?.click()
    await flushUi()
    expect(checkerResult(root)).toBeNull()

    let releaseCheck: (() => void) | undefined
    const delayCheck = new Promise<void>((resolve) => { releaseCheck = resolve })
    app?.unmount()
    container?.remove()
    app = null
    container = null
    apiFetchMock.mockReset()
    const held = createPermissionApi({ delayCheck, checkAllowed: true })
    const heldRoot = mountView()
    await chooseListedUser(heldRoot, 'Alpha')
    await waitForCondition(() => Boolean(heldRoot.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(heldRoot, 'crm:read')
    await waitForCondition(() => checkerResult(heldRoot)?.getAttribute('data-phase') === 'pending')
    expect(held.checkSignals[0]?.aborted).toBe(false)
    app?.unmount()
    expect(held.checkSignals[0]?.aborted).toBe(true)
    releaseCheck?.()
    await flushUi()
  })

  it('points object permissions at the multitable workbench without a sheet id', async () => {
    createPermissionApi()
    const root = mountView()
    await waitForCondition(() => (root.textContent || '').includes('打开多维表'))
    const link = root.querySelector('[data-testid="permission-multitable-workbench-link"]') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/multitable')
    const note = root.querySelector('[data-testid="permission-object-permissions"]')?.textContent || ''
    expect(note).toContain('权限管理')
    expect(note).toContain('工具栏')
    expect(note).toContain('字段权限')
    expect(note).toContain('记录详情')
    expect(note).not.toContain('数据表编号')
    expect(note).not.toContain('全局对象')
    expect(link.getAttribute('href')).not.toMatch(/sheet|tableId|recordId/i)
  })

  function businessPayload(
    policyId: string,
    result: 'allow' | 'deny' | 'unknown',
    layer: 'business_guard' | 'resource_visibility' | 'resource_context' = 'business_guard',
  ) {
    return {
      policyId,
      result,
      layers: [{ layer, result }],
      evaluatedAt: '2026-11-17T00:00:00.000Z',
      semantics: 'guard_snapshot',
    }
  }

  async function openBusinessCheck(root: HTMLElement): Promise<void> {
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-check-mode-business"]')))
    ;(root.querySelector('[data-testid="permission-check-mode-business"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-business-policy"]')))
  }

  async function chooseBusinessPolicy(root: HTMLElement, policyId: string): Promise<void> {
    const select = root.querySelector('[data-testid="permission-business-policy"]') as HTMLSelectElement
    select.value = policyId
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  async function fillBusinessField(root: HTMLElement, field: string, value: string): Promise<void> {
    const input = root.querySelector(`[data-testid="permission-business-${field}"]`) as HTMLInputElement
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
  }

  it('names the permission-code precheck and does not call the business check before a choice', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
    expect(root.querySelector('#permission-checker-title')?.textContent).toBe('权限码预检')
    expect(root.querySelector('[data-testid="permission-code-precheck-note"]')?.textContent).toContain('没有业务上下文')
    expect(root.querySelector('[data-testid="permission-checker-scope"]')?.textContent).toContain('这一项权限码')
    expect(root.querySelector('[data-testid="permission-business-checker"]')).toBeNull()
    expect(api.calls.some((call) => call === 'POST /api/permissions/v2/business-check')).toBe(false)
    expect(api.calls.some((call) => call === 'POST /api/permissions/check')).toBe(false)
  })

  it('posts the registered business and resource bodies for the selected member', async () => {
    const resourceIds = {
      baseId: ' base_1 ',
      sheetId: 'sheet.1',
      viewId: 'view:1',
      recordId: 'record-1',
      fieldId: 'field_1',
    }
    const cases: Array<{ policyId: string; fields: string[]; body: Record<string, unknown>; text: string }> = [
      {
        policyId: 'attendance.decision-trace',
        fields: [],
        text: '不保证业务动作成功',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'attendance.decision-trace',
          mode: 'single',
          permissions: ['attendance:read'],
        },
      },
      {
        policyId: 'approval-templates.list',
        fields: [],
        text: '不保证业务动作成功',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'approval-templates.list',
          mode: 'single',
          permissions: ['approvals:read'],
        },
      },
      {
        policyId: 'approval-templates.directory.roles',
        fields: [],
        text: '不保证业务动作成功',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'approval-templates.directory.roles',
          mode: 'any',
          permissions: ['approval-templates:manage', 'approvals:admin-templates'],
        },
      },
      {
        policyId: 'multitable.context.sheet',
        fields: ['baseId', 'sheetId'],
        text: '通过此权限检查',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'multitable.context.sheet',
          resource: { kind: 'sheet', baseId: 'base_1', sheetId: 'sheet.1' },
        },
      },
      {
        policyId: 'multitable.context.view-access',
        fields: ['baseId', 'sheetId', 'viewId'],
        text: '上下文返回的配置能力',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'multitable.context.view-access',
          resource: { kind: 'sheet', baseId: 'base_1', sheetId: 'sheet.1', viewId: 'view:1' },
        },
      },
      {
        policyId: 'multitable.record.read',
        fields: ['baseId', 'sheetId', 'recordId'],
        text: '通过此权限检查',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'multitable.record.read',
          resource: { kind: 'sheet', baseId: 'base_1', sheetId: 'sheet.1', recordId: 'record-1' },
        },
      },
      {
        policyId: 'multitable.record.field-read',
        fields: ['baseId', 'sheetId', 'recordId', 'fieldId'],
        text: '通过此权限检查',
        body: {
          subject: { kind: 'target', userId: 'user-1' },
          policyId: 'multitable.record.field-read',
          resource: { kind: 'sheet', baseId: 'base_1', sheetId: 'sheet.1', recordId: 'record-1', fieldId: 'field_1' },
        },
      },
    ]
    const api = createPermissionApi({
      businessChecks: cases.map((entry) => ({ body: businessPayload(entry.policyId, 'allow', entry.policyId.startsWith('multitable.') ? 'resource_visibility' : 'business_guard') })),
    })
    const root = mountView()
    await openBusinessCheck(root)
    for (const entry of cases) {
      await chooseBusinessPolicy(root, entry.policyId)
      for (const field of entry.fields) {
        await fillBusinessField(root, field, resourceIds[field as keyof typeof resourceIds])
      }
      const before = api.businessRawBodies.length
      ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
      await waitForCondition(() => api.businessRawBodies.length === before + 1 && root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'allow')
      const raw = api.businessRawBodies.at(-1) || ''
      const parsed = JSON.parse(raw) as Record<string, unknown>
      expect(parsed).toEqual(entry.body)
      expect(Object.keys(parsed)).toEqual(Object.keys(entry.body))
      if ('resource' in entry.body) {
        expect(Object.keys(parsed.resource as object)).toEqual(Object.keys(entry.body.resource as object))
        expect(parsed).not.toHaveProperty('mode')
        expect(parsed).not.toHaveProperty('permissions')
      } else {
        expect(Object.keys(parsed.subject as object)).toEqual(['kind', 'userId'])
        expect((parsed.permissions as string[])).toEqual((entry.body.permissions as string[]))
      }
      const detail = root.querySelector('[data-testid="permission-business-result"]')?.textContent || ''
      expect(detail).toContain('通过此权限检查')
      expect(detail).toContain(entry.text)
      if (!entry.policyId.startsWith('multitable.')) expect(detail).toContain('不保证业务动作成功')
    }
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
    expect(root.querySelector('[data-testid="permission-business-checker"]')?.querySelector('a')).toBeNull()
  })

  it('keeps an unknown, missing, forbidden, unavailable, or malformed business check from the old precheck', async () => {
    const cases: Array<{ status: number; body: unknown; phase: string; text: string }> = [
      { status: 200, body: businessPayload('attendance.decision-trace', 'unknown'), phase: 'unknown', text: '无法判定' },
      { status: 404, body: businessPayload('attendance.decision-trace', 'allow'), phase: 'missing', text: '没有' },
      { status: 403, body: businessPayload('attendance.decision-trace', 'allow'), phase: 'forbidden', text: '没有权限' },
      { status: 503, body: { result: 'allow', allowed: true }, phase: 'unavailable', text: '暂时不可用' },
      { status: 200, body: { policyId: 'attendance.decision-trace', result: 'allow', allowed: true, permissions: ['attendance:read'] }, phase: 'error', text: '无法核对' },
    ]
    for (const entry of cases) {
      const api = createPermissionApi({ businessChecks: [{ status: entry.status, body: entry.body }] })
      const root = mountView()
      await openBusinessCheck(root)
      await chooseBusinessPolicy(root, 'attendance.decision-trace')
      ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
      await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === entry.phase)
      const detail = root.querySelector('[data-testid="permission-business-result"]')?.textContent || ''
      expect(detail).toContain(entry.text)
      expect(detail).toContain('本次没有结论')
      expect(detail).not.toContain('通过此权限检查')
      expect(detail).not.toContain('允许')
      expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
      expect(api.calls.filter((call) => call === 'POST /api/permissions/v2/business-check')).toEqual(['POST /api/permissions/v2/business-check'])
      app?.unmount()
      container?.remove()
      app = null
      container = null
      apiFetchMock.mockReset()
    }
  })

  it('still runs the permission-code precheck after a business check cannot decide', async () => {
    const api = createPermissionApi({
      checkAllowed: true,
      businessChecks: [{ body: businessPayload('approval-templates.list', 'unknown') }],
    })
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'approval-templates.list')
    ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'unknown')
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
    ;(root.querySelector('[data-testid="permission-check-mode-code"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-checker-run"]')))
    await runChecker(root, 'crm:read')
    await waitForCondition(() => checkerResult(root)?.getAttribute('data-phase') === 'allowed')
    expect(api.bodies.at(-1)).toEqual({ userId: 'user-1', permission: 'crm:read' })
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual(['POST /api/permissions/check'])
    expect(api.calls.filter((call) => call === 'POST /api/permissions/v2/business-check')).toEqual(['POST /api/permissions/v2/business-check'])
  })

  it('drops a late business result when the selected member changes', async () => {
    let releaseCheck: (() => void) | undefined
    const wait = new Promise<void>((resolve) => { releaseCheck = resolve })
    const api = createPermissionApi({
      businessChecks: [{ wait, body: businessPayload('attendance.decision-trace', 'allow') }],
    })
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'attendance.decision-trace')
    ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'pending')
    clickNamedUser(root, 'Bravo')
    await waitForCondition(() => (root.querySelector('[data-testid="permission-direct-section"]')?.textContent || '').includes('workflow:read'))
    expect(root.querySelector('[data-testid="permission-business-result"]')).toBeNull()
    releaseCheck?.()
    await flushUi(8)
    expect(root.querySelector('[data-testid="permission-business-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="permission-business-checker"]')?.textContent || '').not.toContain('通过此权限检查')
    expect(api.calls.filter((call) => call === 'POST /api/permissions/v2/business-check')).toEqual(['POST /api/permissions/v2/business-check'])
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
  })

  it('drops a late business result when the resource id changes', async () => {
    let releaseCheck: (() => void) | undefined
    const wait = new Promise<void>((resolve) => { releaseCheck = resolve })
    const api = createPermissionApi({
      businessChecks: [{ wait, body: businessPayload('multitable.context.sheet', 'allow', 'resource_visibility') }],
    })
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'multitable.context.sheet')
    await fillBusinessField(root, 'baseId', 'base_1')
    await fillBusinessField(root, 'sheetId', 'sheet.1')
    ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'pending')
    await fillBusinessField(root, 'sheetId', 'sheet-2')
    expect(root.querySelector('[data-testid="permission-business-result"]')).toBeNull()
    releaseCheck?.()
    await flushUi(8)
    expect(root.querySelector('[data-testid="permission-business-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="permission-business-checker"]')?.textContent || '').not.toContain('通过此权限检查')
    expect(api.businessRawBodies).toHaveLength(1)
    expect(JSON.parse(api.businessRawBodies[0])).toEqual({
      subject: { kind: 'target', userId: 'user-1' },
      policyId: 'multitable.context.sheet',
      resource: { kind: 'sheet', baseId: 'base_1', sheetId: 'sheet.1' },
    })
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
  })

  it('drops the first business result when the same check is retried', async () => {
    let releaseFirst: (() => void) | undefined
    let releaseSecond: (() => void) | undefined
    const first = new Promise<void>((resolve) => { releaseFirst = resolve })
    const second = new Promise<void>((resolve) => { releaseSecond = resolve })
    const api = createPermissionApi({
      businessChecks: [
        { wait: first, body: businessPayload('attendance.decision-trace', 'allow') },
        { wait: second, body: businessPayload('attendance.decision-trace', 'deny') },
      ],
    })
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'attendance.decision-trace')
    const button = root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement
    button.click()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'pending')
    button.click()
    await waitForCondition(() => api.businessRawBodies.length === 2)
    releaseFirst?.()
    await flushUi(8)
    expect(root.querySelector('[data-testid="permission-business-result"]')?.textContent || '').not.toContain('通过此权限检查')
    releaseSecond?.()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'deny')
    const detail = root.querySelector('[data-testid="permission-business-result"]')?.textContent || ''
    expect(detail).toContain('没有通过')
    expect(detail).not.toContain('通过此权限检查')
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
  })

  it('does not submit a resource check until every required id is usable', async () => {
    const api = createPermissionApi()
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'multitable.record.read')
    const button = root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(root.querySelector('[data-testid="permission-business-id-issue"]')?.textContent).toContain('全部标识')
    button.click()
    await flushUi()
    await fillBusinessField(root, 'baseId', 'base_1')
    await fillBusinessField(root, 'sheetId', '   ')
    expect(button.disabled).toBe(true)
    button.click()
    await flushUi()
    await fillBusinessField(root, 'sheetId', 'sheet/1')
    await fillBusinessField(root, 'recordId', 'record-1')
    expect(button.disabled).toBe(true)
    const issue = root.querySelector('[data-testid="permission-business-id-issue"]')?.textContent || ''
    expect(issue).toContain('不符合格式')
    expect(issue).not.toContain('sheet/1')
    expect(root.querySelector('[data-testid="permission-business-checker"]')?.innerHTML || '').not.toMatch(/href=/i)
    button.click()
    await flushUi()
    expect(api.calls.filter((call) => call === 'POST /api/permissions/v2/business-check')).toEqual([])
    expect(root.querySelector('[data-testid="permission-business-note"]')).toBeNull()
    await chooseBusinessPolicy(root, 'multitable.context.view-access')
    expect(root.querySelector('[data-testid="permission-business-note"]')?.textContent).toContain('上下文返回的配置能力')
    expect(root.querySelector('[data-testid="permission-business-recordId"]')).toBeNull()
  })

  it('reports a thrown business check as no conclusion and does not call the old precheck', async () => {
    const api = createPermissionApi({
      businessChecks: [{ throwError: true }],
    })
    const root = mountView()
    await openBusinessCheck(root)
    await chooseBusinessPolicy(root, 'attendance.decision-trace')
    ;(root.querySelector('[data-testid="permission-business-run"]') as HTMLButtonElement).click()
    await waitForCondition(() => root.querySelector('[data-testid="permission-business-result"]')?.getAttribute('data-phase') === 'error')
    const detail = root.querySelector('[data-testid="permission-business-result"]')?.textContent || ''
    expect(detail).toContain('检查失败')
    expect(detail).toContain('本次没有结论')
    expect(detail).not.toContain('通过此权限检查')
    expect(detail).not.toContain('允许')
    expect(api.calls.filter((call) => call === 'POST /api/permissions/check')).toEqual([])
    expect(api.calls.filter((call) => call === 'POST /api/permissions/v2/business-check')).toEqual(['POST /api/permissions/v2/business-check'])
  })

  it('shows a configured capacity refusal for a direct grant 503 and does not mark a reread', async () => {
    createPermissionApi({
      grantStatus: 503,
      grantBody: {
        error: {
          code: 'USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED',
          message: 'Batch capacity is not configured',
        },
      },
    })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('系统尚未配置批量操作的容量上限'))
    expect(root.querySelector('.permission-admin__status')?.textContent?.trim()).toBe('系统尚未配置批量操作的容量上限，此操作暂不可用，重试不会成功。请联系系统管理员。')
    expect(root.querySelector('.permission-admin__status')?.textContent).not.toContain('写入结果未确认')
    expect(root.querySelector('.permission-admin__status')?.textContent).not.toContain('Batch capacity is not configured')
    expect(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')).toBeNull()
    expect(root.querySelector('[data-testid="permission-operation-recovery-reread"]')).toBeNull()
  })

  it('shows the retry sentence when a permission preview is busy', async () => {
    createPermissionApi({
      previewStatus: 409,
      previewBody: {
        error: { code: 'USER_ACCESS_BUSY', message: 'account is busy' },
      },
    })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => (root.querySelector('.permission-admin__status')?.textContent || '').includes('请稍后重试'))
    expect(root.querySelector('.permission-admin__status')?.textContent?.trim()).toBe('相关账号正在处理另一项变更，请稍后重试。')
    expect(root.querySelector('.permission-admin__status')?.textContent).not.toContain('account is busy')
    expect(root.querySelector('.permission-admin__status')?.textContent).not.toContain('还不能确认')
    expect(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')).toBeNull()
  })

  it('still marks a reread when a direct grant result is outcome unknown', async () => {
    createPermissionApi({
      grantStatus: 503,
      grantBody: {
        error: { code: 'USER_ACCESS_OUTCOME_UNKNOWN', message: 'outcome unknown' },
      },
    })
    const root = mountView()
    await chooseListedUser(root, 'Alpha')
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-select"]')))
    await selectPermission(root, 'crm:read')
    ;(root.querySelector('[data-testid="grant-permission-button"]') as HTMLButtonElement).click()
    await confirmPermissionMutation(root)
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')))
    expect(root.querySelector('.permission-admin__status')?.textContent?.trim()).toBe('操作结果未确认，可能已经生效。请先刷新页面核对，再决定是否重试。')
    expect(root.querySelector('.permission-admin__status')?.textContent).not.toContain('写入结果未确认')
    expect(root.querySelector('[data-testid="permission-unconfirmed-refresh"]')).not.toBeNull()
  })

  it('wires this spec into the required web lane', () => {
    const script = readFileSync(resolve(join(__dirname, '..', 'scripts', 'run-required-web-tests.sh')), 'utf8')
    expect(script).toContain('permissionManagementView')
  })
})
