'use strict'

const installer = require('./installer.cjs')
const { DEFAULT_TEMPLATE_CONFIG } = require('./blueprint.cjs')
const { sendTopicNotification } = require('./notification-adapter.cjs')
const { submitRefundApproval } = require('./refund-approval.cjs')
const { forHostTenant, isMultiOrgStrict, isProjectOf } = require('./host-tenant.cjs')
const {
  normalizeRecipientCandidate,
  normalizeRecipientList,
  serializeRecipientValue,
} = require('./recipient-utils.cjs')

const DEFAULT_APP_ID = 'after-sales'

const AUTOMATION_RULE_IDS = Object.freeze({
  ticketTriage: 'ticket-triage',
  slaWatcher: 'sla-watcher',
  refundApproval: 'refund-approval',
  serviceRecordNotify: 'service-record-notify',
})

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalizeTemplateConfig(rawConfig) {
  return {
    ...DEFAULT_TEMPLATE_CONFIG,
    ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}),
  }
}

function computeSlaDueAt(priority, config = DEFAULT_TEMPLATE_CONFIG, now = new Date()) {
  // v1 runtime helper whitelist: this is the only expression the workflow
  // engine is allowed to evaluate for after-sales templates.
  const normalized = normalizeTemplateConfig(config)
  const baseTime = now instanceof Date ? now.getTime() : new Date(now).getTime()
  const hours = priority === 'urgent' ? normalized.urgentSlaHours : normalized.defaultSlaHours
  return new Date(baseTime + hours * 60 * 60 * 1000).toISOString()
}

function getNamespacedObject(payload, key) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const value = payload[key]
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
}

function getScalarString(payload, field) {
  return typeof payload?.[field] === 'string' && payload[field].trim() ? payload[field].trim() : ''
}

function createValidationError(message) {
  const error = new Error(message)
  error.code = 'VALIDATION_ERROR'
  return error
}

function parseTenantIdFromProjectId(projectId) {
  const value = typeof projectId === 'string' ? projectId.trim() : ''
  if (!value) return ''
  const separatorIndex = value.indexOf(':')
  if (separatorIndex <= 0) {
    throw createValidationError('projectId must include a tenant prefix')
  }
  return value.slice(0, separatorIndex).trim()
}

function resolveTenantIdFromPayload(payload, requestedProjectTenantId = '') {
  return (
    getScalarString(payload, 'tenantId') ||
    getScalarString(getNamespacedObject(payload, 'ticket'), 'tenantId') ||
    getScalarString(getNamespacedObject(payload, 'approval'), 'tenantId') ||
    requestedProjectTenantId
  )
}

function resolveTenantIdFromContext(context) {
  const tenantApi = context?.api?.tenant
  if (!tenantApi || typeof tenantApi.getTenantId !== 'function') {
    return ''
  }
  const tenantId = tenantApi.getTenantId()
  return typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : ''
}

function resolveRequestedAssignee(ticket) {
  const existing = normalizeRecipientCandidate(ticket.assignedTo)
  if (existing) {
    return {
      assignedTo: existing,
      assignedSupervisor: normalizeRecipientCandidate(ticket.assignedSupervisor),
    }
  }

  const candidates = normalizeRecipientList(ticket.assigneeCandidates || ticket.technicianCandidates)
  if (candidates.length === 0) {
    return {
      assignedTo: null,
      assignedSupervisor: normalizeRecipientCandidate(ticket.assignedSupervisor),
    }
  }

  const selected = candidates[0]
  const candidateSource = Array.isArray(ticket.assigneeCandidates)
    ? ticket.assigneeCandidates[0]
    : Array.isArray(ticket.technicianCandidates)
      ? ticket.technicianCandidates[0]
      : null

  const supervisor = normalizeRecipientCandidate(candidateSource && candidateSource.supervisor)
    || normalizeRecipientCandidate(ticket.assignedSupervisor)

  return {
    assignedTo: selected,
    assignedSupervisor: supervisor,
  }
}

/** The installation a message says it is about, for the handlers that do not look it up. */
function messageScope(context, payload) {
  const tenantId = resolveTenantIdFromPayload(payload) || resolveTenantIdFromContext(context)
  return { tenantId, projectId: getScalarString(payload, 'projectId') || (tenantId ? installer.getProjectId(tenantId, DEFAULT_APP_ID) : '') }
}

