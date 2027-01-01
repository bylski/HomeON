import {
  connectAmqp,
  DEAD_LETTER_EXCHANGE_NAME,
  declareDeadLetterTopology,
  EXCHANGE_NAME,
} from '@home-on/amqp'
import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { buildLogger } from '@home-on/logger/index'
import type { Channel, ConsumeMessage } from 'amqplib'

const logger = buildLogger('[AMQP CONSUMER]')

export const DISCOVERY_QUEUE_NAME = 'devices.discovery'
const DISCOVERY_BINDING_KEY = 'v1.discovery.#'

const INITIAL_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 30_000
const SETUP_RETRY_MS = 5000

const TEMPORARY_SOCKET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
])
const TEMPORARY_POSTGRES_CODES = new Set([
  // shutting down or starting up
  '57P01',
  '57P02',
  '57P03',
  // the setup is wrong, not the message: the login is refused, the database, a table or a column is
  // missing, or the database is read-only
  '28P01',
  '28000',
  '3D000',
  '42P01',
  '42703',
  '25006',
])
// node-postgres reports these with a plain error and no code. Only a message that is exactly one of
// them counts: the database layer's own errors quote the payload, which may contain any text
const TEMPORARY_MESSAGES = new Set([
  // the pool has no free connection in time
  'timeout exceeded when trying to connect',
  // an established connection was dropped
  'Connection terminated unexpectedly',
  // a query on a connection that is already dead. A rollback there fails with this as well, and its
  // error replaces the one that ended the transaction
  'Client has encountered a connection error and is not queryable',
])

// the database layer wraps driver errors, so the code may sit anywhere down the cause chain
const MAX_CAUSE_DEPTH = 10

type MessageHandler = (routingKey: string, payload: DeviceDiscoveryEvent) => Promise<void>
type SettleChannel = Pick<Channel, 'ack' | 'reject'> & Pick<Channel, 'once' | 'off'>

const isTemporaryError = (error: unknown): boolean => {
  let current = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') {
      if (
        TEMPORARY_SOCKET_CODES.has(code) ||
        TEMPORARY_POSTGRES_CODES.has(code) ||
        code.startsWith('08') ||
        code.startsWith('53')
      ) {
        return true
      }
    }
    if (TEMPORARY_MESSAGES.has(current.message)) {
      return true
    }
    current = current.cause
  }
  return false
}

/** Resolves after `ms`, or early when the signal aborts, clearing the timer either way. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

const deadLetter = (channel: SettleChannel, message: ConsumeMessage, reason: string) => {
  // the dead-letter queue is capped, so the body is also logged to keep every failure readable
  logger.error(
    `Dead-lettering message ${message.fields.routingKey}: ${reason}. Body: ${message.content.toString()}`,
  )
  channel.reject(message, false)
}

/**
 * Handles one message and settles it. The message is acked only after the handler succeeds.
 * A temporary failure keeps it unacked and retries with a doubling delay, so nothing is lost
 * while Postgres restarts and the order is kept. Anything else is dead-lettered.
 * A closing channel ends a retry wait and leaves the message unacked, so the broker redelivers it
 * to the next consumer.
 */
export const processMessage = async (
  channel: SettleChannel,
  message: ConsumeMessage,
  handle: MessageHandler,
) => {
  let payload: DeviceDiscoveryEvent
  try {
    payload = JSON.parse(message.content.toString())
  } catch (error) {
    deadLetter(channel, message, `body is not JSON (${error})`)
    return
  }

  // the broker redelivers the message on the next channel, so a loop must not outlive its channel
  const channelClosed = new AbortController()
  const onChannelClose = () => channelClosed.abort()
  channel.once('close', onChannelClose)
  try {
    await retryUntilSettled(channel, message, payload, handle, channelClosed.signal)
  } finally {
    channel.off('close', onChannelClose)
  }
}

const retryUntilSettled = async (
  channel: SettleChannel,
  message: ConsumeMessage,
  payload: DeviceDiscoveryEvent,
  handle: MessageHandler,
  signal: AbortSignal,
) => {
  let delay = INITIAL_RETRY_DELAY_MS
  for (;;) {
    try {
      await handle(message.fields.routingKey, payload)
    } catch (error) {
      if (!isTemporaryError(error)) {
        deadLetter(channel, message, `${error}`)
        return
      }
      logger.warn(
        `Temporary failure for ${message.fields.routingKey}, retrying in ${delay} ms: ${error}`,
      )
      await sleep(delay, signal)
      if (signal.aborted) {
        return
      }
      delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS)
      continue
    }
    // outside the try, so a failed ack (closed channel) is not mistaken for a handler failure
    channel.ack(message)
    return
  }
}

/**
 * Declares the topology and consumes the discovery queue one message at a time. Resolves once
 * the topology is declared, so the service reports healthy only when it can receive messages.
 */
export const startDiscoveryConsumer = async (url: string, handle: MessageHandler) => {
  const connection = connectAmqp(url)
  let reconnectTimer: NodeJS.Timeout | undefined
  let stopped = false
  // the manager opens no new channel while the connection stays up, so a failed setup of ours
  // would leave the consumer on a half-set-up channel. The delay keeps a persistent failure from spinning
  const reconnectLater = () => {
    if (stopped || reconnectTimer) {
      return
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connection.reconnect()
    }, SETUP_RETRY_MS)
  }
  // the wrapper's consume callback does not hand over its channel, which settling needs
  let rawChannel: Channel | undefined
  // the wrapper reports connected even after a setup failed, so health waits for one that worked
  let setUp: () => void
  const firstSetup = new Promise<void>((resolve) => {
    setUp = resolve
  })
  const channelWrapper = connection.createChannel({
    // runs again on every reconnect
    setup: async (channel: Channel) => {
      rawChannel = channel
      try {
        await declareDeadLetterTopology(channel)
        // the arguments are fixed for the lifetime of the queue, see docs/conventions/amqp.md
        await channel.assertQueue(DISCOVERY_QUEUE_NAME, {
          durable: true,
          arguments: { 'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE_NAME },
        })
        await channel.bindQueue(DISCOVERY_QUEUE_NAME, EXCHANGE_NAME, DISCOVERY_BINDING_KEY)
        // one at a time keeps the order and lets a retry hold the queue while Postgres is down
        await channel.prefetch(1)
        setUp()
      } catch (error) {
        logger.error(`Setting up the channel failed, reconnecting: ${error}`)
        reconnectLater()
        throw error
      }
    },
  })
  // a failed setup is emitted here, and without a listener it would crash the process
  channelWrapper.on('error', (error) => {
    logger.error(`Channel error: ${error}`)
  })
  await firstSetup
  // the wrapper starts this consumer again after a server cancel and after every reconnect
  await channelWrapper.consume(DISCOVERY_QUEUE_NAME, (message) => {
    if (!rawChannel) {
      return
    }
    processMessage(rawChannel, message, handle).catch((error) => {
      // the channel closed while the message was held; the broker redelivers it
      logger.error(`Could not settle message ${message.fields.routingKey}: ${error}`)
    })
  })

  return {
    stop: async () => {
      stopped = true
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      await channelWrapper.close()
      await connection.close()
    },
  }
}
