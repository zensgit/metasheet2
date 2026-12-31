'use strict'

const { HUMAN_PRESERVED_FIELD_IDS, MACHINE_WRITEBACK_FIELD_IDS } = require('./stock-preparation-templates.cjs')
const { __internals: { isBlank } } = require('./stock-preparation-carry-policy.cjs')
const {
  EXISTING_ROW_RECORD_REF: REF, EXISTING_ROW_CREATED_BY, EXISTING_ROW_AMBIGUOUS_FIELDS,
  baseIdempotencyKeyOf,
} = require('./stock-preparation-conflict-planner.cjs')
const { __internals: { stableHash } } = require('./stock-preparation-confirmation-decisions.cjs')

function parse(text) {
  try { return JSON.parse(text) } catch { return null }
}

function stamp(row) {
  // The ordinary run id can be constant across pulls. The planner writes the same
  // millisecond ISO instant to every decision, including independently applied chunks.
  const { lastPlmRefreshRunId: run, lastPlmRefreshAt: at } = row
  if (typeof run !== 'string' || !run.trim() || typeof at !== 'string'
    || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) return null
  return JSON.stringify([run, at])
}

function eventTime(event) {
  return Date.parse(parse(event)?.[1])
}

function validPosition(row) {
  const key = parse(baseIdempotencyKeyOf(row.idempotencyKey))
  const path = Array.isArray(row.path) ? row.path : parse(row.path)
  return !row[EXISTING_ROW_CREATED_BY] && !row[EXISTING_ROW_AMBIGUOUS_FIELDS]
    && typeof row[REF]?.id === 'string' && !!row[REF].id.trim()
    && Number.isSafeInteger(row[REF].version) && row[REF].version > 0
    && key?.projectNo === row.projectNo && key.componentSourceId === row.componentSourceId
    && key.parentSourceId === (row.parentSourceId ?? null)
    && Array.isArray(path) && JSON.stringify(path) === JSON.stringify(key.path)
    && path.at(-1) === row.componentSourceId && (path.at(-2) ?? null) === key.parentSourceId
}

function retired(row) {
  return row.active === false && row.lastPlmRefreshDecision === 'inactive'
    && parse(row.lastPlmConflictSummary)?.type === 'missing_from_plm' && stamp(row)
}

function moveIdFor(target, projectNo, sourceId, targetId, sourceRow) {
  const event = retired(sourceRow)
  return event ? stableHash('parent-change', [target.sheetId, projectNo, sourceId, targetId, event]) : null
}

function label(row) {
  if (row.parentSourceId == null) return ''
  return [row.parentComponentCode, row.parentComponentName].filter(value => !isBlank(value)).join(' ')
    || String(row.parentSourceId)
}

function group(map, key, value) {
  if (!map.has(key)) map.set(key, [])
  map.get(key).push(value)
}

// Project and sheet were resolved and checked by the route. Read only transition
// facts for the implicated records, never the human contents of a revision.
async function readRevisions(database, target, projectNo, rows) {
  const history = new Map()
  if (!database?.query || !rows.length) return history
  const fields = ['projectNo', 'idempotencyKey', 'active', 'lastPlmRefreshRunId', 'lastPlmRefreshAt', 'lastPlmRefreshDecision']
  const ids = rows.map(row => row[REF]?.id).filter(Boolean)
  const revisions = await database.query(
    `SELECT record_id AS id, version, action, source, created_at AS "writtenAt", changed_field_ids AS "changedFields",
            snapshot->>$4::text AS "idempotencyKey", snapshot->$5::text AS active,
            patch->>$6::text AS "lastPlmRefreshRunId", patch->>$7::text AS "lastPlmRefreshAt",
            patch->>$8::text AS "lastPlmRefreshDecision"
       FROM meta_record_revisions
      WHERE sheet_id = $1 AND record_id = ANY($2::text[]) AND snapshot->>$3::text = $9
      ORDER BY record_id, version DESC`,
    [target.sheetId, ids, ...fields.map(field => target.fieldIdMap?.[field] || field), projectNo],
  )
  for (const revision of revisions) group(history, revision.id, revision)
  return history
}

