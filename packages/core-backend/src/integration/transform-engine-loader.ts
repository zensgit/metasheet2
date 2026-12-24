/**
 * iPaaS S4-a — takes exactly one pure function, `transformRecord`, from the pipelines' engine file. The engine has no
 * imports and no I/O (pinned by tests/unit/automation-transform-records.test.ts); nothing else of the plugin is loaded.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TransformRecordFn } from '../multitable/automation-transform-records'
import { importCompilerModule } from './yida-automation-preview'

const ENGINE_RELATIVE = path.join('plugins', 'plugin-integration-core', 'lib', 'transform-engine.cjs')

let cached: Promise<TransformRecordFn> | null = null

export function loadTransformRecord(cwd = process.cwd()): Promise<TransformRecordFn> {
  cached ??= (async () => {
    const file = [cwd, path.resolve(cwd, '..'), path.resolve(cwd, '..', '..')]
      .map((root) => path.resolve(root, ENGINE_RELATIVE))
      .find((candidate) => existsSync(candidate))
    if (!file) throw new Error('transform engine not found')
    const loaded = await importCompilerModule(pathToFileURL(file).href)
    const engine = (loaded.default ?? loaded) as Record<string, unknown>
    if (typeof engine.transformRecord !== 'function') throw new Error('transform engine has no transformRecord')
    return engine.transformRecord as TransformRecordFn
  })()
  // A failed load is not kept, so a later run can try again.
  cached.catch(() => { cached = null })
  return cached
}
