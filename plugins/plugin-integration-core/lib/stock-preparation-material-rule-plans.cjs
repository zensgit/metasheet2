'use strict'

// The tenant's shared material rule plans: reading one, comparing it, and copying it into a sheet's rules.
// A sheet always works from its own copy. Changing a shared plan changes no sheet. No database access here.

const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { parsePlan, parseMaterialChangeRules, isReservedPlanName } = require('./stock-preparation-material-change-rules.cjs')

const RULE_PLAN_TABLE = 'integration_stock_prep_rule_plan'
// Per tenant, retired plans included.
const RULE_PLAN_LIMIT = 100
// How many saved copies parseMaterialChangeRules accepts on one sheet.
const RULE_PLAN_SAVED_LIMIT = 20
const RULE_PLAN_ID_PATTERN = /^srp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const BUILTIN_NAMES = Object.freeze({ std: '标准设备', custom: '非标设备', spare: '售后备件' })

function isRulePlanId(value) {
  return typeof value === 'string' && RULE_PLAN_ID_PATTERN.test(value)
}

/** The parsed plan, or null. A shared plan is copied under its own name, so it cannot use a built-in's. */
function parseRulePlan(input) {
  const plan = parsePlan(input)
  return plan && !isReservedPlanName(plan.name) ? plan : null
}

/** How names are compared, here and in `name_key`. Never PostgreSQL lower(), which depends on its locale. */
function planNameKey(plan) {
  return plan.name.toLowerCase()
}

function withSortedKeys(value) {
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, withSortedKeys(value[key])]))
}

/** Identifies the content of a parsed plan, its name included, whatever the order of its keys. */
function planDigest(plan) {
  return createHash('sha256').update(JSON.stringify(withSortedKeys(plan))).digest('hex')
}

function samePlan(left, right) {
  return planDigest(left) === planDigest(right)
}

function isoOrNull(value) {
  const date = value instanceof Date || typeof value === 'string' ? new Date(value) : null
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null
}

/** One library row as callers see it. An unreadable plan is null, so one damaged row cannot hide the others. */
function rowToRulePlan(row) {
  return { id: row.id, version: row.version, status: row.status, plan: parseRulePlan(row.plan), updatedAt: isoOrNull(row.updated_at) }
}

/**
 * Where a sheet stands against the shared plan last copied into it, or null when its plan is its own.
 * `row` is the registration, `activePlan` its parsed active plan, `item` the rowToRulePlan of that shared plan.
 * planState describes the shared plan since the copy: same, updated, retired or unreadable.
 */
function ruleOrigin(row, activePlan, item) {
  const planId = row.material_rule_plan_id
  if (typeof planId !== 'string' || !planId.trim() || !activePlan) return null
  const applied = row.material_rule_plan_digest
  const active = planDigest(activePlan)
  const origin = { planId, planVersion: row.material_rule_plan_version, sheetChanged: active !== applied }
  if (!item?.plan) return { ...origin, planState: 'unreadable' }
  if (item.status === 'retired') return { ...origin, planState: 'retired' }
  const current = planDigest(item.plan)
  // The same edit on both sides leaves nothing to report.
  if (active === current) return { ...origin, sheetChanged: false, planState: 'same' }
  return { ...origin, planState: current === applied ? 'same' : 'updated' }
}

function isUntouchedBuiltin(plan) {
  return isDeepStrictEqual(plan, { preset: plan.preset, name: BUILTIN_NAMES[plan.preset], overrides: {} })
}

/**
 * Does this plan exist only as the active one? The sheet editor shows such a plan in its built-in's place
 * (effectiveOverrides in StockPreparationDispositionPanel.vue), so it must survive a change of the active plan.
 */
