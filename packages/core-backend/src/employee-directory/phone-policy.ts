import type { GroupPolicy } from './phone-groups'
import { levels, only, parseGroups, validId, validLevel, type Group, type Level } from './phone-selectors'

interface Rule {
  other: Level
  viewers: { id: string; level: Level }[]
}

export interface Settings {
  version: number
  defaultLevel: Level
  published: boolean
  rule: Rule | null
}

export type Edit = { version: number } & (
  | { defaultLevel: Level }
  | { groups: Group[] }
  | { memberId: string; rule: Rule | null; phone?: string | null; viewerId?: string }
)

export function directoryPhoneEnabled(): boolean {
  return process.env.EMPLOYEE_DIRECTORY_PHONE_ENABLED === 'true'
}

const phonePattern = /^\+?[0-9]{7,15}$/
export function validRule(value: unknown): value is Rule | null {
  if (value === null) return true
  if (!only(value, ['other', 'viewers']) || !validLevel(value.other)
    || !Array.isArray(value.viewers) || value.viewers.length > 100) return false
  const ids = new Set<string>()
  for (const viewer of value.viewers) {
    if (!only(viewer, ['id', 'level']) || !validId(viewer.id) || !validLevel(viewer.level) || ids.has(viewer.id)) return false
    ids.add(viewer.id)
  }
  return true
}

export function parseEdit(input: unknown, saving: boolean): { edit: Edit; proof?: string } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const { version, proof, ...fields } = input as Record<string, unknown>
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null
  if (saving ? typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof) : proof !== undefined) return null
  const receipt = typeof proof === 'string' ? proof : undefined
  if ('groups' in fields && only(fields, ['groups'])) {
    const groups = parseGroups(fields.groups)
    return groups && { edit: { version, groups }, proof: receipt }
  }
  if (only(fields, ['defaultLevel']) && validLevel(fields.defaultLevel)) {
    return { edit: { version, defaultLevel: fields.defaultLevel }, proof: receipt }
  }
  if (!only(fields, ['memberId', 'rule', 'phone', 'viewerId'])) return null
  const { memberId, rule, phone, viewerId } = fields
  if (!validId(memberId) || !validRule(rule)) return null
  const edit: Edit = {
    version, memberId,
    rule: rule && { other: rule.other, viewers: rule.viewers.map(({ id, level }) => ({ id, level })) },
  }
  if (viewerId !== undefined) {
    if (!validId(viewerId)) return null
    edit.viewerId = viewerId
  }
  if (phone === null) edit.phone = null
  else if (phone !== undefined) {
    if (typeof phone !== 'string' || !phonePattern.test(phone)) return null
    edit.phone = phone
  }
  return { edit, proof: receipt }
}

function visibility(rule: Rule | null, fallback: Level, owner: string, viewer: string, policy?: GroupPolicy | null): Level {
  if (rule) return rule.viewers.find(entry => entry.id === viewer)?.level ?? rule.other
  if (policy === null) return 'hidden'
  return policy?.decide(owner, viewer, fallback).level ?? fallback
}

// Explicit projection prevents database-only fields or the audience list from reaching a member.
export function directoryCard(row: Record<string, unknown>, viewer: string, policy?: GroupPolicy | null) {
  const { id, name, department, position, workEmail, directory_phone: phone, phone_rule: rule, default_level: fallback } = row
  const card = { id, name, department, position, workEmail }
  if (typeof phone !== 'string' || !phonePattern.test(phone) || !validLevel(fallback) || !validRule(rule)) return card
  const level = visibility(rule, fallback, String(id), viewer, policy)
  if (level === 'hidden') return card
  return { ...card, phone: { level, value: level === 'full' ? phone : `*** **** ${phone.slice(-4)}` } }
}

export function previewImpact(
  current: Settings, edit: Edit, members: string[], inheriting: string[], before?: GroupPolicy, after = before,
) {
  const counts = { expanded: 0, reduced: 0, full: 0, masked: 0, hidden: 0 }
  function count(from: Level, to: Level, n: number) {
    counts[to] += n
    if (levels.indexOf(to) > levels.indexOf(from)) counts.expanded += n
    if (levels.indexOf(to) < levels.indexOf(from)) counts.reduced += n
  }

  if ('defaultLevel' in edit && !before) {
    count(current.defaultLevel, edit.defaultLevel, members.length * inheriting.length)
    return counts
  }
  if ('groups' in edit || 'defaultLevel' in edit) {
    const fallback = 'defaultLevel' in edit ? edit.defaultLevel : current.defaultLevel
    const warnings = { conflicts: 0, empty: 0, unresolved: 0 }
    for (const owner of inheriting) {
      let restricted = false
      let visible = false
      for (const user of members) {
        const from = visibility(null, current.defaultLevel, owner, user, before)
        const result = after?.decide(owner, user, fallback)
        const level = result?.level ?? fallback
        if (result?.unresolved) warnings.unresolved++
        if (result?.conflict) warnings.conflicts++
        if (result && result.matched > 1) restricted = true
        if (level !== 'hidden') visible = true
        count(from, level, 1)
      }
      if (restricted && !visible) warnings.empty++
    }
    return { ...counts, ...warnings }
  }
  const published = edit.phone === undefined ? current.published : edit.phone !== null
  let viewerLevel: Level | undefined
  for (const id of members) {
    const from = current.published ? visibility(current.rule, current.defaultLevel, edit.memberId, id, before) : 'hidden'
    const to = published ? visibility(edit.rule, current.defaultLevel, edit.memberId, id, after) : 'hidden'
    count(from, to, 1)
    if (edit.viewerId === id) viewerLevel = to
  }
  return { ...counts, viewerLevel }
}
