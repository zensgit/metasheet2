import { ServiceError } from './ApprovalBridgeService'

/** Reads the version of the handler form displayed to the client. */
export function readHandlerVersion(body: Record<string, unknown>): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedVersion')) return undefined
  const version = body.expectedVersion
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new ServiceError('Handler version must be a non-negative integer', 400, 'APPROVAL_VERSION_INVALID')
  }
  return version
}
