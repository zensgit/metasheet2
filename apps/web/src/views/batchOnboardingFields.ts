import { validateLoginName } from '../../../../packages/core-backend/src/auth/login-name-rule'

export const onboardingColumns = {
  username: '登录名', mobile: '手机号', employeeNo: '员工号', position: '岗位', hireDate: '入职日期',
  attendanceOrgId: '所属组织', attendanceGroupId: '考勤组 ID', defaultShiftId: '默认班次 ID', defaultShiftStartDate: '班次生效日期',
} as const
export type BatchOnboardingFields = Partial<Record<keyof typeof onboardingColumns, string>>

export function parseBatchOnboardingFields(row: Record<string, unknown>):
  { fields: BatchOnboardingFields; error?: undefined } | { error: string; fields?: undefined } {
  const fields: BatchOnboardingFields = {}
  for (const key of Object.keys(onboardingColumns) as (keyof BatchOnboardingFields)[]) {
    const raw = row[key]
    if (raw == null || raw === '') continue
    if (typeof raw !== 'string') return { error: onboardingColumns[key] + '格式无效' }
    const value = raw.trim()
    if (!value) continue
    if (key === 'hireDate' || key === 'defaultShiftStartDate') {
      const date = new Date(value + 'T00:00:00Z')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
        return { error: onboardingColumns[key] + '须为有效日期 YYYY-MM-DD' }
      }
    } else if (key === 'attendanceGroupId' || key === 'defaultShiftId') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        return { error: onboardingColumns[key] + '请从填写参考复制 ID' }
      }
    } else if (key === 'username' && validateLoginName(value.toLowerCase())) {
      return { error: '登录名格式无效' }
    } else if (key === 'mobile' && value.length > 32) {
      return { error: '手机号格式无效' }
    } else if (value.length > (key === 'employeeNo' ? 64 : key === 'attendanceOrgId' ? 200 : 100)) return { error: onboardingColumns[key] + '过长' }
    fields[key] = key === 'username' ? value.toLowerCase() : value
  }
  if (fields.defaultShiftStartDate && !fields.defaultShiftId) return { error: '填写班次生效日期时须指定默认班次' }
  return { fields }
}
