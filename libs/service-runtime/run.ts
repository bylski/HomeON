import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[Service]')

// below the stop grace period in the compose file, so a stop that hangs is logged instead of killed
const STOP_TIMEOUT_MS = 8000

type Service = { stop: () => Promise<void> }

/**
 * Starts a service and stops it on SIGTERM (`docker stop`) or SIGINT (Ctrl+C). After a clean stop
 * nothing is left open and the process ends by itself; a stop that hangs or fails exits with 1.
 */
export const runService = async (start: () => Promise<Service>) => {
  // initialised, because a signal may arrive before the assignment below
  let service: Service | undefined = undefined
  let stopping = false

  const stopOn = async (signal: NodeJS.Signals) => {
    if (stopping) {
      return
    }
    stopping = true
    logger.info(`${signal} received, stopping`)
    if (!service) {
      // e.g. still waiting for its database. Whatever it took from a queue goes back with the connection
      process.exit(0)
    }
    const timeout = setTimeout(() => {
      logger.error(`Not stopped after ${STOP_TIMEOUT_MS} ms, exiting`)
      process.exit(1)
    }, STOP_TIMEOUT_MS)
    // only a connection or timer that was left open can keep the process until then
    timeout.unref()
    try {
      await service.stop()
      logger.info('Stopped')
    } catch (error) {
      logger.error(`Stopping failed: ${error}`)
      process.exit(1)
    }
  }
  process.on('SIGTERM', stopOn)
  process.on('SIGINT', stopOn)

  service = await start()
}
