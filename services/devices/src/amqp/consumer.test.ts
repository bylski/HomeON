import { EventEmitter } from 'node:events'
import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import type { ConsumeMessage } from 'amqplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processMessage, startDiscoveryConsumer } from './consumer.js'

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@home-on/logger/index', () => ({ buildLogger: () => logger }))

// the library API is replaced by what the service may use. A wrapper behaves like
// amqp-connection-manager's: it runs its setups on a raw channel when it connects and keeps the
// consumers added with `consume`, which it starts again after the server cancels one (a null message)
type RawConsumer = {
  queue: string
  callback: (message: ConsumeMessage | null) => unknown
  cancelled: boolean
  tag: string
}
type FakeConnection = EventEmitter & {
  isConnected: () => boolean
  setConnected: (connected: boolean) => void
  reconnect: ReturnType<typeof vi.fn<() => Promise<void>>>
}
const amqp = vi.hoisted(() => ({
  wrappers: [] as EventEmitter[],
  // every consumer started on a raw channel, in order
  consumers: [] as RawConsumer[],
  // the connection manager of the latest connectAmqp call
  connection: undefined as unknown as FakeConnection,
  // how many of the next runs of the setups fail, like a broker refusing a declaration
  failSetups: 0,
  // like failSetups, but the raw channel stays open, as the library leaves it: the failed setup is
  // only reported as an 'error' on the wrapper
  failSetupsKeepOpen: 0,
  // every wrapper's way to lose its raw channel while the connection stays up
  closeChannels: [] as (() => void)[],
  // every wrapper's way to run its setups on a fresh raw channel, like a new connection does
  runSetups: [] as (() => Promise<void>)[],
}))
vi.mock('@home-on/amqp', async () => {
  const { EventEmitter } = await import('node:events')
  type Fn = (...args: never[]) => unknown

  const createRawChannel = (failing = false) =>
    Object.assign(new EventEmitter(), {
      assertQueue: vi.fn(async (queue: string) => {
        if (failing) throw new Error('setup failed')
        return { queue }
      }),
      bindQueue: vi.fn(async () => undefined),
      prefetch: vi.fn(async () => undefined),
      consume: vi.fn(
        async (
          queue: string,
          callback: RawConsumer['callback'],
          options?: { consumerTag?: string },
        ) => {
          const tag = options?.consumerTag ?? `tag-${amqp.consumers.length + 1}`
          amqp.consumers.push({ queue, callback, cancelled: false, tag })
          return { consumerTag: tag }
        },
      ),
      cancel: vi.fn(async (tag: string) => {
        const consumer = amqp.consumers.find((c) => c.tag === tag && !c.cancelled)
        if (consumer) consumer.cancelled = true
      }),
      ack: vi.fn(),
      nack: vi.fn(),
      reject: vi.fn(),
    })
  type RawChannel = ReturnType<typeof createRawChannel>

  type WrapperConsumer = {
    queue: string
    onMessage: (message: ConsumeMessage) => unknown
    options: Record<string, unknown>
  }

  const createWrapper = (options?: { setup?: Fn }) => {
    const setups: Fn[] = options?.setup ? [options.setup] : []
    const consumers: WrapperConsumer[] = []
    let channel: RawChannel | undefined

    const startConsumer = async (consumer: WrapperConsumer): Promise<void> => {
      if (!channel) return
      await channel.consume(
        consumer.queue,
        (message) => {
          if (message) {
            consumer.onMessage(message)
            return
          }
          // the broker cancelled the consumer: the library starts it again
          startConsumer(consumer).catch((error) => wrapper.emit('error', error))
        },
        consumer.options,
      )
    }

    const wrapper = Object.assign(new EventEmitter(), {
      addSetup: vi.fn(async (setup: Fn) => {
        setups.push(setup)
        await ready
        if (channel) await (setup as (c: unknown) => unknown)(channel)
      }),
      waitForConnect: vi.fn(async () => ready),
      consume: vi.fn(
        async (
          queue: string,
          onMessage: WrapperConsumer['onMessage'],
          consumeOptions: Record<string, unknown> = {},
        ) => {
          await ready
          const consumer = { queue, onMessage, options: consumeOptions }
          consumers.push(consumer)
          await startConsumer(consumer)
          return { consumerTag: String(consumeOptions.consumerTag ?? 'tag') }
        },
      ),
      cancel: vi.fn(async () => undefined),
      cancelAll: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    })

    // the library sets the channel up once the connection is there, and a failed setup is only
    // reported as an 'error' event
    const runSetups = async () => {
      let failing = false
      let keepOpen = false
      if (amqp.failSetups > 0) {
        amqp.failSetups -= 1
        failing = true
      } else if (amqp.failSetupsKeepOpen > 0) {
        amqp.failSetupsKeepOpen -= 1
        failing = true
        keepOpen = true
      }
      const raw = createRawChannel(failing)
      channel = raw
      let failed = false
      for (const setup of [...setups]) {
        try {
          await (setup as (c: unknown) => unknown)(raw)
        } catch (error) {
          failed = true
          wrapper.emit('error', error)
        }
      }
      if (failed && !keepOpen) {
        // the library opens no new channel until the connection drops
        closeChannel()
        return
      }
      for (const consumer of [...consumers]) await startConsumer(consumer)
    }
    // the channel dies and its consumers with it; the wrapper only forgets the channel and says nothing
    const closeChannel = () => {
      const closed = channel
      channel = undefined
      amqp.consumers.forEach((consumer) => (consumer.cancelled = true))
      closed?.emit('close')
    }
    const ready: Promise<void> = Promise.resolve().then(runSetups)
    amqp.closeChannels.push(closeChannel)
    amqp.runSetups.push(runSetups)
    amqp.wrappers.push(wrapper)
    return wrapper
  }
  return {
    EXCHANGE_NAME: 'home-on',
    DEAD_LETTER_EXCHANGE_NAME: 'home-on.dead-letter',
    declareDeadLetterTopology: vi.fn(async () => undefined),
    connectAmqp: vi.fn(() => {
      let connected = true
      const connection: FakeConnection = Object.assign(new EventEmitter(), {
        createChannel: vi.fn(createWrapper),
        close: vi.fn(async () => undefined),
        isConnected: () => connected,
        // like amqp-connection-manager: the channels die with a dropped connection, and every
        // wrapper runs its setups again on a fresh channel once the connection is back
        setConnected(next: boolean) {
          if (next === connected) return
          connected = next
          if (next) {
            connection.emit('connect', { connection: {}, url: 'amqp://fake' })
            for (const run of amqp.runSetups) void run()
          } else {
            amqp.closeChannels.forEach((close) => close())
            connection.emit('disconnect', { err: new Error('connection lost') })
          }
        },
        // drops the current connection and connects again
        reconnect: vi.fn(async () => {
          connection.setConnected(false)
          connection.setConnected(true)
        }),
      })
      amqp.connection = connection
      return connection
    }),
  }
})

