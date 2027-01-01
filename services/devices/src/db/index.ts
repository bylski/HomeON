import drizzle, { type DbTimeouts } from '@home-on/drizzle'
import { buildLogger } from '@home-on/logger/index'
import { relations } from './relations/index.js'

const logger = buildLogger('[Db]')

/** Opens a connection pool that survives connections lost while they are idle or in use. */
export const connectDatabase = (timeouts?: DbTimeouts) => {
  const connected = drizzle('devices', relations, timeouts)

  // a connection that dies, e.g. when Postgres restarts, is emitted as an error and crashes the
  // process without a listener. The pool listens only while a connection is idle, so each one gets a
  // listener of its own for the time a query or transaction holds it. That query fails too and is
  // handled there
  connected.$client.on('connect', (client) => {
    client.on('error', (error) => {
      logger.error(`Postgres connection error: ${error}`)
    })
  })
  // the pool repeats the error of an idle connection, drops it and connects again on the next query
  connected.$client.on('error', () => {})

  return connected
}

const db = connectDatabase()

/** Ends every connection, once the queries that still run have finished. */
export const closeDatabase = () => db.$client.end()

export default db
