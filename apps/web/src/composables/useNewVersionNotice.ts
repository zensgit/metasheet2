import { ref, watch, type Ref } from 'vue'

const CHECK_INTERVAL = 10 * 60 * 1000

function entryName(root: ParentNode): string | undefined {
  const scripts = root.querySelectorAll('script[type="module"][src]')
  if (scripts.length !== 1) return
  const src = scripts[0].getAttribute('src')
  const prefix = `${import.meta.env.BASE_URL}assets/`
  if (!src?.startsWith(prefix)) return
  const name = src.slice(prefix.length)
  return /^index-[\w-]+\.js$/.test(name) ? name : undefined
}

export function useNewVersionNotice(enabled: Ref<boolean>) {
  const version = ref<string>()
  const dismissed = new Set<string>()
  let nextCheck = 0

  watch(enabled, (active, _previous, onCleanup) => {
    if (!active || import.meta.env.DEV || window.self !== window.top) return
    const running = entryName(document)
    if (!running) return

    let pending: AbortController | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let poll: ReturnType<typeof setTimeout> | undefined

    async function check() {
      const now = Date.now()
      clearTimeout(poll)
      if (document.visibilityState !== 'visible') return
      poll = setTimeout(check, now < nextCheck ? nextCheck - now : CHECK_INTERVAL)
      if (pending || now < nextCheck) return
      nextCheck = now + CHECK_INTERVAL
      const controller = new AbortController()
      pending = controller
      timeout = setTimeout(() => controller.abort(), 10_000)
      let confirmed: string | undefined
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}index.html`, {
          cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: controller.signal,
        })
        const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (response.status !== 200 || response.redirected || mime !== 'text/html') return

        // Keep gateway markup inert, including images and frames.
        const template = document.createElement('template')
        template.innerHTML = await response.text()
        const root = template.content
        if (controller.signal.aborted || root.querySelector('title')?.textContent !== 'MetaSheet'
          || !root.querySelector('div#app') || root.querySelector('base')) return
        const installed = entryName(root)
        if (!installed) return
        if (installed !== running && !dismissed.has(installed)) confirmed = installed
      } catch {
        // A failed check is not evidence of an upgrade.
      } finally {
        if (pending === controller) version.value = confirmed
        clearTimeout(timeout)
        pending = undefined
      }
    }

    if (document.visibilityState === 'visible') poll = setTimeout(check, CHECK_INTERVAL)
    document.addEventListener('visibilitychange', check)
    onCleanup(() => {
      document.removeEventListener('visibilitychange', check)
      clearTimeout(poll)
      clearTimeout(timeout)
      pending?.abort()
      pending = undefined
      version.value = undefined
    })
  }, { immediate: true })

  function dismiss() {
    if (version.value) dismissed.add(version.value)
    version.value = undefined
  }

  return { version, dismiss }
}