const event = { device_id: 'kitchen', name: 'Kitchen', components: [] }

const buildMessage = (body: string): ConsumeMessage =>
  ({
    content: Buffer.from(body),
    fields: { routingKey: 'v1.discovery.kitchen', deliveryTag: 1, redelivered: false },
    properties: { headers: { device_id: 'kitchen' } },
  }) as unknown as ConsumeMessage

type Settlement = 'acked' | 'dead-lettered' | 'requeued' | 'unsettled'

// a stand-in for the amqplib channel that keeps how every message was settled as state, the way
// a broker would see it: a rejection without requeue is a dead-letter, one with requeue is a requeue
const buildChannel = () => {
  const settlements: { message: ConsumeMessage; kind: Exclude<Settlement, 'unsettled'> }[] = []
  // what the service tried, including what a closed channel refused
  const attempts: { message: ConsumeMessage; kind: Exclude<Settlement, 'unsettled'> }[] = []
  let closed = false
  const settle = (message: ConsumeMessage, kind: Exclude<Settlement, 'unsettled'>) => {
    attempts.push({ message, kind })
    if (closed) throw new Error('Channel closed')
    settlements.push({ message, kind })
  }
  return Object.assign(new EventEmitter(), {
    ack: (message: ConsumeMessage) => settle(message, 'acked'),
    nack: (message: ConsumeMessage, _allUpTo = false, requeue = true) =>
      settle(message, requeue ? 'requeued' : 'dead-lettered'),
    reject: (message: ConsumeMessage, requeue = true) =>
      settle(message, requeue ? 'requeued' : 'dead-lettered'),
    /** every settlement the broker received, in order */
    settlements,
    attempts,
    /** from now on settling throws, as on a channel that closed */
    closeSettling: () => {
      closed = true
    },
    /** how the message stands: the last settlement it got, or unsettled */
    settlementOf: (message: ConsumeMessage): Settlement =>
      [...settlements].reverse().find((entry) => entry.message === message)?.kind ?? 'unsettled',
  })
}

