'use strict'

// A call from another plugin and an event carry no session of their own. Where the deployment holds several
// organizations they act for the tenant of the host's context: it has to be there and active, and every tenant that
// the arguments or their payload name has to be that one.

function isMultiOrgStrict(context) {
  return context?.api?.tenant?.isMultiOrgStrict?.() === true
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A project id is the tenant, a colon and the application; the tenant may hold colons itself. */
function isProjectOf(tenantId, projectId) {
  return projectId.lastIndexOf(':') === tenantId.length && projectId.startsWith(tenantId)
}

function namesAnotherTenant(tenantId, input) {
  const tenants = [input?.tenantId, input?.ticket?.tenantId, input?.approval?.tenantId].map(text).filter(Boolean)
  const projects = [input?.projectId, input?.approval?.subject?.projectId].map(text).filter(Boolean)
  return tenants.some((named) => named !== tenantId) || projects.some((named) => !isProjectOf(tenantId, named))
}

async function requireHostTenant(context, input) {
  const tenantId = text(context.api.tenant.getTenantId())
  const foreign = [input, input?.payload].some((names) => namesAnotherTenant(tenantId, names))
  if (tenantId && !foreign && await context.api.tenant.isOrgActive(tenantId)) return
  const error = new Error('tenant is not available')
  error.code = 'VALIDATION_ERROR'
  throw error
}

/** The same methods, each behind that check. Without several organizations they are called as they are. */
function forHostTenant(context, methods) {
  return Object.fromEntries(Object.entries(methods).map(([name, method]) => [
    name,
    (args) => (isMultiOrgStrict(context) ? requireHostTenant(context, args).then(() => method(args)) : method(args)),
  ]))
}

module.exports = { forHostTenant, isMultiOrgStrict, isProjectOf }
