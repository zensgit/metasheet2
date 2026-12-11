import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'
import { apiFetch as defaultApiFetch } from '../../utils/api'

type Translate = (en: string, zh: string) => string
type ApiFetchFn = (path: string, options?: RequestInit) => Promise<Response>

export interface AttendanceAdminUserSearchItem {
  id: string
  email: string
  name: string | null
  role: string
  employeeNo?: string | null
  department?: string | null
  is_active: boolean
  is_admin: boolean
  last_login_at: string | null
  created_at: string
}

interface UseAttendanceAdminUsersOptions {
  isSessionCurrent?: () => boolean
  adminForbidden?: Ref<boolean>
  apiFetch?: ApiFetchFn
  tr?: Translate
  /**
   * User-search endpoint. Defaults to the platform admin route
   * (/api/admin/users, ensurePlatformAdmin). Pass the attendance-scoped
   * /api/attendance-admin/users/search (rbacGuard('attendance','admin')) so a
   * delegated attendance admin who is not a platform admin can still search.
   */
  endpoint?: string
  /** Required by the delegated attendance-admin directory; kept reactive as org selection changes. */
  orgId?: Readonly<Ref<string | undefined>>
  /** Platform administrators must opt into the wider directory explicitly. */
  globalScope?: Readonly<Ref<boolean>>
}

function defaultTranslate(en: string): string {
  return en
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    return await response.json() as Record<string, unknown>
  } catch {
    return null
  }
}

function formatUserLabel(user: AttendanceAdminUserSearchItem, tr: Translate): string {
  if (
    user.name === null
    && user.email === user.id
    && !user.role
    && user.created_at === ''
  ) {
    return `${tr('Current value', '当前值')}: ${user.id}`
  }
  // Email is optional when a user is created, and the server answers null for it (#6344); never trim it raw.
  const email = typeof user.email === 'string' ? user.email.trim() : ''
  const primary = user.name?.trim() || email || user.id
  const secondary = email && email !== primary ? email : (user.id !== primary ? user.id : '')
  const profileParts = [user.employeeNo?.trim(), user.department?.trim()].filter(Boolean)
  return user.id ? [primary, ...profileParts, secondary].filter(Boolean).join(' · ') : tr('Unknown user', '未知用户')
}

export function useAttendanceAdminUsers({
  isSessionCurrent = () => true,
  adminForbidden,
  apiFetch = defaultApiFetch,
  tr = defaultTranslate,
  endpoint = '/api/admin/users',
  orgId,
  globalScope,
}: UseAttendanceAdminUsersOptions = {}) {
  const users = ref<AttendanceAdminUserSearchItem[]>([])
  const searchQuery = ref('')
  const loading = ref(false)
  const statusMessage = ref('')

  const scopedDirectory = endpoint === '/api/attendance-admin/users/search'
  const resultQuery = ref<string | null>(null)
  const matchedWithPinyin = ref(false)
  let requestId = 0

  if (scopedDirectory) {
    if (getCurrentScope()) onScopeDispose(invalidateSearch)
    watch(searchQuery, invalidateSearch, { flush: 'sync' })
    watch([() => orgId?.value, () => globalScope?.value], () => {
      invalidateSearch()
      users.value = []
      matchedWithPinyin.value = false
    }, { flush: 'sync' })
  }

  function invalidateSearch() {
    requestId += 1
    resultQuery.value = null
    loading.value = false
    statusMessage.value = ''
  }

  async function loadUsers(query = searchQuery.value) {
    if (!isSessionCurrent()) return
    const currentRequest = ++requestId
    const isCurrent = () => (!scopedDirectory || currentRequest === requestId) && isSessionCurrent()
    resultQuery.value = null
    loading.value = true
    statusMessage.value = ''
    try {
      const params = new URLSearchParams()
      const normalizedQuery = query.trim()
      if (normalizedQuery) {
        params.set('q', normalizedQuery)
      }
      if (scopedDirectory) {
        if (globalScope?.value === true) {
          params.set('scope', 'global')
        } else {
          const scopedOrgId = orgId?.value?.trim() || ''
          if (!scopedOrgId) {
            users.value = []
            statusMessage.value = tr('Select an organization first', '请先选择组织')
            return
          }
          params.set('orgId', scopedOrgId)
        }
      }
      const response = await apiFetch(`${endpoint}${params.size ? `?${params.toString()}` : ''}`)
      if (!isCurrent()) return
      if (response.status === 403) {
        adminForbidden && (adminForbidden.value = true)
        users.value = []
        statusMessage.value = tr('Admin permissions required', '需要管理员权限')
        return
      }
      const data = await readJson(response)
      if (!isCurrent()) return
      if (!response.ok || data?.ok !== true) {
        throw new Error(String((data?.error as Record<string, unknown> | undefined)?.message || tr('Failed to load users', '加载用户失败')))
      }

      const page = data.data as { items?: unknown; matchMode?: unknown } | null
      const items = page?.items
      // Normalise the optional email at the boundary: users created without one come back with null (#6344).
      users.value = Array.isArray(items)
        ? (items as AttendanceAdminUserSearchItem[]).map((item) => (
          typeof item?.email === 'string' ? item : { ...item, email: '' }
        ))
        : []
      matchedWithPinyin.value = scopedDirectory && page?.matchMode === 'pinyin'
      resultQuery.value = normalizedQuery
    } catch (error: unknown) {
      if (!isCurrent()) return
      statusMessage.value = error instanceof Error && error.message
        ? error.message
        : tr('Failed to load users', '加载用户失败')
    } finally {
      if (isCurrent()) loading.value = false
    }
  }

  function ensureSelectedUserVisible(userId: string) {
    const normalizedUserId = userId.trim()
    if (!normalizedUserId) return
    if (users.value.some((item) => item.id === normalizedUserId)) return
    users.value = [
      {
        id: normalizedUserId,
        email: normalizedUserId,
        name: null,
        employeeNo: null,
        department: null,
        role: '',
        is_active: true,
        is_admin: false,
        last_login_at: null,
        created_at: '',
      },
      ...users.value,
    ]
  }

  return {
    ensureSelectedUserVisible,
    formatUserLabel: (user: AttendanceAdminUserSearchItem) => formatUserLabel(user, tr),
    loading,
    loadUsers,
    searchQuery,
    resultQuery,
    matchedWithPinyin,
    statusMessage,
    users,
  }
}
