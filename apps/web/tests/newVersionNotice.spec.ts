import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NewVersionNotice from '../src/components/NewVersionNotice.vue'

const isZh = ref(true)
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh }) }))

const interval = 600_000
const enabled = ref(true)
const request = vi.fn()
const reload = vi.fn()
let app: App | undefined
let container: HTMLElement
let script: HTMLScriptElement

function page(hash = 'new', base = '/') {
  return `<!doctype html><html><head><title>MetaSheet</title>
    <script type="module" crossorigin src="${base}assets/index-${hash}.js"></script>
    </head><body><div id="app"></div></body></html>`
}

function response(html = page(), status = 200, mime = 'text/html; charset=utf-8') {
  return { status, headers: new Headers({ 'content-type': mime }), text: async () => html }
}

function mount() {
  app = createApp({ render: () => h(NewVersionNotice, { enabled: enabled.value }) })
  app.mount(container)
}

async function visibility(state: DocumentVisibilityState = 'visible') {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(0)
  await nextTick()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('DEV', false)
  vi.stubEnv('BASE_URL', '/')
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(response()))
  vi.stubGlobal('location', { reload: reload.mockReset() })
  enabled.value = true
  isZh.value = true
  container = document.createElement('div')
  script = document.createElement('script')
  script.type = 'module'
  script.src = '/assets/index-old.js'
  document.head.append(script)
})

afterEach(() => {
  app?.unmount()
  app = undefined
  script.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('new version notice', () => {
  it('checks the deployment base on return and reloads only on explicit request', async () => {
    vi.stubEnv('BASE_URL', '/nested/')
    script.src = '/nested/assets/index-old.js'
    request.mockResolvedValue(response(page('next', '/nested/')))
    mount()
    await visibility('hidden')
    expect(request).not.toHaveBeenCalled()
    await visibility()
    expect(request).toHaveBeenCalledWith('/nested/index.html', {
      cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: expect.any(AbortSignal),
    })
    expect(container.querySelector('[role="status"]')?.textContent).toContain('请先保存')
    isZh.value = false
    await nextTick()
    expect(container.textContent).toContain('Save your work')
    expect(reload).not.toHaveBeenCalled()
    container.querySelector('button')!.click()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('polls a continuously visible tab every ten minutes and stops when hidden or disabled', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    mount()
    await vi.advanceTimersByTimeAsync(interval - 1)
    expect(request).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(interval + 1)
    expect(request).toHaveBeenCalledTimes(2)
    await visibility('hidden')
    await vi.advanceTimersByTimeAsync(interval)
    expect(request).toHaveBeenCalledTimes(2)
    await visibility()
    expect(request).toHaveBeenCalledTimes(3)
    enabled.value = false
    await nextTick()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('withdraws a confirmed upgrade on 503 and restores it on a good check', async () => {
    mount()
    await visibility()
    expect(container.querySelector('[role="status"]')).not.toBeNull()
    request.mockResolvedValueOnce(response(page(), 503))
    vi.setSystemTime(Date.now() + interval)
    await visibility()
    expect(container.textContent).toBe('')
    vi.setSystemTime(Date.now() + interval)
    await visibility()
    expect(container.querySelector('[role="status"]')).not.toBeNull()
  })

  it('throttles for ten minutes and remembers dismissals across route changes by filename', async () => {
    mount()
    await visibility()
    const later = container.querySelectorAll('button')[1]
    expect(later.textContent).toBe('稍后')
    later.click()
    await nextTick()
    expect(container.textContent).toBe('')
    enabled.value = false
    await nextTick()
    enabled.value = true
    await nextTick()
    vi.advanceTimersByTime(interval - 1)
    await visibility()
    expect(request).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await visibility()
    expect(request).toHaveBeenCalledTimes(2)
    expect(container.textContent).toBe('')
    request.mockResolvedValue(response(page('newer')))
    vi.advanceTimersByTime(interval)
    await visibility()
    expect(container.textContent).toContain('系统已升级')
    expect(reload).not.toHaveBeenCalled()
    request.mockResolvedValue(response(page('old')))
    vi.advanceTimersByTime(interval)
    await visibility()
    expect(container.textContent).toBe('')
  })

  it.each([
    ['same entry', response(page('old'))],
    ['maintenance', response(page(), 503)],
    ['partial', response(page(), 206)],
    ['wrong mime', response(page(), 200, 'text/plain')],
    ['gateway', response(page().replace('MetaSheet', 'Gateway'))],
    ['missing mount', response(page().replace('id="app"', ''))],
    ['wrong base', response(page('new', '/other/'))],
    ['ambiguous', response(page() + page('another'))],
    ['unparseable', response('')],
  ])('ignores %s', async (_label, result) => {
    request.mockResolvedValue(result)
    mount()
    await visibility()
    expect(request).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe('')
    expect(reload).not.toHaveBeenCalled()
  })

  it('recovers quietly after a network failure', async () => {
    request.mockRejectedValueOnce(new TypeError())
    mount()
    await visibility()
    expect(container.textContent).toBe('')
    vi.advanceTimersByTime(interval)
    await visibility()
    expect(container.textContent).toContain('系统已升级')
  })

  it.each(['dev', 'source', 'disabled'])('skips checks when %s', async (reason) => {
    if (reason === 'dev') vi.stubEnv('DEV', true)
    if (reason === 'source') script.src = '/src/main.ts'
    if (reason === 'disabled') enabled.value = false
    mount()
    await visibility()
    expect(request).not.toHaveBeenCalled()
  })

  it('does not overlap checks or publish a late result after timeout', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void
    request.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    mount()
    await visibility()
    vi.setSystemTime(Date.now() + interval)
    await visibility()
    expect(request).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10_000)
    expect(request.mock.calls[0][1].signal.aborted).toBe(true)
    resolve(response())
    await vi.advanceTimersByTimeAsync(0)
    expect(container.textContent).toBe('')
  })

  it('aborts and removes the timer and listener on unmount', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void
    request.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    mount()
    await visibility()
    app!.unmount()
    app = undefined
    expect(request.mock.calls[0][1].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    resolve(response())
    await vi.advanceTimersByTimeAsync(interval)
    await visibility()
    expect(request).toHaveBeenCalledTimes(1)
  })
})