function onlyInActive(active, saved, builtins) {
  const { preset } = active
  const name = planNameKey(active)
  return !isUntouchedBuiltin(active)
    && !saved.some(plan => planNameKey(plan) === name)
    && !builtins[preset]
    && !Object.values(builtins).some(plan => planNameKey(plan) === name)
    // The parser decides which reserved names a built-in may carry.
    && parseMaterialChangeRules({ active, saved: [], builtinOverrides: { [preset]: active } }) !== null
}

/**
 * The index of the sheet's copy of the shared plan it is linked to, or -1 when the link is stale. An ordinary
 * save clears the link when the sheet moves to another plan, but a server from before the link existed does not.
 * So the link alone does not say which copy is meant: that copy still has the content applied last time, or is
 * named like an active plan that has it, or has the shared plan's name. Any other copy is the sheet's own.
 */
function linkedCopyIndex({ active, saved, digest, name }) {
  const unchanged = saved.findIndex(entry => planDigest(entry) === digest)
  if (unchanged >= 0) return unchanged
  const copyName = planDigest(active) === digest ? planNameKey(active) : name
  return saved.findIndex(entry => planNameKey(entry) === copyName)
}

/**
 * Copy a shared plan into a sheet's rules and make it active. Returns { rules, replaced }, or { refusal }.
 *
 * `rules` and `plan` are parsed. `origin` is the sheet's recorded { planId, digest }, or null. The sheet's own
 * work is replaced only with `replaceExisting`, and a renamed built-in with other content never is. Plans are
 * replaced here but never edited, and the parser returns new ones, so nothing is shared with the arguments.
 */
function copyPlanIntoRules({ rules, origin, planId, plan, replaceExisting }) {
  const { active } = rules
  const saved = [...rules.saved]
  const builtins = { ...rules.builtinOverrides }
  const name = planNameKey(plan)

  if (onlyInActive(active, saved, builtins)) builtins[active.preset] = active

  const builtin = Object.values(builtins).find(entry => planNameKey(entry) === name)
  if (builtin) {
    if (!samePlan(builtin, plan)) return { refusal: 'builtin_clash' }
    delete builtins[builtin.preset]
  }

  const named = saved.findIndex(entry => planNameKey(entry) === name)
  // The copy made last time. It may carry an older name than the shared plan has now.
  const own = origin && origin.planId === planId ? linkedCopyIndex({ active, saved, digest: origin.digest, name }) : -1
  let changed = false
  if (own >= 0) {
    const copies = [active, saved[own]]
    changed = copies.some(entry => planDigest(entry) !== origin.digest) && !copies.every(entry => samePlan(entry, plan))
  }
  // Linked or not, an active plan whose content is stored nowhere else on the sheet would be lost.
  if (!isUntouchedBuiltin(active) && ![plan, ...saved, ...Object.values(builtins)].some(entry => samePlan(entry, active))) changed = true
  let replaced = false
  if (changed) {
    if (!replaceExisting) return { refusal: 'sheet_changed' }
    replaced = true
  }
  if (named >= 0 && named !== own && !samePlan(saved[named], plan)) {
    if (!replaceExisting) return { refusal: 'name_clash' }
    replaced = true
  }

  if (own >= 0) {
    saved[own] = plan
    if (named >= 0 && named !== own) saved.splice(named, 1)
  } else if (named >= 0) {
    saved[named] = plan
  } else {
    if (saved.length >= RULE_PLAN_SAVED_LIMIT) return { refusal: 'sheet_full' }
    saved.push(plan)
  }
  const next = parseMaterialChangeRules({ active: plan, saved, builtinOverrides: builtins })
  return next ? { rules: next, replaced } : { refusal: 'internal' }
}

module.exports = {
  RULE_PLAN_TABLE,
  RULE_PLAN_LIMIT,
  RULE_PLAN_SAVED_LIMIT,
  RULE_PLAN_ID_PATTERN,
  isRulePlanId,
  parseRulePlan,
  planNameKey,
  planDigest,
  rowToRulePlan,
  ruleOrigin,
  copyPlanIntoRules,
}
