const textKeys = ['department', 'position', 'attendanceGroupId', 'defaultShiftId', 'attendanceOrgId', 'presetId', 'role', 'roleId'] as const
export type OnboardingSettings = Record<typeof textKeys[number], string> & {
  isActive: boolean
  admissionNamespaces: string[]
}

// Project both form snapshots and stored data onto the same allowlist.
export function readOnboardingSettings(value: unknown): OnboardingSettings {
  if (!value || typeof value !== 'object') throw new Error('Invalid settings')
  const data = value as Record<string, unknown>
  const text = {} as Record<typeof textKeys[number], string>
  for (const key of textKeys) {
    if (typeof data[key] !== 'string') throw new Error('Invalid template field')
    text[key] = data[key]
  }
  if (typeof data.isActive !== 'boolean' || !Array.isArray(data.admissionNamespaces)
    || !data.admissionNamespaces.every(item => typeof item === 'string')) throw new Error('Invalid template choices')
  return { ...text, isActive: data.isActive, admissionNamespaces: [...data.admissionNamespaces] }
}
