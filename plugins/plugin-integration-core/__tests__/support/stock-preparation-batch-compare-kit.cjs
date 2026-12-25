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
const ASSEMBLIES = {
  a1: ['J-1', '支架', 'Q235'], a2: ['J-2', '底座', 'Q235'], left: ['J-5', '箱体 左', 'Q235'], right: ['J-5', '箱体 右', 'Q235'],
  weld1: [null, '焊接组件', 'Q235'], weld2: [null, '焊接组件', 'Q235'],
}
const STANDARD = {
  m8: ['GB-1', '螺栓 M8x30', '8.8'], m10: ['GB-1', '螺栓 M10x40', '10.9'], nut: ['GB-1', '螺母 M8', '8'],
  pad: ['GB-2', '垫圈', null], shim: [null, '垫片', 'Q235'],
}

// Two BOMs in the terms of the generator. A part keeps its key when PLM issues it again under a new id.
function compareCase(seed) {
  let state = seed * 7919
  const pick = n => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >> 8) % n }
  const any = list => list[pick(list.length)]
  const relations = pick(2) === 1
  let mounts = 0
  const use = (parent, child, quantity) => ({ parent, child, quantity, mount: 'c' + ++mounts, relationship: 'R' + mounts })
  const parts = { [MAIN]: ['J-0', '总图', 'Q235'], ...ASSEMBLIES, ...STANDARD }
  const before = { ids: {}, versions: {}, uses: [] }
  const assemblies = Object.keys(ASSEMBLIES).filter(() => pick(4) > 0)
  const parents = [MAIN, ...assemblies]
  const allowed = (uses, parent, child) => {
    const below = part => part === parent || uses.some(entry => entry.parent === part && below(entry.child))
    return !below(child) && (relations || !uses.some(entry => entry.parent === parent && entry.child === child))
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
  const after = { ids: {}, versions: {}, uses: before.uses.map(entry => ({ ...entry })) }
  const steps = []
  for (let n = pick(5); n > 0; n--) {
    const entry = any(after.uses)
    if (!entry) break
    const [parent, child] = [any(parents), any([...assemblies, ...Object.keys(STANDARD)])]
    const step = any(['remove', 'quantity', 'move', 'moveAssembly', 'add', 'replace', 'mount', 'version'])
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
    } else after.versions[entry.child] = 'B'
    steps.push(step)
  }
  for (const part of [MAIN, ...assemblies, ...Object.keys(STANDARD)]) {
    if (pick(part === MAIN ? 2 : 8) !== 0) continue
    after.ids[part] = part + '-again'
    if (pick(4) > 0) after.versions[part] = 'C'
    steps.push('again ' + part)
  }
  return { relations, parts, before, after, steps }
}

async function receivedSide(version, { relations, parts }, { ids, versions, uses }) {
  const id = part => ids[part] ?? part
  const batch = await receivedBom(version, id(MAIN), Object.fromEntries(Object.entries(parts).map(([part, stored]) =>
    [id(part), [...stored, versions[part] ?? 'A']])), uses.map(({ parent, child, quantity, mount, relationship }) => [id(parent), id(child), quantity, mount, relationship]), relations)
  const partOf = new Map(Object.keys(parts).map(part => [id(part), part]))
  const lines = [...batch.lines.values()].map(line => {
    const key = JSON.parse(line.pathKey)
    const route = (key.path ?? key).map(token => partOf.get(token))
    const mounting = key.relationshipConfigs ?? []
    const place = JSON.stringify([route, mounting])
    return { line, place, route: JSON.stringify(route), routeAbove: JSON.stringify(route.slice(0, -1)), above: JSON.stringify([route.slice(0, -1), mounting.slice(0, -1)]), part: route.at(-1), parent: route.at(-2) ?? null,
      id: id(route.at(-1)), label: JSON.stringify([line.childDrawingNo ?? null, line.childName ?? null, line.spec ?? null]) }
  })
  return { batch, lines, places: new Map(lines.map(entry => [entry.place, entry])), routes: new Set(['[]', ...lines.map(entry => entry.route)]) }
}

// What the generator says about a line that stayed at its place.
function expectedChanges({ line: b, id: was }, { line: a, id: is }) {
  const changes = new Set()
  if (b.totalQuantity !== a.totalQuantity) changes.add(b.totalQuantity < a.totalQuantity ? 'increased' : 'decreased')
  if (b.designQty !== a.designQty && (b.designQty !== b.totalQuantity || a.designQty !== a.totalQuantity)) changes.add('perLevelChanged')
  if (b.childVersion !== a.childVersion) changes.add('versionChanged')
  else if (was !== is) changes.add('contentChanged')
  if (b.parentVersion !== a.parentVersion) changes.add('parentChanged')
  return changes
}

function allDetails(after, before) {
  const { details } = projectSnapshotChanges(after, before)
  const pages = Array.from({ length: details.page.count }, (_, page) => projectSnapshotChanges(after, before, page).details)
  return { ...details, rows: pages.flatMap(page => page.rows), reviewItems: pages.flatMap(page => page.reviewItems) }
}

