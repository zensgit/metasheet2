/**
 * AOI-12 (attendance org isolation, decision D15 (a)) — the capability that marks ONE approval action
 * request as dispatched by the cancel-round entry port, the host port behind the attendance-side
 * cancel-round routes.
 *
 * With session-org enforcement on, the approval service refuses approve, reject and revoke on a cancel
 * round whose original document is an attendance request, unless the request object it is handed is
 * one the entry port registered here for that same engine instance. Those routes resolve the row in
 * the caller's session org first; every other door into the service (the central actions route, the
 * card delivery route, the card stream callback) reads no session org and is answered with the
 * refusal below.
 *
 * The capability is the IDENTITY of the object the port builds, bound to one engine instance. It is
 * not a property, a header, a body field or an argument: nothing a client sends can carry it, a copy
 * of a registered object does not carry it, and a registered object does not carry it to another
 * instance. The map is private to this module and holds its keys weakly, so a registration lives
 * exactly as long as the request object does.
 *
 * Zero imports on purpose: the service and the port both import this module, and it must never import
 * either of them.
 */

/** The refusal's stable code. Minted by the approval service's cancel-round gate only. */
export const CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE = 'ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED'

/** Values-free: shown verbatim by the surfaces that render the service's message. */
export const CANCEL_ROUND_CENTRAL_DECISION_REFUSED_MESSAGE = 'This cancellation is handled in the attendance application'

const entryPortDispatches = new WeakMap<object, string>()

/**
 * Registers `request` as dispatched by the entry port on `engineInstanceId`. The entry port is the
 * only production caller (a unit census pins the single call site).
 */
export function grantCancelRoundEntryPortDispatchV1(request: object, engineInstanceId: string): void {
  entryPortDispatches.set(request, engineInstanceId)
}

/** True only for the very object the entry port registered, and only for that engine instance. */
export function isCancelRoundEntryPortDispatchV1(request: unknown, engineInstanceId: string): boolean {
  if (typeof request !== 'object' || request === null) return false
  const grantedFor = entryPortDispatches.get(request)
  return typeof grantedFor === 'string' && grantedFor === engineInstanceId
}
