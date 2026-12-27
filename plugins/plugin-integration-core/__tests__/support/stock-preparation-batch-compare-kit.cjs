'use strict'

// Received BOM batches for the batch comparison, built by the real expansion and mapping, and a seeded
// generator of BOM pairs. The generator knows what it changed, so its checks do not repeat the pairing
// rule they test.

const assert = require('node:assert/strict')
const path = require('node:path')
const lib = path.join(__dirname, '..', '..', 'lib')
const { projectSnapshotChanges } = require(path.join(lib, 'stock-preparation-snapshot-reads.cjs'))
const { expandPlmProjectBom, PLM_STOCK_PREPARATION_BOM_READ_PLAN } = require(path.join(lib, 'stock-preparation-bom-expansion.cjs'))
const { mapExpansionRowsToSnapshotLines } = require(path.join(lib, 'stock-preparation-expansion-snapshot-mapper.cjs'))

// `parts` is id -> [drawing number, name with specification, material, version]; `uses` is [parent, child, quantity, mounting, relationship id].
async function receivedBom(version, root, parts, uses, relations = false) {
  const data = {
    DN_PDM_PathExAttrInfo: [{ FileCode: 'P', Parent_OBJ_ID: 'PATH' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER', path_id: 'PATH' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'ORDER', part_id: root, quantity: '1', sort_id: 1 }],
    DN_PDM_PartLibraryInfo: Object.entries(parts).map(([id, [code, name, material, ver = 'A']]) =>
      ({ OBJ_ID: id, IdentityNo: code, IdentityName: name, Material: material, SysVer: ver })),
    DN_PDM_BomHeadInfo: [...new Set(uses.map(([parent]) => parent))].map(id =>
      ({ part_id: id, bom_id: 'BOM-' + id, SysVer: parts[id][3] ?? 'A', bom_able: true })),
    DN_PDM_BomDetailsInfo: uses.map(([parent, child, quantity, mounting, relationship], i) => ({ bom_pid: 'BOM-' + parent, part_id: child,
      Bom_ExAttr1: String(quantity), sort_id: i, ...(relations ? { rel_id: relationship ?? 'R' + i, rel_config: mounting } : {}) })),
  }
  const read = async ({ object, filters }) => ({ done: true, nextCursor: null, metadata: { filtersApplied: true, filterFields: Object.keys(filters).sort() },
    records: data[object].filter(row => Object.entries(filters).every(([key, value]) => row[key] === value)).map(row => ({ ...row })) })
  const readPlan = relations ? { ...PLM_STOCK_PREPARATION_BOM_READ_PLAN, bomDetail: { ...PLM_STOCK_PREPARATION_BOM_READ_PLAN.bomDetail,
    relationshipIdField: 'rel_id', relationshipConfigField: 'rel_config' } } : PLM_STOCK_PREPARATION_BOM_READ_PLAN
  const expansion = await expandPlmProjectBom({ sourceAdapter: { read }, projectNo: 'P', readPlan })
  assert.deepEqual([expansion.valid, expansion.rowErrors], [true, []])
  const { lines } = mapExpansionRowsToSnapshotLines(expansion, { snapshotBatchId: 'archive-' + version, readPlan, defaultDesignUnit: '件' })
  return { snapshotBatchId: 'archive-' + version, snapshotVersion: version, lines: new Map(lines.map(line => [line.snapshotLineId, line])) }
}

const MAIN = 'main'
// [drawing number, name, specification, material]
const ASSEMBLIES = {
  a1: ['J-1', '支架', null, 'Q235'], a2: ['J-2', '底座', null, 'Q235'], left: ['J-5', '箱体', '左', 'Q235'], right: ['J-5', '箱体', '右', 'Q235'],
  weld1: [null, '焊接组件', null, 'Q235'], weld2: [null, '焊接组件', null, 'Q235'],
}
const STANDARD = {
  m8: ['GB-1', '螺栓', 'M8x30', '8.8'], m10: ['GB-1', '螺栓', 'M10x40', '10.9'], nut: ['GB-1', '螺母', 'M8', '8'],
  pad: ['GB-2', '垫圈', null, null], shim: [null, '垫片', null, 'Q235'],
}

// Two BOMs in the terms of the generator. A part keeps its key when PLM edits it or issues it again under
// a new id. The left and the right box never hold the same sub-assembly: the archive could not tell a box
// that is replaced by the other one with the same sub-assembly from one that is renamed and issued again.
function compareCase(seed) {
  let state = seed * 7919
  const pick = n => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >> 8) % n }
  const any = list => list[pick(list.length)]
  const relations = pick(2) === 1
  let mounts = 0
  const use = (parent, child, quantity) => ({ parent, child, quantity, mount: 'c' + ++mounts, relationship: 'R' + mounts })
  const before = { parts: { [MAIN]: ['J-0', '总图', null, 'Q235'], ...ASSEMBLIES, ...STANDARD }, ids: {}, versions: {}, uses: [] }
  const after = { parts: { ...before.parts }, ids: {}, versions: {}, uses: [] }
  const assemblies = Object.keys(ASSEMBLIES).filter(() => pick(4) > 0)
  const parents = [MAIN, ...assemblies]
  const allowed = (uses, parent, child) => {
    const below = part => part === parent || uses.some(entry => entry.parent === part && below(entry.child))
    const other = { left: 'right', right: 'left' }[parent]
    return !below(child) && (relations || !uses.some(entry => entry.parent === parent && entry.child === child))
      && !(child in ASSEMBLIES && [...before.uses, ...uses].some(entry => entry.parent === other && entry.child === child))
  }
  assemblies.forEach((child, i) => {
    for (let n = 1 + (pick(4) === 0); n > 0; n--) {
      const parent = any([MAIN, MAIN, ...assemblies.slice(0, i)])
      if (allowed(before.uses, parent, child)) before.uses.push(use(parent, child, 1 + pick(2)))
    }
  })
  for (const parent of parents) {
    for (const child of Object.keys(STANDARD)) {
      if (pick(3) === 0) before.uses.push(use(parent, child, 1 + pick(6)))
      if (relations && pick(9) === 0) before.uses.push(use(parent, child, 1 + pick(6)))
    }
  }
  after.uses = before.uses.map(entry => ({ ...entry }))
  const steps = []
  const edit = part => {
    const [code, name, spec, material] = after.parts[part]
    const what = any(['name', 'spec', 'material'])
    after.parts[part] = [code, what === 'name' ? name + '改' : name, what === 'spec' ? (spec ?? 'T') + '2' : spec, what === 'material' ? 'Q345' : material]
    steps.push(what + ' ' + part)
  }
  for (let n = pick(5); n > 0; n--) {
    const entry = any(after.uses)
    if (!entry) break
    const [parent, child] = [any(parents), any([...assemblies, ...Object.keys(STANDARD)])]
    const step = any(['remove', 'quantity', 'move', 'moveAssembly', 'add', 'replace', 'mount', 'version', 'edit', 'number'])
    if (step === 'remove') after.uses.splice(after.uses.indexOf(entry), 1)
    else if (step === 'quantity') entry.quantity = 1 + pick(9)
    else if (step === 'move' || step === 'moveAssembly') {
      const moved = any(after.uses.filter(({ child }) => (child in ASSEMBLIES) === (step === 'moveAssembly')))
      if (!moved || !allowed(after.uses.filter(other => other !== moved), parent, moved.child)) continue
      moved.parent = parent
    } else if (step === 'add') {
      if (!allowed(after.uses, parent, child)) continue
      after.uses.push(use(parent, child, 1 + pick(5)))
    } else if (step === 'replace') {
      const other = { left: 'right', right: 'left', m8: 'm10', m10: 'nut', nut: 'm8' }[entry.child]
      if (!other || !allowed(after.uses, entry.parent, other)) continue
      after.uses.splice(after.uses.indexOf(entry), 1, use(entry.parent, other, entry.quantity))
    } else if (step === 'mount') {
      if (!relations) continue
      entry.mount = 'c' + ++mounts
    } else if (step === 'edit') edit(entry.child)
    else if (step === 'number') {
      // A part gets its first drawing number, or loses it.
      const [code, ...stored] = after.parts[entry.child]
      after.parts[entry.child] = [code ? null : before.parts[entry.child][0] ?? 'J-9', ...stored]
    } else after.versions[entry.child] = 'B'
    steps.push(step)
  }
  for (const part of [MAIN, ...assemblies, ...Object.keys(STANDARD)]) {
    if (pick(part === MAIN ? 2 : 8) !== 0) continue
    after.ids[part] = part + '-again'
    if (pick(4) > 0) after.versions[part] = 'C'
    steps.push('again ' + part)
    if (!(part in STANDARD)) for (let n = pick(3); n > 0; n--) edit(part)
  }
  // A new id with other stored content may be shown as one part removed and one added.
  const redrawn = part => part in after.ids && String(before.parts[part]) !== String(after.parts[part])
  return { relations, before, after, redrawn, steps }
}

