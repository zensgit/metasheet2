interface Sample {
  sampledAt: number
  positionMs: number
  playing: boolean
  periodic: boolean
}

// Match the server's wall-clock cap. Only the server can award watch credit.
const PLAYBACK_RATE_CAP = 2

function continuous(from: Pick<Sample, 'positionMs' | 'sampledAt'>, to: Sample): boolean {
  const movement = to.positionMs - from.positionMs
  return movement > 0 && movement <= (to.sampledAt - from.sampledAt) * PLAYBACK_RATE_CAP
}

// Keep the scheduled head fixed. Only combine adjacent timer ticks behind it,
// never play, pause, seek or end events, or more than one server credit window.
export function queueHeartbeat<T extends Sample>(queue: T[], sample: T): void {
  const tail = queue.at(-1)
  const before = queue.at(-2)
  if (sample.periodic && tail?.periodic && before && sample.sampledAt - before.sampledAt <= 30_000
    && continuous(before, tail) && continuous(tail, sample)) {
    queue.pop()
  }
  queue.push(sample)
}

export function createHeartbeatPacer() {
  let previous: { sampledAt: number; positionMs: number; confirmedAt: number } | null = null
  let timer: number | null = null

  function defer(sample: Sample, resume: () => void): boolean {
    if (timer !== null) return true
    if (!previous || !sample.playing) return false

    // A slow request or response can put several samples in the queue. Space
    // them from the last acknowledgement, without turning a jump into a wait.
    if (!continuous(previous, sample)) return false
    const movement = sample.positionMs - previous.positionMs
    const wait = Math.ceil(previous.confirmedAt + movement / PLAYBACK_RATE_CAP - performance.now())
    if (wait <= 0) return false
    timer = window.setTimeout(() => {
      timer = null
      resume()
    }, wait)
    return true
  }

  function confirm(sampledAt: number, positionMs: number): void {
    previous = { sampledAt, positionMs, confirmedAt: performance.now() }
  }

  function reset(): void {
    if (timer !== null) window.clearTimeout(timer)
    timer = null
    previous = null
  }

  return { defer, confirm, reset }
}
