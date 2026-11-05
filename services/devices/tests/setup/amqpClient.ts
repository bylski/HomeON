import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { connect, type ChannelModel } from 'amqplib'
import { inject } from 'vitest'

export const EXCHANGE = 'home-on'
export const DISCOVERY_QUEUE = 'devices.discovery'
export const DEAD_LETTER_QUEUE = 'dead-letter'

/** A plain AMQP client that plays the bridge (publisher) and the inspector of the queues. */
export const connectTestAmqp = (): Promise<ChannelModel> => connect(inject('testEnv').ENV_AMQP_URL)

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

/** Publishes like the bridge does: persistent, routing key mirrors the topic, ids in headers. */
export const publishRawDiscovery = async (
  connection: ChannelModel,
  deviceId: string,
  body: string,
) => {
  const channel = await connection.createConfirmChannel()
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true })
  channel.publish(EXCHANGE, `v1.discovery.${deviceId}`, Buffer.from(body), {
    persistent: true,
    contentType: 'application/json',
    type: 'discovery',
    headers: { device_id: deviceId },
  })
  await channel.waitForConfirms()
  await channel.close()
}

export const publishDiscovery = (connection: ChannelModel, event: DeviceDiscoveryEvent) =>
  publishRawDiscovery(connection, event.device_id, JSON.stringify(event))

/** Reads and removes every message currently in a queue. */
export const drainQueue = async (connection: ChannelModel, queue: string) => {
  const channel = await connection.createChannel()
  const bodies: string[] = []
  for (let message = await channel.get(queue, { noAck: true }); message;) {
    bodies.push(message.content.toString())
    message = await channel.get(queue, { noAck: true })
  }
  await channel.close()
  return bodies
}

/** Number of ready messages in a queue (unacked ones are not counted). */
export const readyCount = async (connection: ChannelModel, queue: string) => {
  const channel = await connection.createChannel()
  const { messageCount } = await channel.checkQueue(queue)
  await channel.close()
  return messageCount
}
