#!/usr/bin/env node
import { run } from './program.js'

run(process.argv, {
  stdout: process.stdout,
  stderr: process.stderr,
}, { from: 'node' }).then((code) => {
  process.exitCode = code
}).catch(() => {
  process.exitCode = 1
})
