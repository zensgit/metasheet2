export interface CaptureObservation {
  id: string
  available: boolean
  intent: string
  latencyMs: number
}

export function validTarget(origin: string, sheetId: string): boolean
export function captureCases(options: {
  cases: ReadonlyArray<{ id: string; question: string }>
  origin: string
  sheetId: string
  accessToken: string
  intervalMs?: number
  fetchImpl?: typeof fetch
  expiresAt?: number
  signal?: AbortSignal
  onObservation?: (rows: readonly CaptureObservation[]) => void | Promise<void>
}): Promise<{ ok: boolean; codes: string[]; attempted: number; responses: CaptureObservation[] }>
