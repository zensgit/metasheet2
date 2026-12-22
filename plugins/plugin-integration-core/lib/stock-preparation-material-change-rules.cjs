'use strict'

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
const presetNames = ['标准设备', '非标设备', '售后备件', 'standard equipment', 'custom equipment', 'after-sales spares']
const MATERIAL_CHANGE_RULES_HISTORY_LIMIT = 10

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

function parsePlan(input) {
  if (!exactKeys(input, ['preset', 'name', 'overrides'])) return null
  const { preset, name, overrides } = input
  if (!['std', 'custom', 'spare'].includes(preset) || !isRecord(overrides)) return null
  if (typeof name !== 'string' || name.length > 32 || !name.trim() || /[\p{C}\p{Zl}\p{Zp}<>]/u.test(name)) return null
  const plan = { preset, name: name.trim(), overrides: {} }
  for (const [type, level] of Object.entries(overrides)) {
    if (!allowedLevels.get(type)?.includes(level)) return null
    plan.overrides[type] = level
  }
  return plan
}

// Reject the entire document on unknown fields or a stale, unsafe copy, including on readback.
function parseMaterialChangeRules(input) {
  if (!exactKeys(input, ['active', 'saved']) || !Array.isArray(input.saved) || input.saved.length > 20) return null
  const active = parsePlan(input.active)
  if (!active) return null
  const names = new Set(presetNames)
  const saved = []
  for (const copy of input.saved) {
    const plan = parsePlan(copy)
    if (!plan || names.has(plan.name.toLowerCase())) return null
    names.add(plan.name.toLowerCase())
    saved.push(plan)
  }
  return { active, saved }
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

module.exports = {
  defaultMaterialChangeRules,
  parseMaterialChangeRules,
  parseMaterialChangeRulesHistory,
  MATERIAL_CHANGE_RULES_HISTORY_LIMIT,
}