async function receivedSide(version, relations, { parts, ids, versions, uses }) {
  const id = part => ids[part] ?? part
  const batch = await receivedBom(version, id(MAIN), Object.fromEntries(Object.entries(parts).map(([part, [code, name, spec, material]]) =>
    [id(part), [code, [name, spec].filter(Boolean).join(' '), material, versions[part] ?? 'A']])),
  uses.map(({ parent, child, quantity, mount, relationship }) => [id(parent), id(child), quantity, mount, relationship]), relations)
  const partOf = new Map(Object.keys(parts).map(part => [id(part), part]))
  const lines = [...batch.lines.values()].map(line => {
    const key = JSON.parse(line.pathKey)
    const route = (key.path ?? key).map(token => partOf.get(token))
    const mounting = key.relationshipConfigs ?? []
    const place = JSON.stringify([route, mounting])
    return { line, place, route: JSON.stringify(route), routeAbove: JSON.stringify(route.slice(0, -1)), above: JSON.stringify([route.slice(0, -1), mounting.slice(0, -1)]),
      part: route.at(-1), parent: route.at(-2) ?? null, id: id(route.at(-1)), code: line.childDrawingNo ?? null, name: JSON.stringify([line.childName ?? null, line.spec ?? null]) }
  })
  return { batch, lines, places: new Map(lines.map(entry => [entry.place, entry])), routes: new Set(['[]', ...lines.map(entry => entry.route)]) }
}

