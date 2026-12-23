import { getRequestReceivedAt } from '../context/request-context'
import { USER_ACCESS_WRITE_DEADLINE_MS } from './user-access-lock'

/**
 * The time by which a write made for the current request should have committed: the write budget
 * counted from the arrival of the request, so that what ran before the handler (authentication, body
 * parsing, a password hash) is inside it. Outside a request the budget counts from now.
 */
export function requestWriteDeadlineAt(now: number = Date.now()): number {
  return (getRequestReceivedAt() ?? now) + USER_ACCESS_WRITE_DEADLINE_MS
}
