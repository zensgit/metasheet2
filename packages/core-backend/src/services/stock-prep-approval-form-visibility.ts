type Metadata = Record<string, unknown> | null | undefined
type LegacyInstance = { id: string; metadata?: Metadata }
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

export function hasLegacyHandoffForm(metadata: Metadata): boolean {
  return typeof metadata?.stockPreparationFlowId === 'string' &&
    typeof metadata.stockPreparationHandoffId === 'string' &&
    metadata.stockPreparationMaterialIdsExcluded !== true
}

function canCopyMaterialIds(expression: string): boolean {
  // Keep the path normalization and interpolation grammar used by the automation renderer.
  const paths = expression.includes('{{')
    ? [...expression.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1])
    : [expression]
  return paths.some((path) => ['batch', 'batch.summary', 'batch.recordIds'].includes(path.split('.').filter(Boolean).join('.')))
}

/** Leave frozen execution data intact. Copy row identifiers only through the live material panel. */
export async function loadLegacyHandoffFormMasks(query: Query, instances: LegacyInstance[]) {
  const ids = instances.filter(({ metadata }) => hasLegacyHandoffForm(metadata)).map(({ id }) => id)
  const masks = new Map<string, ReadonlySet<string> | null>(ids.map((id) => [id, null]))
  if (!ids.length) return masks
  const { rows } = await query(
    'SELECT instance_id, config FROM stock_prep_row_handoff_flows WHERE instance_id = ANY($1::text[])', [ids],
  )
  for (const { instance_id, config } of rows as Array<{
    instance_id: string
    config: { formDataMapping?: Record<string, string> }
  }>) {
    const maskedFields = Object.entries(config.formDataMapping ?? {})
      .filter(([, expression]) => canCopyMaterialIds(expression))
      .map(([field]) => field)
    masks.set(instance_id, new Set(maskedFields))
  }
  return masks
}

export function maskLegacyHandoffForm(
  snapshot: Record<string, unknown> | null,
  mask: ReadonlySet<string> | null | undefined,
) {
  if (!snapshot || mask === null) return null
  if (!mask?.size) return snapshot
  return Object.fromEntries(Object.entries(snapshot).filter(([field]) => !mask.has(field)))
}