// A refresh UPDATE can include active:true for a position that never went away.
// Walk a contiguous version suffix back to the actual false -> true edge or
// initial CREATE. Earlier moves and subsequent restamps cannot become that edge.
function positionHistory(row, revisions, occurrences) {
  const ref = row[REF]
  const stayedActive = new Set()
  let latest = null
  let complete = false
  let state = row.active
  for (let i = 0; i < revisions.length; i++) {
    const rev = revisions[i]
    if (rev.version !== ref.version - i || rev.idempotencyKey !== row.idempotencyKey
      || rev.active !== state || revisions[i + 1]?.version === rev.version) break
    const prev = revisions[i + 1]
    const created = rev.version === 1 && rev.action === 'create'
    if (!created && (prev?.version !== rev.version - 1 || prev.idempotencyKey !== rev.idempotencyKey
      || typeof prev.active !== 'boolean' || rev.action !== 'update')) break
    if (created || state !== prev.active) {
      const decision = created ? 'add' : state ? 'update' : 'inactive'
      if (rev.source !== 'plugin' || rev.lastPlmRefreshDecision !== decision || !stamp(rev)) break
      if (created) complete = true
      const event = stamp(rev)
      if (!latest) latest = event
      group(occurrences, event, row)
    } else if (state === true && rev.source === 'plugin' && rev.lastPlmRefreshDecision === 'update') {
      const event = stamp(rev)
      if (event) stayedActive.add(event)
    }
    state = prev?.active
  }
  // A v1 ADD cannot be the writer's ADD-as-patch retry. A retirement is
  // stamped only for a previously live row and is skipped on subsequent pulls.
  if (!latest && !revisions.length) {
    if ((row.active && ref.version === 1 && row.lastPlmRefreshDecision === 'add')
      || (!row.active && ref.version > 1 && retired(row))) latest = stamp(row)
  }
  // A skipped live position has no revision in this pull. A human edit has
  // no PLM stamp in its patch, so use the host write time for that revision.
  const head = revisions[0]
  const written = head?.writtenAt ?? (head?.source === 'plugin' && stamp(head) === stamp(row) ? head.lastPlmRefreshAt : null)
  const lastWrite = written instanceof Date ? written.getTime() : Date.parse(written)
  return { latest, stayedActive, complete, lastWrite }
}

function unchangedBefore(row, facts, source) {
  const before = Date.parse(source.lastPlmRefreshAt)
  if (!stamp(row) || !(Date.parse(row.lastPlmRefreshAt) < before)) return false
  if (row.active === false) return facts.latest === retired(row)
  return row.active === true && facts.complete && facts.lastWrite < before && eventTime(facts.latest) < before
}

function transferFields(sources, targets) {
  const fields = HUMAN_PRESERVED_FIELD_IDS.filter(field =>
    sources.some(row => !isBlank(row[field])) && targets.some(row => isBlank(row[field])))
  if (!fields.length) return []
  // K2 also carries a machine date, but a date alone never opens a question.
  const empty = value => value == null || value === ''
  return fields.concat(MACHINE_WRITEBACK_FIELD_IDS.filter(field =>
    sources.some(row => !empty(row[field])) && targets.some(row => empty(row[field]))))
}

function describe(kind, sources, targets, fields) {
  const part = targets[0] || sources[0] || {}
  const filled = HUMAN_PRESERVED_FIELD_IDS.filter(field => sources.some(row => !isBlank(row[field])))
  return {
    kind, partNumber: String(part.componentCode ?? ''), partName: String(part.componentName ?? ''),
    oldParents: sources.map(label), newParents: targets.map(label),
    fields: filled.concat(MACHINE_WRITEBACK_FIELD_IDS.filter(field => fields.includes(field))),
  }
}

function differentParent(a, b) {
  return (a.parentSourceId ?? null) !== (b.parentSourceId ?? null)
}

function candidateGroups(rows, projectNo) {
  const components = new Map()
  for (const row of rows) {
    if (row.projectNo === projectNo && !isBlank(row.componentSourceId)) group(components, row.componentSourceId, row)
  }
  // Once a component qualifies, retain all its positions, including empty
  // predecessors. Removing one of them here could manufacture uniqueness.
  const groups = []
  for (const positions of components.values()) {
    const candidates = positions.filter(row => retired(row)
      && HUMAN_PRESERVED_FIELD_IDS.some(field => !isBlank(row[field]))
      && positions.some(other => other.active === true && differentParent(row, other)))
    if (candidates.length) groups.push({ positions, candidates })
  }
  return groups
}

