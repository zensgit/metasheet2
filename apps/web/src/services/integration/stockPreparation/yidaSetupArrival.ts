import { readAuthSessionSignature } from '../../../composables/authPrincipal'

/** The session that asked to arrive at the first-time YiDa setup. In memory only, and good for one arrival. */
let requestedBy: string | null = null

export function requestYidaSetupOpen(): void {
  requestedBy = readAuthSessionSignature()
}

/** Uses the request up, whether or not it still counts. */
export function takeYidaSetupOpen(): boolean {
  const mine = requestedBy !== null && requestedBy !== 'invalid' && requestedBy === readAuthSessionSignature()
  requestedBy = null
  return mine
}
