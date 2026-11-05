import { connect, type ChannelModel, type GetMessage } from 'amqplib'
import { inject } from 'vitest'

export const EXCHANGE = 'home-on'
// the bridge does not run next to `devices` here, so the tests declare its queue themselves (D-4)
export const DISCOVERY_QUEUE = 'devices.discovery'
export const DISCOVERY_BINDING = 'v1.discovery.#'
// the bridge declares these itself
export const COMMAND_QUEUE = 'device-ingest.commands'
export const DEAD_LETTER_QUEUE = 'dead-letter'
export const DEAD_LETTER_EXCHANGE = 'home-on.dead-letter'

/** A plain AMQP client that plays the consumers of the bridge's messages. */
export const connectTestAmqp = (): Promise<ChannelModel> => connect(inject('testEnv').ENV_AMQP_URL)

/** Declares the exchange and a durable queue the way `devices` does, if they are not there yet. */
export const declareQueue = async (connection: ChannelModel, queue: string, binding: string) => {
  const channel = await connection.createChannel()
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true })
  await channel.assertQueue(queue, {
    durable: true,
    arguments: { 'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE },
  })
  await channel.bindQueue(queue, EXCHANGE, binding)
  await channel.close()
}

/**
 * Empties a queue if it exists. A missing queue closes the channel it was checked on, so every
 * attempt gets a channel of its own.
 */
export const purgeQueue = async (connection: ChannelModel, queue: string) => {
  const channel = await connection.createChannel()
  channel.on('error', () => {})
  try {
    await channel.checkQueue(queue)
    await channel.purgeQueue(queue)
  } catch {
    // the queue has not been declared yet, so there is nothing to purge
  }
}

/** Reads and removes every message currently in a queue. */
export const drainQueue = async (connection: ChannelModel, queue: string) => {
  const channel = await connection.createChannel()
  const messages: GetMessage[] = []
  for (let message = await channel.get(queue, { noAck: true }); message;) {
    messages.push(message)
    message = await channel.get(queue, { noAck: true })
  }
  await channel.close()
  return messages
}
