'use strict'

const { isDeepStrictEqual } = require('node:util')

// Preview settings only. Never use an override as authorization to apply or approve a BOM.
const mandatory = ['must']
const technical = ['must', 'warn']
const revision = ['must', 'warn', 'log']
const allowedLevels = new Map([
  ['added', ['must', 'warn', 'auto']],
  ['removed', mandatory],
  ['quantity_changed', mandatory],
  ['unit_changed', mandatory],
  ['version_changed', revision],
  ['path_changed', technical],
  ['parent_changed', revision],
  ['material_changed', technical],
  ['spec_changed', technical],
  ['material_type_changed', technical],
  ['blank_type_changed', technical],
  ['name_changed', revision],
  ['component_code_changed', mandatory],
  ['source_fingerprint_changed', mandatory],
  ['invalid_qty', mandatory],
  ['missing_child_bom', mandatory],
  ['duplicate_path_key', mandatory],
  ['missing_path_key', mandatory],
])
const reservedNames = new Map([
  ['标准设备', 'std'], ['standard equipment', 'std'],
  ['非标设备', 'custom'], ['custom equipment', 'custom'],
  ['售后备件', 'spare'], ['after-sales spares', 'spare'],
])
/** The built-in plans keep their names, in either language. No copy or shared plan may take one. */
function isReservedPlanName(name) {
  return typeof name === 'string' && reservedNames.has(name.trim().toLowerCase())
}
const MATERIAL_CHANGE_RULES_HISTORY_LIMIT = 10
// These choices are operator suggestions in a versioned plan. Execution and review use their own contracts.
const actionChoices = {
  quantity_increase: ['choose', 'update', 'supplement', 'independent'],
  quantity_decrease: ['choose', 'update'],
  added: ['choose', 'append'],
  spec_changed: ['choose', 'update', 'independent'],
  material_changed: ['choose', 'update', 'independent'],
  designer_changed: revision,
  remark_changed: revision,
}
const manualChoices = {
  lead_days: ['keep', 'clear', 'reconfirm'],
  purchase_reply: ['keep', 'clear', 'reconfirm'],
  arrival_date: ['keep', 'recalculate', 'reconfirm'],
  warehouse_status: ['keep', 'initialize', 'reconfirm'],
  owner: ['keep', 'reassign'],
}

function defaultMaterialChangeRules() {
  return { active: { preset: 'std', name: '标准设备', overrides: {} }, saved: [] }
}

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function exactKeys(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function parseChoices(value, allowed) {
  if (!isRecord(value)) return null
  const entries = Object.entries(value)
  if (!entries.length || !entries.every(([key, choice]) => Object.hasOwn(allowed, key) && allowed[key].includes(choice))) return null
  return Object.fromEntries(entries)
}

function parsePlan(input) {
  if (!isRecord(input) || !['preset', 'name', 'overrides'].every(key => Object.hasOwn(input, key))
    || Object.keys(input).some(key => !['preset', 'name', 'overrides', 'actions', 'manual'].includes(key))) return null
  const { preset, name, overrides } = input
  if (!['std', 'custom', 'spare'].includes(preset) || !isRecord(overrides)) return null
  if (typeof name !== 'string' || name.length > 32 || !name.trim() || /[\p{C}\p{Zl}\p{Zp}<>]/u.test(name)) return null
  const plan = { preset, name: name.trim(), overrides: {} }
  for (const [type, level] of Object.entries(overrides)) {
    if (!allowedLevels.get(type)?.includes(level)) return null
    plan.overrides[type] = level
  }
  for (const [name, allowed] of [['actions', actionChoices], ['manual', manualChoices]]) {
    if (!Object.hasOwn(input, name)) continue
    const choices = parseChoices(input[name], allowed)
    if (!choices) return null
    plan[name] = choices
  }
  return plan
}

// Reject the entire document on unknown fields or a stale, unsafe copy, including on readback.
function parseMaterialChangeRules(input) {
  if (!isRecord(input) || !Object.hasOwn(input, 'active') || !Object.hasOwn(input, 'saved')
    || Object.keys(input).some(key => !['active', 'saved', 'builtinOverrides'].includes(key))
    || !Array.isArray(input.saved) || input.saved.length > 20) return null
  const active = parsePlan(input.active)
  if (!active) return null
  const names = new Set(reservedNames.keys())
  const builtinOverrides = {}
  if (Object.hasOwn(input, 'builtinOverrides')) {
    if (!isRecord(input.builtinOverrides)) return null
    for (const [id, entry] of Object.entries(input.builtinOverrides)) {
      const plan = parsePlan(entry)
      if (!plan || plan.preset !== id) return null
      const name = plan.name.toLowerCase()
      if (names.has(name) && reservedNames.get(name) !== id) return null
      names.add(name)
      builtinOverrides[id] = plan
    }
  }
  const saved = []
  for (const copy of input.saved) {
    const plan = parsePlan(copy)
    if (!plan || names.has(plan.name.toLowerCase())) return null
    names.add(plan.name.toLowerCase())
    saved.push(plan)
  }
  return Object.keys(builtinOverrides).length ? { active, saved, builtinOverrides } : { active, saved }
}

// A migrated project may have a shorter history. Any entries it does have must be the
// uninterrupted revisions immediately before the current one, newest first. v0 was never saved.
function parseMaterialChangeRulesHistory(input, currentVersion) {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) return null
  if (!Array.isArray(input) || input.length > MATERIAL_CHANGE_RULES_HISTORY_LIMIT) return null
  const history = []
  for (const entry of input) {
    if (!exactKeys(entry, ['version', 'active'])) return null
    if (entry.version !== currentVersion - history.length - 1 || entry.version < 1) return null
    const active = parsePlan(entry.active)
    if (!active) return null
    history.push({ version: entry.version, active })
  }
  return history
}

function readRegisteredMaterialChangeRules(registry) {
  const version = registry?.material_change_rules_version
  if (!Number.isSafeInteger(version) || version < 0) return null
  if (version === 0) return registry.material_change_rules === null ? defaultMaterialChangeRules() : null
  return parseMaterialChangeRules(registry.material_change_rules)
}

function rulesAtReceipt(registry) {
  const rules = readRegisteredMaterialChangeRules(registry)
  return rules ? { version: registry.material_change_rules_version, active: rules.active } : null
}

function parseRulesAtReceipt(snapshot) {
  if (!exactKeys(snapshot, ['version', 'active']) || !Number.isSafeInteger(snapshot.version) || snapshot.version < 0) return null
  const active = parsePlan(snapshot.active)
  if (!active || (snapshot.version === 0 && !isDeepStrictEqual(active, defaultMaterialChangeRules().active))) return null
  return { version: snapshot.version, active }
}

module.exports = {
  parsePlan,
  isReservedPlanName,
  readRegisteredMaterialChangeRules,
  rulesAtReceipt,
  parseRulesAtReceipt,
  defaultMaterialChangeRules,
  parseMaterialChangeRules,
  parseMaterialChangeRulesHistory,
  MATERIAL_CHANGE_RULES_HISTORY_LIMIT,
}
