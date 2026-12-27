import { createConnection, type RowDataPacket } from 'mysql2/promise'
import { expect, it } from 'vitest'
import { MySQLAdapter } from '../../src/data-adapters/MySQLAdapter'
import { expectReadStopped } from './data-source-read-deadline'

const env = process.env
if (env.EXPECT_DB === 'mysql' && !env.B1B_MYSQL_HOST) throw new Error('MySQL spike database required')

it.skipIf(!env.B1B_MYSQL_HOST)('stops a slow MySQL read and reuses the single-connection pool', async () => {
  const connection = {
    host: env.B1B_MYSQL_HOST!,
    port: Number(env.B1B_MYSQL_PORT || 3306),
    database: env.B1B_MYSQL_DATABASE || 'b1b_spike_mysql',
  }
  const credentials = { username: env.B1B_MYSQL_USERNAME!, password: env.B1B_MYSQL_PASSWORD! }
  const reader = new MySQLAdapter({
    id: 'read-deadline', name: 'Read deadline', type: 'mysql', connection, credentials, poolConfig: { max: 1 },
  })
  const observer = await createConnection({ ...connection, user: credentials.username, password: credentials.password })
  try {
    await reader.connect()
    const before = await reader.query('SELECT @@session.max_execution_time AS ms')
    expect(before.data).toHaveLength(1)
    // Both tables are synthetic fixtures left by the MySQL 8.0 spike. The join matches exactly one row.
    await expectReadStopped(
      deadlineMs => reader.select('b1b_probe', {
        deadlineMs, limit: 1001, select: ['b1b_probe.id'],
        joins: [{ table: 'b1b_probe_myisam_sibling', on: 'b1b_probe.id = b1b_probe_myisam_sibling.id AND SLEEP(20) = 0' }],
      }),
      async () => {
        const [rows] = await observer.query<RowDataPacket[]>(`
          SELECT ID FROM information_schema.PROCESSLIST
          WHERE ID <> CONNECTION_ID() AND DB = DATABASE() AND INFO LIKE '%b1b_probe_myisam_sibling%'
        `)
        return rows.length > 0
      },
    )
    expect((await reader.query('SELECT @@session.max_execution_time AS ms')).data).toEqual(before.data)
    expect((await reader.select('b1b_probe', { select: ['id'], where: { id: 1 } })).data).toEqual([{ id: 1 }])
  } finally {
    await Promise.all([reader.disconnect(), observer.end()])
  }
})
