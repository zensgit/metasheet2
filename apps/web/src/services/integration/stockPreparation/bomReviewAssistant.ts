import { multitableClient } from '../../../multitable/api/client'
import type { MetaViewData } from '../../../multitable/types'
import type { StockPreparationFillTarget } from './projectBoard'

const PAGE_SIZE = 200

type Field = 'projectNo' | 'active' | 'componentCode' | 'componentName' | 'parentComponentCode' | 'path'
type Evidence = { id: string; name?: string; parent?: string; path?: string; manual: boolean }
export type BomReview = { kind: 'input' | 'missing' | 'unavailable' }
  | { kind: 'answer'; code: string; rows: Evidence[]; viewName: string }

function fieldId(view: MetaViewData, key: Field) {
  const id = view.meta?.stockPreparationBomReviewFields?.[key]
  if (!id || !view.fields.some(field => field.id === id)) return undefined
  return key === 'active' || view.meta?.permissions?.fieldPermissions?.[id]?.visible === true ? id : undefined
}

export async function readBomReviewCandidates(
  target: StockPreparationFillTarget, projectNo: string, code: string, isCurrent: () => boolean,
): Promise<BomReview> {
  if (!projectNo || !code || code.length > 240 || !isCurrent()) return { kind: 'unavailable' }
  const { sheetId, viewId } = target
  const valid = (view: MetaViewData) => isCurrent() && view.id === sheetId && view.view?.sheetId === sheetId
    && view.view.id === viewId && view.meta?.permissions?.viewPermissions?.[viewId]?.canAccess === true && !view.meta.warnings?.length
  const schema = await multitableClient.loadAssistantView({ sheetId, viewId, assistantDetail: 'bomReviewFields', limit: 1 })
  if (!valid(schema)) return { kind: 'unavailable' }
  const project = fieldId(schema, 'projectNo')
  const drawing = fieldId(schema, 'componentCode')
  const active = fieldId(schema, 'active')
  if (!project || !drawing || !active) return { kind: 'missing' }
  const view = await multitableClient.loadAssistantView({ sheetId, viewId, assistantDetail: 'bomReviewRows', limit: PAGE_SIZE,
    viewerFilter: JSON.stringify({ conditions: [
      { fieldId: project, operator: 'is', value: projectNo }, { fieldId: drawing, operator: 'is', value: code },
    ] }),
  })
  if (!valid(view) || fieldId(view, 'projectNo') !== project || fieldId(view, 'componentCode') !== drawing
    || fieldId(view, 'active') !== active) return { kind: 'unavailable' }
  const name = fieldId(view, 'componentName')
  const parent = fieldId(view, 'parentComponentCode')
  const path = fieldId(view, 'path')
  const rows: Evidence[] = []
  for (const row of view.rows) {
    if (row.data[project] !== projectNo || row.data[drawing] !== code || row.data[active] === false) continue
    const cell = (id?: string) => id && typeof row.data[id] === 'string' ? row.data[id] as string : undefined
    rows.push({ id: row.id, name: cell(name), parent: cell(parent), path: cell(path),
      manual: view.meta?.permissions?.rowActionOverrides?.[row.id]?.manualSupplement === true })
  }
  return { kind: 'answer', code, rows, viewName: view.view!.name }
}
