import { purgeQueue } from '@home-on/test-helpers'
import { beforeEach, inject } from 'vitest'
import { connectTestAmqp, DEAD_LETTER_QUEUE, DISCOVERY_QUEUE } from './amqpClient.js'

// must run before any src module is imported: the db and AMQP connection read process.env on import
Object.assign(process.env, inject('testEnv'))

const { default: db } = await import('../../src/db/index.js')
const { sql } = await import('@home-on/drizzle')

// every test starts from an empty database; the migrations journal lives in its own schema
beforeEach(async () => {
  const { rows } = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  )
  if (rows.length) {
    const tables = sql.join(
      rows.map(({ tablename }) => sql.identifier(tablename)),
      sql`, `,
    )
    await db.execute(sql`truncate ${tables} restart identity cascade`)
  }

  // queues are durable and outlive a test, so messages left over would leak into the next one
  const connection = await connectTestAmqp()
  await purgeQueue(connection, DISCOVERY_QUEUE)
  await purgeQueue(connection, DEAD_LETTER_QUEUE)
  await connection.close()
})
