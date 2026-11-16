import { EventEmitter } from 'node:events'
import type { ConsumeMessage } from 'amqplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processMessage, startDiscoveryConsumer } from './consumer.js'

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@home-on/logger/index', () => ({ buildLogger: () => logger }))

// only the channel wrappers matter here: the library API is replaced by what the service may use
const amqp = vi.hoisted(() => ({ wrappers: [] as EventEmitter[] }))
vi.mock('@home-on/amqp', async () => {
  const { EventEmitter } = await import('node:events')
  const createWrapper = () => {
    const wrapper = Object.assign(new EventEmitter(), {
      waitForConnect: vi.fn(async () => undefined),
      addSetup: vi.fn(async () => undefined),
      consume: vi.fn(async () => ({ consumerTag: 'tag' })),
      cancel: vi.fn(async () => undefined),
      cancelAll: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    })
    amqp.wrappers.push(wrapper)
    return wrapper
  }
  return {
    EXCHANGE_NAME: 'home-on',
    DEAD_LETTER_EXCHANGE_NAME: 'home-on.dead-letter',
    declareDeadLetterTopology: vi.fn(async () => undefined),
    connectAmqp: vi.fn(() =>
      Object.assign(new EventEmitter(), {
        createChannel: vi.fn(createWrapper),
        close: vi.fn(async () => undefined),
      }),
    ),
  }
})

const event = { device_id: 'kitchen', name: 'Kitchen', components: [] }

const buildMessage = (body: string): ConsumeMessage =>
  ({
    content: Buffer.from(body),
    fields: { routingKey: 'v1.discovery.kitchen', deliveryTag: 1, redelivered: false },
    properties: { headers: { device_id: 'kitchen' } },
  }) as unknown as ConsumeMessage

// a stand-in for the amqplib channel that records how the message was settled
const buildChannel = () =>
  Object.assign(new EventEmitter(), { ack: vi.fn(), nack: vi.fn(), reject: vi.fn() })

/** the message was given up on for good: dead-lettered rather than requeued */
const expectDeadLettered = (channel: ReturnType<typeof buildChannel>) => {
  expect(channel.ack).not.toHaveBeenCalled()
  const requeues = [
    ...channel.nack.mock.calls.map(([, , requeue]) => requeue),
    ...channel.reject.mock.calls.map(([, requeue]) => requeue),
  ]
  expect(requeues).toHaveLength(1)
  expect(requeues[0]).toBe(false)
}

const connectionError = (code: string) => Object.assign(new Error(code), { code })

describe('processMessage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes the parsed body to the handler and acks after it succeeds', async () => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    const handle = vi.fn().mockResolvedValue(undefined)

    await processMessage(channel as never, message, handle)

    expect(handle).toHaveBeenCalledWith('v1.discovery.kitchen', event)
    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message)
  })

  it('does not ack before the handler has finished', async () => {
    const channel = buildChannel()
    let finish!: () => void
    const handle = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    await vi.advanceTimersByTimeAsync(0)
    expect(channel.ack).not.toHaveBeenCalled()

    finish()
    await processing
    expect(channel.ack).toHaveBeenCalledTimes(1)
  })

  it('dead-letters a body that is not JSON without calling the handler', async () => {
    const channel = buildChannel()
    const handle = vi.fn()

    await processMessage(channel as never, buildMessage('not json'), handle)

    expect(handle).not.toHaveBeenCalled()
    expectDeadLettered(channel)
  })

  it('dead-letters a message the database rejects without retrying it', async () => {
    const channel = buildChannel()
    const handle = vi.fn().mockRejectedValue(connectionError('22001'))

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    await vi.advanceTimersByTimeAsync(60_000)
    await processing

    expect(handle).toHaveBeenCalledTimes(1)
    expectDeadLettered(channel)
  })

  describe.each([
    ['ECONNREFUSED'],
    ['ECONNRESET'],
    ['ETIMEDOUT'],
    ['57P01'],
    ['57P02'],
    ['57P03'],
    ['08006'],
    ['53300'],
    ['ENOTFOUND'],
    ['EAI_AGAIN'],
  ])('a temporary failure with code %s', (code) => {
    it('keeps the message unacked, retries after 1 s and stores it once the handler succeeds', async () => {
      const channel = buildChannel()
      const handle = vi
        .fn()
        .mockRejectedValueOnce(connectionError(code))
        .mockResolvedValue(undefined)

      const processing = processMessage(
        channel as never,
        buildMessage(JSON.stringify(event)),
        handle,
      )
      await vi.advanceTimersByTimeAsync(999)
      expect(handle).toHaveBeenCalledTimes(1)
      expect(channel.ack).not.toHaveBeenCalled()
      expect(channel.nack).not.toHaveBeenCalled()
      expect(channel.reject).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await processing

      expect(handle).toHaveBeenCalledTimes(2)
      expect(channel.ack).toHaveBeenCalledTimes(1)
    })
  })

  it('retries a connection that the pool reports terminated, which carries no code', async () => {
    const channel = buildChannel()
    const handle = vi
      .fn()
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
      .mockResolvedValue(undefined)

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    await vi.advanceTimersByTimeAsync(999)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(channel.reject).not.toHaveBeenCalled()
    expect(channel.nack).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await processing

    expect(handle).toHaveBeenCalledTimes(2)
    expect(channel.ack).toHaveBeenCalledTimes(1)
  })

  it('does not dead-letter a stored message when the ack fails because the channel closed', async () => {
    const channel = buildChannel()
    channel.ack.mockImplementation(() => {
      throw new Error('Channel closed')
    })
    const handle = vi.fn().mockResolvedValue(undefined)
    logger.error.mockClear()

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    // whether the failure surfaces to the caller is the implementation's choice
    await processing.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(channel.reject).not.toHaveBeenCalled()
    expect(channel.nack).not.toHaveBeenCalled()
    const logged = [...logger.error.mock.calls, ...logger.warn.mock.calls].flat().join('\n')
    expect(logged).not.toContain('Dead-lettering')
  })

  it('recognises a temporary failure that the database layer wraps in another error', async () => {
    const channel = buildChannel()
    const wrapped = new Error('Failed query', { cause: connectionError('57P01') })
    const handle = vi.fn().mockRejectedValueOnce(wrapped).mockResolvedValue(undefined)

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    await vi.advanceTimersByTimeAsync(1000)
    await processing

    expect(handle).toHaveBeenCalledTimes(2)
    expect(channel.ack).toHaveBeenCalledTimes(1)
  })

  it('doubles the delay after every failure up to 30 s', async () => {
    const channel = buildChannel()
    const handle = vi.fn().mockRejectedValue(connectionError('ECONNREFUSED'))

    const processing = processMessage(channel as never, buildMessage(JSON.stringify(event)), handle)
    await vi.advanceTimersByTimeAsync(0)

    // delays between attempts: 1, 2, 4, 8, 16, then capped at 30
    const delays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]
    let attempts = 1
    expect(handle).toHaveBeenCalledTimes(attempts)
    for (const delay of delays) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(handle).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      attempts += 1
      expect(handle).toHaveBeenCalledTimes(attempts)
    }

    // the message is still held, never acked or given up on
    expect(channel.ack).not.toHaveBeenCalled()
    expect(channel.nack).not.toHaveBeenCalled()
    expect(channel.reject).not.toHaveBeenCalled()

    handle.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(30_000)
    await processing
    expect(channel.ack).toHaveBeenCalledTimes(1)
  })
})