// A held line lists only the changes in the record of its own part. Every other line here has a unit.
const isOwnRow = row => row !== undefined && row.beforeUnit === null && row.afterUnit === null
const ownOnly = changes => new Set([...changes].filter(kind => ['versionChanged', 'specChanged', 'nameChanged', 'materialChanged'].includes(kind)))

// What the archive holds about two lines that are one line for the generator, wherever they are.
function expectedChanges({ line: b, id: was }, { line: a, id: is }) {
  const changes = new Set()
  const differs = (...keys) => keys.some(key => (b[key] ?? null) !== (a[key] ?? null))
  if (b.totalQuantity !== a.totalQuantity) changes.add(b.totalQuantity < a.totalQuantity ? 'increased' : 'decreased')
  if (b.designQty !== a.designQty && (b.designQty !== b.totalQuantity || a.designQty !== a.totalQuantity)) changes.add('perLevelChanged')
  if (differs('childName')) changes.add('nameChanged')
  if (differs('spec')) changes.add('specChanged')
  if (differs('material')) changes.add('materialChanged')
  if (differs('childVersion')) changes.add('versionChanged')
  if (was !== is && !differs('childVersion', 'material')) changes.add('contentChanged')
  if (differs('parentDrawingNo', 'parentVersion', 'parentName')) changes.add('parentChanged')
  return changes
}

function allDetails(after, before) {
  const { details } = projectSnapshotChanges(after, before)
  const pages = Array.from({ length: details.page.count }, (_, page) => projectSnapshotChanges(after, before, page).details)
  return { ...details, rows: pages.flatMap(page => page.rows), reviewItems: pages.flatMap(page => page.reviewItems) }
}

