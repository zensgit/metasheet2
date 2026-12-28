'use strict'

// A shared stock table has no per-project registry row. Its durable plugin storage holds a mark for
// each unfinished pull. Each lease writes a DIFFERENT key. A process that wakes up after losing its
// lease can only remove the keys it saw, never a later lease's mark, even if the clock reads the same.
// A resumed job replaces its earlier mark only after the new one is on disk.

const { createHash } = require('node:crypto')

const SHARED_WRITE_MARK_KEY_PREFIX = 'stock-preparation:shared-write-mark:'
const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function projectPrefix({ tenantId, sheetId, projectNo }) {
  if (![tenantId, sheetId, projectNo].every((part) => typeof part === 'string' && part.trim())) {
    throw new Error('stock-prep shared write mark: tenantId, sheetId and projectNo are required')
  }
  return SHARED_WRITE_MARK_KEY_PREFIX + digest([tenantId, sheetId, projectNo.trim()]) + ':'
}

async function matchingKeys(storage, prefix) {
  // Older hosts list every key. Never depend on the host filtering them.
  const keys = typeof storage.list === 'function' ? await storage.list(prefix) : [...storage.keys()]
  return keys.filter((key) => typeof key === 'string' && key.startsWith(prefix))
}

async function isUnfinished(storage, scope) {
  return (await matchingKeys(storage, projectPrefix(scope))).length > 0
}

async function readMarks(storage, prefix) {
  const marks = []
  for (const key of await matchingKeys(storage, prefix)) {
    const mark = await storage.get(key)
    // A malformed value continues to block export. No cleanup can prove that this key is safe to remove.
    if (typeof mark?.runId === 'string' && Number.isSafeInteger(mark.fencingEpoch) && mark.fencingEpoch > 0) {
      marks.push({ ...mark, key })
    }
  }
  return marks
}

/** Under the lease, before the first row changes. A throw means: do not write. */
async function begin(storage, scope, { runId, at, fencingEpoch }) {
  if (!Number.isSafeInteger(fencingEpoch) || fencingEpoch <= 0 || !runId) throw new Error('stock-prep write lease required')
  const prefix = projectPrefix(scope) + digest([runId]) + ':'
  const previous = await readMarks(storage, prefix)
  await storage.set(prefix + fencingEpoch + ':write', {
    tenantId: scope.tenantId, projectNo: scope.projectNo.trim(), runId, fencingEpoch, at: at.toISOString(),
  })
  for (const mark of previous) {
    if (mark.fencingEpoch < fencingEpoch) await storage.delete(mark.key)
  }
}

/**
 * A complete write covers earlier leases too. A pull that changed nothing knows only about writes
 * from before it started reading. A partial pull only retires its own job's mark.
 */
async function finish(storage, scope, { runId, complete, startedAt, fencingEpoch }) {
  const marks = await readMarks(storage, projectPrefix(scope))
  const own = (mark) => mark.runId === runId && mark.fencingEpoch <= fencingEpoch
  const wrote = marks.some(own)
  for (const mark of marks) {
    if (own(mark) || (complete && mark.fencingEpoch < fencingEpoch && (wrote || Date.parse(mark.at) < startedAt.getTime()))) {
      await storage.delete(mark.key)
    }
  }
}

/** A complete preview found the table equal to PLM. A newer write or a tie proves nothing. */
async function foundNothingToWrite(storage, scope, { startedAt }) {
  for (const mark of await readMarks(storage, projectPrefix(scope))) {
    if (Date.parse(mark.at) < startedAt.getTime()) await storage.delete(mark.key)
  }
}

/** A single key listing for the project directory. No project number appears in the keys. */
async function unfinishedAmong(storage, { tenantId, sheetId, projectNos }) {
  if (projectNos.length === 1) return new Set(await isUnfinished(storage, { tenantId, sheetId, projectNo: projectNos[0] }) ? projectNos : [])
  const keys = await matchingKeys(storage, SHARED_WRITE_MARK_KEY_PREFIX)
  if (!keys.length) return new Set()
  const projects = new Set(keys.map((key) => key.slice(0, key.indexOf(':', SHARED_WRITE_MARK_KEY_PREFIX.length) + 1)))
  return new Set(projectNos.filter((projectNo) => projects.has(projectPrefix({ tenantId, sheetId, projectNo }))))
}

module.exports = {
  SHARED_WRITE_MARK_KEY_PREFIX,
  begin,
  finish,
  foundNothingToWrite,
  isUnfinished,
  unfinishedAmong,
}
