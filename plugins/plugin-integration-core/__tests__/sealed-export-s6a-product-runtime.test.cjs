'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { mock } = require('node:test')
const { Pool } = require('pg')

const { failSealedExport } = require('../lib/sealed-export/failure-vocabulary.cjs')
const {
  createStockPreparationRuntimeDatabase,
} = require('../lib/sealed-export/stock-preparation-runtime-database.cjs')
const {
  createStockPreparationSqlServerRuntime,
  isStockPreparationSqlServerRuntime,
  __internals: {
    mapRuntimeError,
  },
} = require('../lib/sealed-export/stock-preparation-sqlserver-runtime.cjs')
const {
  createStockPreparationRuntimePersist,
} = require('../lib/sealed-export/stock-preparation-runtime-persist.cjs')

/** Just enough of a PostgreSQL server to log in and to answer a plain statement, so a test can cut a connection. */
async function startPostgresStandIn() {
  const message = (type, body) => {
    const head = Buffer.alloc(5)
    head.write(type)
    head.writeInt32BE(body.length + 4, 1)
    return Buffer.concat([head, body])
  }
  const ready = message('Z', Buffer.from('I'))
  const sockets = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.once('data', () => {
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]))
      socket.on('data', (chunk) => {
        if (chunk.toString('latin1', 0, 1) !== 'Q') return
        socket.write(Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]))
      })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, server, sockets }
}

/** Without a listener on the connections and on the pool, one of the two cuts ends this process, as it would the server. */
async function losingTheDatabaseFailsOnlyTheRun() {
  const { port, server, sockets } = await startPostgresStandIn()
  const runtimeDatabase = createStockPreparationRuntimeDatabase({
    connectionString: `postgresql://runtime@127.0.0.1:${port}/runtime?sslmode=disable`,
    expectedRole: 's6a-runtime',
  })
  const { db } = runtimeDatabase
  try {
    // In the middle of a run: the statement under way fails, and the run with it.
    await assert.rejects(
      db.transaction(async (trx) => {
        sockets[0].destroy()
        await trx.select('integration_external_systems')
      }),
      { reason: 'SEALED_EXPORT_INTERNAL_ERROR' },
    )
    // Between two runs: the next one gets another connection.
    await db.transaction(async () => {})
    assert.equal(sockets.length, 2)
    sockets[1].destroy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // On a busy machine the loss may not have been noticed yet, and one more run fails.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await db.transaction(async () => {})
        break
      } catch (error) {
        if (attempt === 5) throw error
      }
    }
    assert.equal(sockets.length, 3)
  } finally {
    await runtimeDatabase.close()
    server.close()
  }
}

async function transactionCleanup() {
  let original
  try {
    failSealedExport('SEALED_EXPORT_CAPTURE_FAILED')
  } catch (error) {
    original = error
  }
  const handle = createStockPreparationRuntimeDatabase({
    connectionString: 'synthetic',
    expectedRole: 's6a-runtime',
  })
  try {
    for (const stage of ['callback', 'COMMIT', 'explicit rollback']) {
      for (const rollbackFails of [false, true]) {
        const events = []
        const connect = mock.method(Pool.prototype, 'connect', async () => ({
          async query(sql) {
            events.push(sql)
            if (sql === stage) throw original
            if (sql === 'ROLLBACK' && rollbackFails) throw new Error('rollback timeout')
          },
          release(...args) { events.push(['release', ...args]) },
        }))
        try {
          const run = handle.db.transaction(async (trx) => {
            if (stage === 'callback') throw original
            if (stage === 'explicit rollback') await trx.rollback()
            return 'done'
          })
          if (stage !== 'explicit rollback') {
            await assert.rejects(run, (error) => error === original)
          } else if (rollbackFails) {
            await assert.rejects(run, { reason: 'SEALED_EXPORT_INTERNAL_ERROR' })
          } else {
            assert.equal(await run, 'done')
          }
          assert.deepEqual(events, [
            'BEGIN',
            ...(stage === 'COMMIT' ? ['COMMIT'] : []),
            'ROLLBACK',
            rollbackFails ? ['release', true] : ['release'],
          ])
        } finally {
          connect.mock.restore()
        }
      }
    }
  } finally {
    await handle.close()
  }
}