/** the message was given up on for good: dead-lettered once, rather than requeued */
const expectDeadLettered = (channel: ReturnType<typeof buildChannel>, message: ConsumeMessage) => {
  expect(channel.settlements).toEqual([{ message, kind: 'dead-lettered' }])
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
    expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
  })

  it('does not ack before the handler has finished', async () => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    let finish!: () => void
    const handle = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))

    const processing = processMessage(channel as never, message, handle)
    await vi.advanceTimersByTimeAsync(0)
    expect(channel.settlementOf(message)).toBe('unsettled')

    finish()
    await processing
    expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
  })

  it('dead-letters a body that is not JSON without calling the handler', async () => {
    const channel = buildChannel()
    const message = buildMessage('not json')
    const handle = vi.fn()

    await processMessage(channel as never, message, handle)

    expect(handle).not.toHaveBeenCalled()
    expectDeadLettered(channel, message)
  })

  it('dead-letters a message the database rejects without retrying it', async () => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    const handle = vi.fn().mockRejectedValue(connectionError('22001'))

    const processing = processMessage(channel as never, message, handle)
    await vi.advanceTimersByTimeAsync(60_000)
    await processing

    expect(handle).toHaveBeenCalledTimes(1)
    expectDeadLettered(channel, message)
  })

  // the database layer's error quotes the query's parameters, which come from the payload
  it.each([
    'timeout exceeded when trying to connect',
    'Connection terminated unexpectedly',
    'Client has encountered a connection error and is not queryable',
    'ECONNREFUSED 57P01 08006',
  ])('dead-letters a rejected message whose own text is "%s"', async (text) => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify({ ...event, name: text }))
    const handle = vi.fn().mockRejectedValue(
      new Error(`Failed query: insert into "devices"\nparams: kitchen,${text}`, {
        cause: Object.assign(new Error(`invalid value: "${text}"`), { code: '22001' }),
      }),
    )

    const processing = processMessage(channel as never, message, handle)
    await vi.advanceTimersByTimeAsync(0)
    try {
      expect(handle).toHaveBeenCalledTimes(1)
      expectDeadLettered(channel, message)
    } finally {
      // ends the retry loop of a failing run
      channel.emit('close')
      await vi.advanceTimersByTimeAsync(0)
      await processing
    }
  })

  describe.each([
    ['ECONNREFUSED'],
    ['ECONNRESET'],
    ['ETIMEDOUT'],
    ['EPIPE'],
    ['57P01'],
    ['57P02'],
    ['57P03'],
    ['08006'],
    ['53300'],
    ['ENOTFOUND'],
    ['EAI_AGAIN'],
    // the setup is wrong, not the message: the password, the login, the database, a table, a
    // column, or the database is read-only
    ['28P01'],
    ['28000'],
    ['3D000'],
    ['42P01'],
    ['42703'],
    ['25006'],
  ])('a temporary failure with code %s', (code) => {
    it('keeps the message unacked, retries after 1 s and stores it once the handler succeeds', async () => {
      const channel = buildChannel()
      const message = buildMessage(JSON.stringify(event))
      const handle = vi
        .fn()
        .mockRejectedValueOnce(connectionError(code))
        .mockResolvedValue(undefined)

      const processing = processMessage(channel as never, message, handle)
      await vi.advanceTimersByTimeAsync(999)
      expect(handle).toHaveBeenCalledTimes(1)
      expect(channel.settlementOf(message)).toBe('unsettled')

      await vi.advanceTimersByTimeAsync(1)
      await processing

      expect(handle).toHaveBeenCalledTimes(2)
      expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
    })
  })

  it.each([
    ['a terminated connection', new Error('Connection terminated unexpectedly')],
    [
      'a connection that was already known to be dead',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    [
      // the rollback runs on the dead connection too, and its failure replaces the original one
      'a rollback that failed on a dead connection',
      new Error('Failed query: rollback', {
        cause: new Error('Client has encountered a connection error and is not queryable'),
      }),
    ],
  ])('retries %s, which carries no code', async (_what, error) => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    const handle = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined)

    const processing = processMessage(channel as never, message, handle)
    await vi.advanceTimersByTimeAsync(999)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(channel.settlementOf(message)).toBe('unsettled')

    await vi.advanceTimersByTimeAsync(1)
    await processing

    expect(handle).toHaveBeenCalledTimes(2)
    expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
  })

  it('does not dead-letter a stored message when the ack fails because the channel closed', async () => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    channel.closeSettling()
    const handle = vi.fn().mockResolvedValue(undefined)
    logger.error.mockClear()

    const processing = processMessage(channel as never, message, handle)
    // whether the failure surfaces to the caller is the implementation's choice
    await processing.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(channel.settlementOf(message)).toBe('unsettled')
    // the only thing it tried was the ack; it never fell back to dead-lettering or requeueing
    expect(channel.attempts.every((attempt) => attempt.kind === 'acked')).toBe(true)
    const logged = [...logger.error.mock.calls, ...logger.warn.mock.calls].flat().join('\n')
    expect(logged).not.toContain('Dead-lettering')
  })

  it('recognises a temporary failure that the database layer wraps in another error', async () => {
    const channel = buildChannel()
    const wrapped = new Error('Failed query', { cause: connectionError('57P01') })
    const handle = vi.fn().mockRejectedValueOnce(wrapped).mockResolvedValue(undefined)

    const message = buildMessage(JSON.stringify(event))
    const processing = processMessage(channel as never, message, handle)
    await vi.advanceTimersByTimeAsync(1000)
    await processing

    expect(handle).toHaveBeenCalledTimes(2)
    expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
  })

  it('doubles the delay after every failure up to 30 s', async () => {
    const channel = buildChannel()
    const message = buildMessage(JSON.stringify(event))
    const handle = vi.fn().mockRejectedValue(connectionError('ECONNREFUSED'))

    const processing = processMessage(channel as never, message, handle)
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
    expect(channel.attempts).toEqual([])

    handle.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(30_000)
    await processing
    expect(channel.settlements).toEqual([{ message, kind: 'acked' }])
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
      expect(channel.attempts).toEqual([])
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
      expect(channel.attempts).toEqual([])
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

describe('startDiscoveryConsumer when RabbitMQ cancels the consumer', () => {
  beforeEach(() => {
    amqp.consumers.length = 0
  })

  const active = () => amqp.consumers.filter((c) => c.queue === 'devices.discovery' && !c.cancelled)

  it('stores a discovery published after the server cancel', async () => {
    const handle = vi.fn().mockResolvedValue(undefined)
    const consumer = await startDiscoveryConsumer('amqp://fake', handle)
    try {
      await vi.waitFor(() => expect(active()).toHaveLength(1))
      // a server cancel (for example the queue's node restarted): the broker drops the consumer
      // and tells the channel with a null message
      const [cancelled] = active()
      cancelled.cancelled = true
      void cancelled.callback(null)

      await vi.waitFor(() => expect(active()).toHaveLength(1))
      void active()[0].callback(buildMessage(JSON.stringify(event)))

      await vi.waitFor(() => expect(handle).toHaveBeenCalledWith('v1.discovery.kitchen', event))
    } finally {
      await consumer.stop()
    }
  })
})

describe('startDiscoveryConsumer when a setup of its channel fails', () => {
  // amqp-connection-manager opens no new channel until the whole connection drops, so the service
  // has to ask for a reconnect itself, after a delay that keeps a persistent failure from spinning
  const RETRY_MS = 5000

  const active = () => amqp.consumers.filter((c) => c.queue === 'devices.discovery' && !c.cancelled)
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  let handle: ReturnType<
    typeof vi.fn<(routingKey: string, payload: DeviceDiscoveryEvent) => Promise<void>>
  >
  let consumer: Awaited<ReturnType<typeof startDiscoveryConsumer>> | undefined

  /** hands a discovery to the consumer the way the broker would and waits for the handler */
  const deliverDiscovery = async () => {
    expect(active()).toHaveLength(1)
    handle.mockClear()
    void active()[0].callback(buildMessage(JSON.stringify(event)))
    await advance(0)
    expect(handle).toHaveBeenCalledWith('v1.discovery.kitchen', event)
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    amqp.consumers.length = 0
    amqp.closeChannels.length = 0
    amqp.runSetups.length = 0
    amqp.failSetups = 0
    amqp.failSetupsKeepOpen = 0
    handle = vi.fn().mockResolvedValue(undefined)
    consumer = await startDiscoveryConsumer('amqp://fake', handle)
    await advance(0)
    expect(active()).toHaveLength(1)
  })

  afterEach(async () => {
    await consumer?.stop()
    vi.useRealTimers()
  })

  // a setup that throws in our own code leaves the channel open, so nothing else notices
  const failNextSetup = async (times = 1) => {
    amqp.failSetupsKeepOpen = times
    amqp.connection.setConnected(false)
    amqp.connection.setConnected(true)
    await advance(0)
    expect(amqp.connection.isConnected()).toBe(true)
  }

  it('reconnects after the delay once a setup failed, and not before', async () => {
    await failNextSetup()
    expect(amqp.connection.reconnect).not.toHaveBeenCalled()

    await advance(RETRY_MS - 1)
    expect(amqp.connection.reconnect).not.toHaveBeenCalled()
    await advance(1)

    expect(amqp.connection.reconnect).toHaveBeenCalledTimes(1)
    await deliverDiscovery()
  })

  it('retries a setup that keeps failing every 5 s and stops once it works', async () => {
    await failNextSetup(3)

    for (let attempt = 1; attempt <= 3; attempt++) {
      await advance(RETRY_MS - 1)
      expect(amqp.connection.reconnect).toHaveBeenCalledTimes(attempt - 1)
      await advance(1)
      expect(amqp.connection.reconnect).toHaveBeenCalledTimes(attempt)
    }
    // the setup run by the third reconnect is the fourth one, and it works
    await advance(10 * RETRY_MS)
    expect(amqp.connection.reconnect).toHaveBeenCalledTimes(3)
    await deliverDiscovery()
  })

  it('does not ask for a reconnect when the whole connection dropped and came back', async () => {
    amqp.connection.setConnected(false)
    amqp.connection.setConnected(true)
    await advance(0)

    await advance(10 * RETRY_MS)

    expect(amqp.connection.reconnect).not.toHaveBeenCalled()
  })

  it('does not reconnect when the service is stopped while the delay runs', async () => {
    await failNextSetup()
    await consumer!.stop()

    await advance(10 * RETRY_MS)

    expect(amqp.connection.reconnect).not.toHaveBeenCalled()
  })
})
