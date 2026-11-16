import type { ChannelModel, GetMessage } from 'amqplib'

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

/** Like `drainQueue`, but returns only the message bodies. */
export const drainBodies = async (connection: ChannelModel, queue: string) =>
  (await drainQueue(connection, queue)).map((message) => message.content.toString())
