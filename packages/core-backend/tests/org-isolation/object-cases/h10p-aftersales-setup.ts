/**
 * MO-H10-P, after-sales: what the cases need to exist in each organization. Apart from the installation itself, which
 * only the server can make, tickets and refund approvals are written through the host (the records port and the approval
 * bridge), not through the plugin's own routes and methods: those are what the cases ask about.
 */
import type { MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'

export type Side = 'a' | 'b'
export const sideOf = (set: ObjectSet): Side => (set === 'b' ? 'b' : 'a')
export const projectOf = (fx: MultiOrgFixture, side: Side): string => `${fx.orgs[side]}:after-sales`
/** The name an installation is given: it carries the marker of its organization. */
export const nameOf = (fx: MultiOrgFixture, side: Side): string => `${fx.objects[side].marker}-after-sales`

export async function inOrg<T>(fx: MultiOrgFixture, side: Side, run: () => Promise<T>): Promise<T> {
  const { tenantContext } = await import('../../../src/db/sharding/tenant-context')
  return tenantContext.runAsync(fx.orgs[side], run)
}

/** The first installation of the organization, by its own administrator. */
export async function install(fx: MultiOrgFixture, side: Side, config: Record<string, unknown> = {}): Promise<void> {
  const reply = await fx.call(side === 'a' ? 'aAdmin' : 'bAdmin', 'POST', '/api/after-sales/projects/install', {
    body: { templateId: 'after-sales-default', displayName: nameOf(fx, side), config },
  })
  if (reply.status !== 200) throw new Error(`installing after-sales for ${side}: ${reply.status} ${reply.text.slice(0, 600)}`)
}

/** A ticket of the organization's own installation. `extra` is keyed by the template's field names. */
export async function seedTicket(
  fx: MultiOrgFixture, side: Side, label: string, extra: Record<string, unknown> = {},
): Promise<string> {
  const { provisioning, records } = fx.pluginContext('plugin-after-sales').api.multitable
  const projectId = projectOf(fx, side)
  const values: Record<string, unknown> = { ticketNo: label, title: label, source: 'web', priority: 'normal', status: 'new', ...extra }
  return inOrg(fx, side, async () => {
    const sheet = await provisioning.findObjectSheet({ projectId, objectId: 'serviceTicket' })
    const fields = await provisioning.resolveFieldIds({ projectId, objectId: 'serviceTicket', fieldIds: Object.keys(values) })
    const record = await records.createRecord({
      sheetId: sheet.id, data: Object.fromEntries(Object.entries(values).map(([name, value]) => [fields[name], value])),
    })
    return record.id as string
  })
}

/** A pending refund approval of the organization for one of its tickets. */
export async function seedRefundApproval(
  fx: MultiOrgFixture, side: Side, ticketId: string, label: string, requester: string,
): Promise<string> {
  const plugin = fx.pluginContext('plugin-after-sales')
  const projectId = projectOf(fx, side)
  const result: any = await inOrg(fx, side, () => plugin.communication.call('after-sales-approval-bridge', 'submitRefundApproval', {
    bridge: 'after-sales-refund', sourceSystem: 'after-sales', topic: 'ticket.refundRequested',
    title: `Refund approval for ${label}`, businessKey: `after-sales:${projectId}:ticket:${ticketId}:refund`,
    requester: { id: requester },
    subject: { projectId, ticketId, ticketNo: label, title: label, refundAmount: 5 },
  }))
  return result.approvalId as string
}
