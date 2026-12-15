import { CliError } from '../core/transport.js'
import type { CommandContext, CommandResult } from '../program.js'
import { currentIdentity } from './auth.js'

const labels: Record<string, string> = { config: '配置', session: '会话', organization: '组织', ledger: '台账' }
const statuses: Record<string, string> = { passed: '通过', failed: '失败', skipped: '跳过' }

export function formatChecks(checks: Record<string, string>): string {
  return Object.entries(checks).map(([name, status]) => `${labels[name]} ${statuses[status]}`).join('\n')
}

export async function doctor(ctx: CommandContext): Promise<CommandResult> {
  const checks = { config: 'passed', session: 'passed', organization: 'passed', ledger: 'skipped' }
  try {
    const { currentOrgId, expectedOrgId, orgs } = await currentIdentity(ctx)
    if (currentOrgId === null) {
      const message = orgs.length ? '请使用 metasheet org use <orgId> 选择组织。' : '请核实组织成员关系。'
      throw new CliError('ORG_REQUIRED', 'organization', message)
    }
    if (expectedOrgId !== null && expectedOrgId !== currentOrgId) {
      throw new CliError('ORG_MISMATCH', 'organization', '当前会话与环境预期组织不符。')
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    if (error.stage === 'config') {
      checks.config = 'failed'
      checks.session = 'skipped'
      checks.organization = 'skipped'
    } else if (error.stage === 'organization') {
      checks.organization = 'failed'
    } else {
      checks.session = 'failed'
      checks.organization = 'skipped'
    }
    throw new CliError(error.code, error.stage, error.message, {
      exitCode: error.exitCode, retryAfter: error.retryAfter, checks,
    })
  }
  return { data: { checks }, text: formatChecks(checks) }
}
