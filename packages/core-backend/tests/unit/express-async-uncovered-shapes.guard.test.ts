/** What express-async-rejection-forwarding.ts relies on, and the shape it cannot cover. */
import fs from 'node:fs'
import path from 'node:path'

import Layer from 'express/lib/router/layer.js'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../../src')

function asyncParamCallbacks(name: string, text: string): string[] {
  const found: string[] = []
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'param'
      && node.arguments.some((arg) => (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
        && arg.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))) {
      found.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('async rejection forwarding', () => {
  it('runs on Express 4; on Express 5 delete the module and this file', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../node_modules/express/package.json'), 'utf8'))
    expect(manifest.version).toMatch(/^4\./)
    expect(typeof Layer.prototype.handle_request).toBe('function')
    expect(typeof Layer.prototype.handle_error).toBe('function')
  })

  it('has no async router.param callback, which Express calls outside Layer', () => {
    expect(asyncParamCallbacks('probe.ts', "router.param('id', async (req, res, next) => { next() })")).toEqual(['probe.ts:1'])
    const found: string[] = []
    for (const entry of fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.ts')) continue
      const text = fs.readFileSync(path.join(SRC, entry), 'utf8')
      if (text.includes('.param(')) found.push(...asyncParamCallbacks(entry.replaceAll('\\', '/'), text))
    }
    expect(found).toEqual([])
  })
})
