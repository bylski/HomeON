import { describe, expect, it, vi } from 'vitest'
import {
  DEAD_LETTER_EXCHANGE_NAME,
  DEAD_LETTER_QUEUE_NAME,
  EXCHANGE_NAME,
  declareDeadLetterTopology,
} from './index.js'

// a stand-in for the amqplib channel that records what is declared
const buildChannel = () => ({
  assertExchange: vi.fn().mockResolvedValue({}),
  assertQueue: vi.fn().mockResolvedValue({}),
  bindQueue: vi.fn().mockResolvedValue({}),
})

describe('shared AMQP topology', () => {
  it('names the exchanges and the dead-letter queue as the contract says', () => {
    expect(EXCHANGE_NAME).toBe('home-on')
    expect(DEAD_LETTER_EXCHANGE_NAME).toBe('home-on.dead-letter')
    expect(DEAD_LETTER_QUEUE_NAME).toBe('dead-letter')
  })

  it('declares the durable topic exchange', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    expect(channel.assertExchange).toHaveBeenCalledWith(
      'home-on',
      'topic',
      expect.objectContaining({ durable: true }),
    )
  })

  it('declares the durable dead-letter fanout exchange', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    expect(channel.assertExchange).toHaveBeenCalledWith(
      'home-on.dead-letter',
      'fanout',
      expect.objectContaining({ durable: true }),
    )
  })

  it('keeps only the newest 1000 dead letters', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    expect(channel.assertQueue).toHaveBeenCalledWith(
      'dead-letter',
      expect.objectContaining({
        durable: true,
        arguments: expect.objectContaining({ 'x-max-length': 1000, 'x-overflow': 'drop-head' }),
      }),
    )
  })

  it('gives the dead-letter queue no dead-letter exchange of its own, so nothing loops', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    const [, options] = channel.assertQueue.mock.calls[0]
    expect(Object.keys(options.arguments ?? {})).not.toContain('x-dead-letter-exchange')
  })

  it('binds the dead-letter queue to the dead-letter exchange', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    expect(channel.bindQueue).toHaveBeenCalledWith('dead-letter', 'home-on.dead-letter', '')
  })

  it('declares an exchange before binding a queue to it', async () => {
    const channel = buildChannel()

    await declareDeadLetterTopology(channel as never)

    const bindOrder = channel.bindQueue.mock.invocationCallOrder[0]
    for (const order of channel.assertExchange.mock.invocationCallOrder) {
      expect(order).toBeLessThan(bindOrder)
    }
  })
})
