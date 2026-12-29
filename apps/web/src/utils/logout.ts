const LOGOUT_UNCONFIRMED_KEY = 'metasheet_logout_unconfirmed'

interface LogoutResponse {
  ok: boolean
  status: number
}

// Call after the local sign-in is cleared. Waits at most three seconds; a slower request is left running,
// since it may still end the session. The marker is set first: another request may leave the page meanwhile.
export async function finishServerLogout(request: () => Promise<LogoutResponse>): Promise<void> {
  markLogoutUnconfirmed()
  let timeout: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), 3000)
  })

  try {
    const response = await Promise.race([Promise.resolve().then(request), timedOut])
    if (response !== null && (response.ok || response.status === 401)) consumeLogoutUnconfirmed()
  } catch {
    // Not confirmed: the marker stays for the login page.
  } finally {
    clearTimeout(timeout)
  }
}

function markLogoutUnconfirmed(): void {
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
