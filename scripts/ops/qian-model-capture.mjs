import { setTimeout as wait } from 'node:timers/promises'
import { rulesForCases, validResponse } from './qian-assistant-model-eval.mjs'

// Only MetaSheet's existing session-bound assistant API. Never accept a provider
// URL, arbitrary endpoint, custom request body or redirect from the deployment.
export function validTarget(origin, sheetId) {
  if (typeof origin !== 'string' || typeof sheetId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sheetId)) return false
  try {
    const url = new URL(origin)
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    return url.origin === origin && (url.protocol === 'https:' || (local && url.protocol === 'http:'))
  } catch {
    return false
  }
}

function statusCode(status) {
  switch (status) {
    case 401: return 'SESSION_REQUIRED'
    case 403: return 'ACCESS_DENIED'
    case 429: return 'LIMIT_REACHED'
    default: return 'HTTP_ERROR'
  }
}

export async function captureCases({
  cases, origin, sheetId, accessToken, intervalMs = 2100, fetchImpl = fetch,
  expiresAt = Infinity, onObservation, signal,
}) {
  const responses = []
  let attempted = 0
  const stop = code => ({ ok: false, codes: [code], attempted, responses })
  if (!validTarget(origin, sheetId) || typeof accessToken !== 'string' || !accessToken.trim()
    || !Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 60000
    || !(expiresAt > Date.now())) return stop('INVALID_CAPTURE_TARGET')
  const { validId, maxQuestions } = rulesForCases(cases)
  if (!Array.isArray(cases) || !cases.length || cases.length > maxQuestions
    || !cases.every(row => validId(row?.id) && typeof row.question === 'string'
      && row.question.trim() && row.question.length <= 240)
    || new Set(cases.map(row => row.id)).size !== cases.length) return stop('INVALID_QUESTIONS')

  const policyPath = origin + '/api/multitable/sheets/' + sheetId + '/business-assistant'
  async function request(question) {
    const timeout = AbortSignal.timeout(question ? 65000 : 30000)
    const headers = { Connection: 'close', Authorization: 'Bearer ' + accessToken, Accept: 'application/json' }
    if (question) headers['Content-Type'] = 'application/json'
    const response = await fetchImpl(question ? policyPath + '/stock-preparation-interpret' : policyPath, {
      method: question ? 'POST' : 'GET', headers, redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(question ? { body: JSON.stringify({ question }) } : {}),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      return { code: statusCode(response.status) }
    }
    const body = await response.json()
    if (body?.ok !== true || !body.data) return { code: 'INVALID_RESPONSE' }
    return { data: body.data }
  }

  try {
    if (signal?.aborted) return stop('CANCELLED')
    const policy = await request()
    if (policy.code) return stop(policy.code)
    if (policy.data.enabled !== true || policy.data.mode !== 'inherit') return stop('POLICY_DISABLED')

    for (const { id, question } of cases) {
      if (attempted && intervalMs) await wait(intervalMs, undefined, { signal })
      if (signal?.aborted) return stop('CANCELLED')
      if (Date.now() >= expiresAt) return stop('APPROVAL_EXPIRED')
      // A failed request could already have used quota. Count attempts, never retry.
      attempted++
      const start = performance.now()
      const result = await request(question)
      const latencyMs = Math.round(performance.now() - start)
      if (result.code) return stop(result.code)
      const observation = { id, available: result.data.available, intent: result.data.intent, latencyMs }
      if (!validResponse(observation)) return stop('INVALID_RESPONSE')
      responses.push(observation)
      if (onObservation) {
        try {
          await onObservation(responses)
        } catch {
          return stop('CAPTURE_WRITE_FAILED')
        }
      }
      if (!observation.available) return stop('MODEL_UNAVAILABLE')
    }
    return { ok: true, codes: [], attempted, responses }
  } catch (error) {
    if (signal?.aborted) return stop('CANCELLED')
    if (error instanceof SyntaxError) return stop('INVALID_RESPONSE')
    return stop(error?.name === 'TimeoutError' ? 'TIMEOUT' : 'REQUEST_FAILED')
  }
}