/**
 * Whom a message of this installation goes to by role; null when it goes to nobody at all. The roles are the deployment's:
 * the host looks up which organization the project belongs to, whatever the message says, and leaves out who is not of it.
 */
async function recipientsOfMessage(context, roleSlugs, { tenantId, projectId }) {
  const found = await loadRoleRecipients(context, roleSlugs)
  const rows = found || []
  let kept = null
  const keepOrgMembers = context.services?.keepOrgMembers
  if (keepOrgMembers) {
    try {
      const members = await keepOrgMembers(projectId, tenantId, rows.map((row) => row.user_id))
      kept = members && new Set(members)
    } catch (error) {
      context.logger?.warn?.('after-sales message organization lookup failed', error)
    }
    if (!kept) {
      context.logger?.warn?.('after-sales message not sent: its project is not confirmed to belong to the organization it names', { projectId })
      return null
    }
  }
  return found ? groupRecipients(roleSlugs, kept ? rows.filter((row) => kept.has(row.user_id)) : rows) : {}
}

const unconfirmed = (topic) => ({ topic, skipped: true, reason: 'organization-not-confirmed' })

async function loadRoleRecipients(context, slugs) {
  if (slugs.length === 0) return []

  const queryRoleRecipients = async (includeActiveFilter) => {
    const activeUserFilter = includeActiveFilter ? '\n           AND COALESCE(u.is_active, TRUE) = TRUE' : ''
    return context.api.database.query(
      `SELECT role_id, user_id, email
       FROM (
         SELECT ur.role_id AS role_id, u.id AS user_id, u.email AS email
         FROM user_roles ur
         JOIN users u ON u.id = ur.user_id
         WHERE ur.role_id = ANY($1::text[])${activeUserFilter}
         UNION
         SELECT u.role AS role_id, u.id AS user_id, u.email AS email
         FROM users u
         WHERE u.role = ANY($1::text[])${activeUserFilter}
       ) resolved
       ORDER BY role_id ASC, user_id ASC`,
      [slugs],
    )
  }

  const isLegacyMissingIsActive = (error) => {
    const message = error && typeof error.message === 'string' ? error.message : ''
    return (error && error.code === '42703' && /is_active/i.test(message))
      || /is_active/i.test(message)
  }

  try {
    let rows
    try {
      rows = await queryRoleRecipients(true)
    } catch (error) {
      if (!isLegacyMissingIsActive(error)) {
        throw error
      }
      context.logger?.warn?.('after-sales role recipient lookup falling back without users.is_active filter', error)
      rows = await queryRoleRecipients(false)
    }

    return rows || []
  } catch (error) {
    context.logger?.warn?.('after-sales role recipient lookup failed', error)
    return null
  }
}

function groupRecipients(slugs, rows) {
  const recipientsByRole = {}
  for (const role of slugs) {
    recipientsByRole[role] = []
  }

  for (const row of rows) {
    const roleId = typeof row.role_id === 'string' ? row.role_id : ''
    const userId = typeof row.user_id === 'string' ? row.user_id : ''
    const email = typeof row.email === 'string' ? row.email : ''
    if (!roleId || !userId || !recipientsByRole[roleId]) continue
    recipientsByRole[roleId].push({ id: userId, type: 'user' })
    if (email) {
      recipientsByRole[roleId].push({ id: email, type: 'email' })
    }
  }

  return recipientsByRole
}

