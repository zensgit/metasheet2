'use strict'

// Transport only. The two read-only snapshot handlers negotiate a representation
// after authorizing the request. Headers never enter the governed principal context
// and cannot select a tenant, project, batch or permission.
// Older tabs reject an entire row set containing an unknown change type. Both GETs
// need the same representation, including before filtering or counting rows.
const SNAPSHOT_SPEC_HEADER = 'X-Stock-Prep-Snapshot-Spec'

function snapshotSpecRequested(req) {
  const name = SNAPSHOT_SPEC_HEADER.toLowerCase()
  const keys = Object.keys(req.headers || {}).filter(key => key.toLowerCase() === name)
  // Node joins repeated custom headers with commas. Also reject duplicates when
  // a host exposes only one normalized value but preserves the original pairs.
  if (keys.length !== 1 || req.headers[keys[0]] !== '1') return false
  if (Array.isArray(req.rawHeaders)) {
    let seen = false
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (typeof req.rawHeaders[i] !== 'string') return false
      if (req.rawHeaders[i].toLowerCase() !== name) continue
      if (seen || req.rawHeaders[i + 1] !== '1') return false
      seen = true
    }
  }
  return true
}

function setSnapshotDiffCacheHeaders(res) {
  res.setHeader?.('Cache-Control', 'private, no-store')
  if (typeof res.vary === 'function') {
    res.vary(SNAPSHOT_SPEC_HEADER)
  } else {
    const vary = String(res.getHeader?.('Vary') || '')
    const fields = vary.toLowerCase().split(',').map(field => field.trim())
    if (!fields.includes('*') && !fields.includes(SNAPSHOT_SPEC_HEADER.toLowerCase())) {
      res.setHeader?.('Vary', vary ? `${vary}, ${SNAPSHOT_SPEC_HEADER}` : SNAPSHOT_SPEC_HEADER)
    }
  }
}

module.exports = { snapshotSpecRequested, setSnapshotDiffCacheHeaders }
