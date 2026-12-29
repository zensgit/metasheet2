export type RollupAggregation =
  | 'count' | 'sum' | 'avg' | 'min' | 'max' | 'countall' | 'unique'
  | 'concatenate' | 'and' | 'or' | 'xor'

const RELATION_AGG_FUNCTIONS: Record<string, RollupAggregation> = {
  RELSUMIF: 'sum',
  RELAVGIF: 'avg',
  RELCOUNTIF: 'countall',
}

const RELATION_LOOKUP_FUNCTIONS = new Set<string>(['RELLOOKUP'])
const RELATION_ARRAY_FUNCTIONS = new Set<string>(['RELVALUES'])

export type RelationAggregationCall = {
  fnName: string
  kind: 'aggregation' | 'lookup' | 'array'
  aggregation: RollupAggregation | null // null when kind === 'lookup' | 'array'
  linkFieldId: string
  targetFieldId: string // the returnField when kind === 'lookup'
  criteria: { fieldId: string; operator: string; valueExpr: string } // the matchField when kind === 'lookup'
}

// There are no nested calls in the grammar. Only quoted strings may contain commas.
function splitTopLevelArgs(argText: string): string[] | null {
  const args: string[] = []
  let cur = ''
  let inQuote = false
  for (let i = 0; i < argText.length; i++) {
    const ch = argText[i]
    if (ch === '"') { inQuote = !inQuote; cur += ch; continue }
    if (!inQuote && ch === ',') { args.push(cur.trim()); cur = ''; continue }
    if (!inQuote && (ch === '(' || ch === ')')) return null
    cur += ch
  }
  if (inQuote) return null // unterminated quote
  args.push(cur.trim())
  return args
}

export function unquoteStringArg(arg: string): string | null {
  if (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"')) return arg.slice(1, -1)
  return null
}

// The caller strips the leading equals sign. A relation function must be the whole expression.
export function parseRelationAggregationCall(expression: string): RelationAggregationCall | null {
  const m = /^([A-Za-z_]+)\s*\(([\s\S]*)\)$/.exec(expression.trim())
  if (!m) return null
  const fnName = m[1].toUpperCase()
  const aggregation = RELATION_AGG_FUNCTIONS[fnName] ?? null
  const isLookup = RELATION_LOOKUP_FUNCTIONS.has(fnName)
  const isArray = RELATION_ARRAY_FUNCTIONS.has(fnName)
  if (!aggregation && !isLookup && !isArray) return null
  const kind: 'aggregation' | 'lookup' | 'array' = isLookup ? 'lookup' : isArray ? 'array' : 'aggregation'
  const args = splitTopLevelArgs(m[2])
  if (!args) return null
  let linkFieldId: string | null
  let targetFieldId: string | null
  let criteriaFieldId: string | null
  let operator: string | null
  let valueExpr: string
  if (fnName === 'RELCOUNTIF') {
    if (args.length !== 4) return null
    linkFieldId = unquoteStringArg(args[0])
    criteriaFieldId = unquoteStringArg(args[1])
    operator = unquoteStringArg(args[2])
    valueExpr = args[3]
    // Counting reads only the criteria field. Both field access checks must use that field.
    targetFieldId = criteriaFieldId
  } else {
    if (args.length !== 5) return null
    linkFieldId = unquoteStringArg(args[0])
    targetFieldId = unquoteStringArg(args[1])
    criteriaFieldId = unquoteStringArg(args[2])
    operator = unquoteStringArg(args[3])
    valueExpr = args[4]
  }
  if (!linkFieldId || !targetFieldId || !criteriaFieldId || !operator || valueExpr.length === 0) return null
  return { fnName, kind, aggregation, linkFieldId, targetFieldId, criteria: { fieldId: criteriaFieldId, operator, valueExpr } }
}

export function expressionHasRelationAggregationButNotSole(expression: string): boolean {
  const mentions = [...Object.keys(RELATION_AGG_FUNCTIONS), ...RELATION_LOOKUP_FUNCTIONS, ...RELATION_ARRAY_FUNCTIONS].some((fn) => new RegExp(`\\b${fn}\\s*\\(`, 'i').test(expression))
  if (!mentions) return false
  return parseRelationAggregationCall(expression) === null
}
