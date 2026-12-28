import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createYidaBindingResolver } from '../../src/integration/yida-effective-binding'
import { YIDA_INITIALIZATION_LOCK_NS } from '../../src/integration/yida-initialization-bootstrap'
import * as ownerIdentity from '../../src/integration/yida-owner-identity'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE } from '../utils/yida-subject-version'

const actor = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const context = { tenantId: actor.tenantId, workspaceId: null, ownerId: actor.actorId }
const identity = { tenantId: actor.tenantId, workspaceId: null, fixedOwnerId: context.ownerId, actingUserId: actor.actorId }
const refused = (result: Promise<unknown>) => expect(result).rejects.toThrow('YIDA_BINDING_UNAVAILABLE')

// Exercise the actual live actor check over synthetic query results. The isolated PG test uses the native verifier.
function fixture() {
  const anchor = { slot: 1, command_id: randomUUID(), owner_id: context.ownerId, tenant_id: context.tenantId, workspace_id: null }
  const first = { ...anchor, target_ref: randomUUID(), operation_id: randomUUID(), credential_ref: randomUUID(), credential_generation: 1 }
  const extra = { ...first, slot: 2, command_id: randomUUID(), target_ref: randomUUID(), operation_id: randomUUID(), credential_ref: randomUUID() }
  const receipts = [first, extra]
  const targets = receipts.map(row => ({ ...context, slot: row.slot, targetRef: row.target_ref, draftTargetRef: randomUUID(),
    operationId: row.operation_id, credentialRef: row.credential_ref, credentialGeneration: 1, evidenceVersion: 1 as const }))
  const state = { admin: true, isolation: 'read committed', anchored: true, member: false, direct: false }
  const sql: string[] = []
  const trx: Queryable = { async query(text, params) {
    sql.push(text)
    let rows: Record<string, unknown>[] = []
    if (text.includes('transaction_isolation')) rows = [{ isolation: state.isolation }]
    else if (text === YIDA_SUBJECT_ENSURE) rows = []
    else if (text === YIDA_SUBJECT_SHARE) rows = [{ subject_id: params?.[0], version: '1' }]
    else if (text.includes('pg_current_xact_id')) rows = [{ xid: 'same-transaction' }]
    else if (text.includes('FROM user_roles')) rows = state.member ? [{ role_id: 'yida_members' }] : []
    else if (text.includes('FROM role_permissions')) {
      expect(params).toEqual([state.member ? ['yida_members'] : []])
      if (state.member) rows = [{ role_id: 'yida_members', permission_code: 'admin:yida-operate' }]
    } else if (text.includes('FROM user_permissions')) rows = state.direct ? [{ permission_code: 'admin:yida-operate' }] : []
    else if (text.includes('FROM users')) rows = [{ id: params?.[0], is_active: true, activation_status: 'activated',
      role: state.admin ? 'admin' : 'user', permissions: state.direct ? ['admin:yida-operate'] : [] }]
    else if (text.includes('FROM user_orgs')) rows = [{ user_id: params?.[0], org_id: params?.[1], is_active: true }]
    else if (text.includes('pg_advisory_xact_lock(')) expect(params).toEqual([YIDA_INITIALIZATION_LOCK_NS, 1])
    else if (text.includes('FROM integration_yida_initialization_anchor')) rows = state.anchored ? [anchor] : []
    else if (text.includes('FROM integration_yida_initializations')) rows = receipts.filter(row => row.slot === 1)
    else if (text.includes('FROM integration_yida_target_registrations')) rows = receipts.filter(row => row.slot > 1)
    else if (!text.includes('FROM user_namespace_admissions')) throw new Error('unexpected SQL')
    return { rows, rowCount: rows.length }
  } }
  const verify = vi.fn(async (_trx: Queryable, _context: typeof context, ref: string) => targets.find(row => row.targetRef === ref)!)
  const resolve = createYidaBindingResolver(verify)
  return { anchor, first, extra, receipts, targets, state, sql, trx, verify, resolve }
}

