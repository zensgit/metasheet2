const LOGOUT_UNCONFIRMED_KEY = 'metasheet_logout_unconfirmed'

interface LogoutResponse {
  ok: boolean
  status: number
}

// Waits at most three seconds. A slower request is left running: it may still end the session.
export async function confirmServerLogout(
  request: () => Promise<LogoutResponse>,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), 3000)
  })

  try {
    const response = await Promise.race([
      Promise.resolve().then(request),
      timedOut,
    ])
    return response !== null && (response.ok || response.status === 401)
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

export function markLogoutUnconfirmed(): void {
  try {
    sessionStorage.setItem(LOGOUT_UNCONFIRMED_KEY, '1')
  } catch {
    // A blocked session store must not prevent local sign-out.
  }
}

export function consumeLogoutUnconfirmed(): boolean {
  try {
    const unconfirmed = sessionStorage.getItem(LOGOUT_UNCONFIRMED_KEY) === '1'
    if (unconfirmed) sessionStorage.removeItem(LOGOUT_UNCONFIRMED_KEY)
    return unconfirmed
  } catch {
    return false
  }
}
