import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function readPackageVersion(moduleUrl: string = import.meta.url): string {
  const packagePath = join(dirname(fileURLToPath(moduleUrl)), '..', '..', 'package.json')
  const parsed: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed)) {
    throw new Error('CLI package version is missing')
  }
  const version = (parsed as { version?: unknown }).version
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('CLI package version is missing')
  }
  return version
}