// What a comparison says, apart from which line and name stand for a pair. `turned` reads it from the other side.
function toldFacts({ rows, reviewItems }, turned = false) {
  const opposite = { added: 'removed', removed: 'added', increased: 'decreased', decreased: 'increased' }
  const sides = (before, after) => turned ? [after, before] : [before, after]
  const held = new Map()
  for (const { reason, beforeLines, afterLines } of reviewItems) {
    const [left, right] = sides(beforeLines, afterLines)
    const [was, is] = held.get(reason) ?? [0, 0]
    held.set(reason, [was + left, is + right])
  }
  return JSON.stringify([rows.map(row => JSON.stringify([
    row.changes.map(kind => turned ? opposite[kind] ?? kind : kind).sort(), sides(row.beforeQuantity, row.afterQuantity),
    sides(row.beforeSpecification, row.afterSpecification), row.fields.map(({ field, before, after }) => [field, sides(before, after)]),
  ])).sort(), [...held].sort()])
}

// Parts that a review item cannot tell apart, because they share a number and share a name and specification.
function partFamilies(lines) {
  const parts = new Map(lines.map(({ part }) => [part, { parts: new Set([part]), codes: new Set(), names: new Set() }]))
  for (const { part, code, name } of lines) {
    parts.get(part).codes.add(code)
    parts.get(part).names.add(name)
  }
  const share = (left, right) => [...left].some(value => right.has(value))
  const families = []
  for (let family of parts.values()) {
    let same
    while ((same = families.findIndex(other => share(other.codes, family.codes) && share(other.names, family.names))) >= 0) {
      const [other] = families.splice(same, 1)
      family = Object.fromEntries(Object.keys(family).map(key => [key, new Set([...other[key], ...family[key]])]))
    }
    families.push(family)
  }
  return families
}

