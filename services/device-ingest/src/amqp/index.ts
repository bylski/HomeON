import {
  connectAmqp,
  DEAD_LETTER_EXCHANGE_NAME,
  declareDeadLetterTopology,
  EXCHANGE_NAME,
} from '@home-on/amqp'
import { buildLogger } from '@home-on/logger/index'
import type { ChannelWrapper } from 'amqp-connection-manager'
import type { ConfirmChannel, ConsumeMessage } from 'amqplib'

const logger = buildLogger('[Amqp]')

type PublishOptions = NonNullable<Parameters<ChannelWrapper['publish']>[3]>

const COMMAND_QUEUE = 'device-ingest.commands'
const COMMAND_BINDING = 'v1.commands.#'
// a command that waited longer is stale, and a late "switch on" is worse than a lost one (D-6)
const COMMAND_TTL_MS = 30_000
const RECONCILE_RETRY_DELAY_MS = 5000

/** A command message with the ways to settle it. Each settles on the channel it came from. */
export type CommandDelivery = {
  routingKey: string
  headers: Record<string, unknown>
  content: Buffer
  ack: () => void
  /** Rejects without requeue, so the queue's dead-letter exchange takes it. */
  deadLetter: () => void
  /** Puts it back to wait in RabbitMQ. */
  requeue: () => void
}

export type AmqpListeners = {
  onConnect: () => void
  onDisconnect: () => void
  onUnblocked: () => void
  /** A mandatory message that no queue accepted. */
  onReturn: () => void
  onCommand: (delivery: CommandDelivery) => void
}

export type AmqpConnection = {
  isConnected: () => boolean
  /** RabbitMQ stops accepting publishes, e.g. when it is low on memory. */
  isBlocked: () => boolean
  publish: (routingKey: string, content: Buffer, options: PublishOptions) => Promise<unknown>
  /** Starts or cancels the command consumer, also again after a reconnect. */
  setConsumingCommands: (consuming: boolean) => Promise<void>
  close: () => Promise<void>
}

export const connectBridgeAmqp = (url: string, listeners: AmqpListeners): AmqpConnection => {
  const connection = connectAmqp(url)
  connection.on('connect', listeners.onConnect)
  connection.on('disconnect', () => {
    // the channel is gone with the connection, setup hands over the next one
    commandChannel = undefined
    consumerTag = undefined
    listeners.onDisconnect()
  })
  connection.on('blocked', () => {
    blocked = true
  })
  connection.on('unblocked', () => {
    blocked = false
    listeners.onUnblocked()
  })

  let wantConsuming = false
  let commandChannel: ConfirmChannel | undefined
  let consumerTag: string | undefined
  let reconciling = false
  let blocked = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const settle = (action: () => void, what: string, message: ConsumeMessage) => {
    try {
      action()
    } catch (e) {
      // the channel is gone, so RabbitMQ requeues the unacked message by itself
      logger.warn(`Could not ${what} command ${message.fields.routingKey}: ${e}`)
    }
  }

  const toDelivery = (channel: ConfirmChannel, message: ConsumeMessage): CommandDelivery => ({
    routingKey: message.fields.routingKey,
    headers: message.properties.headers ?? {},
    content: message.content,
    ack: () => settle(() => channel.ack(message), 'ack', message),
    deadLetter: () => settle(() => channel.nack(message, false, false), 'dead-letter', message),
    requeue: () => settle(() => channel.nack(message, false, true), 'requeue', message),
  })

  // one loop applies the wanted state, so a start and a cancel can never interleave
  const reconcile = async () => {
    if (reconciling) {
      return
    }
    reconciling = true
    try {
      for (;;) {
        const channel = commandChannel
        if (!channel) {
          return
        }
        if (wantConsuming && !consumerTag) {
          const { consumerTag: tag } = await channel.consume(COMMAND_QUEUE, (message) => {
            if (message) {
              listeners.onCommand(toDelivery(channel, message))
            } else if (channel === commandChannel) {
              // RabbitMQ cancelled the consumer
              consumerTag = undefined
              void reconcile()
            }
          })
          if (channel === commandChannel) {
            consumerTag = tag
          }
        } else if (!wantConsuming && consumerTag) {
          const tag = consumerTag
          // kept until the cancel succeeded, so a failed one is tried again
          await channel.cancel(tag)
          if (channel === commandChannel) {
            consumerTag = undefined
          }
        } else {
          return
        }
      }
    } catch (e) {
      logger.error(`Changing the command consumer failed, trying again: ${e}`)
      // the wanted state is checked again, so a failure never leaves the consumer in the wrong state
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => void reconcile(), RECONCILE_RETRY_DELAY_MS)
    } finally {
      reconciling = false
    }
  }

  const channel = connection.createChannel({
    json: false,
    // runs on every reconnect, on the new channel
    setup: async (rawChannel: ConfirmChannel) => {
      await declareDeadLetterTopology(rawChannel)
      rawChannel.on('return', listeners.onReturn)
      await rawChannel.assertQueue(COMMAND_QUEUE, {
        durable: true,
        arguments: {
          'x-message-ttl': COMMAND_TTL_MS,
          'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE_NAME,
        },
      })
      await rawChannel.bindQueue(COMMAND_QUEUE, EXCHANGE_NAME, COMMAND_BINDING)
      // one command at a time reaches MQTT. The limit covers the whole channel (global), because a
      // command still waiting for its MQTT ack stays unacked when the consumer is cancelled, and a
      // per-consumer limit would let the next consumer take a second one
      await rawChannel.prefetch(1, true)
      commandChannel = rawChannel
      consumerTag = undefined
      await reconcile()
    },
  })

  return {
    isConnected: () => connection.isConnected(),
    isBlocked: () => blocked,
    publish: (routingKey, content, options) =>
      channel.publish(EXCHANGE_NAME, routingKey, content, options),
    setConsumingCommands: async (consuming) => {
      wantConsuming = consuming
      await reconcile()
    },
    close: async () => {
      clearTimeout(retryTimer)
      await channel.close()
      await connection.close()
    },
  }
}
