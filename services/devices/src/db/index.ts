import drizzle from '@home-on/drizzle'
import { buildLogger } from '@home-on/logger/index'
import { relations } from './relations/index.js'

const logger = buildLogger('[Db]')

const db = drizzle('devices', relations)

// an idle pooled connection that dies, e.g. when Postgres restarts, is emitted as an error and
// crashes the process without a listener. The pool drops it and connects again on the next query
db.$client.on('error', (error) => {
  logger.error(`Postgres pool error: ${error}`)
})

export default db
