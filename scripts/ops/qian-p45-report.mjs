import { scoreBlindSuite } from './qian-p44-report.mjs'

const CLARIFY_CATEGORIES = new Set(['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous'])
const P45 = {
  total: 300,
  idPattern: /^q45-(\d{3})$/,
  perIntent: 18,
  clarify: 102,
  validCategory: (category, expectedIntent) => expectedIntent === 'clarify'
    ? CLARIFY_CATEGORIES.has(category)
    : category === 'supported',
}

export function scoreBlind(cases, observations) {
  return scoreBlindSuite(cases, observations, P45)
}
