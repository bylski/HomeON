import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[Replay]')

const INITIAL_RETRY_DELAY_MS = 5000
const MAX_RETRY_DELAY_MS = 5 * 60_000

export type Replay = {
  /** A discovery did not reach RabbitMQ, so the retained discoveries must be sent again. */
  markPending: () => void
  /** Every discovery handed to RabbitMQ is confirmed, so the next failure retries quickly. */
  resetDelay: () => void
  /** Runs a pending replay now (the connection is back or publishing is unblocked). */
  run: () => void
  /** The connection is down: no timer may run until it is back. */
  suspend: () => void
  stop: () => void
}

/**
 * Replays happen by subscribing to the discovery topic again, which makes Mosquitto send every
 * retained discovery. The timer covers failures on a healthy connection, where neither a
 * reconnect nor an unblock ever comes.
 */
export const createReplay = (options: {
  isAmqpConnected: () => boolean
  resubscribe: () => void
}): Replay => {
  let pending = false
  let stopped = false
  let delay = INITIAL_RETRY_DELAY_MS
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = () => {
    clearTimeout(timer)
    timer = undefined
  }

  const replay = () => {
    pending = false
    clearTimer()
    logger.info('Replaying retained discovery')
    options.resubscribe()
  }

  const scheduleTimer = () => {
    if (stopped || timer || !options.isAmqpConnected()) {
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS)
      replay()
    }, delay)
  }

  return {
    markPending: () => {
      pending = true
      scheduleTimer()
    },
    resetDelay: () => {
      if (!pending) {
        delay = INITIAL_RETRY_DELAY_MS
      }
    },
    run: () => {
      if (pending && !stopped) {
        replay()
      }
    },
    suspend: clearTimer,
    stop: () => {
      stopped = true
      clearTimer()
    },
  }
}
