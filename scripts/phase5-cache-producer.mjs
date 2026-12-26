import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const uptime = 'metasheet_phase5_cache_uptime_seconds'
const counter = 'metasheet_phase5_cache_events_total'
const events = ['memory_read', 'redis_read', 'null_bypass', 'read_error', 'redis_unavailable', 'rbac_bypass']

// Accept only the direct backend exposition. Never merge replicas or retain arbitrary labels.
export function parseCacheProducer(text) {
  let identity
  const counts = new Map()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const name = line.split(/[\s{]/, 1)[0]
    if (name !== uptime && name !== counter) continue

    const sample = line.slice(name.length).match(/^\{([^{}]+)\}[ \t]+(0|[1-9]\d*)$/)
    if (!sample || !Number.isSafeInteger(Number(sample[2]))) return null
    const value = Number(sample[2])
    const labels = new Map()
    for (const field of sample[1].split(',')) {
      const label = field.match(/^([a-z_]+)="([a-z0-9_]+)"$/)
      if (!label || labels.has(label[1])) return null
      labels.set(label[1], label[2])
    }

    if (name === uptime) {
      const instance = labels.get('instance')
      const build = labels.get('build')
      const initial = labels.get('plugin_initial')
      if (identity || labels.size !== 3 || !/^[a-f0-9]{24}$/.test(instance)
          || !/^([a-f0-9]{16}|unknown)$/.test(build)
          || !['memory', 'redis', 'null', 'unknown'].includes(initial)) return null
      identity = { instance, build, plugin_initial: initial, uptime_seconds: value }
    } else {
      const event = labels.get('event')
      if (labels.size !== 1 || !events.includes(event) || counts.has(event)) return null
      counts.set(event, value)
    }
  }
  if (!identity || counts.size !== events.length) return null
  return { ...identity, events: Object.fromEntries(counts) }
}

// The two responses can come from different replicas. Keep the first producer
// and a verdict only. Never combine events from the two scrapes.
export function correlateCacheScrapes(cacheText, latencyText) {
  const first = parseCacheProducer(cacheText)
  const second = parseCacheProducer(latencyText)
  let processMatch = 'unknown'
  if (first && second && first.build !== 'unknown' && second.build !== 'unknown') {
    if (first.instance !== second.instance) {
      processMatch = 'different'
    } else if (first.build === second.build && first.plugin_initial === second.plugin_initial
        && second.uptime_seconds >= first.uptime_seconds
        && events.every(event => second.events[event] >= first.events[event])) {
      processMatch = 'same'
    }
  }
  return { cache_producer: first, sampling: { process: processMatch } }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(parseCacheProducer(readFileSync(process.argv[2], 'utf8'))))
}
