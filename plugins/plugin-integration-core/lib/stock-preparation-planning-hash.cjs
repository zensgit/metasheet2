'use strict'

const crypto = require('node:crypto')

// Each group ends on a row boundary. Keep canonical key order and the original
// serializer for cells, including undefined object values and sparse arrays.
const PLAN_HASH_ROWS = 128

function hasOnlyScalarCells(row) {
  return Object.values(row).every((value) => value === null || typeof value !== 'object')
}

async function hashPlanningRevision(input, stableStringify, pause) {
  const hash = crypto.createHash('sha256')
  async function writeObject(object) {
    hash.update('{')
    for (const [index, key] of Object.keys(object).sort().entries()) {
      hash.update((index ? ',' : '') + JSON.stringify(key) + ':')
      const value = object[key]
      if (key === 'expansion' && value && typeof value === 'object' && !Array.isArray(value)) {
        await writeObject(value)
      } else if (Array.isArray(value) && value.length > PLAN_HASH_ROWS) {
        hash.update('[')
        for (let i = 0; i < value.length; i += PLAN_HASH_ROWS) {
          if (i) {
            await pause()
            hash.update(',')
          }
          hash.update(value.slice(i, i + PLAN_HASH_ROWS).map((row) => stableStringify(row)).join(','))
        }
        hash.update(']')
      } else {
        hash.update(String(stableStringify(value)))
      }
    }
    hash.update('}')
  }
  await writeObject(input)
  return hash.digest('hex')
}

module.exports = { hashPlanningRevision, hasOnlyScalarCells }