async function resolveRuntimeInstallContext(context, payload, options = {}) {
  const appId = options.appId || DEFAULT_APP_ID
  const contextTenantId = resolveTenantIdFromContext(context)
  // The names in the payload were already compared with it.
  const hostTenantId = isMultiOrgStrict(context) ? contextTenantId : ''
  const requestedProjectId = getScalarString(payload, 'projectId')
  const requestedProjectTenantId = hostTenantId || (requestedProjectId
    ? parseTenantIdFromProjectId(requestedProjectId)
    : '')
  const payloadTenantId = hostTenantId || resolveTenantIdFromPayload(payload, requestedProjectTenantId)
  const tenantLookupId = payloadTenantId || contextTenantId

  if (!tenantLookupId) {
    throw createValidationError('tenantId not found')
  }

  try {
    const current = await (options.loadCurrent || installer.loadCurrent)(context, tenantLookupId, appId)
    const currentProjectId =
      current && current.status !== 'not-installed'
        ? getScalarString(current, 'projectId')
        : ''
    if (hostTenantId && currentProjectId && !isProjectOf(hostTenantId, currentProjectId)) {
      throw createValidationError('installed project does not belong to the tenant')
    }
    const currentTenantId = parseTenantIdFromProjectId(currentProjectId)
    const tenantId = payloadTenantId || currentTenantId || contextTenantId
    if (!tenantId) {
      throw createValidationError('tenantId not found')
    }
    const config = normalizeTemplateConfig(current && current.status !== 'not-installed' ? current.config : null)
    if (requestedProjectId && requestedProjectTenantId !== tenantId) {
      throw createValidationError('projectId tenant prefix does not match tenantId')
    }
    const projectId =
      requestedProjectId ||
      currentProjectId ||
      installer.getProjectId(tenantId, appId)

    return {
      tenantId,
      projectId,
      config,
      current,
    }
  } catch (error) {
    if (error && error.code === 'VALIDATION_ERROR') {
      throw error
    }
    context.logger?.warn?.('after-sales workflow adapter falling back to default config', error)
    return {
      tenantId: tenantLookupId,
      projectId: installer.getProjectId(tenantLookupId, appId),
      config: normalizeTemplateConfig(null),
      current: null,
    }
  }
}

function resolvePluginId(context) {
  return context && context.metadata && typeof context.metadata.name === 'string' && context.metadata.name.trim()
    ? context.metadata.name.trim()
    : 'plugin-after-sales'
}

