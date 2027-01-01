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
const CONSUMER_TAG = 'device-ingest.commands'
const SETUP_RETRY_MS = 5000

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
  /** The connection is up and the command channel is set up and open. */
  isReady: () => boolean
  /** RabbitMQ stops accepting publishes, e.g. when it is low on memory. */
  isBlocked: () => boolean
  publish: (routingKey: string, content: Buffer, options: PublishOptions) => Promise<unknown>
  /** Starts or cancels the command consumer, also again after a reconnect. */
  setConsumingCommands: (consuming: boolean) => Promise<void>
  close: () => Promise<void>
}

export const connectBridgeAmqp = (url: string, listeners: AmqpListeners): AmqpConnection => {
  let blocked = false
  const connection = connectAmqp(url)
  // a new connection starts unblocked and never sends 'unblocked' for the old one
  connection.on('connect', () => {
    blocked = false
    listeners.onConnect()
  })
  connection.on('disconnect', () => {
    listeners.onDisconnect()
  })
  connection.on('blocked', () => {
    blocked = true
  })
  connection.on('unblocked', () => {
    blocked = false
    listeners.onUnblocked()
  })

  // set once the setup is done and cleared when the channel closes, so a failed setup stays visible
  let commandChannel: ConfirmChannel | undefined
  let reconnectTimer: NodeJS.Timeout | undefined
  let stopped = false
  let registered = false
  let changing: Promise<void> = Promise.resolve()

  const settle = (action: () => void, what: string, message: ConsumeMessage) => {
    try {
      action()
    } catch (e) {
      // the channel is gone, so RabbitMQ requeues the unacked message by itself
      logger.warn(`Could not ${what} command ${message.fields.routingKey}: ${e}`)
    }
  }

  // a message must be settled on the channel it arrived on, and the wrapper does not hand it over
  const toDelivery = (channel: ConfirmChannel, message: ConsumeMessage): CommandDelivery => ({
    routingKey: message.fields.routingKey,
    headers: message.properties.headers ?? {},
    content: message.content,
    ack: () => settle(() => channel.ack(message), 'ack', message),
    deadLetter: () => settle(() => channel.nack(message, false, false), 'dead-letter', message),
    requeue: () => settle(() => channel.nack(message, false, true), 'requeue', message),
  })

  // the manager opens no new channel while the connection stays up, so a failed setup of ours
  // would leave the consumer on a half-set-up channel. The delay keeps a persistent failure from spinning
  // one warning per failed setup, not one per delivery that arrives meanwhile
  let notSetUpLogged = false
  const reconnectLater = () => {
    if (stopped || reconnectTimer) {
      return
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connection.reconnect()
    }, SETUP_RETRY_MS)
  }

  const setupChannel = async (rawChannel: ConfirmChannel) => {
    commandChannel = undefined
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
    rawChannel.once('close', () => {
      if (commandChannel === rawChannel) {
        commandChannel = undefined
      }
    })
    commandChannel = rawChannel
  }

  const channel = connection.createChannel({
    json: false,
    // runs on every reconnect, on the new channel
    setup: async (rawChannel: ConfirmChannel) => {
      try {
        await setupChannel(rawChannel)
      } catch (e) {
        logger.error(`Setting up the command channel failed, reconnecting: ${e}`)
        notSetUpLogged = false
        reconnectLater()
        throw e
      }
    },
  })
  // a failed setup is emitted here, and without a listener it would crash the process
  channel.on('error', (error) => {
    logger.error(`Command channel error: ${error}`)
  })

  const onMessage = (message: ConsumeMessage) => {
    if (commandChannel) {
      listeners.onCommand(toDelivery(commandChannel, message))
      return
    }
    // the library starts the consumer even after a failed setup. Requeueing would make RabbitMQ
    // redeliver at once in a loop, so the command stays unsettled: the reconnect that is already
    // scheduled closes this channel and RabbitMQ requeues it, where its TTL still applies
    if (!notSetUpLogged) {
      logger.warn(`Commands arrive on a channel that is not set up, waiting for the reconnect`)
      notSetUpLogged = true
    }
  }

  const applyConsuming = async (wanted: boolean) => {
    if (wanted === registered) {
      return
    }
    // set before the call: the wrapper keeps a consumer whose start failed and restarts it on
    // reconnect, so it counts as registered either way
    registered = wanted
    try {
      if (wanted) {
        await channel.consume(COMMAND_QUEUE, onMessage, { consumerTag: CONSUMER_TAG })
      } else {
        await channel.cancel(CONSUMER_TAG)
        // the wrapper sends no cancel while RabbitMQ has not answered the start of the consumer yet,
        // which would leave it running. The channel sends this one after the start, and cancelling a
        // consumer that is already gone does nothing
        await commandChannel?.cancel(CONSUMER_TAG)
      }
    } catch (e) {
      logger.error(`Changing the command consumer failed: ${e}`)
    }
  }

  return {
    isConnected: () => connection.isConnected(),
    isReady: () => connection.isConnected() && commandChannel !== undefined,
    isBlocked: () => blocked,
    publish: (routingKey, content, options) =>
      channel.publish(EXCHANGE_NAME, routingKey, content, options),
    // one call at a time, so a cancel cannot overtake a consume that is still starting
    setConsumingCommands: (wanted) => {
      changing = changing.then(() => applyConsuming(wanted))
      return changing
    },
    close: async () => {
      stopped = true
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      await channel.close()
      await connection.close()
    },
  }
}
