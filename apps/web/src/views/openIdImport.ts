import type { utils, WorkSheet } from 'xlsx'

export class OpenIdImportError extends Error {}

export const openIdHeader = '钉钉 OpenID'
const headers = [openIdHeader, 'dingtalkOpenId', 'openId']

export function checkOpenIdHeaders(labels: string[]): number {
  const indices = labels.flatMap((name, i) => headers.includes(name) ? [i] : [])
  if (!indices.length) return -1
  if (indices.length !== 1 || labels.filter(l => ['邮箱', 'email'].includes(l)).length > 1 ||
      labels.filter(l => l === 'userId').length > 1) {
    throw new OpenIdImportError('钉钉 OpenID、邮箱或用户 ID 列重复，请核对表头。')
  }
  return indices[0]
}

// Reject cached formulas and numeric cells before the spreadsheet formatter can turn them into identifiers.
export function checkOpenIdSheet(sheet: WorkSheet, labels: string[], excel: typeof utils) {
  const col = checkOpenIdHeaders(labels)
  if (col < 0) return
  const { s, e } = excel.decode_range(sheet['!ref'] || 'A1')
  for (let r = s.r + 1; r <= e.r; r++) {
    const cell = sheet[excel.encode_cell({ r, c: s.c + col })]
    if (cell?.f || cell?.F || (cell?.v != null && cell.v !== '' && cell.t !== 's')) {
      throw new OpenIdImportError('钉钉 OpenID 只接受文本，请勿填写数字或公式。')
    }
  }
}

export type OpenIdRow = { index: number; email: string; userId?: string; openId: string; error?: string }

export function splitOpenIdRows(rows: Array<Record<string, string>>) {
  const ordinary: Array<Record<string, string>> = []
  const reviews: OpenIdRow[] = []
  const candidates: OpenIdRow[] = rows.map((row, i) => ({
    index: i + 1,
    email: (row['邮箱'] || row.email || '').trim().toLowerCase(),
    ...(row.userId?.trim() ? { userId: row.userId.trim() } : {}),
    openId: (row[openIdHeader] || row.dingtalkOpenId || row.openId || '').trim(),
  }))
  const proposals = candidates.filter(row => row.openId)
  if (!proposals.length) return { ordinary: rows, reviews }
  // At most 100 data rows. A blank duplicate of a proposal must not become a separate profile write.
  for (const row of candidates) {
    const duplicate = (row.openId ? candidates : proposals).some(other => other !== row && (
      (row.email && row.email === other.email) || (row.userId && row.userId === other.userId) ||
      (row.openId && row.openId === other.openId)
    ))
    if (duplicate) row.error = '同一成员或 OpenID 在表内重复'
    else if (!row.openId) {
      ordinary.push(rows[row.index - 1])
      continue
    } else if (!row.email && !row.userId) row.error = '请填写邮箱或用户 ID'
    else if (row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) row.error = '请填写有效邮箱'
    else if (row.userId && !/^\S{1,128}$/.test(row.userId)) row.error = '请核对用户 ID'
    else if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]{4,254}$/.test(row.openId)) row.error = '请核对 OpenID 文本格式'
    reviews.push(row)
  }
  return { ordinary, reviews }
}
