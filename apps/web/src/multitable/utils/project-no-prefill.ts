/** The one workflow form field that takes its first value from the table. */
export const PROJECT_NO_LABEL = '项目号'

export interface ProjectNoPrefill {
  value: string
  /** The records carry more than one project number, so none is filled in. */
  mixed: boolean
}

/**
 * The project number shared by every record of a launch, or an empty value. One form serves all the records,
 * so a blank, a record that is not loaded, a duplicated column or a second value leaves it to the sender.
 */
export function projectNoPrefill(
  fields: ReadonlyArray<{ id: string; name: string; type: string }>,
  rows: ReadonlyArray<Record<string, unknown> | undefined>,
  projectNoFieldId?: string,
): ProjectNoPrefill {
  const named = projectNoFieldId
    ? fields.filter(field => field.id === projectNoFieldId)
    : fields.filter(field => field.name === PROJECT_NO_LABEL || field.name === 'Project No')
  if (named.length !== 1 || !['string', 'longText'].includes(named[0].type)) return { value: '', mixed: false }
  const values = rows.map(row => row?.[named[0].id])
  const filled = values.filter((value): value is string => typeof value === 'string' && !!value.trim())
  const distinct = new Set(filled)
  return { value: distinct.size === 1 && filled.length === rows.length ? filled[0] : '', mixed: distinct.size > 1 }
}
