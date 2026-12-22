// Offline rehearsal only. No real request layer and no fallback to a live API.
// Match the entire request against the plugin's captured confirmation. Never
// copy preview rules, trial inputs or selected handoff rows into that request.
function splitFor(item, record) {
  // The completed state and units here are explicit facts from the synthetic ledger.
  // A populated manual cell alone does not establish that a production row is complete.
  if (item.completed !== true || record?.present !== true || record.inContinuation !== null
    || record.humanColumnsPresent?.stockPreparationStatus !== true
    || item.unit !== '件' || item.priorUnit !== item.unit || !item.spec?.trim() || !item.priorSpec?.trim()
    || !Number.isSafeInteger(item.quantity) || !Number.isSafeInteger(item.priorQuantity)
    || item.priorQuantity <= 0 || item.quantity <= item.priorQuantity
    || !Number.isSafeInteger(item.quantity + item.priorQuantity)) return null
  const fields = record.fields
  if (!fields || Object.keys(fields).some(key => !['componentSpec', 'totalQuantity'].includes(key))) return null
  const matches = (cell, prior, next) => cell?.reviewOnly === false && cell.baseline === prior
    && cell.before === prior && cell.after === next
  if (!matches(fields.totalQuantity, item.priorQuantity, item.quantity)) return null
  if (item.spec === item.priorSpec ? fields.componentSpec !== undefined
    : !matches(fields.componentSpec, item.priorSpec, item.spec)) return null
  return {
    supplement: { label: '补差', quantity: item.quantity - item.priorQuantity, total: item.quantity },
    independent: { label: '独立追加', quantity: item.quantity, total: item.quantity + item.priorQuantity },
  }
}

export function createPlanReplay(capture, initial, validateRules, sameRules) {
  const { binding, beforePage, beforeHolds, afterPage, confirmBody, confirmResult } = capture
  const clone = value => JSON.parse(JSON.stringify(value))
  let current = { ...binding, rules: { active: initial, saved: [] }, canSave: true }
  let accepted = false
  const kept = new Set()
  const history = []
  function check(ok) {
    if (!ok) throw new Error('Unexpected operation in a synthetic order')
  }
  function checkOrder(order) {
    check(order.projectNo === binding.projectNo && order.targetId === binding.targetId
      && order.sheetId === binding.sheetId && order.version === current.version && !accepted)
  }
  const { proposal } = beforePage
  const confirmed = afterPage.current.confirmed
  check(confirmed.id === confirmResult.changePlanId && confirmed.planFingerprint === proposal.planFingerprint
    && confirmBody.holdSetFingerprint === beforeHolds.holdSetFingerprint && confirmBody.readReceipt === beforeHolds.readReceipt.id
    && afterPage.current.written === null && confirmResult.state === 'confirmed_pending_execution')
  const records = new Map(confirmed.records.map(row => [row.recordId, row]))
  const materials = new Map(capture.materials.map(item => [item.id, item]))
  check(records.size === confirmed.records.length && materials.size === capture.materials.length)
  const options = new Map()
  for (const [id, item] of materials) {
    const record = records.get(id)
    const original = proposal.records.find(row => row.recordId === id)
    check(record && original && record.key === original.key && !materials.has('extra-2-' + id))
    const split = splitFor(item, record)
    if (split) options.set(id, split)
  }
  const api = {
    async listHolds(projectNo, query = {}) {
      check(projectNo === binding.projectNo && !query.cursor && !query.holdId)
      const page = clone(accepted ? capture.afterHolds : beforeHolds)
      for (const hold of page.page.holds) {
        if (hold.status === 'open' && kept.has(hold.id)) hold.previouslyKept = true
      }
      return page
    },
    async readEvidence(projectNo, holdId) {
      const hold = beforeHolds.page.holds.find(row => row.id === holdId)
      check(!accepted && projectNo === binding.projectNo && hold)
      // This synthetic content-only comparison has no order-line evidence.
      return { holdId, kind: hold.kind, status: hold.status, current: { observations: [] }, history: { status: 'history_unknown' }, next: null }
    },
    async keep(projectNo, holdId, body) {
      const hold = beforeHolds.page.holds.find(row => row.id === holdId)
      const reply = capture.keepReceipts.find(row => row.holdId === holdId)
      check(!accepted && projectNo === binding.projectNo && hold?.status === 'open'
        && body?.confirmProjectNo === binding.projectNo && body.holdFingerprint === hold.fingerprint
        && Object.keys(body).length === 2 && reply?.kept === true && !kept.has(holdId))
      kept.add(holdId)
      return clone(reply)
    },
    async readChangePlan(projectNo, query) {
      check(projectNo === binding.projectNo && query.recordCursor === 0)
      const page = clone(accepted ? afterPage : beforePage)
      if (!accepted) page.materialRulesBinding.version = current.version
      return page
    },
    async confirmChangePlan(projectNo, body) {
      check(!accepted && projectNo === binding.projectNo && Object.keys(body).length === Object.keys(confirmBody).length)
      for (const key of Object.keys(confirmBody)) check(JSON.stringify(body[key]) === JSON.stringify(confirmBody[key]))
      accepted = true
      return clone(confirmResult)
    },
    materialRules: {
      async read(id) {
        check(id === binding.projectNo && !accepted)
        return clone(current)
      },
      async history(order) {
        checkOrder(order)
        return clone(history)
      },
      async save(order, rules) {
        checkOrder(order)
        const next = validateRules(clone(rules))
        if (!sameRules(current.rules, next)) {
          history.unshift({ version: current.version, active: current.rules.active })
          history.length = Math.min(history.length, 10)
          current = { ...current, version: current.version + 1, rules: next }
        }
        return clone(current)
      },
    },
  }
  return {
    api,
    confirmed: () => accepted,
    keptRecords: () => beforeHolds.page.holds.filter(hold => kept.has(hold.id))
      .flatMap(hold => hold.contentChanges.map(change => change.recordId)),
    options(id) {
      return accepted && options.has(id) ? clone(options.get(id)) : null
    },
    select(ids, choices = {}) {
      check(accepted && Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length)
      check(choices && typeof choices === 'object' && !Array.isArray(choices)
        && Object.keys(choices).every(id => ids.includes(id) && options.has(id)))
      const rows = ids.map(id => {
        const item = materials.get(id)
        const record = records.get(id)
        check(item && record?.present === true && record.inContinuation === null
          && record.humanColumnsPresent?.stockPreparationStatus === item.completed)
        if (item.completed === false) return { ...item, sourceId: id, mode: 'whole', label: '整行交接' }
        const mode = choices[id]
        check(options.has(id) && Object.hasOwn(choices, id) && ['supplement', 'independent'].includes(mode))
        const { label, quantity, total } = options.get(id)[mode]
        return {
          id: 'extra-2-' + id, sourceId: id, code: item.code, name: item.name, spec: item.spec,
          unit: item.unit, completed: false, mode, quantity, total, label,
        }
      })
      return clone(rows)
    },
  }
}