async function main() {
  await transactionCleanup()
  await losingTheDatabaseFailsOnlyTheRun()

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const signerKeyId = crypto
    .createHash('sha256')
    .update(publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex')
  const runtimeDatabase = createStockPreparationRuntimeDatabase({
    connectionString:
      'postgresql://driver-user:driver-password@127.0.0.1:1/unreachable?connect_timeout=1',
    expectedRole: 's6a-runtime',
  })
  try {
    const runtime = createStockPreparationSqlServerRuntime({
      artifactRoot: path.join(os.tmpdir(), 's6a-product-runtime-test'),
      evidenceKey: Buffer.alloc(32, 1),
      externalSystemRegistry: {
        async getExternalSystemForSealedSnapshot() {
          throw new Error('source must not load before runtime role verification')
        },
      },
      identityKey: Buffer.alloc(32, 2),
      persistStockPreparation: async () => {
        throw new Error('persist must not run before runtime role verification')
      },
      privateSignerMaterials: [{ privateKey, signerKeyId }],
      qualificationKeyring: {
        keyId: 'qualification-key-v1',
        secret: Buffer.alloc(32, 3),
      },
      runtimeDatabase,
    })
    assert.equal(isStockPreparationSqlServerRuntime(runtime), true)

    let caught
    try {
      await runtime.run({
        actor: 'operator',
        operationId: 'product-runtime-negative',
        tenantId: 'tenant',
        workspaceId: null,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught)
    assert.equal(caught.name, 'StockPreparationSqlServerRuntimeError')
    assert.equal(caught.status, 503)
    assert.equal(caught.code, 'SEALED_EXPORT_INTERNAL_ERROR')
    assert.equal(
      caught.message,
      'stock-preparation sealed-snapshot run was refused',
    )
    assert.deepEqual(caught.details, {})
    const serialized = JSON.stringify(caught)
    assert.equal(serialized.includes('driver-user'), false)
    assert.equal(serialized.includes('driver-password'), false)
    assert.equal(serialized.includes('127.0.0.1'), false)
  } finally {
    await runtimeDatabase.close()
  }

  const conflictContext = {
    api: {
      multitable: {
        provisioning: {
          async findObjectSheet() {
            return { id: 'sheet' }
          },
          async resolveFieldIds({ objectId }) {
            const {
              STOCK_PREPARATION_MVP_TABLE_TEMPLATES,
            } = require('../lib/stock-preparation-templates.cjs')
            const template = STOCK_PREPARATION_MVP_TABLE_TEMPLATES
              .find((entry) => entry.objectId === objectId)
            return Object.fromEntries(
              template.fields.map((field) => [
                field.id,
                `${objectId}-${field.id}`,
              ]),
            )
          },
        },
        records: {
          async createRecord() {},
          async patchRecord() {},
          async queryRecords() {
            return []
          },
          async runStockPreparationPersistUnitOfWork() {
            const {
              StockPreparationSyncRunPersistError,
            } = require('../lib/stock-preparation-sync-run-persist.cjs')
            throw new StockPreparationSyncRunPersistError(
              409,
              'PERSIST_IDEMPOTENCY_CONFLICT',
              'driver-and-business-value',
            )
          },
        },
      },
    },
  }
  const persist = createStockPreparationRuntimePersist({
    context: conflictContext,
  })
  let persistFailure
  try {
    await persist({
      decoded: {
        intake: {
          bomSnapshotBatches: [{
            projectId: 'project',
            snapshotBatchId: 'batch',
            snapshotVersion: 1,
            sourceSystem: 'sqlserver.sealed_snapshot.v1',
            syncRunId: 'sync',
          }],
          bomSnapshotLines: [{
            bomLevel: 0,
            childDrawingNo: 'child',
            childVersion: null,
            designQty: 1,
            designUnit: 'EA',
            lineStatus: 'active',
            parentDrawingNo: null,
            parentVersion: null,
            pathKey: 'root',
            projectId: 'project',
            snapshotBatchId: 'batch',
            snapshotLineId: 'line',
            sourceFingerprint: `sha256:${'1'.repeat(64)}`,
          }],
          projects: [{
            lastSyncRunId: 'sync',
            projectId: 'project',
            projectName: null,
            sourceProjectNo: 'source-project',
            sourceSystem: 'sqlserver.sealed_snapshot.v1',
          }],
          rowErrors: [],
          runRecord: { runId: 'sync' },
        },
        request: {
          projectId: 'project',
          snapshotBatchId: 'batch',
          snapshotVersion: 1,
          sourceProjectNo: 'source-project',
          syncRunId: 'sync',
        },
      },
      scope: { tenantId: 'tenant', workspaceId: null },
    })
  } catch (error) {
    persistFailure = error
  }
  assert.ok(persistFailure)
  const mappedPersistFailure = mapRuntimeError(persistFailure)
  assert.equal(mappedPersistFailure.status, 409)
  assert.equal(
    mappedPersistFailure.code,
    'STOCK_PREPARATION_PERSIST_CONFLICT',
  )
  assert.equal(
    mappedPersistFailure.message,
    'stock-preparation sealed-snapshot run was refused',
  )
  assert.deepEqual(mappedPersistFailure.details, {})
  assert.equal(
    JSON.stringify(mappedPersistFailure)
      .includes('driver-and-business-value'),
    false,
  )
  console.log('sealed-export-s6a-product-runtime.test.cjs OK')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
