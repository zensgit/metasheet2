// Print a standalone, offline worksheet. Only the checked-in synthetic example is embedded.
import { readFileSync } from 'node:fs'
import { comparePurchase } from './qian-purchase-comparison-core.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const core = read('./qian-purchase-comparison-core.mjs')
const sample = JSON.parse(read('./fixtures/qian-purchase-comparison.json'))
if (!comparePurchase(sample).ok || /<\/script/i.test(core)) throw new Error('INVALID_WORKSHEET_INPUT')
const template = read('./fixtures/qian-purchase-worksheet.html')
process.stdout.write(template.replace('/*__CORE__*/', () => core)
  .replace('/*__SAMPLE__*/', () => JSON.stringify(sample).replaceAll('<', '\\u003c')))
