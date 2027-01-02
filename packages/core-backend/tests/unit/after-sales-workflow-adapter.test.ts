import { describe, expect, it, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const adapter = require('../../../../plugins/plugin-after-sales/lib/workflow-adapter.cjs') as {
  computeSlaDueAt: (priority: string, config: Record<string, unknown>, now?: Date) => string
  createWorkflowRuntime: (context: Record<string, unknown>, options?: Record<string, unknown>) => Record<string, (payload?: Record<string, unknown>) => Promise<unknown>>
  registerAfterSalesWorkflowHandlers: (context: Record<string, unknown>, options?: Record<string, unknown>) => {
    subscriptions: string[]
  }
}

function createContext(queryImpl?: (sql: string, params?: unknown[]) => Promise<unknown[]>) {
  return {
    api: {
      database: {
        query: vi.fn(queryImpl || (async () => [])),
      },
      tenant: {
        getTenantId: vi.fn(() => undefined),
      },
      events: {
        emit: vi.fn(),
        on: vi.fn((eventName: string) => `sub:${eventName}`),
        off: vi.fn(),
      },
    },
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    },
  }
}

describe('after-sales workflow adapter', () => {
  it('computes SLA due time from template defaults and urgent override', () => {
    const now = new Date('2026-04-07T00:00:00.000Z')

    expect(
      adapter.computeSlaDueAt('normal', { defaultSlaHours: 24, urgentSlaHours: 4 }, now),
    ).toBe('2026-04-08T00:00:00.000Z')
    expect(
      adapter.computeSlaDueAt('urgent', { defaultSlaHours: 24, urgentSlaHours: 4 }, now),
    ).toBe('2026-04-07T04:00:00.000Z')
  })

  it('ticket-triage emits ticket.assigned with computed SLA and resolved assignee', async () => {
    const context = createContext()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          defaultSlaHours: 24,
          urgentSlaHours: 4,
          enableRefundApproval: true,
        },
      })),
      now: () => new Date('2026-04-07T00:00:00.000Z'),
    })

    const result = await runtime.onTicketCreated({
      tenantId: 'tenant_42',
      ticketNo: 'TK-1001',
      title: 'Broken compressor',
      ticket: {
        id: 'ticket_001',
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
        assigneeCandidates: [
          { id: 'tech_001', type: 'user', supervisor: { id: 'lead_001', type: 'user' } },
        ],
      },
    })

    expect(context.api.events.emit).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({
        tenantId: 'tenant_42',
        projectId: 'tenant_42:after-sales',
        ticketNo: 'TK-1001',
        ticket: expect.objectContaining({
          assignedTo: 'tech_001',
          assignedSupervisor: 'lead_001',
          slaDueAt: '2026-04-07T04:00:00.000Z',
        }),
      }),
    )
    expect(result).toEqual(
      expect.objectContaining({
        workflowId: 'ticket-triage',
        emittedEvent: 'ticket.assigned',
      }),
    )
  })

  it('refund-approval submits bridge command and emits approval.pending', async () => {
    const context = createContext()
    const submitRefundApproval = vi.fn(async () => ({
      created: true,
      approvalId: 'afs:1',
      approval: {
        id: 'afs:1',
        title: 'Refund approval for TK-1001',
        assignments: [],
      },
    }))

    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          enableRefundApproval: true,
          defaultSlaHours: 24,
          urgentSlaHours: 4,
        },
      })),
      submitRefundApproval,
    })

    const result = await runtime.onTicketRefundRequested({
      tenantId: 'tenant_42',
      ticket: {
        id: 'ticket_001',
        ticketNo: 'TK-1001',
        title: 'Refund request for damaged part',
        requestedBy: 'user_42',
        requestedByName: 'Alice',
        refundAmount: 88.5,
      },
    })

    expect(submitRefundApproval).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        projectId: 'tenant_42:after-sales',
        ticketId: 'ticket_001',
        ticketNo: 'TK-1001',
        requesterId: 'user_42',
        requesterName: 'Alice',
        refundAmount: 88.5,
      }),
    )
    expect(context.api.events.emit).toHaveBeenCalledWith(
      'approval.pending',
      expect.objectContaining({
        tenantId: 'tenant_42',
        projectId: 'tenant_42:after-sales',
        approval: expect.objectContaining({
          id: 'afs:1',
          bridge: 'after-sales-refund',
          ticketId: 'ticket_001',
        }),
      }),
    )
    expect(result).toEqual(
      expect.objectContaining({
        workflowId: 'refund-approval',
      }),
    )
  })

  it.each([
    { tenantId: 'tenant_24' },
    { tenantId: 'tenant_42', ticket: { tenantId: 'tenant_24' } },
    { tenantId: 'tenant_42', approval: { tenantId: 'tenant_24' } },
    { projectId: 'tenant_24:after-sales' },
  ])('strict workflow rejects a foreign payload before the install lookup (%j)', async payload => {
    const context = createContext()
    Object.assign(context.api.tenant, {
      isMultiOrgStrict: () => true, getTenantId: () => 'tenant_42', isOrgActive: async () => true,
    })
    const loadCurrent = vi.fn()
    const sendTopicNotification = vi.fn()
    const runtime = adapter.createWorkflowRuntime(context, { loadCurrent, sendTopicNotification })
    for (const handler of Object.values(runtime)) {
      await expect(handler(payload)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    expect(loadCurrent).not.toHaveBeenCalled()
    expect(context.api.database.query).not.toHaveBeenCalled()
    expect(sendTopicNotification).not.toHaveBeenCalled()
    expect(context.api.events.emit).not.toHaveBeenCalled()
  })

  it('strict workflow requires an active host tenant and a matching installed project', async () => {
    const context = createContext()
    let tenantId: string | undefined
    let active = false
    Object.assign(context.api.tenant, {
      isMultiOrgStrict: () => true, getTenantId: () => tenantId, isOrgActive: async () => active,
    })
    const loadCurrent = vi.fn().mockResolvedValueOnce({ status: 'installed', projectId: 'tenant_24:after-sales' })
    const runtime = adapter.createWorkflowRuntime(context, { loadCurrent })
    const payload = { tenantId: 'tenant_42', ticket: { assignedTo: 'tech_1' } }
    await expect(runtime.onTicketCreated(payload)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    tenantId = 'tenant_42'
    await expect(runtime.onTicketCreated(payload)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(loadCurrent).not.toHaveBeenCalled()
    active = true
    await expect(runtime.onTicketCreated(payload)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(context.api.events.emit).not.toHaveBeenCalled()
    await expect(runtime.onTicketCreated({ ticket: payload.ticket })).resolves.toMatchObject({
      payload: { tenantId, projectId: 'tenant_42:after-sales' },
    })
    expect(loadCurrent).toHaveBeenCalledWith(context, tenantId, 'after-sales')
  })

  it('ends a refused event at its subscription in a strict deployment', async () => {
    const context = createContext()
    Object.assign(context.api.tenant, {
      isMultiOrgStrict: () => true, getTenantId: () => 'tenant_42', isOrgActive: async () => true,
    })
    const loadCurrent = vi.fn()
    adapter.registerAfterSalesWorkflowHandlers(context, { loadCurrent })
    const heard = context.api.events.on.mock.calls as unknown as [string, (payload: unknown) => Promise<unknown>][]
    expect(heard.map(([event]) => event).sort()).toEqual([
      'approval.pending', 'followup.due', 'service.recorded', 'ticket.assigned', 'ticket.created', 'ticket.overdue', 'ticket.refundRequested',
    ])
    for (const [, handler] of heard) await expect(handler({ tenantId: 'tenant_24' })).resolves.toBeUndefined()
    expect(context.logger.warn).toHaveBeenCalledTimes(heard.length)
    expect(loadCurrent).not.toHaveBeenCalled()
    expect(context.api.events.emit).not.toHaveBeenCalled()
  })

  it('resolves tenantId from projectId when the payload omits an explicit tenant claim', async () => {
    const context = createContext()
    const loadCurrent = vi.fn(async () => ({
      status: 'installed',
      projectId: 'tenant_42:after-sales',
      config: {
        defaultSlaHours: 24,
        urgentSlaHours: 4,
      },
    }))
    const runtime = adapter.createWorkflowRuntime(context, { loadCurrent })

    await runtime.onTicketCreated({
      projectId: 'tenant_42:after-sales',
      ticketNo: 'TK-1002',
      ticket: {
        id: 'ticket_002',
        ticketNo: 'TK-1002',
        title: 'Broken valve',
        priority: 'normal',
        assigneeCandidates: [{ id: 'tech_002', type: 'user' }],
      },
    })

    expect(loadCurrent).toHaveBeenCalledWith(context, 'tenant_42', 'after-sales')
    expect(context.api.events.emit).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({
        tenantId: 'tenant_42',
        projectId: 'tenant_42:after-sales',
      }),
    )
  })

  it('falls back to tenant context when payload carries no tenant information', async () => {
    const context = createContext()
    context.api.tenant.getTenantId = vi.fn(() => 'tenant_ctx')
    const loadCurrent = vi.fn(async () => ({
      status: 'not-installed',
      config: null,
    }))
    const runtime = adapter.createWorkflowRuntime(context, { loadCurrent })

    await runtime.onTicketCreated({
      ticketNo: 'TK-1003',
      ticket: {
        id: 'ticket_003',
        ticketNo: 'TK-1003',
        title: 'Loose wiring',
        priority: 'normal',
        assigneeCandidates: [{ id: 'tech_003', type: 'user' }],
      },
    })

    expect(loadCurrent).toHaveBeenCalledWith(context, 'tenant_ctx', 'after-sales')
    expect(context.api.events.emit).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({
        tenantId: 'tenant_ctx',
        projectId: 'tenant_ctx:after-sales',
      }),
    )
  })

  it('throws VALIDATION_ERROR when tenantId cannot be resolved', async () => {
    const context = createContext()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'not-installed',
        config: null,
      })),
    })

    await expect(
      runtime.onTicketCreated({
        ticketNo: 'TK-1004',
        ticket: {
          id: 'ticket_004',
          ticketNo: 'TK-1004',
          title: 'Sensor alarm',
          priority: 'normal',
          assigneeCandidates: [{ id: 'tech_004', type: 'user' }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'tenantId not found',
    })
  })

  it('throws VALIDATION_ERROR when projectId is not tenant scoped', async () => {
    const context = createContext()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'not-installed',
        config: null,
      })),
    })

    await expect(
      runtime.onTicketCreated({
        projectId: 'after-sales',
        ticketNo: 'TK-1005',
        ticket: {
          id: 'ticket_005',
          ticketNo: 'TK-1005',
          title: 'Compressor noise',
          priority: 'normal',
          assigneeCandidates: [{ id: 'tech_005', type: 'user' }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'projectId must include a tenant prefix',
    })
  })

  it('throws VALIDATION_ERROR when payload.tenantId is present but projectId is not tenant scoped', async () => {
    const context = createContext()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'not-installed',
        config: null,
      })),
    })

    await expect(
      runtime.onTicketCreated({
        tenantId: 'tenant_42',
        projectId: 'after-sales',
        ticketNo: 'TK-1006',
        ticket: {
          id: 'ticket_006',
          ticketNo: 'TK-1006',
          title: 'Voltage instability',
          priority: 'normal',
          assigneeCandidates: [{ id: 'tech_006', type: 'user' }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'projectId must include a tenant prefix',
    })
  })

  it('throws VALIDATION_ERROR when payload.projectId tenant prefix mismatches tenantId', async () => {
    const context = createContext()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'not-installed',
        config: null,
      })),
    })

    await expect(
      runtime.onTicketCreated({
        tenantId: 'tenant_42',
        projectId: 'tenant_other:after-sales',
        ticketNo: 'TK-1007',
        ticket: {
          id: 'ticket_007',
          ticketNo: 'TK-1007',
          title: 'Cooling failure',
          priority: 'normal',
          assigneeCandidates: [{ id: 'tech_007', type: 'user' }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'projectId tenant prefix does not match tenantId',
    })
  })

  it('skips an automation handler when the install-time rule is disabled', async () => {
    const listRules = vi.fn(async () => [
      {
        id: 'ticket-triage',
        trigger: { event: 'ticket.created' },
        actions: [{ type: 'sendNotification', topic: 'after-sales.ticket.assigned' }],
        enabled: false,
      },
    ])
    const context = {
      ...createContext(),
      services: {
        automationRegistry: {
          listRules,
        },
      },
    }
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          defaultSlaHours: 24,
          urgentSlaHours: 4,
        },
      })),
    })

    const result = await runtime.onTicketCreated({
      tenantId: 'tenant_42',
      ticketNo: 'TK-1001',
      ticket: {
        id: 'ticket_001',
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'normal',
        assigneeCandidates: [{ id: 'tech_001', type: 'user' }],
      },
    })

    expect(listRules).toHaveBeenCalledWith({
      pluginId: 'plugin-after-sales',
      appId: 'after-sales',
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
    })
    expect(context.api.events.emit).not.toHaveBeenCalled()
    expect(result).toEqual({
      workflowId: 'ticket-triage',
      skipped: true,
      reason: 'automation-disabled',
    })
  })

  it('falls back to default-enabled runtime behavior when registry lookup fails', async () => {
    const context = {
      ...createContext(),
      services: {
        automationRegistry: {
          listRules: vi.fn(async () => {
            throw new Error('registry unavailable')
          }),
        },
      },
    }
    const emitEvent = vi.fn()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          defaultSlaHours: 24,
          urgentSlaHours: 4,
        },
      })),
      now: () => new Date('2026-04-07T00:00:00.000Z'),
      emitEvent,
    })

    const result = await runtime.onTicketCreated({
      tenantId: 'tenant_42',
      ticketNo: 'TK-1001',
      ticket: {
        id: 'ticket_001',
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'normal',
        assigneeCandidates: [{ id: 'tech_001', type: 'user' }],
      },
    })

    expect(context.logger.warn).toHaveBeenCalledWith(
      'after-sales automation registry lookup failed; falling back to default rule state',
      expect.objectContaining({
        ruleId: 'ticket-triage',
        error: 'registry unavailable',
      }),
    )
    expect(emitEvent).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({
        ticketNo: 'TK-1001',
      }),
    )
    expect(result).toEqual(
      expect.objectContaining({
        workflowId: 'ticket-triage',
        emittedEvent: 'ticket.assigned',
      }),
    )
  })

  it('falls back to default-enabled runtime behavior when no registry rows exist yet', async () => {
    const listRules = vi.fn(async () => [])
    const context = {
      ...createContext(),
      services: {
        automationRegistry: {
          listRules,
        },
      },
    }
    const emitEvent = vi.fn()
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          defaultSlaHours: 24,
          urgentSlaHours: 4,
        },
      })),
      now: () => new Date('2026-04-07T00:00:00.000Z'),
      emitEvent,
    })

    const result = await runtime.onTicketCreated({
      tenantId: 'tenant_42',
      ticketNo: 'TK-1001',
      ticket: {
        id: 'ticket_001',
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'normal',
        assigneeCandidates: [{ id: 'tech_001', type: 'user' }],
      },
    })

    expect(listRules).toHaveBeenCalledWith({
      pluginId: 'plugin-after-sales',
      appId: 'after-sales',
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
    })
    expect(emitEvent).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({
        ticketNo: 'TK-1001',
      }),
    )
    expect(result).toEqual(
      expect.objectContaining({
        workflowId: 'ticket-triage',
        emittedEvent: 'ticket.assigned',
      }),
    )
  })

  it('resolves supervisor and finance role recipients before sending notifications', async () => {
    const context = createContext(async () => [
      { role_id: 'supervisor', user_id: 'lead_001', email: 'lead@example.com' },
      { role_id: 'finance', user_id: 'fin_001', email: 'finance@example.com' },
    ])
    const sendTopicNotification = vi.fn(async () => [{ status: 'sent' }])
    const runtime = adapter.createWorkflowRuntime(context, {
      sendTopicNotification,
    })

    await runtime.onTicketAssigned({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      ticketNo: 'TK-1001',
      ticket: {
        assignedTo: 'tech_001',
        assignedSupervisor: 'lead_001',
      },
    })

    await runtime.onServiceRecorded({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      serviceRecord: {
        id: 'sr_001',
        ticketNo: 'TK-1001',
      },
    })

    await runtime.onApprovalPending({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      approval: {
        id: 'afs:1',
      },
      ticket: {
        id: 'ticket_001',
      },
    })

    await runtime.onTicketOverdue({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      ticketNo: 'TK-1001',
      ticket: {
        id: 'ticket_001',
        assignedTo: 'tech_001',
        assignedSupervisor: 'lead_001',
      },
      overdueWebhook: {
        id: 'https://hooks.example.com/after-sales-overdue',
        type: 'webhook',
      },
    })

    await runtime.onFollowUpDue({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      ticketNo: 'TK-1001',
      followUpOwner: {
        id: 'owner_001',
        type: 'user',
      },
    })

    expect(sendTopicNotification).toHaveBeenNthCalledWith(
      1,
      context,
      expect.objectContaining({
        topic: 'after-sales.ticket.assigned',
        roleRecipients: {
          supervisor: [
            { id: 'lead_001', type: 'user' },
            { id: 'lead@example.com', type: 'email' },
          ],
        },
      }),
    )
    expect(sendTopicNotification).toHaveBeenNthCalledWith(
      2,
      context,
      expect.objectContaining({
        topic: 'after-sales.service.recorded',
        payload: expect.objectContaining({
          ticketNo: 'TK-1001',
        }),
        roleRecipients: {
          supervisor: [
            { id: 'lead_001', type: 'user' },
            { id: 'lead@example.com', type: 'email' },
          ],
        },
      }),
    )
    expect(sendTopicNotification).toHaveBeenNthCalledWith(
      3,
      context,
      expect.objectContaining({
        topic: 'after-sales.approval.pending',
        roleRecipients: {
          finance: [
            { id: 'fin_001', type: 'user' },
            { id: 'finance@example.com', type: 'email' },
          ],
          supervisor: [
            { id: 'lead_001', type: 'user' },
            { id: 'lead@example.com', type: 'email' },
          ],
        },
      }),
    )
    expect(sendTopicNotification).toHaveBeenNthCalledWith(
      4,
      context,
      expect.objectContaining({
        topic: 'after-sales.ticket.overdue',
        roleRecipients: {
          supervisor: [
            { id: 'lead_001', type: 'user' },
            { id: 'lead@example.com', type: 'email' },
          ],
        },
      }),
    )
    expect(sendTopicNotification).toHaveBeenNthCalledWith(
      5,
      context,
      expect.objectContaining({
        topic: 'after-sales.followup.due',
        roleRecipients: {},
      }),
    )
  })

  it('sends to a role only the holders the host keeps for the project of the message', async () => {
    const keepOrgMembers = vi.fn(async (_projectId: string, _tenantId: string, userIds: string[]) => userIds.filter((id) => id === 'lead_001'))
    const context = {
      ...createContext(async () => [
        { role_id: 'supervisor', user_id: 'lead_001', email: 'lead@example.com' },
        { role_id: 'supervisor', user_id: 'lead_other', email: 'other@example.com' },
        { role_id: 'finance', user_id: 'fin_other', email: 'finance@example.com' },
      ]),
      services: { keepOrgMembers },
    }
    const recipients: unknown[] = []
    const runtime = adapter.createWorkflowRuntime(context, {
      sendTopicNotification: async (_context: unknown, message: { roleRecipients: unknown }) => { recipients.push(message.roleRecipients); return [] },
    })
    const message = { tenantId: 'tenant_42', projectId: 'tenant_42:after-sales', ticketNo: 'TK-1001', ticket: { id: 'ticket_001' } }

    await runtime.onTicketAssigned(message)
    await runtime.onServiceRecorded({ ...message, serviceRecord: { id: 'sr_001' } })
    await runtime.onApprovalPending({ ...message, approval: { id: 'afs:1' } })
    await runtime.onTicketOverdue(message)

    const supervisor = [{ id: 'lead_001', type: 'user' }, { id: 'lead@example.com', type: 'email' }]
    expect(recipients).toEqual([{ supervisor }, { supervisor }, { finance: [], supervisor }, { supervisor }])
    expect(keepOrgMembers.mock.calls.map(([projectId, tenantId]) => [projectId, tenantId]))
      .toEqual(Array(4).fill(['tenant_42:after-sales', 'tenant_42']))
  })

  it.each([
    ['does not confirm the project', async () => null],
    ['cannot be asked', async () => { throw new Error('unavailable') }],
  ])('sends no message, to persons it names either, when the host %s', async (_what, keepOrgMembers) => {
    const send = vi.fn()
    const context = {
      ...createContext(async () => [{ role_id: 'supervisor', user_id: 'lead_001', email: 'lead@example.com' }]),
      services: { keepOrgMembers },
    }
    const runtime = adapter.createWorkflowRuntime(context, { sendTopicNotification: send })
    const message = {
      tenantId: 'tenant_42', projectId: 'tenant_other:after-sales', assignedTo: 'tech_001',
      ticket: { id: 'ticket_001' }, followUp: { owner: 'owner_001' },
    }
    const skipped = (topic: string) => ({ topic, skipped: true, reason: 'organization-not-confirmed' })

    expect(await runtime.onTicketAssigned(message)).toEqual(skipped('after-sales.ticket.assigned'))
    expect(await runtime.onApprovalPending(message)).toEqual(skipped('after-sales.approval.pending'))
    expect(await runtime.onFollowUpDue(message)).toEqual(skipped('after-sales.followup.due'))
    const own = { ...message, projectId: 'tenant_42:after-sales' }
    expect(await runtime.onServiceRecorded(own)).toEqual(skipped('after-sales.service.recorded'))
    expect(await runtime.onTicketOverdue(own)).toEqual(skipped('after-sales.ticket.overdue'))
    expect(send).not.toHaveBeenCalled()
  })

  it('registers the seven v1 workflow event handlers', () => {
    const context = createContext()

    const result = adapter.registerAfterSalesWorkflowHandlers(context)

    expect(context.api.events.on).toHaveBeenCalledWith('ticket.created', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('ticket.assigned', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('service.recorded', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('ticket.overdue', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('ticket.refundRequested', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('approval.pending', expect.any(Function))
    expect(context.api.events.on).toHaveBeenCalledWith('followup.due', expect.any(Function))
    expect(result.subscriptions).toEqual([
      'sub:ticket.created',
      'sub:ticket.assigned',
      'sub:service.recorded',
      'sub:ticket.overdue',
      'sub:ticket.refundRequested',
      'sub:approval.pending',
      'sub:followup.due',
    ])
  })

  it('falls back when legacy users schema does not expose is_active', async () => {
    const missingIsActive = Object.assign(new Error('column u.is_active does not exist'), {
      code: '42703',
    })
    const query = vi.fn()
      .mockRejectedValueOnce(missingIsActive)
      .mockResolvedValueOnce([
        {
          role_id: 'supervisor',
          user_id: 'lead_legacy',
          email: 'lead-legacy@example.com',
        },
      ])
    const context = createContext(query)
    const sendTopicNotification = vi.fn(async () => [])
    const runtime = adapter.createWorkflowRuntime(context, {
      loadCurrent: vi.fn(async () => ({
        status: 'installed',
        projectId: 'tenant_42:after-sales',
        config: {
          enableRefundApproval: true,
          defaultSlaHours: 24,
          urgentSlaHours: 4,
        },
      })),
      sendTopicNotification,
    })

    await runtime.onServiceRecorded({
      tenantId: 'tenant_42',
      projectId: 'tenant_42:after-sales',
      serviceRecord: {
        id: 'sr_legacy',
        ticketNo: 'TK-LEGACY-1',
      },
    })

    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[0]?.[0]).toContain('COALESCE(u.is_active, TRUE) = TRUE')
    expect(query.mock.calls[1]?.[0]).not.toContain('COALESCE(u.is_active, TRUE) = TRUE')
    expect(sendTopicNotification).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        topic: 'after-sales.service.recorded',
        roleRecipients: {
          supervisor: [
            { id: 'lead_legacy', type: 'user' },
            { id: 'lead-legacy@example.com', type: 'email' },
          ],
        },
      }),
    )
  })
})
