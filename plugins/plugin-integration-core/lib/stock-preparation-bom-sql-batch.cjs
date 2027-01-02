'use strict'

const { MAX_READ_LIMIT } = require('./contracts.cjs')

// Only the unwrapped native SQL adapter can coalesce reads. A checkpoint Proxy,
// deadline wrapper or replacement read() must receive each request separately.
const readers = new WeakMap()
function registerBomSqlReader(adapter, reader) {
  readers.set(adapter, { ...reader, read: adapter.read })
}

// The queue belongs to one expansion. Only first pages of part and head lookups can
// share a SELECT. Detail order is source order and must never depend on an IN plan.
function createBomSqlBatch({
  adapter, plan, concurrency, createReadLimiter, readField,
  refuseAfterClose, StockPreparationBomExpansionError,
}) {
  const sql = readers.get(adapter)
  if (!sql || sql.read !== adapter.read || plan.part.object === plan.bomHead.object) return null
  // The outer limiter bounds logical pages ahead of the walk. This limiter bounds
  // physical reads, including the original per-key SELECTs on a saturated bucket.
  const limiter = createReadLimiter(concurrency)
  let active = 0
  let peak = 0
  const physical = []
  const proofs = new Map()
  const select = (pages, issue) => new Promise((resolve, reject) => {
    const task = limiter.submit(async () => {
      active++
      try {
        refuseAfterClose()
        physical.push(pages)
        peak = Math.max(active, peak)
        resolve(await issue())
      } catch (error) {
        reject(error)
      } finally {
        active--
      }
    })
    task.reject = reject
  })
  const single = (input, stat) => select([stat], () => adapter.read(input))
  const pending = new Map()
  let enabled

  async function flush(group) {
    const { bucket, object, key, requests, first } = group
    if (pending.get(bucket) === group) pending.delete(bucket)
    try {
      refuseAfterClose()
      if (requests.size === 1) {
        const request = requests.values().next().value
        request.resolve(single(first, request.stat))
        return
      }
      const pages = Array.from(requests.values(), request => request.stat)
      if (!proofs.has(object)) proofs.set(object, select(pages, () => sql.probe(object, key)))
      const proof = await proofs.get(object)
      if (!proof) {
        for (const request of requests.values()) request.resolve(single(request.input, request.stat))
        return
      }
      const page = await select(pages, () => sql.readBatch(first, key, [...requests.keys()], proof))
      const limit = Math.min(first.limit, MAX_READ_LIMIT)
      if (page.records.length > limit) {
        throw new StockPreparationBomExpansionError('SQL batch exceeded the read bound', {
          code: 'read_page_incomplete', object, page: 0,
        })
      }
      for (const row of page.records) {
        const request = requests.get(readField(row, key))
        // Only an unassignable key invalidates the whole batch. readPages checks
        // other filters per page so the walk sees errors in its original order.
        if (!request) {
          throw new StockPreparationBomExpansionError('SQL batch returned an unexpected row', {
            code: 'read_row_mismatch', object, field: key, page: 0,
          })
        }
        request.records.push(row)
      }
      // A full page proves nothing about any key. Multiple rows for a single key
      // may also have a different order. In either case the original per-key SELECT
      // supplies that key's order and cursor. Never retry errors or malformed pages.
      for (const { input, stat, records, resolve } of requests.values()) {
        if (page.records.length === limit || records.length > 1) resolve(single(input, stat))
        else resolve({ records, done: true, nextCursor: null })
      }
    } catch (error) {
      for (const request of requests.values()) request.reject(error)
    }
  }

  return {
    report(readStats) {
      const claimed = new Set(readStats)
      return {
        maxReadsInFlight: peak,
        queriesIssued: physical.length,
        queriesNotConsumed: physical.filter(pages => !pages.some(page => claimed.has(page))).length,
      }
    },
    get enabled() { return enabled },
    close() {
      for (const task of limiter.dropQueued()) task.reject(new Error('BOM read closed'))
    },
    read(input, stat) {
      // The entry read runs alone before any read-ahead. Check the dialect here,
      // inside the ordinary read/error boundary, once per expansion and principal.
      if (enabled === undefined) {
        return sql.supported().then(supported => {
          enabled = supported
          refuseAfterClose()
          return enabled ? single(input, stat) : adapter.read(input)
        })
      }
      if (!enabled) return adapter.read(input)
      const { object, filters } = input
      const key = object === plan.part.object ? plan.part.idField
        : object === plan.bomHead.object ? plan.bomHead.parentPartField : undefined
      if (!key || input.cursor || input.limit < 3 || typeof filters[key] !== 'string') return single(input, stat)
      const bucket = JSON.stringify([object, ...Object.entries(filters).filter(([field]) => field !== key)])
      const id = filters[key]
      let group = pending.get(bucket)
      if (group?.requests.has(id)) return single(input, stat)
      if (!group || group.requests.size >= Math.min(16, input.limit - 1)) {
        group = { bucket, object, key, first: input, requests: new Map() }
        pending.set(bucket, group)
        setImmediate(() => flush(group))
      }
      return new Promise((resolve, reject) => group.requests.set(id, { input, stat, records: [], resolve, reject }))
    },
  }
}

module.exports = { registerBomSqlReader, createBomSqlBatch }