describe('processMessage shutdown', () => {
  // stop() closes the channel wrapper, which closes the channels the messages came from, so a
  // closing channel is the signal to give up a retry loop

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const temporaryFailure = () => Object.assign(new Error('down'), { code: 'ECONNREFUSED' })

  it('ends a retry wait without settling the message or leaving a timer when its channel closes', async () => {
    // the broker redelivers the message on the next channel, so a loop left on the old one
    // would run next to the new loop for as long as the database is down
    const channel = buildChannel()
    const handle = vi.fn().mockRejectedValue(temporaryFailure())

    let ended = false
    const processing = processMessage(channel as never, buildMessage('{}'), handle).then(
      () => (ended = true),
    )
    await vi.advanceTimersByTimeAsync(0)
    channel.emit('close')
    await vi.advanceTimersByTimeAsync(0)

    try {
      expect(ended).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      expect(handle).toHaveBeenCalledTimes(1)
      expect(channel.ack).not.toHaveBeenCalled()
      expect(channel.reject).not.toHaveBeenCalled()
    } finally {
      // lets the loop of a failing run succeed, so it does not outlive the test
      handle.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(60_000)
      await processing
    }
  })

  it('does not retry a failure that arrives after its channel closed', async () => {
    const channel = buildChannel()
    let fail!: (error: Error) => void
    const handle = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(undefined)

    let ended = false
    const processing = processMessage(channel as never, buildMessage('{}'), handle).then(
      () => (ended = true),
    )
    await vi.advanceTimersByTimeAsync(0)
    channel.emit('close')
    fail(temporaryFailure())
    await vi.advanceTimersByTimeAsync(0)

    try {
      expect(ended).toBe(true)
      expect(handle).toHaveBeenCalledTimes(1)
      expect(channel.reject).not.toHaveBeenCalled()
    } finally {
      await vi.advanceTimersByTimeAsync(60_000)
      await processing
    }
  })
})

describe('startDiscoveryConsumer', () => {
  it('logs an error event of the channel wrapper instead of throwing', async () => {
    const consumer = await startDiscoveryConsumer('amqp://fake', vi.fn())
    try {
      expect(amqp.wrappers.length).toBeGreaterThan(0)
      for (const wrapper of amqp.wrappers) {
        // an EventEmitter without a listener for 'error' throws, which would crash the process
        expect(() => wrapper.emit('error', new Error('UNIQUE_CHANNEL_FAILURE'), {})).not.toThrow()
      }

      const logged = [...logger.error.mock.calls, ...logger.warn.mock.calls]
        .flat()
        .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
        .join('\n')
      expect(logged).toContain('UNIQUE_CHANNEL_FAILURE')
    } finally {
      await consumer.stop()
    }
  })
})
