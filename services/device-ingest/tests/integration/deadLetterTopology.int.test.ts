import {
  DEAD_LETTER_EXCHANGE_NAME,
  DEAD_LETTER_QUEUE_NAME,
  declareDeadLetterTopology,
  EXCHANGE_NAME,
} from '@home-on/amqp'
import { drainQueue } from '@home-on/test-helpers'
import type { ChannelModel } from 'amqplib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connectTestAmqp } from '../setup/amqpClient.js'

// The shared topology is declared by every service, so it is checked against a real broker once,
// here, instead of against a fake of the channel.

let amqp: ChannelModel

/** Runs a declaration on a channel of its own, because a refused one closes the channel. */
const declareQueueOnNewChannel = async (args: Record<string, unknown>) => {
  const channel = await amqp.createChannel()
  channel.on('error', () => {})
  try {
    await channel.assertQueue(DEAD_LETTER_QUEUE_NAME, { durable: true, arguments: args })
  } finally {
    await channel.close().catch(() => {})
  }
}

describe('the shared dead-letter topology on RabbitMQ', () => {
  beforeEach(async () => {
    amqp = await connectTestAmqp()
    const channel = await amqp.createChannel()
    await declareDeadLetterTopology(channel)
    await channel.close()
  })

  afterEach(async () => {
    await amqp.close()
  })

  it('keeps the newest 1000 dead letters and gives the queue no dead-letter exchange of its own', async () => {
    // a redeclaration with different arguments is refused, so this passes only for exactly these
    await expect(
      declareQueueOnNewChannel({ 'x-max-length': 1000, 'x-overflow': 'drop-head' }),
    ).resolves.toBeUndefined()

    await expect(
      declareQueueOnNewChannel({ 'x-max-length': 999, 'x-overflow': 'drop-head' }),
    ).rejects.toThrow(/PRECONDITION_FAILED/)
    await expect(
      declareQueueOnNewChannel({
        'x-max-length': 1000,
        'x-overflow': 'drop-head',
        'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE_NAME,
      }),
    ).rejects.toThrow(/PRECONDITION_FAILED/)
  })

  it('declares the durable topic exchange and the durable dead-letter fanout exchange', async () => {
    const channel = await amqp.createChannel()
    try {
      // a redeclaration with another type or durability is refused
      await channel.assertExchange(EXCHANGE_NAME, 'topic', { durable: true })
      await channel.assertExchange(DEAD_LETTER_EXCHANGE_NAME, 'fanout', { durable: true })
    } finally {
      await channel.close().catch(() => {})
    }
  })

  it('stores what is published to the dead-letter exchange in the dead-letter queue', async () => {
    await drainQueue(amqp, DEAD_LETTER_QUEUE_NAME)
    const channel = await amqp.createConfirmChannel()
    try {
      channel.publish(DEAD_LETTER_EXCHANGE_NAME, 'whatever', Buffer.from('dead body'))
      await channel.waitForConfirms()
    } finally {
      await channel.close().catch(() => {})
    }

    const messages = await drainQueue(amqp, DEAD_LETTER_QUEUE_NAME)
    expect(messages.map((message) => message.content.toString())).toEqual(['dead body'])
  })
})
