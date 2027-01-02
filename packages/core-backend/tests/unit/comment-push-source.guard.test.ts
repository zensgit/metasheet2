/**
 * MO-H3 (E7): every event about a comment says whose it is. The list of entries knows where something is sent and to
 * whom; this one reads what is handed along, so that a push that leaves its organization out turns red.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = resolve(__dirname, '../../src')
const SERVICE = 'services/CommentService.ts'

interface Push { file: string; line: number; event: string; handed: string; last?: ts.Expression }

/** Every push of an event about a comment, wherever it is made, and every push of the comment service. */
function commentPushes(file: string, text: string): Push[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: Push[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(?:sendTo|broadcastTo|broadcast)$/.test(node.expression.name.text)) {
      const event = node.arguments.find(argument => ts.isStringLiteralLike(argument) && argument.text.startsWith('comment:'))
      if (event || file === SERVICE) {
        found.push({
          file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          event: event ? (event as ts.StringLiteralLike).text : '?',
          handed: node.arguments.slice(3).map(argument => argument.getText(source)).join(', '), last: node.arguments[3],
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const withoutSource = (pushes: readonly Push[]) => pushes.filter(push => push.handed !== '...organization').map(push => `${push.file}:${push.line} ${push.event}`)

const service = readFileSync(join(SRC, SERVICE), 'utf8')

describe('events about comments', () => {
  it('are sent with the organization of their sheet, each of them', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter(path => path.endsWith('.ts'))
    const pushes = files.flatMap(path => commentPushes(relative(SRC, join(SRC, path)).split(sep).join('/'), readFileSync(join(SRC, path), 'utf8')))
    expect(withoutSource(pushes), 'hand on the organization of the sheet: ...organization').toEqual([])
    expect(pushes.map(push => push.event).sort()).toEqual([
      'comment:activity', 'comment:created', 'comment:created', 'comment:deleted', 'comment:deleted',
      'comment:mention', 'comment:mention', 'comment:resolved', 'comment:resolved', 'comment:updated', 'comment:updated',
    ])
    expect(new Set(pushes.map(push => push.file))).toEqual(new Set([SERVICE]))
  })

  it('have it from the sheet at the moment of the change', () => {
    const declared = [...service.matchAll(/\borganization\b(?=\s*[:=][^=])[^\n]*/g)].map(([text]) => text.replace(/\s+/g, ' ').replace(/[,)].*$/, '')).sort()
    expect(new Set(declared)).toEqual(new Set([
      'organization = await this.eventOrganization(comment.spreadsheetId', 'organization = await this.eventOrganization(existing.spreadsheet_id',
      'organization = await this.eventOrganization(data.spreadsheetId', 'organization = await this.eventOrganization(result.spreadsheet_id',
      'organization: MessageOrganization',
    ]))
  })

  it('turn this red where any one of them leaves it out, or a new one does', () => {
    const pushes = commentPushes(SERVICE, service)
    expect(pushes).toHaveLength(11)
    for (const { last, line, event } of pushes) {
      const cut = service.slice(0, last!.getStart()).replace(/,\s*$/, '') + service.slice(last!.getEnd())
      const problems = withoutSource(commentPushes(SERVICE, cut))
      expect(problems, `${line} ${event}`).toEqual([`${SERVICE}:${line} ${event}`])
    }
    const elsewhere = commentPushes('routes/new.ts', "collab.sendTo(user, 'comment:mention', payload)\ncollab.sendTo(user, 'task:mention', payload)")
    expect(withoutSource(elsewhere)).toEqual(['routes/new.ts:1 comment:mention'])
  })
})
