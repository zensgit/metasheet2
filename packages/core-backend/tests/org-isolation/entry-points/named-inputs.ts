import type { Naming } from './probes'

/**
 * Some strict schemas reject unknown keys before looking up the object. Pin the exact
 * input and response for those routes. The owner must see the same rejection, then
 * succeed without the extra key. A refusal based on the target is tested separately.
 */
interface SchemaErrors {
  query?: string
  body?: string
  bodyOrgId?: string
}

const body = { body: 'VALIDATION_ERROR' }
const query = { query: 'VALIDATION_ERROR' }
const both = { ...query, ...body }
const errors: Readonly<Record<string, SchemaErrors>> = {
  'POST /api/elearning/admin/analytics/departments/:departmentId/daily/:statsDate/multitable': {
    query: 'invalid_input', body: 'invalid_input',
  },
  'POST /api/permissions/v2/business-check': { body: 'Invalid request' },

  'PUT /api/data-sources/:id/credentials': body,
  // A group belongs to a sheet or to an organization, never to both.
  'POST /api/multitable/dingtalk-groups': { bodyOrgId: 'VALIDATION_ERROR' },

  'PATCH /api/multitable/bases/:baseId': { body: 'INVALID_NAME' },
  'PATCH /api/multitable/sheets/:sheetId': { body: 'INVALID_NAME' },
  'POST /api/multitable/fields/:fieldId/retype-execute': body,
  'POST /api/multitable/fields/:fieldId/retype-preview': body,
  'POST /api/multitable/fields/:fieldId/retype-undo': body,
  'POST /api/multitable/batch-push-context/:instanceId/results': body,
  'POST /api/multitable/sheets/:sheetId/batch-pushes/preview': body,
  'PUT /api/multitable/sheets/:sheetId/batch-result-config': body,
  'POST /api/multitable/sheets/:sheetId/batch-workflow-dry-run': body,
  'PUT /api/multitable/sheets/:sheetId/batch-workflow-links': body,
  'POST /api/multitable/batch-pushes/:pushId/route-preview': body,
  'POST /api/multitable/batch-pushes/:pushId/groups/:groupId/send': body,

  'PUT /api/multitable/business-assistant/model-center': { ...query, body: 'INVALID_MODEL_SETTINGS' },
  'DELETE /api/multitable/business-assistant/model-center/models/:id': query,
  'POST /api/multitable/business-assistant/model-center/models': query,
  'PUT /api/multitable/business-assistant/model-center/models/:id': query,
  'POST /api/multitable/business-assistant/model-center/test': both,
  'POST /api/multitable/business-assistant/purchase-analysis': both,
  'POST /api/multitable/business-assistant/purchase-query': body,
  'POST /api/multitable/business-assistant/drafts': body,
  'POST /api/multitable/business-assistant/drafts/:id/commit': body,
  'POST /api/multitable/business-assistant/follow-up-drafts': body,
  'POST /api/multitable/business-assistant/follow-up-drafts/:id/commit': body,
  'POST /api/multitable/business-assistant/shared-view-drafts': body,
  'POST /api/multitable/business-assistant/shared-view-drafts/:id/commit': body,
  'PUT /api/multitable/sheets/:sheetId/business-assistant': body,
  'PATCH /api/multitable/sheets/:sheetId/business-assistant/follow-up/items/:id': body,
  'POST /api/multitable/sheets/:sheetId/business-assistant/interpret': body,
  'POST /api/multitable/sheets/:sheetId/business-assistant/procurement-brief': body,
  'POST /api/multitable/sheets/:sheetId/business-assistant/stock-preparation-chat': body,
  'POST /api/multitable/sheets/:sheetId/business-assistant/stock-preparation-interpret': body,
  'POST /api/multitable/sheets/:sheetId/business-assistant/table-structure': body,

  'POST /api/multitable/sheets/:sheetId/recovery-archive/captures': both,
  'POST /api/multitable/sheets/:sheetId/recovery-archive/execute': both,
  'POST /api/multitable/sheets/:sheetId/recovery-archive/jobs/:jobId/cancel': both,
  'POST /api/multitable/sheets/:sheetId/recovery-archive/jobs/:jobId/resume': both,
  'POST /api/multitable/sheets/:sheetId/recovery-archive/jobs/accept': both,
  'POST /api/multitable/sheets/:sheetId/recovery-archive/preview': both,
}

export function namedInputError(key: string, [place, name]: Naming): string | undefined {
  if (place === 'headers') return undefined
  // Both mounts and the method override run the same handler and schema.
  const schema = errors[key.replace(/^OVERRIDE /, '').replace('/api/univer-meta/', '/api/multitable/')]
  if (place === 'body' && name === 'orgId') return schema?.bodyOrgId ?? schema?.body
  return schema?.[place]
}
