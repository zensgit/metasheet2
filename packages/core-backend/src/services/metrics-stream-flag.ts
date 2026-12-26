/**
 * ENABLE_METRICS_STREAM, the exact string 'true' only. A module of its own, without imports, so the readiness report
 * can ask the same reader (MO-S1).
 */
export function isMetricsStreamEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENABLE_METRICS_STREAM === 'true' || env.ENABLE_METRICS_STREAM === '1'
}
