export function formatDirectoryRunChanges(stats: Record<string, unknown>): string[] {
  const summaries: string[] = []
  for (const [prefix, label] of [['accounts', '目录账号记录'], ['departments', '目录部门记录']]) {
    const changes: string[] = []
    for (const [suffix, action] of [['CreatedCount', '新增'], ['UpdatedCount', '同步已有'], ['DeactivatedCount', '转为停用']]) {
      const value = stats[prefix + suffix]
      const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) continue
      changes.push(`${action} ${count}${suffix === 'UpdatedCount' ? '（含资料未变）' : ''}`)
    }
    if (changes.length) summaries.push(`${label}：${changes.join(' · ')}`)
  }
  return summaries
}
