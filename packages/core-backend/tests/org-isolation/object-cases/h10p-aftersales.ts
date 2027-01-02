/**
 * MO-H10-P (MX-42): the after-sales routes that read or write an installation, its settings or a refund approval. None
 * but the last names an object in its path: what has to hold is that each organization is shown, and writes, its own.
 */
import type { MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import type { Row } from '../entry-points/sealed-writes'
import { creatorOf } from '../entry-points/sealed-writes'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'
import {
  install, nameOf, projectOf, seedRefundApproval, seedTicket, sideOf, type Side,
} from './h10p-aftersales-setup'

/** What tells the two installations apart: a rule that each switched off, and the administrator's refund policy. */
const SWITCHED_OFF: Record<Side, string> = { a: 'sla-watcher', b: 'service-record-notify' }
const ADMIN_POLICY: Record<Side, readonly [visibility: string, editability: string]> = {
  a: ['visible', 'readonly'], b: ['hidden', 'readonly'],
}

const ready = new WeakMap<MultiOrgFixture, Promise<void>>()
/** Both organizations, always: a refusal to `b` says nothing while `b` has no installation of its own. */
function installations(fx: MultiOrgFixture): Promise<void> {
  const make = async (): Promise<void> => {
    for (const side of ['a', 'b'] as const) {
      await install(fx, side)
      // Written straight to the rows, so that the setup does not run through the routes that are asked about.
      const rule = await fx.db.query(`UPDATE plugin_automation_rule_registry SET enabled = FALSE
        WHERE tenant_id = $1 AND rule_id = $2`, [fx.orgs[side], SWITCHED_OFF[side]])
      const policy = await fx.db.query(`UPDATE plugin_field_policy_registry SET visibility = $2, editability = $3
        WHERE tenant_id = $1 AND role_slug = 'admin'`, [fx.orgs[side], ...ADMIN_POLICY[side]])
      if (rule.rowCount !== 1 || policy.rowCount !== 1) throw new Error(`no settings to mark for ${side}: ${rule.rowCount} ${policy.rowCount}`)
    }
  }
  const found = ready.get(fx) ?? make()
  ready.set(fx, found)
  return found
}

const settings = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  await installations(fx)
  const side = sideOf(set)
  return {
    orgRow: fx.orgs[side], asProject: projectOf(fx, side), asName: nameOf(fx, side), asRule: SWITCHED_OFF[side],
    // The moved person is no administrator: their answer is the default in either organization, and only the
    // project it is about tells the two apart.
    ...(set === 'mover' ? {} : { asPolicy: ADMIN_POLICY[side].join('/') }),
  }
}

/** A member is turned away for being no administrator, which says nothing about the organization. */
const ADMINS_ONLY: Pick<ObjectRead, 'leaks' | 'actors'> = {
  leaks: ['b', 'injected', 'admin'], actors: { b: 'bAdmin', injected: 'bAdmin' },
}

const reads: Record<string, ObjectRead> = {
  'GET /api/after-sales/projects/current': {
    objects: settings,
    shows: (reply, objects) => reply.data?.data?.projectId === objects.ids.asProject && reply.data.data.displayName === objects.ids.asName,
  },
  'GET /api/after-sales/field-policies': {
    objects: settings,
    // Every member's answer is the same in both organizations; the administrators' differ.
    actors: { b: 'bAdmin', injected: 'bAdmin' },
    shows: (reply, objects) => {
      const policy = reply.data?.data?.fields?.serviceTicket?.refundAmount
      return reply.data?.data?.projectId === objects.ids.asProject
        && (!objects.ids.asPolicy || `${policy?.visibility}/${policy?.editability}` === objects.ids.asPolicy)
    },
  },
  'GET /api/after-sales/runtime-admin': {
    ...ADMINS_ONLY,
    objects: settings,
    shows: (reply, objects) => {
      const off = (reply.data?.data?.automations ?? []).filter((rule: Row) => rule.enabled === false).map((rule: Row) => rule.id)
      return reply.data?.data?.projectId === objects.ids.asProject && off.join() === objects.ids.asRule
    },
  },
  'GET /api/after-sales/tickets/:ticketId/refund-approval': {
    objects: async (fx, set) => {
      await installations(fx)
      const label = `${fx.objects[set].marker}-refund`
      const creator = fx.users[creatorOf(set)]
      const ticket = await seedTicket(fx, sideOf(set), label, { refundAmount: 5, refundStatus: 'pending' })
      await seedRefundApproval(fx, sideOf(set), ticket, label, creator)
      return { asTicket: ticket }
    },
    url: (_fx, _set, objects) => ({ url: `/api/after-sales/tickets/${objects.ids.asTicket}/refund-approval`, byId: true }),
    shows: (reply, objects) => reply.data?.data?.approval?.subject?.ticketId === objects.ids.asTicket
      && reply.data.data.approval.status === 'pending',
  },
}

