/**
 * MO-H0: what the multi-organization run adds in every worker: the integration suite's RBAC bypass is off (ADR v5 C.0),
 * and every write the recorder's triggers report is appended with the test file that was running.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { expect } from 'vitest'
import { watchClients, WRITES_DIR } from './recorder'

process.env.RBAC_BYPASS = 'false'

mkdirSync(WRITES_DIR, { recursive: true })
const file = path.join(WRITES_DIR, `writes-${process.pid}.jsonl`)
watchClients(write => appendFileSync(file, `${JSON.stringify({ ...write, testFile: expect.getState().testPath ?? null })}\n`))
