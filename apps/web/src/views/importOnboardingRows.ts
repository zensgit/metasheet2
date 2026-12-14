import { apiFetch } from '../utils/api'
import { describeCreateUserError } from '../utils/createUserValidationCopy'
import { parseBatchOnboardingFields } from './batchOnboardingFields'

// Each expanded row goes through the same authenticated, transactional create endpoint as the form.
// The original four-column import continues to use the existing batch endpoint.
export async function importOnboardingRows(items: Record<string, unknown>[], sameSession: () => boolean, assertSession: (headers: Headers) => void) {
  const results: Record<string, unknown>[] = []
  for (const [index, item] of items.entries()) {
    if (!sameSession()) throw new Error('登录会话已切换，已停止导入。')
    const email = String(item.email)
    const { fields, error } = parseBatchOnboardingFields((item.onboarding ?? {}) as Record<string, unknown>)
    if (error !== undefined) {
      results.push({ index, email, ok: false, message: error })
      continue
    }
    try {
      const response = await apiFetch('/api/admin/users', { assertSession, method: 'POST', body: JSON.stringify({
        ...fields, orgId: item.orgId, email, name: item.name || email.split('@')[0], department: item.department,
        roleId: item.roleId, role: 'user', onboardingMode: 'create', admissionNamespaces: [],
      }) })
      // Creation may have committed before the access snapshot failed to load.
      if (response.status >= 500) throw new Error('OUTCOME_UNKNOWN')
      const payload = await response.json()
      if (!sameSession()) throw new Error()
      if (response.ok) {
        if (payload.ok !== true || !payload.data?.user?.id) throw new Error('OUTCOME_UNKNOWN')
        results.push({ index, email, ok: true, userId: payload.data.user.id, temporaryPassword: payload.data.temporaryPassword, message: '已创建' })
      } else {
        results.push({ index, email, ok: false, code: payload.error?.code, message: describeCreateUserError(payload.error, 'zh') || payload.error?.message || '创建失败' })
      }
    } catch {
      if (!sameSession()) throw new Error('登录会话已切换，已停止导入。')
      results.push({ index, email, ok: false, code: 'OUTCOME_UNKNOWN', message: '未取得创建回执，请先核对成员列表。' })
    }
  }
  const successCount = results.filter(row => row.ok).length
  const unknownCount = results.filter(row => row.code === 'OUTCOME_UNKNOWN').length
  return { successCount, failureCount: results.length - successCount - unknownCount, unknownCount, results }
}
