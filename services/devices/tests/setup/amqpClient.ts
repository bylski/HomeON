import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { connect, type ChannelModel } from 'amqplib'
import { inject } from 'vitest'

export const EXCHANGE = 'home-on'
export const DISCOVERY_QUEUE = 'devices.discovery'
export const DEAD_LETTER_QUEUE = 'dead-letter'

/** A plain AMQP client that plays the bridge (publisher) and the inspector of the queues. */
export const connectTestAmqp = (): Promise<ChannelModel> => connect(inject('testEnv').ENV_AMQP_URL)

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

/** Number of ready messages in a queue (unacked ones are not counted). */
export const readyCount = async (connection: ChannelModel, queue: string) => {
  const channel = await connection.createChannel()
  const { messageCount } = await channel.checkQueue(queue)
  await channel.close()
  return messageCount
}
