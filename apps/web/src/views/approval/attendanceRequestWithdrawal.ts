export interface RequestSnapshot {
  version: number
  fingerprint: string
}

// The attendance detail omits requestSnapshot when no calculation snapshot exists.
// The cancellation boundary represents that state as version 0 and a zero fingerprint.
export function parseWithdrawalSnapshot(value: unknown): RequestSnapshot | null {
  if (value === undefined || value === null) return { version: 0, fingerprint: '0'.repeat(64) }
  if (typeof value !== 'object') return null
  const snapshot = value as Record<string, unknown>
  if (!Number.isSafeInteger(snapshot.version) || (snapshot.version as number) < 1
    || typeof snapshot.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot.fingerprint)) return null
  return { version: snapshot.version as number, fingerprint: snapshot.fingerprint }
}

export function withdrawalResource(type: string): string {
  if (type === 'shift_swap') return 'shift-swap-requests'
  if (type === 'schedule_dispatch') return 'schedule-dispatch-requests'
  return 'requests'
}
