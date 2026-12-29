'use strict'

// Decides, before a live run writes a page, whether the source showed that nothing was left out.
//
// `done: true` alone is not proof: the bridge agent before 0.2.0 and the K3 SQL Server channel say it
// on every read, capped or not. A full page therefore needs either a cursor to go on with or
// `metadata.hasMore === false`, which an adapter sets only when the source itself stated the end. This holds
// for later pages too, where a lost cursor looks just like the end.
// A page below the limit is complete: the source had room for more rows and sent none.
// `metadata.recordsMissing === true` means the reply held no record list, which is not an empty source.

const SOURCE_READ_INCOMPLETE = 'SOURCE_READ_INCOMPLETE'

class SourceReadIncompleteError extends Error {
  constructor({ page, rows, limit }) {
    // Counts only. This text is stored on the run and shown to the operator.
    super(`${SOURCE_READ_INCOMPLETE}: cannot confirm that every source row was read (page ${page}, rows ${rows}, limit ${limit}). This page was not written. Raise the batch size or the source read limit, or use a source that supports paging.`)
    this.name = 'SourceReadIncompleteError'
    this.code = SOURCE_READ_INCOMPLETE
  }
}

/**
 * `seenCursors` holds every cursor this run has already read from, trimmed as the read request trims them;
 * a page that returns one of them would be read again for ever.
 */
function assertSourcePageComplete(result, { page, requestedLimit, seenCursors }) {
  const metadata = result.metadata || {}
  const reportsLimit = metadata.limit !== undefined
  // An adapter may clamp the request further (the bridge does) and then reports the limit it applied.
  const limit = reportsLimit ? metadata.limit : requestedLimit
  const rows = result.records.length
  const cursor = result.nextCursor
  const canContinue = result.done !== true && typeof cursor === 'string' && cursor.trim() !== '' && !seenCursors.has(cursor.trim())
  const badLimit = reportsLimit && (!Number.isInteger(limit) || limit < 1 || limit > requestedLimit || rows > limit)
  const saysMore = metadata.hasMore === true || result.done === false || (result.done !== true && Boolean(cursor))
  const unprovenEnd = rows >= limit && metadata.hasMore !== false
  if (metadata.recordsMissing === true || badLimit || ((saysMore || unprovenEnd) && !canContinue)) {
    throw new SourceReadIncompleteError({ page, rows, limit: Number.isInteger(limit) ? limit : 'unknown' })
  }
}

module.exports = { SOURCE_READ_INCOMPLETE, SourceReadIncompleteError, assertSourcePageComplete }