// Every problem in one generated comparison: a real change that is neither listed nor held, an unchanged
// line that is listed, or a line that is counted twice.
async function checkCompareCase(seed) {
  const bom = compareCase(seed)
  const [before, after] = [await receivedSide(1, bom, bom.before), await receivedSide(2, bom, bom.after)]
  const details = allDetails(after.batch, before.batch)
  const problems = []
  const problem = (kind, label) => problems.push(`${kind} ${label}`)

  const reversed = ({ batch }) => ({ ...batch, lines: new Map([...batch.lines].reverse()) })
  try { assert.deepEqual(allDetails(reversed(after), reversed(before)), details) } catch { problem('order', '') }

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
  const stayed = entry => before.places.has(entry.place) && after.places.has(entry.place)
  const top = JSON.stringify([[], []])
  const placeStayed = place => place === top || (before.places.has(place) && after.places.has(place))
  // Another part, or another occurrence of the same part of which one is in both batches.
  const otherParent = (then, now) => then.parent !== now.parent || (then.above !== now.above && [then, now].some(entry =>
    placeStayed(entry.above) || (then.routeAbove !== now.routeAbove && before.routes.has(entry.routeAbove) && after.routes.has(entry.routeAbove))))
  const times = (entries, test) => entries.filter(test).length

  for (const label of new Set([...before.lines, ...after.lines].map(entry => entry.label))) {
    const own = side => side.lines.filter(entry => entry.label === label)
    const [was, is] = [own(before), own(after)]
    const items = details.reviewItems.filter(item => JSON.stringify([item.componentCode, item.componentName, item.specification]) === label)
    const held = [items.reduce((sum, item) => sum + item.beforeLines, 0), items.reduce((sum, item) => sum + item.afterLines, 0)]
    const has = (entry, kind) => rowOf(entry)?.changes.includes(kind)
    const removed = times(was, entry => rowOf(entry))
    const added = times(is, entry => has(entry, 'added'))
    const moved = times(is, entry => has(entry, 'positionChanged'))
    if (was.some(entry => rowOf(entry) && String(rowOf(entry).changes) !== 'removed')) problem('row of the previous batch', label)

    // Each line is removed, added, held or one half of a pair, and never two of them.
    if (was.length - removed - held[0] !== is.length - added - held[1]) problem('conservation', label)
    if (removed + held[0] > was.length || added + held[1] > is.length) problem('counted twice', label)

    let missing = 0
    for (const now of is) {
      const row = rowOf(now)
      if (stayed(now)) {
        const then = before.places.get(now.place)
        const expected = expectedChanges(then, now)
        if (rowOf(then)) problem('unchanged place is removed', label)
        if (!row) missing += expected.size > 0
        else if (row.changes.length !== expected.size || row.changes.some(kind => !expected.has(kind))) problem(`listed ${row.changes} not ${[...expected]}`, label)
        else if (row.beforeQuantity !== then.line.totalQuantity || row.afterQuantity !== now.line.totalQuantity) problem('quantity', label)
      // A new place below a parent that stayed is never covered by the row of the parent.
      } else if (!row) missing += placeStayed(now.above)
      // A line moved only when the previous batch had the part below another parent.
      else if (row.changes.includes('positionChanged') && !was.some(then => !stayed(then) && then.part === now.part && otherParent(then, now))) problem('false move', label)
    }
    if (missing > held[1]) problem('hidden', label)

    // How often each part is used directly below each parent, whatever happened higher up.
    let [fewer, more] = [0, 0]
    for (const pairOf of new Set([...was, ...is].map(({ part, parent }) => JSON.stringify([part, parent])))) {
      const direct = entry => JSON.stringify([entry.part, entry.parent]) === pairOf
      const difference = times(is, direct) - times(was, direct)
      fewer += Math.max(0, -difference)
      more += Math.max(0, difference)
      if (times(was, entry => direct(entry) && rowOf(entry)) > Math.max(0, -difference)) problem('false removal', label)
      if (times(is, entry => direct(entry) && has(entry, 'added')) > Math.max(0, difference)) problem('false addition', label)
    }
    if (fewer > removed + moved + held[0] || more > added + moved + held[1]) problem('hidden use', label)

    if (!items.length) {
      const total = entries => entries.reduce((sum, { line }) => sum + line.totalQuantity, 0)
      const change = [...was, ...is].map(rowOf).filter(Boolean).reduce((sum, row) => sum + (row.afterQuantity ?? 0) - (row.beforeQuantity ?? 0), 0)
      if (total(was) + change !== total(is)) problem('total quantity', label)
    }
  }
  if (listed.size !== rows.size) problem('row without a line', '')
  return { problems, bom, before, after, details }
}

module.exports = { receivedBom, compareCase, checkCompareCase }
