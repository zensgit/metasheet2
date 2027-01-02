#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import replay from '../../plugins/plugin-integration-core/lib/stock-preparation-joint-reconciliation.cjs'
import fixture from './fixtures/stock-prep-joint.cjs'

// Demonstration command. No input files, URLs, connection options or database access.
const { sample, scenarios } = fixture
const help = [
  '合成备料联合对账 · 仅读取内置样本',
  'node scripts/ops/stock-prep-joint-reconciliation.mjs [--scenario NAME] [--json | --html] [--strict]',
  scenarios.join(' | '),
  '默认显示基准数据。--html 生成包含所有情景的独立报告。--strict 仅在全部物料可比时返回 0。',
].join('\n')

function options() {
  try {
    const boolean = { type: 'boolean' }
    const { values, tokens } = parseArgs({
      options: { scenario: { type: 'string', default: 'baseline' }, json: boolean, html: boolean, strict: boolean, help: boolean },
      tokens: true, allowPositionals: false, strict: true,
    })
    if (!scenarios.includes(values.scenario) || (values.html && values.json)
      || new Set(tokens.map(t => t.name)).size !== tokens.length) return null
    return values
  } catch { return null }
}

async function run(name) {
  const input = await sample(name)
  return replay.reconcileStockPreparationAtCutoff(input)
}

function print(report) {
  if (report.status === 'blocked') {
    console.log('合成演练 · 整批阻断', report.reason, JSON.stringify(report.difference ?? {}))
    return
  }
  const { cutoff, warehouse, codeMatch, reviewCount, positions, items, controls } = report
  console.log('合成演练 · 截止', cutoff, '默认仓', warehouse, '安装位置', positions.length)
  console.log('编码命中', codeMatch.matchedCodes + '/' + codeMatch.distinctCodes, '可比', items.length - reviewCount, '待核', reviewCount)
  for (const row of items) {
    console.log(row.componentCode, row.designUnit, '需求', row.demand, row.reason || ('可用 ' + row.netAvailable + ' 缺口 ' + row.shortage))
  }
  for (const proof of controls) {
    console.log(proof.componentCode, proof.issueUnit, '控制总额', proof.reservedTotal,
      '分摊', proof.allocatedTotal, '库存预留', proof.inventoryReserved, '明细数', proof.detailCount)
  }
}

async function main() {
  const args = options()
  if (!args) {
    console.error(help)
    process.exitCode = 64
    return
  }
  if (args.help) return console.log(help)
  const report = await run(args.scenario)
  if (args.html) {
    const reports = {}
    for (const name of scenarios) reports[name] = name === args.scenario ? report : await run(name)
    const template = readFileSync(new URL('./fixtures/stock-prep-joint-report.html', import.meta.url), 'utf8')
    const data = JSON.stringify({ selected: args.scenario, reports }).replaceAll('<', '\\u003c')
    process.stdout.write(template.replace('__SYNTHETIC_CASES__', () => data))
  } else if (args.json) console.log(JSON.stringify(report, null, 2))
  else print(report)
  if (args.strict && report.status !== 'matched') process.exitCode = report.status === 'blocked' ? 2 : 1
}

await main()
