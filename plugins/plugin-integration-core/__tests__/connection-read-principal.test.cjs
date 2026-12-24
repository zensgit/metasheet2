'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { connectionOwnerIdFor, resolveReadPrincipal } = require('../lib/connection-read-principal.cjs')

const sql = 'data-source:sql-readonly'
const grant = { ownerId: 'ann', grantId: 'g1' }
const refused = { ok: false, reason: 'system_unavailable' }

for (const [kind, key] of [[sql, 'dataSourceOwnerId'], ['http', 'connectionOwnerId']]) {
  const systemConfig = { [key]: 'ann' }
  const read = (overrides) => resolveReadPrincipal({ kind, systemConfig, requesterId: 'bob', ...overrides })
  const own = { ok: true, principalId: 'ann', runAs: 'user', grantId: null }
  assert.deepEqual(read({ requesterId: 'ann' }), own)
  assert.deepEqual(read({ requesterId: 'ann', grant }), own)
  assert.deepEqual(read({}), refused)
  assert.deepEqual(read({ grant }), { ok: true, principalId: 'ann', runAs: 'owner', grantId: 'g1' })
  assert.deepEqual(read({ grant, systemConfig: { [key]: 'carol' } }), refused)
  assert.deepEqual(read({ grant, requesterId: undefined }), refused)
  assert.deepEqual(read({ grant: { ownerId: 'ann', grantId: ' ' } }), refused)
  assert.deepEqual(read({ grant, kind: 'unsupported' }), refused)
  for (const config of [null, {}, { [key]: 1 }, { [key]: ' ' }, Object.create(systemConfig)]) {
    assert.equal(connectionOwnerIdFor(kind, config), null)
    assert.deepEqual(read({ systemConfig: config, requesterId: 'ann', grant }), refused)
  }
}
assert.equal(connectionOwnerIdFor('http', { dataSourceOwnerId: 'ann' }), null)
assert.equal(connectionOwnerIdFor(sql, { connectionOwnerId: 'ann' }), null)

// Pin just the two existing stock-preparation reads. A new read in the same route file must fail too.
const lib = path.join(__dirname, '..', 'lib')
const exempt = new Set(['external-systems.cjs', 'external-system-rebind.cjs', 'connection-read-principal.cjs'])
const reads = []
function scan(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      scan(file)
      continue
    }
    const name = path.relative(lib, file)
    if (exempt.has(name)) continue
    let handler = null
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const declaration = /^  (?:async )?function (\w+)\(/.exec(line)
      if (declaration) handler = declaration[1]
      if (line === '  }') handler = null
      if (/^\s*(?:\/\/|\*)/.test(line)) continue
      if (/\b(?:dataSourceOwnerId|connectionOwnerId)\b/.test(line)) reads.push([name, handler, line.trim()])
    }
  }
}
scan(lib)
assert.deepEqual(reads, [
  ['http-routes.cjs', 'resolveTableActionReadPrincipal', 'const bindingOwner = firstString(config.dataSourceOwnerId)'],
  ['http-routes.cjs', 'describeTableActionReadDelegation', 'if (firstString(config.dataSourceOwnerId)) return { available: true, bindingShape, reason: null }'],
])

console.log('✓ connection read principal: owner stamps, current grant and exclusive read sites')
