import { setTimeout as sleep } from 'node:timers/promises'
import { DrizzleQueryError } from '@home-on/drizzle'
import { buildLogger } from '@home-on/logger/index'
import { connectDatabase } from './index.js'
import { relations } from './relations/index.js'

const logger = buildLogger('[Db]')

const INITIAL_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 30_000
// long enough for a Postgres that is busy starting up on slow hardware
const CHECK_TIMEOUT_MS = 10_000

/**
 * Selects every column the code knows, so a missing migration fails it like a missing database does.
 * It uses connections of its own: a server that never answers needs a time limit, but on the shared
 * pool the limit would also fail requests that only wait for a free connection under load.
 */
const checkDatabase = async () => {
  const db = connectDatabase({
    connectionTimeoutMillis: CHECK_TIMEOUT_MS,
    query_timeout: CHECK_TIMEOUT_MS,
  })
  try {
    for (const { table } of Object.values(relations)) {
      await db.select().from(table).limit(0)
    }
  } finally {
    // not awaited, because a server that stopped answering may never confirm the end
    db.$client.end().catch(() => {})
  }
}

/** The database layer wraps the driver's error, whose message names the actual problem. */
const describeError = (error: unknown) => {
  const reason = error instanceof DrizzleQueryError ? error.cause : error
  const { message, code } = reason as { message?: string; code?: string }
  return [code, message].filter(Boolean).join(' ') || String(reason)
}

/**
 * Resolves once the database is reachable and migrated. Until then it retries with a doubling
 * delay and logs why, because both can still be fixed while the service waits.
 */
export const waitForDatabase = async () => {
  for (let delay = INITIAL_RETRY_DELAY_MS; ; delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS)) {
    try {
      await checkDatabase()
      return
    } catch (error) {
      logger.warn(
        `The database is not reachable or not migrated, checking again in ${delay} ms: ${describeError(error)}`,
      )
    }
    await sleep(delay)
  }
}
