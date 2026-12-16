import { getCurrentInstance, type App } from 'vue'

type ProfileWrite = {
  userId: string
  sameSession: () => boolean
  done: Promise<void>
}

// A write can outlive the member drawer or the page that submitted it.
const writesByApp = new WeakMap<App, Set<ProfileWrite>>()

export function useProfileWrites() {
  const app = getCurrentInstance()!.appContext.app
  const writes = writesByApp.get(app) ?? new Set<ProfileWrite>()
  writesByApp.set(app, writes)

  function pending(userId: string) {
    return Array.from(writes).find(write => write.userId === userId && write.sameSession())
  }

  function begin(userId: string, sameSession: () => boolean) {
    if (pending(userId)) return
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    const write = { userId, sameSession, done }
    writes.add(write)
    return () => {
      writes.delete(write)
      finish()
    }
  }

  return { pending, begin }
}
