import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cliPath = fileURLToPath(new URL('./commercial-license-tool.mjs', import.meta.url))

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
}

test('keygen preserves existing key pairs and either half of a previous pair', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ms-commercial-keys-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const existing of [['private', 'public'], ['private'], ['public']]) {
    const keyId = existing.join('-')
    const file = kind => path.join(dir, keyId + '.' + kind + '.pem')
    for (const kind of existing) writeFileSync(file(kind), 'original')
    const result = runCli(['keygen', '--out-dir', dir, '--key-id', keyId])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /COMMERCIAL_LICENSE_KEY_ALREADY_EXISTS/)
    assert.equal(result.stdout, '')
    for (const kind of ['private', 'public']) {
      if (existing.includes(kind)) assert.equal(readFileSync(file(kind), 'utf8'), 'original')
      else assert.equal(existsSync(file(kind)), false)
    }
  }
})

test('commercial-license-tool CLI keygen -> issue -> verify round-trip and tamper/binding refusals', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'ms-commercial-lic-'))
  try {
    const keygen = runCli(['keygen', '--out-dir', workDir, '--key-id', 'onprem-2026'])
    assert.equal(keygen.status, 0, keygen.stderr)
    const keygenMeta = JSON.parse(keygen.stdout.trim())
    assert.equal(keygenMeta.generated, true)
    if (process.platform !== 'win32') {
      const mode = statSync(keygenMeta.privateKeyPath).mode & 0o777
      assert.equal(mode, 0o600, 'private key must be written with 0600 permissions')
    }

    const claimsPath = path.join(workDir, 'claims.json')
    const tokenPath = path.join(workDir, 'customer.lic')
    writeFileSync(
      claimsPath,
      JSON.stringify({
        keyId: 'onprem-2026',
        licenseId: '550e8400-e29b-41d4-a716-446655440000',
        customerId: 'factory-01',
        customerName: '示范制造企业',
        issuedAt: '2026-12-01T00:00:00Z',
        expiresAt: '2027-12-01T00:00:00Z',
        editions: ['multitable', 'attendance', 'stock_prep', 'yida'],
        limits: { maxTenants: 2, maxSeats: 150 },
        deploymentBinding: { deploymentId: 'cluster-prod-a' },
      }),
      'utf8',
    )

    const issue = runCli([
      'issue',
      '--private-key',
      keygenMeta.privateKeyPath,
      '--claims',
      claimsPath,
      '--out',
      tokenPath,
    ])
    assert.equal(issue.status, 0, issue.stderr)

    const verifyOk = runCli([
      'verify',
      '--public-key',
      keygenMeta.publicKeyPath,
      '--key-id',
      'onprem-2026',
      '--token-file',
      tokenPath,
      '--now-iso',
      '2026-12-21T00:00:00Z',
      '--deployment-id',
      'cluster-prod-a',
      '--require-edition',
      'attendance',
      '--require-edition',
      'yida',
    ])
    assert.equal(verifyOk.status, 0, verifyOk.stderr)
    const verified = JSON.parse(verifyOk.stdout.trim())
    assert.equal(verified.valid, true)
    assert.deepEqual(verified.editions, ['multitable', 'attendance', 'stock_prep', 'yida'])

    const missingEdition = runCli([
      'verify',
      '--public-key',
      keygenMeta.publicKeyPath,
      '--key-id',
      'onprem-2026',
      '--token-file',
      tokenPath,
      '--now-iso',
      '2026-12-21T00:00:00Z',
      '--deployment-id',
      'cluster-prod-a',
      '--require-edition',
      'k3_plm',
    ])
    assert.equal(missingEdition.status, 1)
    assert.match(missingEdition.stderr, /COMMERCIAL_LICENSE_EDITION_NOT_ENTITLED/)

    const wrongDeployment = runCli([
      'verify',
      '--public-key',
      keygenMeta.publicKeyPath,
      '--key-id',
      'onprem-2026',
      '--token-file',
      tokenPath,
      '--now-iso',
      '2026-12-21T00:00:00Z',
      '--deployment-id',
      'cluster-prod-b',
    ])
    assert.equal(wrongDeployment.status, 1)
    assert.match(wrongDeployment.stderr, /COMMERCIAL_LICENSE_BINDING_MISMATCH/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
