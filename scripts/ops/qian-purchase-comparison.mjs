#!/usr/bin/env node

import { constants, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { comparePurchase } from './qian-purchase-comparison-core.mjs'

export { comparePurchase }

const example = new URL('./fixtures/qian-purchase-comparison.json', import.meta.url)
const maxBytes = 1024 * 1024
const invalid = code => ({ ok: false, code })

async function main(args) {
  const bundled = args.length === 1 && args[0] === '--example'
  if (!bundled && (args.length !== 2 || args[0] !== '--input' || !args[1] || args[1].startsWith('--'))) {
    return invalid('INVALID_ARGUMENTS')
  }
  // Only the built-in synthetic example can be public. Inspect the opened file
  // itself and bound the read even if the file grows after stat().
  try {
    const file = await open(bundled ? example : args[1], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maxBytes
        || (!bundled && (stat.uid !== process.getuid() || ![0o400, 0o600].includes(stat.mode & 0o7777)))) {
        return invalid('UNSAFE_INPUT_FILE')
      }
      const buffer = Buffer.alloc(stat.size + 1)
      let size = 0
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, null)
        if (!bytesRead) break
        size += bytesRead
      }
      if (size !== stat.size) return invalid('INPUT_READ_FAILED')
      try {
        const json = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))
        return comparePurchase(JSON.parse(json))
      } catch {
        return invalid('INVALID_INPUT_JSON')
      }
    } finally {
      await file.close()
    }
  } catch {
    return invalid('INPUT_READ_FAILED')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const report = await main(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report) + '\n')
  process.exitCode = report.ok ? 0 : 1
}
