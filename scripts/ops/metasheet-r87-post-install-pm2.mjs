// Post-install PM2 confirmation for the Windows R87 outer kit (`R87.mjs` confirmRestart).
// RC1 required the same PM2 id, a new pid, and a strictly higher restart_time. A start-script
// relaunch (delete + start) resets restart_time, so a healthy new pid was reported as
// POST_INSTALL_PM2_UNCONFIRMED. The next outer kit must call this function.

export const POST_INSTALL_PM2_UNCONFIRMED =
  'POST_INSTALL_PM2_UNCONFIRMED: inspect the completed installation before any retry'

function freshProcess(previous, next) {
  return !!next && next.online === true &&
    Number.isSafeInteger(next.pid) && next.pid > 0 && next.pid !== previous.pid &&
    Number.isSafeInteger(next.restarts) && next.restarts >= 0
}

export async function confirmRestart(previous, current, healthy, wait, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    const next = current()
    // An in-place `pm2 restart` keeps the id and increases restart_time. A delete+start
    // relaunch may keep or replace the id and resets restart_time. A new pid that answers
    // /health is the process this upgrade brought up either way.
    if (freshProcess(previous, next) && await healthy(next.pid)) {
      const confirmed = current()
      if (confirmed.online && confirmed.id === next.id && confirmed.pid === next.pid &&
          confirmed.restarts === next.restarts) return
    }
    if (i + 1 < attempts) await wait()
  }
  throw Error(POST_INSTALL_PM2_UNCONFIRMED)
}
