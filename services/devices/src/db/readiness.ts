import { setTimeout as sleep } from 'node:timers/promises'
import { buildLogger } from '@home-on/logger/index'
import db from './index.js'
import { relations } from './relations/index.js'

const logger = buildLogger('[Db]')

const INITIAL_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 30_000

/** Selects every column the code knows, so a missing migration fails it like a missing database does. */
const checkDatabase = async () => {
  for (const { table } of Object.values(relations)) {
    await db.select().from(table).limit(0)
  }
}

/** The database layer wraps the driver's error, whose message names the actual problem. */
const describeError = (error: unknown) => {
  let root = error
  while (root instanceof Error && root.cause) {
    root = root.cause
  }
  const { message, code } = root as { message?: string; code?: string }
  return [code, message].filter(Boolean).join(' ') || String(root)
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
