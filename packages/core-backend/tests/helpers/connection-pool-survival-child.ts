/**
 * argv: <pool: ours|bare> <when: idle|borrowed> <how: reset|terminated>
 * Speaks just enough of the PostgreSQL protocol on a loopback port to accept connections and then
 * drop them. Prints SURVIVED and exits 0 only if the process outlives the loss and can borrow again.
 */
import net from 'node:net'

import { Pool } from 'pg'

import { runWithRequestContext } from '../../src/context/request-context'

const [kind, when, how] = process.argv.slice(2)
const sockets = new Set<net.Socket>()

function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head.write(type, 0, 'latin1')
  head.writeInt32BE(4 + body.length, 1)
  return Buffer.concat([head, body])
}
const READY = message('Z', Buffer.from('I'))
const AUTH_OK = message('R', Buffer.alloc(4))
const DONE = Buffer.concat([message('C', Buffer.from('OK\0')), READY])
const TERMINATED = message('E', Buffer.from('SFATAL\0C57P01\0Mterminating host=secret-host user=secret-user\0\0'))

const server = net.createServer((socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', () => {})
  let started = false
  socket.on('data', (data) => {
    if (!started) {
      started = true
      socket.write(Buffer.concat([AUTH_OK, READY]))
    } else if (data[0] === 'Q'.charCodeAt(0)) socket.write(DONE)
  })
})
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function drop(): Promise<void> {
  for (const socket of sockets) {
    if (how === 'terminated') socket.end(TERMINATED)
    else socket.destroy()
  }
  await pause(300)
}

async function main(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const options = {
    host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, user: 'secret-user', database: 'probe', min: 1,
  }
  const pool = kind === 'bare'
    ? new Pool(options)
    : new (await import('../../src/integration/db/connection-pool')).ConnectionPool({
      ...options, name: 'survival',
    }).getInternalPool()

  // A connection keeps the context of the request that opened it, here one whose log lines are withheld.
  const client = await runWithRequestContext(
    { correlationId: 'opened-the-connection', privateObservationSurface: 'yida-owner-http' }, () => pool.connect())
  if (when === 'borrowed') {
    await client.query('BEGIN')
    await drop()
    const failed = await client.query('SELECT 1').then(() => false, () => true)
    if (!failed) throw new Error('a statement on a lost connection must fail')
    client.release()
  } else {
    client.release()
    await drop()
  }
  if (pool.totalCount !== 0) throw new Error('the lost connection must leave the pool')
  const again = await pool.connect()
  await again.query('SELECT 1')
  again.release()
  console.log('SURVIVED')
  process.exit(0)
}

main().catch((error) => {
  console.error('CHILD_FAILED', error instanceof Error ? error.message : error)
  process.exit(3)
})