const ofTenant = (table: string): string => `SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.tenant_id = $1`

/** A write on the caller's own installation: the other one can only be named beside it. */
const onOwnInstallation = (write: Pick<ObjectWrite, 'state' | 'shows' | 'body' | 'rank'>): ObjectWrite => ({
  names: 'nothing', owner: 'aAdmin', actors: { b: 'bAdmin' }, leaks: ['b', 'admin'], objects: settings,
  prepare: fx => installations(fx),
  ...write,
})

const AUTOMATIONS = ['ticket-triage', 'sla-watcher', 'refund-approval', 'service-record-notify']
const ROLE_POLICIES: ReadonlyArray<readonly [role: string, visibility: string, editability: string]> = [
  ['customer_service', 'hidden', 'readonly'], ['technician', 'hidden', 'readonly'], ['supervisor', 'visible', 'readonly'],
  ['finance', 'visible', 'editable'], ['viewer', 'hidden', 'readonly'],
]

// The value asked for is the side's own: the administrator of `a`, asked about `b`, writes `a` with `b`'s value, and the
// control that follows has to change it again. The installation runs last: one that fails leaves the application marked
// as failed, and the settings routes then answer nobody.
const writes: Record<string, ObjectWrite> = {
  'POST /api/after-sales/projects/install': onOwnInstallation({
    rank: 2,
    state: objects => [
      [ofTenant('plugin_after_sales_template_installs'), objects.ids.orgRow],
      ['SELECT to_jsonb(t) AS row FROM platform_app_instances t WHERE t.workspace_id = $1', objects.ids.orgRow],
      [ofTenant('plugin_automation_rule_registry'), objects.ids.orgRow],
      [ofTenant('plugin_field_policy_registry'), objects.ids.orgRow],
    ],
    body: (fx, set) => ({ templateId: 'after-sales-default', mode: 'reinstall', displayName: `${nameOf(fx, sideOf(set))}-again` }),
    shows: (rows, sent) => rows.some(row => row.display_name === sent.displayName),
  }),
  'PUT /api/after-sales/runtime-admin/automations': onOwnInstallation({
    rank: 0,
    state: objects => [[ofTenant('plugin_automation_rule_registry'), objects.ids.orgRow]],
    body: (_fx, set) => {
      const off = sideOf(set) === 'a' ? 'ticket-triage' : 'refund-approval'
      return { automations: AUTOMATIONS.map(id => ({ id, enabled: id !== off })) }
    },
    shows: (rows, sent) => rows.filter(row => row.enabled === false).map(row => row.rule_id).join()
      === sent.automations.filter((rule: Row) => !rule.enabled).map((rule: Row) => rule.id).join(),
  }),
  'PUT /api/after-sales/runtime-admin/field-policies': onOwnInstallation({
    rank: 1,
    state: objects => [[ofTenant('plugin_field_policy_registry'), objects.ids.orgRow]],
    body: (_fx, set) => ({
      roles: [...ROLE_POLICIES, ['admin', sideOf(set) === 'a' ? 'hidden' : 'visible', 'readonly'] as const]
        .map(([roleSlug, visibility, editability]) => ({ roleSlug, visibility, editability })),
    }),
    shows: (rows, sent) => {
      const asked = sent.roles.find((role: Row) => role.roleSlug === 'admin')
      return rows.some(row => row.role_slug === 'admin' && row.visibility === asked.visibility && row.editability === asked.editability)
    },
  }),
}

export const AFTER_SALES_CASES: ObjectCases = { reads, writes }
