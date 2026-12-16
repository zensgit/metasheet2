import { createHash, randomBytes } from 'node:crypto'
import client from 'prom-client'
import { getBuildInfo } from '../config/build-info'
import { createLogger } from '../core/logger'

const events = ['memory_read', 'redis_read', 'null_bypass', 'read_error', 'redis_unavailable', 'rbac_bypass'] as const
const eventMetric = 'metasheet_phase5_cache_events_total'
const reads = new client.Counter({
  name: eventMetric,
  help: 'Cache read attempts, bypasses and failures (overlapping events, not the SLO denominator)',
  labelNames: ['event'] as const,
  registers: [],
})
for (const event of events) reads.inc({ event }, 0)

export function recordCacheEvent(event: typeof events[number]): void {
  reads.inc({ event })
}

let pluginInitial: 'memory' | 'redis' | 'null' | 'unknown' = 'unknown'

export function recordPluginCacheStart(implementation: typeof pluginInitial): void {
  pluginInitial = implementation
}

function buildFingerprint(): string {
  try {
    const commit = getBuildInfo().commit
    if (commit && /^[a-f0-9]{40}$/i.test(commit)) {
      return createHash('sha256').update(commit.toLowerCase()).digest('hex').slice(0, 16)
    }
  } catch {
    // Missing provenance must not block installing the metrics routes.
  }
  return 'unknown'
}

export function registerPhase5Cache(registry: client.Registry): void {
  // Read provenance once at HTTP setup, never on unrelated CLI or service imports.
  if (registry.getSingleMetric(eventMetric)) return
  const instance = randomBytes(12).toString('hex')
  const build = buildFingerprint()

  registry.registerMetric(reads)
  registry.registerMetric(new client.Gauge({
    name: 'metasheet_phase5_cache_uptime_seconds',
    help: 'Backend process age with opaque process and build identifiers and initial plugin cache',
    labelNames: ['instance', 'build', 'plugin_initial'] as const,
    registers: [],
    collect() {
      this.reset()
      this.set({ instance, build, plugin_initial: pluginInitial }, Math.floor(process.uptime()))
    },
  }))

  // Join a scrape to an authorized startup record without exposing the host or PID.
  try {
    createLogger('Phase5Cache').logWithoutRequestContext('info', 'PHASE5_CACHE_PRODUCER_STARTED', { instance, build })
  } catch {
    // Logging is optional; the metrics route must remain available.
  }
}