async function deriveParentChanges({ rows, projectNo, target, database, ready = false, groups = candidateGroups(rows, projectNo) }) {
  const history = await readRevisions(database, target, projectNo, groups.flatMap(group => group.positions))
  const pairs = []
  for (const { positions, candidates, reviewed } of groups) {
    const old = new Map()
    const current = new Map()
    const occurrences = new Map()
    const evidence = new Map()
    let uncertain = false
    const keys = new Set()
    const ids = new Set()
    for (const row of positions) {
      const historyRows = history.get(row[REF]?.id) || []
      const facts = row[REF] && positionHistory(row, historyRows, occurrences)
      evidence.set(row, facts)
      const event = facts?.latest
      if (!validPosition(row) || keys.has(row.idempotencyKey) || ids.has(row[REF]?.id)) uncertain = true
      keys.add(row.idempotencyKey)
      ids.add(row[REF]?.id)
      if (retired(row)) {
        group(old, stamp(row), row)
      } else if (row.active === true) {
        if (event) group(current, event, row)
        else {
          // Incomplete history can support a check, never a proposal. A plain
          // quantity/name update gives no indication of a move.
          const changed = parse(row.lastPlmConflictSummary)?.changedFields
          if (row.lastPlmRefreshDecision === 'add' || (Array.isArray(changed) && changed.includes('active'))) {
            group(current, stamp(row), row)
          }
        }
      }
    }
    for (const [event, sources] of old) {
      if (!sources.some(row => candidates.includes(row))) continue
      // A failed ADD can land on a later pull, or the original destination
      // may itself have moved. Only an activation counts, never a restamp.
      const source = sources[0]
      const checked = reviewed?.get(source)
      const open = row => !checked?.has(row[REF]?.id)
      const samePull = current.get(event)?.filter(open)
      const targets = samePull?.length ? samePull : [...current].flatMap(([activation, active]) =>
        eventTime(activation) > eventTime(event) ? active.filter(row => open(row) && sources.some(source => differentParent(source, row))) : [])
      if (!sources.some(a => targets.some(b => differentParent(a, b)))) continue
      const fields = transferFields(sources, targets)
      const multiple = sources.length > 1 || targets.length > 1 || (occurrences.get(event)?.length || 0) > 2
      const proven = !multiple && samePull?.length && !uncertain && positions.every(row => row === source || row === targets[0]
        ? evidence.get(row)?.latest === event
        : evidence.get(row)?.stayedActive.has(event) || (ready && !candidates.includes(row) && unchangedBefore(row, evidence.get(row), source)))
      const kind = multiple ? 'manual' : proven ? 'choice' : 'check'
      const item = describe(kind, sources, targets, fields)
      // One old row can be checked against several later uses. Bind every
      // displayed version, using one still-empty position for K2's leave checks.
      const review = !samePull?.length && sources.length === 1 && targets.length > 1 && !uncertain
      if ((multiple && !review) || !source[REF] || !targets[0][REF]) {
        if (fields.length) pairs.push({ item })
        continue
      }
      if (review) targets.sort((a, b) => a[REF].id.localeCompare(b[REF].id))
      const destination = review ? targets.find(row => transferFields(sources, [row]).length) : targets[0]
      if (!destination) continue
      const { id: sourceId, version: sourceVersion } = source[REF]
      const { id: targetId, version: targetVersion } = destination[REF]
      const moveId = moveIdFor(target, projectNo, sourceId, targetId, source)
      const binding = { moveId, sourceId, sourceVersion, targetId, targetVersion }
      if (review) binding.otherTargets = targets.filter(row => row !== destination).map(row => [row[REF].id, row[REF].version])
      // Keep full targets internally until a possible interrupted copy has
      // been checked. Only the private projection goes back to the page.
      pairs.push({ item, fields: review ? transferFields(sources, [destination]) : fields,
        binding, source, destination, revisions: history.get(targetId) || [] })
    }
  }
  return pairs
}

module.exports = { candidateGroups, deriveParentChanges, moveIdFor, describe, differentParent }
