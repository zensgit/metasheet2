import { describe, expect, it } from 'vitest'
import {
  buildUpdateExportCsv, buildImportTemplateCsv, normalizeImportRows,
  describeImportLimitExceeded,
  describeReimportReceipt,
  parseCsv,
  parsePastedEmails,
  previewUpdateRows,
  validateImportRows,
} from '../src/views/adminUserBatch'

describe('adminUserBatch', () => {
  const currentProfile = { id: 'profile-1', email: 'profile@example.test', name: 'ONeil', role: 'user', department: '计划部', is_active: true }

  it.each([
    { csv: 'userId,name\nprofile-1,Lan Li', message: '将更新', name: 'Lan Li', department: undefined,
      changes: [{ field: '姓名', before: 'ONeil', after: 'Lan Li' }] },
    { csv: 'userId,name,department\nprofile-1,,', message: '将更新', name: '', department: '',
      changes: [{ field: '部门', before: '计划部', after: '' }] },
    { csv: "userId,name,department\nprofile-1,O'Neil,", message: '姓名待服务端预览核对', name: "O'Neil", department: '',
      changes: [{ field: '部门', before: '计划部', after: '' }] },
    { csv: 'userId,name,department\nprofile-1,ONeil,计划部', message: '没有变化', name: 'ONeil', department: '计划部', changes: [] },
  ])('keeps name intent separate from omitted and empty department columns: $csv', ({csv, message, name, department, changes}) => {
    const rows = previewUpdateRows(parseCsv(csv), [currentProfile], new Set())
    expect(rows).toEqual([{ index: 0, userId: currentProfile.id, email: currentProfile.email, name, roleId: '',
      department, isActive: '', ok: true, message, changes }])
  })

  it('parses pasted emails and drops duplicates', () => {
    expect(parsePastedEmails('a@example.com, A@example.com；b@example.com\nc@example.com')).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ])
  })

  it('keeps catalog references out of imports and reads the localized profile and shift columns', () => {
    const shift = '22222222-2222-4222-8222-222222222222'
    const csv = buildImportTemplateCsv([['默认班次', '早班', shift], ['岗位', '检验', '检验']])
    expect(normalizeImportRows(parseCsv(csv))).toEqual([])
    const rows = normalizeImportRows(parseCsv('姓名,邮箱,岗位,默认班次,班次生效日期\n林岚,lin@example.test,检验,' + shift + ',2026-12-10'))
    expect(validateImportRows(rows, new Set())[0]).toMatchObject({ ok: true, onboarding: {
      position: '检验', defaultShiftId: shift, defaultShiftStartDate: '2026-12-10',
    } })
    const named = [{ ...rows[0], defaultShiftId: '早班' }]
    expect(validateImportRows(named, new Set(), { defaultShiftId: [{ id: shift, name: '早班' }] })[0].onboarding?.defaultShiftId).toBe(shift)
    expect(validateImportRows(named, new Set(), { defaultShiftId: [{ id: shift, name: '早班' }, { id: 'other', name: '早班' }] })[0].ok).toBe(false)
    expect(validateImportRows([{ ...rows[0], defaultShiftId: '' }], new Set())[0].ok).toBe(false)
  })

  it('derives attendance context from resolved choices, not an uploaded orgId, and rejects conflicting organizations', () => {
    const group = { id: '11111111-1111-4111-8111-111111111111', name: '总装一组', orgId: 'org-alpha' }
    const shift = { id: '22222222-2222-4222-8222-222222222222', name: '早班', orgId: 'org-beta' }
    const catalog = { attendanceGroupId: [group], defaultShiftId: [shift] }
    const row = (fields: Record<string, string>) => validateImportRows(
      [{ email: 'lin@example.test', orgId: 'forged', ...fields }], new Set(), catalog,
    )[0]
    expect(row({ attendanceGroupId: group.name })).toEqual({
      index: 0, email: 'lin@example.test', name: '', department: '', roleId: '', ok: true, message: '可以导入',
      orgId: group.orgId, onboarding: { attendanceGroupId: group.id },
    })
    const byShift = row({ defaultShiftId: shift.id, attendanceOrgId: shift.orgId })
    expect(byShift.orgId).toBe(shift.orgId)
    expect(byShift.onboarding).toEqual({ defaultShiftId: shift.id, attendanceOrgId: shift.orgId })
    expect(row({ attendanceOrgId: group.orgId }).orgId).toBeUndefined()
    expect(row({ attendanceGroupId: group.id, defaultShiftId: shift.name }).ok).toBe(false)
    expect(row({ attendanceGroupId: group.name, attendanceOrgId: shift.orgId }).ok).toBe(false)
    expect(row({ defaultShiftId: shift.id, attendanceOrgId: group.orgId }).ok).toBe(false)
  })

  it('validates import rows for format, duplicates, and unknown roles', () => {
    const rows = validateImportRows(parseCsv([
      'name,email,roleId,department',
      '林岚,bad-email,user,装配',
      '周衡,zhou@example.com,missing,信息部',
      '吴敏,wu@example.com,user,计划部',
      '吴敏,wu@example.com,user,计划部',
    ].join('\n')), new Set(['user']))
    expect(rows.map((row) => row.message)).toEqual([
      '邮箱格式不正确',
      '角色不存在',
      '可以导入',
      '本批中邮箱重复',
    ])
  })

  it('neutralizes formula-leading cells in the update export', () => {
    const csv = buildUpdateExportCsv([{
      id: 'user-1',
      email: '=cmd@example.com',
      name: '=HYPERLINK("http://evil.example","x")',
      role: 'user',
      department: '+1+1',
      is_active: true,
    }])
    expect(csv).toContain("'=cmd@example.com")
    expect(csv).toContain("'+1+1")
    expect(csv).not.toMatch(/(^|\n)user-1,=cmd@/)
  })

  it('builds an update export and previews a department diff', () => {
    const csv = buildUpdateExportCsv([{
      id: 'user-lin',
      email: 'linlan@example.com',
      name: '林岚',
      role: 'user',
      department: '装配车间',
      is_active: true,
    }])
    const parsed = parseCsv(csv)
    parsed[0].department = '质量部'
    const preview = previewUpdateRows(parsed, [{
      id: 'user-lin',
      email: 'linlan@example.com',
      name: '林岚',
      role: 'user',
      department: '装配车间',
      is_active: true,
    }], new Set(['user']))
    expect(preview[0]?.changes).toEqual([{ field: '部门', before: '装配车间', after: '质量部' }])
  })

  it('rejects a userId and email that do not name the same person', () => {
    const preview = previewUpdateRows([
      { userId: 'user-lin', email: 'other@example.com', name: '林岚', department: '质量部' },
      { userId: 'user-lin', email: 'not-lin@example.com', department: '质量部' },
      { userId: 'missing-user', email: 'linlan@example.com', department: '质量部' },
    ], [
      {
        id: 'user-lin',
        email: 'linlan@example.com',
        name: '林岚',
        role: 'user',
        department: '装配车间',
        is_active: true,
      },
      {
        id: 'user-other',
        email: 'other@example.com',
        name: '其他人',
        role: 'user',
        department: '仓储',
        is_active: true,
      },
    ], new Set(['user']))

    expect(preview.map((row) => row.ok)).toEqual([false, false, false])
    expect(preview.map((row) => row.message)).toEqual([
      '用户 ID 与邮箱不是同一个人',
      '用户 ID 与邮箱不是同一个人',
      '用户 ID 与邮箱不是同一个人',
    ])
    expect(preview.map((row) => [row.userId, row.email])).toEqual([
      ['user-lin', 'other@example.com'],
      ['user-lin', 'not-lin@example.com'],
      ['missing-user', 'linlan@example.com'],
    ])
    expect(preview.every((row) => row.changes.length === 0)).toBe(true)
  })

  it.each([100, 101, 105])('reports import limit for %i rows without accepting a partial batch', (count) => {
    const message = describeImportLimitExceeded(count)
    if (count <= 100) {
      expect(message).toBeNull()
      return
    }
    expect(message).toContain(`共 ${count} 行`)
    expect(message).toContain(`超出 ${count - 100} 行`)
    expect(message).toContain('一次最多 100 行')
    expect(message).toContain('未写入任何数据')
  })

  it('keeps real roles, the legacy profile field, unknown roles, and multiple roles on round-trip', () => {
    const csv = buildUpdateExportCsv([
      {
        id: 'user-one',
        email: 'one@example.com',
        name: '单角色',
        role: 'user',
        roleIds: ['planner'],
        department: '计划部',
        is_active: true,
      },
      {
        id: 'user-many',
        email: 'many@example.com',
        name: '多角色',
        role: 'user',
        roleIds: ['keeper', 'planner'],
        department: '仓储',
        is_active: true,
      },
    ])
    const parsed = parseCsv(csv)
    expect(parsed.map((row) => row.roleId)).toEqual(['', ''])
    expect(parsed.map((row) => row.roleIds)).toEqual(['planner', 'keeper;planner'])
    expect(csv).not.toContain(',user,')
    const users = [
      { id: 'user-one', email: 'one@example.com', name: '单角色', role: 'user', roleIds: ['planner'], department: '计划部', is_active: true },
      { id: 'user-many', email: 'many@example.com', name: '多角色', role: 'user', roleIds: ['keeper', 'planner'], department: '仓储', is_active: true },
    ]
    const known = new Set(['planner', 'keeper'])
    const unchanged = previewUpdateRows(parsed, users, known)
    expect(unchanged.every((row) => row.ok)).toBe(true)
    expect(unchanged.every((row) => row.changes.length === 0)).toBe(true)

    const legacy = previewUpdateRows(
      [{ userId: 'user-one', email: 'one@example.com', roleId: 'user', department: '计划部' }],
      users,
      known,
    )
    expect(legacy[0]?.ok).toBe(false)
    expect(legacy[0]?.message).toBe('角色不存在')

    const unknown = previewUpdateRows(
      [{ userId: 'user-many', email: 'many@example.com', roleId: 'not-a-real-role', department: '仓储' }],
      users,
      known,
    )
    expect(unknown[0]?.ok).toBe(false)
    expect(unknown[0]?.message).toBe('角色不存在')

    const collapsed = previewUpdateRows(
      [{ userId: 'user-many', email: 'many@example.com', roleId: 'planner', department: '仓储' }],
      users,
      known,
    )
    expect(collapsed[0]?.ok).toBe(true)
    expect(collapsed[0]?.changes).toEqual([{ field: '角色', before: 'keeper;planner', after: 'planner' }])
  })

  function describedReceipt(
    phase: 'preview' | 'confirmed',
    report: { successCount: number; failureCount: number; dryRun?: boolean; results: ReadonlyArray<Record<string, unknown>> },
    submittedCount = report.results.length,
  ) {
    const classify = describeReimportReceipt
    return classify(phase, report, submittedCount)
  }

  function samePersonRows(proposedCode: 'DRY_RUN' | null): Array<Record<string, unknown>> {
    return [
      { index: 0, ok: true, code: proposedCode, userId: 'same-person', roleId: 'crm_admin' },
      { index: 1, ok: true, code: 'UNCHANGED', userId: 'same-person', roleIds: ['crm_admin', 'finance_admin'] },
      { index: 2, ok: false, code: 'NOT_FOUND', userId: 'same-person' },
    ]
  }

  it('classifies the four real batch-update row pairs', () => {
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: 0, ok: true, code: 'DRY_RUN' }],
    }).text).toBe('待更新 1 行、无变化 0 行、失败 0 行')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: 0, ok: true, code: 'UNCHANGED' }],
    }).text).toBe('待更新 0 行、无变化 1 行、失败 0 行')
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true, code: null }],
    }).text).toBe('已更新 1 行、无变化 0 行、失败 0 行')
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true, code: 'UNCHANGED' }],
    }).text).toBe('已更新 0 行、无变化 1 行、失败 0 行')
  })

  it('counts reimport receipt rows instead of persons or roles when the phase agrees', () => {
    const preview = describedReceipt('preview', {
      successCount: 2,
      failureCount: 1,
      dryRun: true,
      results: samePersonRows('DRY_RUN'),
    })
    expect(preview.trustworthy).toBe(true)
    expect(preview.text).toBe('待更新 1 行、无变化 1 行、失败 1 行')
    expect(preview.pending).toBe(1)
    expect(preview.updated).toBe(0)

    const confirmed = describedReceipt('confirmed', {
      successCount: 2,
      failureCount: 1,
      dryRun: false,
      results: samePersonRows(null),
    })
    expect(confirmed.text).toBe('已更新 1 行、无变化 1 行、失败 1 行')
    expect(confirmed.updated).toBe(1)
    expect(confirmed.pending).toBe(0)
    expect(confirmed.unchanged).toBe(1)
    expect(confirmed.failed).toBe(1)
  })

  it('keeps an all-unchanged reimport out of the updated bucket', () => {
    const confirmed = describedReceipt('confirmed', {
      successCount: 2,
      failureCount: 0,
      dryRun: false,
      results: [
        { index: 0, ok: true, code: 'UNCHANGED', userId: 'user-a' },
        { index: 1, ok: true, code: 'UNCHANGED', userId: 'user-b' },
      ],
    })
    expect(confirmed.text).toBe('已更新 0 行、无变化 2 行、失败 0 行')
  })

  it('does not guess a reimport split when ok, code, totals, or phase disagree', () => {
    const fallback = '处理成功 1 行、失败 0 行；无完整逐行明细'
    const proposed = [{ index: 0, ok: true, code: 'DRY_RUN' }]
    const applied = [{ index: 0, ok: true, code: null }]
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: applied,
    }).text).toBe(fallback)
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true, code: 'OK' }],
    }).text).toBe(fallback)
    expect(describedReceipt('confirmed', {
      successCount: 0,
      failureCount: 1,
      dryRun: false,
      results: [{ index: 0, ok: false, code: 'UNCHANGED' }],
    }).text).toBe('处理成功 0 行、失败 1 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [
        { index: 0, ok: true, code: 'UNCHANGED' },
        { index: 1, ok: true, code: 'UNCHANGED' },
      ],
    }).text).toBe(fallback)
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: proposed,
    }).text).toBe(fallback)
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: applied,
    }).text).toBe(fallback)
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      results: applied,
    }).text).toBe(fallback)
    expect(describedReceipt('confirmed', {
      successCount: 1.5,
      failureCount: 0,
      dryRun: false,
      results: applied,
    }).text).not.toContain('已更新')
    const empty = describedReceipt('preview', {
      successCount: 0,
      failureCount: 0,
      dryRun: true,
      results: [],
    })
    expect(empty.text).toBe('待更新 0 行、无变化 0 行、失败 0 行')
  })

  it('rejects one bad reimport index before using the row detail', () => {
    const readable = { ok: true, code: 'DRY_RUN' }
    expect(describedReceipt('preview', {
      successCount: 2,
      failureCount: 0,
      dryRun: true,
      results: [
        { index: 0, ...readable },
        { index: 0, ok: true, code: 'UNCHANGED' },
      ],
    }).text).toBe('处理成功 2 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [readable],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: 1, ...readable }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: -1, ...readable }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: '0', ...readable }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
  })

  it('does not treat a missing reimport code as an applied null', () => {
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true, code: 'UPDATED' }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describedReceipt('preview', {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: 0, ok: true, code: 'UPDATED' }],
    }).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
  })

  it('does not classify a self-consistent reimport response that omits a submitted item', () => {
    const preview = {
      successCount: 1,
      failureCount: 0,
      dryRun: true,
      results: [{ index: 0, ok: true, code: 'DRY_RUN' }],
    }
    expect(describeReimportReceipt('preview', preview, 1).text).toBe('待更新 1 行、无变化 0 行、失败 0 行')
    expect(describeReimportReceipt('preview', preview, 2).text).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(describeReimportReceipt('confirmed', {
      successCount: 0,
      failureCount: 0,
      dryRun: false,
      results: [],
    }, 1).text).toBe('处理成功 0 行、失败 0 行；无完整逐行明细')
    expect(describeReimportReceipt('confirmed', {
      successCount: 1,
      failureCount: 0,
      dryRun: false,
      results: [{ index: 0, ok: true, code: null }],
    }, 2).text).not.toContain('已更新')
  })
})