// Every problem in one generated comparison: a real change that is neither listed nor held, an unchanged
// line that is listed, a certain change that is only held, or a line that is counted twice.
async function checkCompareCase(seed) {
  const bom = compareCase(seed)
  const [before, after] = [await receivedSide(1, bom.relations, bom.before), await receivedSide(2, bom.relations, bom.after)]
  const details = allDetails(after.batch, before.batch)
  const problems = []
  const problem = (kind, subject) => problems.push(`${kind} [${subject}]`)

  const reversed = ({ batch }) => ({ ...batch, lines: new Map([...batch.lines].reverse()) })
  try { assert.deepEqual(allDetails(reversed(after), reversed(before)), details) } catch { problem('order', '') }
  const back = allDetails({ ...before.batch, snapshotVersion: 2 }, { ...after.batch, snapshotVersion: 1 })
  if (toldFacts(back, true) !== toldFacts(details)) problem('direction', '')

  const rows = new Map(details.rows.map(row => [row.snapshotLineId, row]))
  if (rows.size !== details.rows.length) problem('row twice', '')
  for (const [kind, count] of Object.entries(details.counts)) {
    if (count !== details.rows.filter(({ changes }) => changes.includes(kind)).length) problem('count', kind)
  }
  const listed = new Set()
  const rowOf = ({ line }) => {
    const row = rows.get(line.snapshotLineId)
    if (row) listed.add(row)
    return row
  }
  const has = (entry, kind) => rowOf(entry)?.changes.includes(kind) ?? false
  const stayed = entry => before.places.has(entry.place) && after.places.has(entry.place)
  const top = JSON.stringify([[], []])
  const placeStayed = place => place === top || (before.places.has(place) && after.places.has(place))
  // Another part, or another occurrence of the same part of which one is in both batches.
  const otherParent = (then, now) => then.parent !== now.parent || (then.above !== now.above && [then, now].some(entry =>
    placeStayed(entry.above) || (then.routeAbove !== now.routeAbove && before.routes.has(entry.routeAbove) && after.routes.has(entry.routeAbove))))
  // Whether two lines at two positions may still be below one assembly, for all that the archive shows. Two numbers, or
  // two PLM parts that are both in both batches, are two assemblies.
  const inBoth = id => [before, after].every(({ lines }) => lines.some(entry => entry.id === id))
  const maybeOneParent = (then, now) => {
    const [from, to] = [before.places.get(then.above), after.places.get(now.above)]
    if (!from || !to || then.line.pathKey === now.line.pathKey) return false
    return from.id === to.id || (!(inBoth(from.id) && inBoth(to.id)) && (!from.code || !to.code || from.code === to.code))
  }
  // Whether another part with its number is where it was, and another one was where it is now. Then the archive may not show
  // whether it moved, or whether both places got another version.
  const mayFollow = (then, now) => then.id !== now.id && then.code === now.code && (then.parent === now.parent || maybeOneParent(then, now))
  const isReplaced = (then, now) => after.lines.some(other => mayFollow(then, other)) && before.lines.some(other => mayFollow(other, now))
  const times = (entries, test) => entries.filter(test).length
  const same = (left, right) => left.size === right.size && [...left].every(kind => right.has(kind))

  const families = partFamilies([...before.lines, ...after.lines])
  const itemsOf = new Map(families.map(family => [family, []]))
  for (const item of details.reviewItems) {
    const name = JSON.stringify([item.componentName, item.specification])
    const owners = families.filter(family => family.codes.has(item.componentCode) && family.names.has(name))
    if (owners.length === 1) itemsOf.get(owners[0]).push(item)
    else problem('review item of no known material', item.componentCode + name)
  }

  for (const [family, items] of itemsOf) {
    const subject = [...family.parts].join()
    const own = side => side.lines.filter(entry => family.parts.has(entry.part))
    const [was, is] = [own(before), own(after)]
    const held = [items.reduce((sum, item) => sum + item.beforeLines, 0), items.reduce((sum, item) => sum + item.afterLines, 0)]
    const removed = times(was, entry => rowOf(entry))
    const added = times(is, entry => has(entry, 'added'))
    const moved = times(is, entry => has(entry, 'positionChanged'))
    if (was.some(entry => rowOf(entry) && String(rowOf(entry).changes) !== 'removed')) problem('row of the previous batch', subject)

    // Each line is removed, added, or one half of a pair, and an unpaired line that is held has no row.
    if (was.length - removed - held[0] !== is.length - added - held[1]) problem('conservation', subject)
    if (removed + held[0] > was.length || added + held[1] > is.length) problem('counted twice', subject)

    let missing = 0
    for (const now of is) {
      const row = rowOf(now)
      const then = stayed(now) ? before.places.get(now.place) : null
      if (isOwnRow(row) && String([...ownOnly(row.changes)]) !== String(row.changes)) problem('held line lists more than its own changes', subject)
      // The only line of one PLM part in both batches is a certain pair, so its changes are listed. Only those of the part
      // itself are where nobody can tell whether it is still below the same assembly, or whether it moved at all.
      const only = [was, is].map(entries => entries.filter(entry => entry.id === now.id))
      const certain = only.every(entries => entries.length === 1) ? only[0][0] : null
      const isHeld = certain && (!row || isOwnRow(row)) && items.some(({ reason }) =>
        (['position_ambiguous', 'code_missing'].includes(reason) && isReplaced(certain, now))
        || (['parent_unclear', 'code_missing'].includes(reason) && maybeOneParent(certain, now)))
      if (certain) {
        const [expected, shown] = [expectedChanges(certain, now), new Set(row?.changes)].map(kinds => isHeld ? ownOnly(kinds) : kinds)
        // A certain change of level is shown by the line, or by the line above it that brought it there.
        if (isHeld) {
          if (has(now, 'levelChanged')) problem('false level', subject)
        } else if (certain.line.bomLevel !== now.line.bomLevel) {
          let shows = now
          while (shows && !has(shows, 'added') && !rowOf(shows)?.fields.some(({ field }) => field === 'bomLevel')) shows = after.places.get(shows.above)
          if (!shows) problem('hidden level', subject)
        } else if (has(now, 'levelChanged')) problem('false level', subject)
        // Where it is, and how it is mounted there, may be unclear.
        for (const kind of ['positionChanged', 'levelChanged', 'parentChanged', 'contentChanged']) for (const kinds of [expected, shown]) kinds.delete(kind)
        if (!same(expected, shown)) problem(`certain change ${[...expected]} is listed as ${[...shown]}`, subject)
      }
      if (then) {
        const expected = expectedChanges(then, now)
        const whole = [rowOf(then), row].filter(Boolean)
        if (bom.redrawn(now.part) && whole.length && whole.every(({ changes }) => ['removed', 'added'].includes(String(changes)))) continue
        if (rowOf(then)) problem('unchanged place is removed', subject)
        if (!row || isOwnRow(row)) missing += expected.size > 0
        if (!row) continue
        if (isOwnRow(row)) {
          if (!same(new Set(row.changes), ownOnly(expected))) problem(`held line lists ${row.changes} not ${[...ownOnly(expected)]}`, subject)
        } else if (!same(new Set(row.changes), expected)) problem(`listed ${row.changes} not ${[...expected]}`, subject)
        else if (row.beforeQuantity !== then.line.totalQuantity || row.afterQuantity !== now.line.totalQuantity) problem('quantity', subject)
      // A new place below a parent that stayed is never covered by the row of the parent.
      } else if (!row || isOwnRow(row)) missing += placeStayed(now.above)
      // A line moved only when the previous batch had the part below another parent.
      else if (has(now, 'positionChanged') && !was.some(line => !stayed(line) && line.part === now.part && otherParent(line, now))) problem('false move', subject)
    }
    if (missing > held[1]) problem('hidden', subject)
    // The record of a PLM part that is in both batches is the same wherever the part is.
    for (const id of new Set(is.map(entry => entry.id))) {
      const [then, now] = [was, is].map(entries => entries.filter(entry => entry.id === id))
      const changed = then.length ? ownOnly(expectedChanges(then[0], now[0])) : new Set()
      if (changed.size && !now.some(entry => [...changed].every(kind => has(entry, kind)))
        && !(then.every(entry => rowOf(entry)) && now.every(entry => has(entry, 'added')))) problem(`own changes ${[...changed]} are in no row`, subject)
    }

    // How often each part is used directly below each parent, whatever happened higher up.
    let [fewer, more] = [0, 0]
    for (const use of new Set([...was, ...is].map(({ part, parent }) => JSON.stringify([part, parent])))) {
      const [part] = JSON.parse(use)
      const direct = entry => JSON.stringify([entry.part, entry.parent]) === use
      const difference = times(is, direct) - times(was, direct)
      fewer += Math.max(0, -difference)
      more += Math.max(0, difference)
      if (bom.redrawn(part)) continue
      // A line that is listed below a listed assembly went or came along with it. So did one below an assembly without a
      // number, which is never listed. The others have to explain the rest.
      const [removals, additions] = [was.filter(entry => direct(entry) && rowOf(entry)), is.filter(entry => direct(entry) && has(entry, 'added'))]
      const isUnnumbered = (above, there) => above && !above.code && !there.places.has(above.place)
      const wentAlong = times(removals.map(({ above }) => before.places.get(above)), above => above && (rowOf(above) || isUnnumbered(above, after)))
      const cameAlong = times(additions.map(({ above }) => after.places.get(above)), above => above && (has(above, 'added') || isUnnumbered(above, before)))
      const rest = difference + wentAlong - cameAlong
      // A line that is held below such an assembly may have gone or come along as well.
      const [mayGo, mayCome] = [times(was, entry => direct(entry) && !rowOf(entry) && rowOf(before.places.get(entry.above) ?? entry)),
        times(is, entry => direct(entry) && !rowOf(entry) && has(after.places.get(entry.above) ?? entry, 'added'))]
      if (removals.length - wentAlong > Math.max(0, mayCome - rest)) problem('false removal', subject)
      if (additions.length - cameAlong > Math.max(0, mayGo + rest)) problem('false addition', subject)
    }
    if (fewer > removed + moved + held[0] || more > added + moved + held[1]) problem('hidden use', subject)

    if (!items.length) {
      const total = entries => entries.reduce((sum, { line }) => sum + line.totalQuantity, 0)
      const change = [...was, ...is].map(rowOf).filter(Boolean).reduce((sum, row) => sum + (row.afterQuantity ?? 0) - (row.beforeQuantity ?? 0), 0)
      if (total(was) + change !== total(is)) problem('total quantity', subject)
    }
  }
  if (listed.size !== rows.size) problem('row without a line', '')
  return { problems, bom, before, after, details }
}

module.exports = { receivedBom, compareCase, checkCompareCase }