async function isAutomationEnabled(context, runtimeContext, ruleId, options = {}) {
  const automationRegistry = options.automationRegistry || context?.services?.automationRegistry
  if (!automationRegistry || typeof automationRegistry.listRules !== 'function') {
    return true
  }

  try {
    const rules = await automationRegistry.listRules({
      pluginId: resolvePluginId(context),
      appId: options.appId || DEFAULT_APP_ID,
      tenantId: runtimeContext.tenantId,
      projectId: runtimeContext.projectId,
    })
    const match = Array.isArray(rules)
      ? rules.find((rule) => rule && typeof rule.id === 'string' && rule.id === ruleId)
      : null
    return match ? match.enabled !== false : true
  } catch (error) {
    context.logger?.warn?.('after-sales automation registry lookup failed; falling back to default rule state', {
      ruleId,
      error: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

function buildApprovalPendingPayload(payload, submitResult, runtimeContext) {
  const ticket = getNamespacedObject(payload, 'ticket')
  const approval = submitResult && submitResult.approval ? submitResult.approval : null
  return {
    tenantId: runtimeContext.tenantId,
    projectId: runtimeContext.projectId,
    title: approval?.title || `Refund approval for ${ticket.ticketNo || ticket.id || 'ticket'}`,
    ticketNo: typeof ticket.ticketNo === 'string' ? ticket.ticketNo : '',
    ticket: {
      id: ticket.id,
      refundAmount: ticket.refundAmount,
      requestedBy: ticket.requestedBy,
    },
    approval: {
      id: submitResult?.approvalId,
      bridge: 'after-sales-refund',
      ticketId: ticket.id,
    },
  }
}

function createWorkflowRuntime(context, options = {}) {
  const sendNotification = options.sendTopicNotification || sendTopicNotification
  const submitApproval = options.submitRefundApproval || submitRefundApproval
  const emitEvent = options.emitEvent || ((eventName, eventPayload) => context.api.events.emit(eventName, eventPayload))
  // An event has nobody to refuse: who of the people it names is not of its organization is left out on sending.
  const notify = (scope, message) => (isMultiOrgStrict(context)
    ? sendNotification(context, message, { recipientScope: scope })
    : sendNotification(context, message))

  return forHostTenant(context, {
    async onTicketCreated(payload = {}) {
      const runtimeContext = await resolveRuntimeInstallContext(context, payload, options)
      if (!(await isAutomationEnabled(context, runtimeContext, AUTOMATION_RULE_IDS.ticketTriage, options))) {
        return {
          workflowId: AUTOMATION_RULE_IDS.ticketTriage,
          skipped: true,
          reason: 'automation-disabled',
        }
      }
      const ticket = getNamespacedObject(payload, 'ticket')
      const selection = resolveRequestedAssignee(ticket)
      const assignedToValue = serializeRecipientValue(selection.assignedTo)
      const assignedSupervisorValue = serializeRecipientValue(selection.assignedSupervisor)
      const nextPayload = {
        ...payload,
        tenantId: runtimeContext.tenantId,
        projectId: runtimeContext.projectId,
        title: typeof payload.title === 'string' ? payload.title : ticket.title,
        ticketNo: typeof payload.ticketNo === 'string' ? payload.ticketNo : ticket.ticketNo,
        assignedTo: assignedToValue,
        assignedSupervisor: assignedSupervisorValue,
        ticket: {
          ...ticket,
          assignedTo: assignedToValue,
          assignedSupervisor: assignedSupervisorValue,
          slaDueAt: computeSlaDueAt(ticket.priority, runtimeContext.config, options.now ? options.now() : new Date()),
        },
      }
      nextPayload.slaDueAt = nextPayload.ticket.slaDueAt

      if (!assignedToValue) {
        context.logger?.warn?.('after-sales ticket-triage skipped: no assignee resolved', {
          ticketId: ticket.id,
          tenantId: runtimeContext.tenantId,
        })
        return {
          workflowId: 'ticket-triage',
          skipped: true,
          reason: 'no-assignee-resolved',
          payload: nextPayload,
        }
      }

      emitEvent('ticket.assigned', nextPayload)
      return {
        workflowId: 'ticket-triage',
        emittedEvent: 'ticket.assigned',
        payload: nextPayload,
      }
    },

    async onTicketAssigned(payload = {}) {
      const scope = messageScope(context, payload)
      const roleRecipients = await recipientsOfMessage(context, ['supervisor'], scope)
      if (!roleRecipients) return unconfirmed('after-sales.ticket.assigned')
      return notify(scope, {
        topic: 'after-sales.ticket.assigned',
        payload,
        roleRecipients,
      })
    },

    async onServiceRecorded(payload = {}) {
      const runtimeContext = await resolveRuntimeInstallContext(context, payload, options)
      if (!(await isAutomationEnabled(context, runtimeContext, AUTOMATION_RULE_IDS.serviceRecordNotify, options))) {
        return {
          workflowId: AUTOMATION_RULE_IDS.serviceRecordNotify,
          skipped: true,
          reason: 'automation-disabled',
        }
      }
      const roleRecipients = await recipientsOfMessage(context, ['supervisor'], runtimeContext)
      if (!roleRecipients) return unconfirmed('after-sales.service.recorded')
      return notify(runtimeContext, {
        topic: 'after-sales.service.recorded',
        payload: {
          ...payload,
          ticketNo: payload.ticketNo ?? getNamespacedObject(payload, 'serviceRecord').ticketNo,
        },
        roleRecipients,
      })
    },

    async onTicketRefundRequested(payload = {}) {
      const runtimeContext = await resolveRuntimeInstallContext(context, payload, options)
      if (!(await isAutomationEnabled(context, runtimeContext, AUTOMATION_RULE_IDS.refundApproval, options))) {
        return {
          workflowId: AUTOMATION_RULE_IDS.refundApproval,
          skipped: true,
          reason: 'automation-disabled',
        }
      }
      if (!runtimeContext.config.enableRefundApproval) {
        return {
          workflowId: AUTOMATION_RULE_IDS.refundApproval,
          skipped: true,
          reason: 'refund-approval-disabled',
        }
      }

      const ticket = getNamespacedObject(payload, 'ticket')
      const approvalResult = await submitApproval(context, {
        projectId: runtimeContext.projectId,
        ticketId: ticket.id,
        ticketNo: ticket.ticketNo,
        title: ticket.title || payload.title || 'Refund approval',
        requesterId: ticket.requestedBy,
        requesterName: ticket.requestedByName,
        refundAmount: ticket.refundAmount,
        currency: ticket.currency,
        reason: ticket.reason,
        requestedAt: ticket.requestedAt,
      })

      if (approvalResult && approvalResult.approvalId) {
        emitEvent('approval.pending', buildApprovalPendingPayload(payload, approvalResult, runtimeContext))
      }

      return {
        workflowId: AUTOMATION_RULE_IDS.refundApproval,
        approvalResult,
      }
    },

    async onApprovalPending(payload = {}) {
      const scope = messageScope(context, payload)
      const roleRecipients = await recipientsOfMessage(context, ['finance', 'supervisor'], scope)
      if (!roleRecipients) return unconfirmed('after-sales.approval.pending')
      return notify(scope, {
        topic: 'after-sales.approval.pending',
        payload,
        roleRecipients,
      })
    },

    async onTicketOverdue(payload = {}) {
      const runtimeContext = await resolveRuntimeInstallContext(context, payload, options)
      if (!(await isAutomationEnabled(context, runtimeContext, AUTOMATION_RULE_IDS.slaWatcher, options))) {
        return {
          workflowId: AUTOMATION_RULE_IDS.slaWatcher,
          skipped: true,
          reason: 'automation-disabled',
        }
      }
      const roleRecipients = await recipientsOfMessage(context, ['supervisor'], runtimeContext)
      if (!roleRecipients) return unconfirmed('after-sales.ticket.overdue')
      return notify(runtimeContext, {
        topic: 'after-sales.ticket.overdue',
        payload: {
          ...payload,
          assignedTo: payload.assignedTo ?? getNamespacedObject(payload, 'ticket').assignedTo,
          assignedSupervisor: payload.assignedSupervisor ?? getNamespacedObject(payload, 'ticket').assignedSupervisor,
          overdueWebhook: payload.overdueWebhook ?? getNamespacedObject(payload, 'ticket').overdueWebhook,
        },
        roleRecipients,
      })
    },

    async onFollowUpDue(payload = {}) {
      const scope = messageScope(context, payload)
      const roleRecipients = await recipientsOfMessage(context, [], scope)
      if (!roleRecipients) return unconfirmed('after-sales.followup.due')
      return notify(scope, {
        topic: 'after-sales.followup.due',
        payload: {
          ...payload,
          followUpOwner: payload.followUpOwner ?? getNamespacedObject(payload, 'followUp').owner,
        },
        roleRecipients,
      })
    },
  })
}

function registerAfterSalesWorkflowHandlers(context, options = {}) {
  const runtime = createWorkflowRuntime(context, options)
  const subscriptions = []
  const events = context && context.api && context.api.events
  if (!events || typeof events.on !== 'function') {
    return { subscriptions, runtime }
  }

  // The event bus waits for no handler: the refusal of another tenant's event has to end here.
  const heard = (handler) => (payload) => {
    const handled = handler(payload)
    if (!isMultiOrgStrict(context)) return handled
    return handled.catch((error) => {
      if (!error || error.code !== 'VALIDATION_ERROR') throw error
      context.logger?.warn?.('after-sales workflow event refused', error)
    })
  }

  subscriptions.push(events.on('ticket.created', heard(runtime.onTicketCreated)))
  subscriptions.push(events.on('ticket.assigned', heard(runtime.onTicketAssigned)))
  subscriptions.push(events.on('service.recorded', heard(runtime.onServiceRecorded)))
  subscriptions.push(events.on('ticket.overdue', heard(runtime.onTicketOverdue)))
  subscriptions.push(events.on('ticket.refundRequested', heard(runtime.onTicketRefundRequested)))
  subscriptions.push(events.on('approval.pending', heard(runtime.onApprovalPending)))
  subscriptions.push(events.on('followup.due', heard(runtime.onFollowUpDue)))

  return {
    subscriptions: subscriptions.filter(Boolean),
    runtime,
  }
}

module.exports = {
  DEFAULT_TEMPLATE_CONFIG,
  computeSlaDueAt,
  createWorkflowRuntime,
  registerAfterSalesWorkflowHandlers,
}
