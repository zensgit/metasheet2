export class SqlReadTimeout extends Error {
  constructor() {
    super('SQL read timed out')
    this.name = 'TimeoutError'
  }
}

const now = () => Math.floor(performance.now())

export function readDeadline(ms: number): number {
  if (!Number.isInteger(ms) || ms < 1 || ms > 0x7fffffff) throw new RangeError('Invalid SQL read deadline')
  return now() + ms
}

export function remainingReadMs(deadline: number): number {
  const remaining = deadline - now()
  if (remaining <= 0) throw new SqlReadTimeout()
  return remaining
}

// Bound the wait for a driver promise. Dispose of late pool checkouts. Once a query has
// started the caller must also stop it in the database and handle connection cleanup.
export async function waitForRead<T>(pending: Promise<T>, deadline: number, onLate?: (value: T) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  try {
    return await Promise.race([
      pending.then(value => {
        if (!expired && now() < deadline) return value
        onLate?.(value)
        throw new SqlReadTimeout()
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true
          reject(new SqlReadTimeout())
        }, Math.max(0, deadline - now()))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
