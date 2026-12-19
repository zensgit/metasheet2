type FormulaValues = Record<string, number | null>
type Operand = (values: FormulaValues) => number

// Parse once per column. NaN propagates missing or invalid operands through nested arithmetic.
export function compileGradeFormula(expression: string, allowed: ReadonlySet<string>): {
  references: string[]
  calculate: (values: FormulaValues) => number | null
} | null {
  if (typeof expression !== 'string' || !expression.length || expression.length > 300) return null
  const tokens = expression.match(/\{[a-zA-Z0-9_-]+\}|\d+(?:\.\d+)?|\.\d+|\S/g) ?? []
  const references = new Set<string>()
  let index = 0

  function parse(minimum = 1): Operand | null {
    const token = tokens[index++]
    let read: Operand
    if (token === '(') {
      const group = parse()
      if (!group || tokens[index++] !== ')') return null
      read = group
    } else if (token === '-') {
      const operand = parse(3)
      if (!operand) return null
      read = values => -operand(values)
    } else if (token?.startsWith('{')) {
      const key = token.slice(1, -1)
      if (!key || !allowed.has(key)) return null
      references.add(key)
      read = values => {
        const value = values[key]
        return value != null && Number.isFinite(value) ? value : NaN
      }
    } else {
      const constant = Number(token)
      if (!Number.isFinite(constant)) return null
      read = () => constant
    }

    while (index < tokens.length) {
      const op = tokens[index]
      const precedence = op === '*' || op === '/' ? 2 : op === '+' || op === '-' ? 1 : 0
      if (precedence < minimum) break
      index++
      const left = read
      const right = parse(precedence + 1)
      if (!right) return null
      read = values => {
        const a = left(values)
        const b = right(values)
        const result = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b
        return Number.isFinite(result) ? result : NaN
      }
    }
    return read
  }

  const evaluate = parse()
  if (!evaluate || index !== tokens.length || !references.size) return null
  return {
    references: [...references],
    calculate(values: FormulaValues): number | null {
      const result = evaluate(values)
      return Number.isFinite(result) ? result : null
    },
  }
}
