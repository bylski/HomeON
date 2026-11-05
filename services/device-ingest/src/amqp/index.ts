import { connectAmqp, declareDeadLetterTopology, EXCHANGE_NAME } from '@home-on/amqp'
import type { ChannelWrapper } from 'amqp-connection-manager'
import type { ConfirmChannel } from 'amqplib'

type PublishOptions = NonNullable<Parameters<ChannelWrapper['publish']>[3]>

export type AmqpListeners = {
  onConnect: () => void
  onDisconnect: () => void
  onUnblocked: () => void
  /** A mandatory message that no queue accepted. */
  onReturn: () => void
}

export type AmqpConnection = {
  isConnected: () => boolean
  publish: (routingKey: string, content: Buffer, options: PublishOptions) => Promise<unknown>
  close: () => Promise<void>
}

export const connectBridgeAmqp = (url: string, listeners: AmqpListeners): AmqpConnection => {
  const connection = connectAmqp(url)
  connection.on('connect', listeners.onConnect)
  connection.on('disconnect', listeners.onDisconnect)
  connection.on('unblocked', listeners.onUnblocked)

  const channel = connection.createChannel({
    json: false,
    // runs on every reconnect, on the new channel
    setup: async (rawChannel: ConfirmChannel) => {
      await declareDeadLetterTopology(rawChannel)
      rawChannel.on('return', listeners.onReturn)
    },
  })

  return {
    isConnected: () => connection.isConnected(),
    publish: (routingKey, content, options) =>
      channel.publish(EXCHANGE_NAME, routingKey, content, options),
    close: async () => {
      await channel.close()
      await connection.close()
    },
  }
}
