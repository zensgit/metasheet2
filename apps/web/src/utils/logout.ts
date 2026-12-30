const LOGOUT_UNCONFIRMED_KEY = 'metasheet_logout_unconfirmed'
const EXPLICIT_LOGOUT_KEY = 'metasheet_explicit_logout'

// Survive the shell's full navigation to /login, including reloads in this tab.
// Server confirmation only affects the separate, one-time warning below.
export function setExplicitLogout(signedOut: boolean): void {
  try {
    if (signedOut) sessionStorage.setItem(EXPLICIT_LOGOUT_KEY, '1')
    else sessionStorage.removeItem(EXPLICIT_LOGOUT_KEY)
  } catch {
    // Storage restrictions must not prevent sign-out or manual sign-in.
  }
}

export function hasExplicitLogout(): boolean {
  try {
    return sessionStorage.getItem(EXPLICIT_LOGOUT_KEY) === '1'
  } catch {
    // Without tab storage we cannot rule out a sign-out. Wait for a click.
    return true
  }
}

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
