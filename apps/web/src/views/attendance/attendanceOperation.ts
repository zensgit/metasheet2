import type { apiFetch } from '../../utils/api'
import { randomUuid } from '../../utils/uuid'

// Legacy organizations accept the original payload. W4 explicitly refuses that
// payload before business writes. Only that refusal negotiates an identified command.
export function createAttendanceOperationSender() {
  const unconfirmed = new Map<string, string>()
  return async (send: typeof apiFetch, path: string, payload: object, preconditions: object | null = {}) => {
    const key = JSON.stringify([path, payload, preconditions])
    let operationId = unconfirmed.get(key)
    const post = (body: object) => send(path, { method: 'POST', body: JSON.stringify(body) })
    if (!operationId) {
      const response = await post(payload)
      if (response.status !== 422 || preconditions === null) return response
      const refusal = await response.clone().json().catch(() => null)
      if (refusal?.error?.code !== 'W4C0_OPERATION_ID_REQUIRED') return response
      operationId = randomUuid()
      unconfirmed.set(key, operationId)
    }
    const response = await post({ ...payload, ...preconditions, operationId })
    if (response.ok && (await response.clone().json().catch(() => null))?.ok === true) unconfirmed.delete(key)
    return response
  }
}

// The server requires an operation id when a request is created for another employee, so creation
// sends one with the first request. The id follows the endpoint and payload and is reused for
// retries until the server confirms the request.
export function createAttendanceIdentifiedCreateSender() {
  const unconfirmed = new Map<string, string>()
  return async (send: typeof apiFetch, path: string, payload: object) => {
    const key = JSON.stringify([path, payload])
    let operationId = unconfirmed.get(key)
    if (!operationId) {
      operationId = randomUuid()
      unconfirmed.set(key, operationId)
    }
    const response = await send(path, { method: 'POST', body: JSON.stringify({ ...payload, operationId }) })
    if (response.ok && (await response.clone().json().catch(() => null))?.ok === true) unconfirmed.delete(key)
    return response
  }
}
