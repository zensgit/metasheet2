'use strict'

const { isMultiOrgStrict } = require('./host-tenant.cjs')
const { normalizeRecipientList } = require('./recipient-utils.cjs')

// Rule P where the deployment holds several organizations: whoever is told is an active member of the organization the
// message is for. The people of a role are left out where the roles are resolved; this is about people named outright.

const PRINCIPAL_NOT_IN_ORG = 'PRINCIPAL_NOT_IN_ORG'

/** The same words for somebody of another organization, somebody who left and somebody who does not exist. */
function principalNotInOrg() {
  const error = new Error('A person or member group named here does not belong to this organization')
  error.code = PRINCIPAL_NOT_IN_ORG
  error.statusCode = 422
  error.status = 422
  return error
}

/**
 * Which of these ids are not active members of the organization the project belongs to. The host answers
 * (services.keepOrgMembers): null where the project is not confirmed to belong to the tenant named. Then, as without a
 * host to ask, none is taken for a member.
 */
async function outsiders(context, { projectId, tenantId }, userIds) {
  const ids = [...new Set(userIds)]
  if (ids.length === 0) return []
  const keep = context?.services?.keepOrgMembers
  const members = new Set((keep ? await keep(projectId, tenantId, ids) : null) || [])
  return ids.filter((id) => !members.has(id))
}

/** For a request that can be answered: one outsider refuses it whole. A compatibility deployment asks nothing. */
async function assertNamedMembers(context, scope, userIds) {
  if (!isMultiOrgStrict(context)) return
  if ((await outsiders(context, scope, userIds)).length > 0) throw principalNotInOrg()
}

/**
 * Everyone a new ticket names. The type given does not matter: triage passes on the bare id of whoever it picks, and
 * that id is then told as a user.
 */
function namedOnTicket(ticket) {
  const candidates = [...(ticket.assigneeCandidates || []), ...(ticket.technicianCandidates || [])]
  return [ticket.assignedTo, ticket.assignedSupervisor, ...candidates, ...candidates.map((one) => one.supervisor)]
    .flatMap((value) => normalizeRecipientList(value))
    .map((recipient) => recipient.id)
}

module.exports = { PRINCIPAL_NOT_IN_ORG, assertNamedMembers, namedOnTicket, outsiders }