describe('private effective YiDa binding', () => {
  it('keeps equality, query count and lock order unless the switch is exactly true', async () => {
    const operator = { ...actor, actorId: 'synthetic-operator' }
    const inspect = { kind: 'anchor' } as const
    let baseline: string[] | undefined
    try {
      for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'true ', 'true']) {
        vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', value)
        const f = fixture()
        f.state.member = true
        await f.resolve(f.trx, actor, inspect, 'inspect')
        baseline ??= [...f.sql]
        expect(f.sql).toEqual(baseline)
        expect(f.sql).toHaveLength(13)
        expect(f.sql.slice(0, 2)).toEqual([YIDA_SUBJECT_ENSURE, YIDA_SUBJECT_SHARE])
        expect(f.sql.filter(sql => sql.includes('FOR SHARE')).map(sql => /FROM (\w+)/u.exec(sql)?.[1]))
          .toEqual(['subject_authorization_versions', 'user_roles', 'role_permissions', 'user_permissions', 'users', 'user_orgs', 'user_namespace_admissions'])
        f.sql.length = 0
        const result = f.resolve(f.trx, operator, inspect, 'inspect')
        if (value === 'true') await expect(result).resolves.toMatchObject({ ...identity, actingUserId: operator.actorId })
        else await refused(result)
        expect(f.sql).toEqual(baseline)
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('requires a locked role even for the registered platform admin with direct and legacy grants', async () => {
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    try {
      const f = fixture()
      f.state.direct = true
      await refused(f.resolve(f.trx, actor, { kind: 'first' }, 'use'))
      expect(f.verify).not.toHaveBeenCalled()
      f.state.member = true
      const proof = await ownerIdentity.lockYidaOperator(f.trx, actor)
      expect(ownerIdentity.resolveYidaIdentity({ ...f.trx }, actor, f.anchor, proof)).toBeNull()
      expect(ownerIdentity.resolveYidaIdentity(f.trx, { ...actor, actorId: 'another' }, f.anchor, proof)).toBeNull()
      expect(ownerIdentity.resolveYidaIdentity(f.trx, actor, f.anchor, proof)).toMatchObject({ fixedOwnerId: actor.actorId })
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps the registration and verifier scope separate from the operator of a binding', async () => {
    const f = fixture()
    const operator = { ...actor, actorId: 'synthetic-operator' }
    const split = { tenantId: actor.tenantId, fixedOwnerId: actor.actorId, operatorId: operator.actorId }
    expect(ownerIdentity.resolveYidaIdentity(f.trx, actor, f.anchor)).toEqual({ ...split, operatorId: actor.actorId })
    expect(ownerIdentity.resolveYidaIdentity(f.trx, operator, f.anchor)).toBeNull()
    expect(ownerIdentity.resolveYidaIdentity(null, actor, f.anchor)).toBeNull()
    vi.stubEnv('INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'true')
    f.state.member = true
    const query = vi.spyOn(f.trx, 'query')
    try {
      const result = await f.resolve(f.trx, operator, { kind: 'first' }, 'use')
      expect(result).toMatchObject({ ...identity, actingUserId: operator.actorId })
      expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM users'), [operator.actorId])
      expect(f.verify).toHaveBeenCalledWith(f.trx, context, f.first.target_ref)
    } finally { vi.unstubAllEnvs() }
  })

  it('authorizes before the initialization barrier and inspects the anchor without a target', async () => {
    const f = fixture()
    f.receipts.length = 0
    const result = await f.resolve(f.trx, actor, { kind: 'anchor' }, 'inspect')
    expect(result).toEqual({ kind: 'anchor', ...identity })
    expect(Object.isFrozen(result)).toBe(true)
    expect(f.sql.at(-2)).toContain('pg_advisory_xact_lock(')
    expect(f.sql.at(-1)).toContain('integration_yida_initialization_anchor')
    await refused(f.resolve(f.trx, actor, { kind: 'anchor' }, 'use'))
    expect(f.verify).not.toHaveBeenCalled()
  })

  it('captures the actor and selector before awaiting authority and projects only frozen receipt and target metadata', async () => {
    const f = fixture(), caller = { ...actor }, selector = { kind: 'target' as const, targetRef: f.extra.target_ref }
    const pending = f.resolve(f.trx, caller, selector, 'use')
    caller.actorId = 'changed'
    selector.targetRef = f.first.target_ref
    const result = await pending
    expect(f.verify).toHaveBeenCalledWith(f.trx, context, f.extra.target_ref)
    expect(result).toEqual({ ...identity, kind: 'target', slot: 2, targetRef: f.extra.target_ref,
      draftTargetRef: f.targets[1].draftTargetRef, credentialRef: f.extra.credential_ref, credentialGeneration: 1,
      evidenceStatus: 'current', evidence: { version: 1, commandId: f.extra.command_id, operationId: f.extra.operation_id } })
    expect(Object.isFrozen(result) && result.kind === 'target' && Object.isFrozen(result.evidence)).toBe(true)
    const first = await f.resolve(f.trx, actor, { kind: 'first' }, 'inspect')
    expect(first).toMatchObject({ slot: 1, targetRef: f.first.target_ref })
    expect(await f.resolve(f.trx, actor, { kind: 'target', targetRef: f.first.target_ref }, 'use')).toEqual(first)
    expect(f.sql.every(statement => statement === YIDA_SUBJECT_ENSURE || /^SELECT\b/u.test(statement))).toBe(true)
  })

  it('refuses another live admin, alternate membership, lost admin, wrong isolation and absent anchor before verification', async () => {
    const f = fixture(), first = { kind: 'first' } as const
    await refused(f.resolve(f.trx, { ...actor, actorId: 'second-admin' }, first, 'use'))
    await refused(f.resolve(f.trx, { ...actor, tenantId: 'second-tenant' }, first, 'use'))
    f.state.admin = false
    await refused(f.resolve(f.trx, actor, first, 'use'))
    f.state.admin = true
    f.state.isolation = 'serializable'
    await refused(f.resolve(f.trx, actor, first, 'use'))
    f.state.isolation = 'read committed'
    f.state.anchored = false
    await refused(f.resolve(f.trx, actor, first, 'use'))
    expect(f.verify).not.toHaveBeenCalled()
  })

  it('never selects slot one by default for malformed or unknown explicit targets or caller overrides', async () => {
    const f = fixture()
    for (const selector of [{ kind: 'target' }, { kind: 'target', targetRef: randomUUID() }, { kind: 'unknown' },
      { kind: 'first', targetRef: f.extra.target_ref }, { kind: 'first', credentialGeneration: 1 }, { kind: 'first', ownerId: actor.actorId }]) {
      await refused(f.resolve(f.trx, actor, selector as Parameters<typeof f.resolve>[2], 'use'))
    }
    expect(f.verify).not.toHaveBeenCalled()
  })

  it('requires the correct receipt and command for each slot', async () => {
    const f = fixture(), named = { kind: 'target' as const, targetRef: f.extra.target_ref }
    f.extra.command_id = f.anchor.command_id
    await refused(f.resolve(f.trx, actor, named, 'use'))
    f.receipts.pop()
    await refused(f.resolve(f.trx, actor, named, 'inspect'))
    f.first.command_id = randomUUID()
    await refused(f.resolve(f.trx, actor, { kind: 'first' }, 'use'))
    f.receipts.pop()
    await refused(f.resolve(f.trx, actor, { kind: 'first' }, 'inspect'))
  })

  it('uses the verified generation for either slot while keeping the registration receipt and identities', async () => {
    for (const slot of [1, 2]) {
      const f = fixture(), receipt = f.receipts[slot - 1]
      const selector = slot === 1 ? { kind: 'first' as const } : { kind: 'target' as const, targetRef: receipt.target_ref }
      const initial = await f.resolve(f.trx, actor, selector, 'inspect')
      for (const credentialGeneration of [2, 3]) {
        const verified = { ...f.targets[slot - 1], credentialGeneration, reanchorCommandId: randomUUID() }
        f.verify.mockResolvedValueOnce(verified)
        const result = await f.resolve(f.trx, actor, selector, 'use')
        expect(result).toEqual({ ...initial, credentialGeneration })
        expect(result).toMatchObject({ ...identity, evidence: { commandId: receipt.command_id } })
      }
      receipt.credential_generation = 2
      await refused(f.resolve(f.trx, actor, selector, 'use'))
      expect(f.verify).toHaveBeenCalledTimes(3)
    }
  })

  it('requires a valid chain head exactly for later generations and rejects malformed verifier results', async () => {
    const f = fixture(), selector = { kind: 'target' as const, targetRef: f.extra.target_ref }
    const head = { ...f.targets[1], credentialGeneration: 3, reanchorCommandId: randomUUID() }
    for (const patch of [{ reanchorCommandId: undefined }, { reanchorCommandId: 'unknown' }, { ownerId: 'other' },
      { credentialRef: f.first.credential_ref }, { targetRef: f.first.target_ref }, { unknown: true },
      ...[0, 1, 1.5, NaN, 2147483648, '2'].map(credentialGeneration => ({ credentialGeneration }))]) {
      f.verify.mockResolvedValueOnce(Object.assign({ ...head }, patch))
      await refused(f.resolve(f.trx, actor, selector, 'use'))
    }
    let reads = 0
    f.verify.mockResolvedValueOnce(Object.defineProperty({ ...head }, 'reanchorCommandId', {
      get() { reads++; return head.reanchorCommandId },
    }))
    await refused(f.resolve(f.trx, actor, selector, 'inspect'))
    expect(reads).toBe(0)
  })

  it('checks the receipt tuple against the sealed scope and generation and closes verifier errors', async () => {
    for (const patch of [{ slot: 1 }, { ownerId: 'another' }, { tenantId: 'another' }, { workspaceId: 'another' },
      { operationId: randomUUID() }, { targetRef: randomUUID() }, { credentialRef: randomUUID() }, { credentialGeneration: 2 },
      { evidenceVersion: 2 }, { draftTargetRef: '' }]) {
      const f = fixture()
      f.verify.mockResolvedValueOnce(Object.assign({ ...f.targets[1] }, patch))
      await refused(f.resolve(f.trx, actor, { kind: 'target', targetRef: f.extra.target_ref }, 'use'))
    }
    const f = fixture()
    f.verify.mockRejectedValueOnce(new Error('PRIVATE_CANARY'))
    await refused(f.resolve(f.trx, actor, { kind: 'first' }, 'inspect'))
  })
})
