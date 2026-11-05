import type { ComponentCommandEvent, ComponentTelemetryEvent } from '@home-on/generated/events'
import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { start } from './server.js'

// The bridge is tested through `start()` with both client libraries replaced by fakes: MQTT
// messages are pushed in as if Mosquitto delivered them, and everything the bridge hands to
// the AMQP channel is recorded. Nothing here depends on how the bridge is split into modules.

type Fn = (...args: never[]) => unknown

type FakeEmitter = {
  on: Fn
  emit: (event: string, ...args: unknown[]) => boolean
}

type FakeMqttClient = FakeEmitter & {
  connected: boolean
  publish: Fn
  publishAsync: Fn
  subscribed: string[]
  setConnected: (connected: boolean) => void
}

type FakeAmqpConnection = FakeEmitter & {
  setConnected: (connected: boolean) => void
  isConnected: () => boolean
}

type FakeDelivery = {
  content: Buffer
  fields: { routingKey: string; exchange: string; deliveryTag: number; redelivered: boolean }
  properties: { headers: Record<string, unknown> }
}

type AmqpCalls = {
  consumers: {
    queue: string
    callback: (message: FakeDelivery | null) => unknown
    cancelled: boolean
    channel: number
  }[]
  prefetches: number[]
  // what the last `prefetch` call set on each raw channel, by channel number
  channelPrefetch: Record<number, { count: number; global: boolean }>
  // messages handed to a consumer and not settled yet, like the broker's unacked messages
  inFlight: Map<FakeDelivery, { channel: number; consumer: number }>
  // `channel` numbers the raw channels in creation order, a reconnect creates a fresh one
  queues: { name: string; options: Record<string, unknown>; channel: number }[]
  bindings: { queue: string; exchange: string; pattern: string; channel: number }[]
  acked: FakeDelivery[]
  // a rejection with requeue turned off is how a message reaches the queue's dead-letter exchange
  rejected: { message: FakeDelivery; requeue: boolean }[]
}

const h = vi.hoisted(() => ({
  mqtt: undefined as unknown as FakeMqttClient,
  amqp: undefined as unknown as FakeAmqpConnection,
  rawChannels: [] as FakeEmitter[],
  // the setup functions of every channel wrapper, re-run on each reconnect like the library does
  setups: [] as ((channel: unknown) => unknown)[],
  // how many of the next `consume` calls reject
  failConsumes: 0,
  // what the bridge does on its AMQP channels, recorded for the command tests
  amqpCalls: undefined as unknown as AmqpCalls,
  // shared by every channel wrapper, so tests do not care which one the bridge publishes on
  publish: undefined as unknown as ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@home-on/logger/index', () => ({ buildLogger: () => h.logger }))

/** unknown methods become async no-ops, so the bridge may call any part of the library API */
const lenient = <T extends object>(target: T): T =>
  new Proxy(target, {
    get: (obj, prop, receiver) => {
      if (prop in obj || typeof prop === 'symbol' || prop === 'then') {
        return Reflect.get(obj, prop, receiver)
      }
      const fn = vi.fn(async () => ({}))
      Reflect.set(obj, prop, fn)
      return fn
    },
  })

vi.mock('mqtt', async () => {
  const { EventEmitter } = await import('node:events')

  const createClient = () => {
    const emitter = new EventEmitter()
    const topicsOf = (arg: unknown): string[] =>
      typeof arg === 'string' ? [arg] : Array.isArray(arg) ? arg : Object.keys(arg as object)
    const record = (arg: unknown, ...rest: unknown[]) => {
      client.subscribed.push(...topicsOf(arg))
      const callback = rest.find((item) => typeof item === 'function') as Fn | undefined
      callback?.(...([null, []] as never[]))
      return client
    }
    const client = lenient(
      Object.assign(emitter, {
        connected: false,
        subscribed: [] as string[],
        subscribe: vi.fn(record),
        subscribeAsync: vi.fn(async (arg: unknown) => {
          record(arg)
          return []
        }),
        unsubscribe: vi.fn((_topic: unknown, ...rest: unknown[]) => {
          ;(rest.find((item) => typeof item === 'function') as Fn | undefined)?.()
          return client
        }),
        unsubscribeAsync: vi.fn(async () => undefined),
        publish: vi.fn(),
        publishAsync: vi.fn(async () => undefined),
        end: vi.fn((...args: unknown[]) => {
          ;(args.find((item) => typeof item === 'function') as Fn | undefined)?.()
          return client
        }),
        endAsync: vi.fn(async () => undefined),
        setConnected(connected: boolean) {
          client.connected = connected
          if (connected) {
            emitter.emit('connect', {})
          } else {
            emitter.emit('close')
            emitter.emit('offline')
          }
        },
      }),
    )
    h.mqtt = client
    // the real client connects after connect() returns
    setTimeout(() => client.setConnected(true), 0)
    return client
  }

  return {
    connect: vi.fn(createClient),
    connectAsync: vi.fn(async () => createClient()),
    ErrorWithReasonCode: class {},
  }
})

vi.mock('@home-on/amqp', async () => {
  const { EventEmitter } = await import('node:events')

  const createRawChannel = () => {
    const calls = h.amqpCalls
    const id = h.rawChannels.length
    const reject = (message: FakeDelivery, requeue = true) => {
      calls.inFlight.delete(message)
      calls.rejected.push({ message, requeue })
    }
    const channel = lenient(
      Object.assign(new EventEmitter(), {
        prefetch: vi.fn(async (count: number, global = false) => {
          calls.prefetches.push(count)
          calls.channelPrefetch[id] = { count, global }
        }),
        assertQueue: vi.fn(async (name: string, options: Record<string, unknown> = {}) => {
          calls.queues.push({ name, options, channel: id })
          return { queue: name }
        }),
        bindQueue: vi.fn(async (queue: string, exchange: string, pattern: string) => {
          calls.bindings.push({ queue, exchange, pattern, channel: id })
        }),
        consume: vi.fn(async (queue: string, callback: never) => {
          if (h.failConsumes > 0) {
            h.failConsumes -= 1
            throw new Error('consume failed')
          }
          calls.consumers.push({ queue, callback, cancelled: false, channel: id })
          return { consumerTag: `tag-${calls.consumers.length}` }
        }),
        cancel: vi.fn(async (tag: string) => {
          const consumer = calls.consumers[Number(tag.replace('tag-', '')) - 1]
          if (consumer) consumer.cancelled = true
        }),
        ack: vi.fn((message: FakeDelivery) => {
          calls.inFlight.delete(message)
          calls.acked.push(message)
        }),
        nack: vi.fn((message: FakeDelivery, _allUpTo?: boolean, requeue = true) =>
          reject(message, requeue),
        ),
        reject: vi.fn(reject),
      }),
    )
    h.rawChannels.push(channel as unknown as FakeEmitter)
    return channel
  }

  const createWrapper = (options?: { setup?: (channel: unknown) => unknown }) => {
    const wrapper = lenient(
      Object.assign(new EventEmitter(), {
        publish: (...args: unknown[]) => h.publish(...args),
        addSetup: vi.fn(async (setup: (channel: unknown) => unknown) => {
          h.setups.push(setup)
          return setup(createRawChannel())
        }),
        waitForConnect: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        // the library's channel wrapper can ack and cancel too
        ack: vi.fn((message: FakeDelivery) => {
          h.amqpCalls.inFlight.delete(message)
          h.amqpCalls.acked.push(message)
        }),
        nack: vi.fn((message: FakeDelivery, _allUpTo?: boolean, requeue = true) => {
          h.amqpCalls.inFlight.delete(message)
          h.amqpCalls.rejected.push({ message, requeue })
        }),
        cancelAll: vi.fn(async () => {
          h.amqpCalls.consumers.forEach((consumer) => (consumer.cancelled = true))
        }),
      }),
    )
    if (options?.setup) {
      const setup = options.setup
      h.setups.push(setup)
      void Promise.resolve().then(() => setup(createRawChannel()))
    }
    return wrapper
  }

  const createConnection = () => {
    let connected = false
    let connectedBefore = false
    const emitter = new EventEmitter()
    const connection = Object.assign(emitter, {
      isConnected: () => connected,
      createChannel: vi.fn(createWrapper),
      close: vi.fn(async () => undefined),
      connect: vi.fn(async () => undefined),
      setConnected(next: boolean) {
        connected = next
        if (next) {
          emitter.emit('connect', { connection: {}, url: 'amqp://fake' })
          // on every reconnect the library runs each wrapper's setup again on a fresh raw channel
          if (connectedBefore) {
            for (const setup of [...h.setups]) void Promise.resolve(setup(createRawChannel()))
          }
          connectedBefore = true
        } else {
          // the channels die with the connection, and so do their consumers
          h.amqpCalls.consumers.forEach((consumer) => (consumer.cancelled = true))
          // the broker requeues what the dead channels still held
          h.amqpCalls.inFlight.clear()
          emitter.emit('disconnect', { err: new Error('connection lost') })
        }
      },
    })
    h.amqp = connection as unknown as FakeAmqpConnection
    setTimeout(() => connection.setConnected(true), 0)
    return connection
  }

  return {
    EXCHANGE_NAME: 'home-on',
    DEAD_LETTER_EXCHANGE_NAME: 'home-on.dead-letter',
    DEAD_LETTER_QUEUE_NAME: 'dead-letter',
    declareDeadLetterTopology: vi.fn(async () => undefined),
    connectAmqp: vi.fn(createConnection),
  }
})

const DISCOVERY: DeviceDiscoveryEvent = { device_id: 'esp1', name: 'Test device', components: [] }
const TELEMETRY: ComponentTelemetryEvent = { id: 'dist', metric: 'distance', value: 12, unit: 'cm' }
const COMMAND: ComponentCommandEvent = { timestamp: 1, command: 'switch', value: 'ON' }

let app: Awaited<ReturnType<typeof start>>

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** delivers a message the way mqtt.js does: synchronously, with a Buffer payload */
const receive = async (topic: string, payload: unknown) => {
  h.mqtt.emit(
    'message',
    topic,
    Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
    {},
  )
  await flush()
}

const discovery = (deviceId: string): [string, DeviceDiscoveryEvent] => [
  `home-on/v1/discovery/${deviceId}`,
  { ...DISCOVERY, device_id: deviceId },
]

type Published = {
  exchange: string
  routingKey: string
  body: unknown
  options: Record<string, unknown>
}

const bodyOf = (content: unknown) => {
  if (Buffer.isBuffer(content)) return JSON.parse(content.toString())
  if (typeof content === 'string') return JSON.parse(content)
  return content
}

const published = (): Published[] =>
  h.publish.mock.calls.map(([exchange, routingKey, content, options]) => ({
    exchange: exchange as string,
    routingKey: routingKey as string,
    body: bodyOf(content),
    options: (options ?? {}) as Record<string, unknown>,
  }))

const discoverySubscriptions = () =>
  h.mqtt.subscribed.filter((topic) => topic.includes('discovery'))

describe('the bridge', () => {
  beforeEach(async () => {
    h.rawChannels.length = 0
    h.setups.length = 0
    h.failConsumes = 0
    h.amqpCalls = {
      consumers: [],
      prefetches: [],
      channelPrefetch: {},
      inFlight: new Map(),
      queues: [],
      bindings: [],
      acked: [],
      rejected: [],
    }
    h.publish = vi.fn(async () => true)
    Object.assign(process.env, {
      ENV_AMQP_URL: 'amqp://fake',
      ENV_MQTT_HOST: 'localhost',
      ENV_MQTT_PORT: '1883',
      ENV_MQTT_USERNAME: 'test',
      ENV_MQTT_PASSWORD: 'test',
    })
    app = await start(0)
    // both fakes connect on their own; wait until the bridge has seen it
    await vi.waitFor(() => {
      expect(h.mqtt.connected).toBe(true)
      // the bridge is expected to open this connection itself (first test checks it)
      if (h.amqp) expect(h.amqp.isConnected()).toBe(true)
    })
    await flush()
    Object.values(h.logger).forEach((log) => log.mockClear())
  })

  afterEach(async () => {
    vi.useRealTimers()
    await app.stop()
  })

  describe('connections', () => {
    it('connects to RabbitMQ with the url from ENV_AMQP_URL', async () => {
      const { connectAmqp } = await import('@home-on/amqp')
      expect(connectAmqp).toHaveBeenCalledWith('amqp://fake')
    })
  })

  describe('subscriptions', () => {
    it('subscribes to discovery and telemetry only', () => {
      const topics = h.mqtt.subscribed
      expect(topics).toContain('home-on/v1/discovery/#')
      expect(topics).toContain('home-on/v1/telemetry/#')
      for (const topic of topics) {
        expect(topic).not.toContain('commands')
        expect(['#', 'home-on/#', 'home-on/v1/#']).not.toContain(topic)
      }
    })

    it('never forwards a message from a commands topic', async () => {
      await receive('home-on/v1/commands/esp1/led/switch', COMMAND)
      await receive('home-on/v1/commands/esp1/led', COMMAND)
      expect(h.publish).not.toHaveBeenCalled()

      // the pipeline itself still works
      await receive(...discovery('esp1'))
      expect(h.publish).toHaveBeenCalledTimes(1)
    })
  })

  describe('mapping a topic to a routing key and headers', () => {
    it('publishes a discovery to the exchange, persistent, with its ids in headers', async () => {
      const [topic, payload] = discovery('esp1')
      await receive(topic, payload)

      const [message] = published()
      expect(published()).toHaveLength(1)
      expect(message.exchange).toBe('home-on')
      expect(message.routingKey).toBe('v1.discovery.esp1')
      expect(message.body).toEqual(payload)
      expect(message.options).toMatchObject({
        persistent: true,
        mandatory: true,
        timeout: 5000,
        contentType: 'application/json',
        type: 'discovery',
        headers: { device_id: 'esp1' },
      })
      expect(message.options.messageId).toMatch(/^[0-9a-f-]{36}$/)
      expect(message.options.timestamp).toEqual(expect.any(Number))
    })

    it('gives every publish its own message id', async () => {
      await receive(...discovery('esp1'))
      await receive(...discovery('esp1'))

      const [first, second] = published()
      expect(first.options.messageId).not.toBe(second.options.messageId)
    })

    it('publishes a telemetry with the device and the component in headers', async () => {
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)

      const [message] = published()
      expect(message.routingKey).toBe('v1.telemetry.esp1.dist')
      expect(message.body).toEqual(TELEMETRY)
      expect(message.options).toMatchObject({
        contentType: 'application/json',
        type: 'telemetry',
        headers: { device_id: 'esp1', component_id: 'dist' },
      })
    })

    it.each([
      ['a dot in the device id', 'home-on/v1/discovery/es.p1'],
      ['an extra segment', 'home-on/v1/discovery/esp1/extra'],
      ['a missing device id', 'home-on/v1/discovery/'],
      ['a dot in the device id', 'home-on/v1/telemetry/es.p1/dist'],
      ['a dot in the component id', 'home-on/v1/telemetry/esp1/di.st'],
      ['a missing component', 'home-on/v1/telemetry/esp1'],
      ['an empty component', 'home-on/v1/telemetry/esp1/'],
      ['an extra segment', 'home-on/v1/telemetry/esp1/dist/extra'],
    ])('rejects a topic with %s (%s)', async (_what, topic) => {
      const payload = topic.includes('discovery') ? DISCOVERY : TELEMETRY
      await receive(topic, payload)
      expect(h.publish).not.toHaveBeenCalled()

      // the pipeline itself still works
      await receive(...discovery('esp1'))
      expect(h.publish).toHaveBeenCalledTimes(1)
    })
  })

  describe('invalid payloads', () => {
    it.each([
      ['not JSON', 'definitely not json'],
      ['missing required fields', { device_id: 'esp1' }],
      ['carrying an unknown field', { ...DISCOVERY, surprise: true }],
    ])('logs a discovery that is %s and publishes nothing', async (_what, payload) => {
      await receive('home-on/v1/discovery/esp1', payload)

      expect(h.publish).not.toHaveBeenCalled()
      expect(h.logger.error.mock.calls.length + h.logger.warn.mock.calls.length).toBeGreaterThan(0)
      await receive(...discovery('esp1'))
      expect(h.publish).toHaveBeenCalledTimes(1)
    })

    it('logs a telemetry that fails its schema and publishes nothing', async () => {
      await receive('home-on/v1/telemetry/esp1/dist', { id: 'dist' })
      await receive('home-on/v1/telemetry/esp1/dist', 'not json')

      expect(h.publish).not.toHaveBeenCalled()
      expect(h.logger.error.mock.calls.length + h.logger.warn.mock.calls.length).toBeGreaterThan(0)
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)
      expect(h.publish).toHaveBeenCalledTimes(1)
    })
  })

  describe('telemetry while RabbitMQ is unavailable', () => {
    it('publishes telemetry transient and without mandatory', async () => {
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)

      const [message] = published()
      expect(message.options.persistent).toBeFalsy()
      expect(message.options.mandatory).toBeFalsy()
    })

    it('drops telemetry instead of buffering it while the connection is down', async () => {
      h.amqp.setConnected(false)
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)

      h.amqp.setConnected(true)
      await flush()

      expect(h.publish).not.toHaveBeenCalled()
    })

    it('drops telemetry while RabbitMQ blocks publishers, and publishes it again after', async () => {
      // a blocked connection still counts as connected, but the library would buffer the reading
      h.amqp.emit('blocked', 'low on memory')
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)
      expect(h.publish).not.toHaveBeenCalled()

      h.amqp.emit('unblocked')
      await flush()
      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)
      expect(h.publish).toHaveBeenCalledTimes(1)
    })

    it('does not replay discovery because a telemetry publish failed', async () => {
      h.publish.mockRejectedValue(new Error('boom'))
      const before = discoverySubscriptions().length

      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)
      h.amqp.setConnected(false)
      h.amqp.setConnected(true)
      h.amqp.emit('unblocked')
      await flush()

      expect(discoverySubscriptions()).toHaveLength(before)
    })
  })

  describe('replaying discovery', () => {
    // each failure kind is what the bridge sees from the library; a returned message is
    // confirmed by the broker and then reported on the underlying channel
    const failures = {
      'is nacked': async () => {
        h.publish.mockRejectedValueOnce(new Error('message nacked'))
        await receive(...discovery('esp1'))
      },
      'times out': async () => {
        h.publish.mockRejectedValueOnce(new Error('timeout'))
        await receive(...discovery('esp1'))
      },
      'is returned': async () => {
        await receive(...discovery('esp1'))
        for (const channel of h.rawChannels) {
          channel.emit('return', {
            fields: { exchange: 'home-on', routingKey: 'v1.discovery.esp1' },
            properties: { messageId: 'x', headers: { device_id: 'esp1' } },
            content: Buffer.from(JSON.stringify(DISCOVERY)),
          })
        }
        await flush()
      },
    } as const

    const triggers = {
      'the AMQP connection comes back': async () => {
        h.amqp.setConnected(false)
        h.amqp.setConnected(true)
        await flush()
      },
      'RabbitMQ unblocks publishing': async () => {
        h.amqp.emit('unblocked')
        await flush()
      },
      'the retry timer fires on a healthy connection': async () => {
        await vi.advanceTimersByTimeAsync(5000)
      },
    } as const

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    })

    for (const [failure, fail] of Object.entries(failures)) {
      for (const [when, trigger] of Object.entries(triggers)) {
        it(`re-subscribes to discovery when a publish ${failure} and ${when}`, async () => {
          await fail()
          const before = discoverySubscriptions().length

          await trigger()

          expect(discoverySubscriptions().length).toBeGreaterThan(before)
        })
      }
    }

    it('does not re-subscribe when every discovery was confirmed', async () => {
      await receive(...discovery('esp1'))
      expect(h.publish).toHaveBeenCalledTimes(1)
      const before = discoverySubscriptions().length

      h.amqp.setConnected(false)
      h.amqp.setConnected(true)
      h.amqp.emit('unblocked')
      await vi.advanceTimersByTimeAsync(10 * 60_000)

      expect(discoverySubscriptions()).toHaveLength(before)
    })

    it('does not re-subscribe before the first retry delay has passed', async () => {
      h.publish.mockRejectedValueOnce(new Error('nacked'))
      await receive(...discovery('esp1'))
      const before = discoverySubscriptions().length

      await vi.advanceTimersByTimeAsync(4900)
      expect(discoverySubscriptions()).toHaveLength(before)

      await vi.advanceTimersByTimeAsync(200)
      expect(discoverySubscriptions()).toHaveLength(before + 1)
    })

    it('retries on a timer only while the connection is up', async () => {
      h.publish.mockRejectedValueOnce(new Error('nacked'))
      await receive(...discovery('esp1'))
      h.amqp.setConnected(false)
      const before = discoverySubscriptions().length

      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(discoverySubscriptions()).toHaveLength(before)

      h.amqp.setConnected(true)
      await flush()
      expect(discoverySubscriptions().length).toBeGreaterThan(before)
    })

    it('doubles the retry delay from 5 s up to 5 minutes', async () => {
      h.publish.mockRejectedValue(new Error('still down'))
      await receive(...discovery('esp1'))

      for (const delay of [5, 10, 20, 40, 80, 160, 300, 300]) {
        const before = discoverySubscriptions().length

        await vi.advanceTimersByTimeAsync(delay * 1000 - 100)
        expect(discoverySubscriptions()).toHaveLength(before)

        await vi.advanceTimersByTimeAsync(100)
        expect(discoverySubscriptions()).toHaveLength(before + 1)

        // Mosquitto answers the new subscription with the retained discovery, which fails again
        await receive(...discovery('esp1'))
      }
    })
  })

  describe('unconfirmed discovery publishes', () => {
    beforeEach(() => {
      // never confirmed, so each publish stays unconfirmed
      h.publish.mockImplementation(() => new Promise(() => {}))
    })

    it('publishes up to 100 unconfirmed discoveries without counting a failure', async () => {
      for (let i = 0; i < 100; i++) {
        await receive(...discovery(`device${i}`))
      }
      const before = discoverySubscriptions().length

      h.amqp.emit('unblocked')
      await flush()

      expect(h.publish).toHaveBeenCalledTimes(100)
      expect(discoverySubscriptions()).toHaveLength(before)
    })

    it('counts the 101st unconfirmed discovery as failed and replays it later', async () => {
      for (let i = 0; i < 100; i++) {
        await receive(...discovery(`device${i}`))
      }
      await receive(...discovery('device100'))
      const before = discoverySubscriptions().length

      h.amqp.emit('unblocked')
      await flush()

      expect(h.publish).toHaveBeenCalledTimes(100)
      expect(discoverySubscriptions().length).toBeGreaterThan(before)
    })
  })

  describe('unconfirmed telemetry publishes', () => {
    it('drops the 101st telemetry reading while 100 are waiting', async () => {
      h.publish.mockImplementation(() => new Promise(() => {}))
      for (let i = 0; i < 100; i++) {
        await receive(`home-on/v1/telemetry/esp1/c${i}`, TELEMETRY)
      }
      expect(h.publish).toHaveBeenCalledTimes(100)

      await receive('home-on/v1/telemetry/esp1/dist', TELEMETRY)

      expect(h.publish).toHaveBeenCalledTimes(100)
    })
  })

  describe('commands from RabbitMQ', () => {
    const COMMAND_QUEUE = 'device-ingest.commands'
    const KEY = 'v1.commands.esp1.led.switch'
    const TOPIC = 'home-on/v1/commands/esp1/led/switch'
    const HEADERS = { device_id: 'esp1', component_id: 'led', command: 'switch' }

    type MqttPublish = {
      topic: string
      body: unknown
      options: Record<string, unknown>
      finish: () => void
    }
    let mqttPublishes: MqttPublish[]
    let deliveryTag = 0

    const activeConsumers = () =>
      h.amqpCalls.consumers.filter(
        (consumer) => consumer.queue === COMMAND_QUEUE && !consumer.cancelled,
      )

    const delivery = (
      routingKey: string,
      content: unknown,
      headers: Record<string, unknown> = HEADERS,
    ): FakeDelivery => ({
      content: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)),
      fields: { routingKey, exchange: 'home-on', deliveryTag: ++deliveryTag, redelivered: false },
      properties: { headers },
    })

    /**
     * RabbitMQ's prefetch rule: a consumer gets a message only while the unacked ones are below
     * the limit, counted per consumer, or per channel when the prefetch was set as global
     */
    const brokerAllows = (consumer: AmqpCalls['consumers'][number]) => {
      const limit = h.amqpCalls.channelPrefetch[consumer.channel]
      if (!limit || limit.count === 0) return true
      const index = h.amqpCalls.consumers.indexOf(consumer)
      const unacked = [...h.amqpCalls.inFlight.values()].filter((entry) =>
        limit.global ? entry.channel === consumer.channel : entry.consumer === index,
      )
      return unacked.length < limit.count
    }

    /**
     * hands a message to the bridge's command consumer, as RabbitMQ would; a message the prefetch
     * does not allow stays in the queue, and false is returned
     */
    const deliver = async (message: FakeDelivery) => {
      const consumer = activeConsumers().at(-1)
      expect(consumer, 'the bridge has no active command consumer').toBeDefined()
      if (!brokerAllows(consumer!)) return false
      h.amqpCalls.inFlight.set(message, {
        channel: consumer!.channel,
        consumer: h.amqpCalls.consumers.indexOf(consumer!),
      })
      void consumer!.callback(message)
      await flush()
      return true
    }

    const isAcked = (message: FakeDelivery) => h.amqpCalls.acked.includes(message)
    // rejecting without requeue sends it to the queue's dead-letter exchange; publishing there
    // itself and acking is the other way to the same result
    const isDeadLettered = (message: FakeDelivery) =>
      h.amqpCalls.rejected.some((entry) => entry.message === message && !entry.requeue) ||
      (isAcked(message) && published().some((entry) => entry.exchange === 'home-on.dead-letter'))

    const finishAll = async () => {
      mqttPublishes.forEach((entry) => entry.finish())
      await flush()
    }

    beforeEach(async () => {
      mqttPublishes = []
      // MQTT publishes stay incomplete until a test finishes them, so the moment of the ack shows
      const record = (topic: string, payload: unknown, options: unknown, done: () => void) => {
        mqttPublishes.push({
          topic,
          body: bodyOf(payload),
          options: (typeof options === 'object' && options ? options : {}) as Record<
            string,
            unknown
          >,
          finish: done,
        })
      }
      h.mqtt.publish = vi.fn((topic: string, payload: unknown, ...rest: unknown[]) => {
        const callback = rest.find((item) => typeof item === 'function') as
          ((err?: Error | null) => void) | undefined
        record(topic, payload, rest[0], () => callback?.(null))
        return h.mqtt
      }) as never
      h.mqtt.publishAsync = vi.fn(
        (topic: string, payload: unknown, options?: unknown) =>
          new Promise<void>((resolve) => record(topic, payload, options, resolve)),
      ) as never
      await flush()
    })

    it('declares its durable queue with the TTL and the dead-letter exchange on every connect', () => {
      const declared = h.amqpCalls.queues.filter((queue) => queue.name === COMMAND_QUEUE)
      expect(declared.length).toBeGreaterThan(0)
      for (const { options } of declared) {
        expect(options).toMatchObject({
          durable: true,
          arguments: { 'x-message-ttl': 30_000, 'x-dead-letter-exchange': 'home-on.dead-letter' },
        })
      }
      expect(h.amqpCalls.bindings).toContainEqual(
        expect.objectContaining({
          queue: COMMAND_QUEUE,
          exchange: 'home-on',
          pattern: 'v1.commands.#',
        }),
      )
    })

    it('declares the queue and its binding again on the fresh channel after AMQP reconnects', async () => {
      const firstNewChannel = h.rawChannels.length

      h.amqp.setConnected(false)
      h.amqp.setConnected(true)
      await flush()

      const declared = h.amqpCalls.queues.filter(
        (queue) => queue.name === COMMAND_QUEUE && queue.channel >= firstNewChannel,
      )
      expect(declared.length).toBeGreaterThan(0)
      expect(declared[0].options).toMatchObject({
        durable: true,
        arguments: { 'x-message-ttl': 30_000, 'x-dead-letter-exchange': 'home-on.dead-letter' },
      })
      expect(
        h.amqpCalls.bindings.filter(
          (binding) => binding.queue === COMMAND_QUEUE && binding.channel >= firstNewChannel,
        ),
      ).not.toHaveLength(0)
    })

    it('runs exactly one consumer, on the fresh channel, when AMQP reconnects while MQTT is up', async () => {
      const firstNewChannel = h.rawChannels.length

      h.amqp.setConnected(false)
      h.amqp.setConnected(true)
      await flush()

      const active = activeConsumers()
      expect(active).toHaveLength(1)
      expect(active[0].channel).toBeGreaterThanOrEqual(firstNewChannel)
    })

    it('consumes its queue with a prefetch of 1', () => {
      expect(activeConsumers()).toHaveLength(1)
      expect(h.amqpCalls.prefetches).toContain(1)
    })

    it('publishes a command to the topic built from the routing key, at QoS 1 without retain', async () => {
      const command: ComponentCommandEvent = { timestamp: 5, command: 'switch', value: 'ON' }
      await deliver(delivery(KEY, command))

      expect(mqttPublishes).toHaveLength(1)
      expect(mqttPublishes[0].topic).toBe(TOPIC)
      expect(mqttPublishes[0].body).toEqual(command)
      expect(mqttPublishes[0].options.qos).toBe(1)
      expect(mqttPublishes[0].options.retain).toBeFalsy()
    })

    it('acks a command only after its MQTT publish has completed', async () => {
      const message = delivery(KEY, COMMAND)
      await deliver(message)
      expect(mqttPublishes).toHaveLength(1)
      expect(isAcked(message)).toBe(false)

      await finishAll()

      expect(isAcked(message)).toBe(true)
      expect(isDeadLettered(message)).toBe(false)
    })

    it('forwards a command that carries no value', async () => {
      await deliver(delivery(KEY, { timestamp: 5, command: 'switch' }))
      expect(mqttPublishes).toHaveLength(1)
    })

    const unacceptable: [string, () => FakeDelivery][] = [
      ['an unknown event segment', () => delivery('v1.telemetry.esp1.led.switch', COMMAND)],
      ['a missing command segment', () => delivery('v1.commands.esp1.led', COMMAND)],
      ['an extra segment', () => delivery('v1.commands.esp1.led.switch.extra', COMMAND)],
      ['an unknown version', () => delivery('v2.commands.esp1.led.switch', COMMAND)],
      ['an empty segment', () => delivery('v1.commands..led.switch', COMMAND)],
      // a slash inside a segment would become a topic level and address another device
      ['a slash inside a segment', () => delivery('v1.commands.a/b.switch', COMMAND, {})],
      [
        'a device header that disagrees with the key',
        () => delivery(KEY, COMMAND, { ...HEADERS, device_id: 'esp2' }),
      ],
      [
        'a component header that disagrees with the key',
        () => delivery(KEY, COMMAND, { ...HEADERS, component_id: 'fan' }),
      ],
      [
        'a command header that disagrees with the key',
        () => delivery(KEY, COMMAND, { ...HEADERS, command: 'dim' }),
      ],
      ['a body that is not JSON', () => delivery(KEY, 'definitely not json')],
      ['a body without required fields', () => delivery(KEY, { value: 'ON' })],
      ['a body with an unknown field', () => delivery(KEY, { ...COMMAND, surprise: true })],
    ]

    it.each(unacceptable)(
      'dead-letters a command with %s and publishes nothing',
      async (_what, build) => {
        const message = build()
        await deliver(message)
        await finishAll()

        expect(mqttPublishes).toHaveLength(0)
        expect(isDeadLettered(message)).toBe(true)
      },
    )

    it('logs the body of a command it dead-letters', async () => {
      await deliver(delivery(KEY, { timestamp: 5, value: 'UNIQUE_BODY_MARKER' }))

      const logged = [...h.logger.error.mock.calls, ...h.logger.warn.mock.calls]
        .flat()
        .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
        .join('\n')
      expect(logged).toContain('UNIQUE_BODY_MARKER')
    })

    it('keeps handling commands after it dead-lettered one', async () => {
      await deliver(delivery(KEY, 'not json'))
      await deliver(delivery(KEY, COMMAND))

      expect(mqttPublishes).toHaveLength(1)
    })

    describe('while MQTT is disconnected', () => {
      it('cancels the command consumer', async () => {
        expect(activeConsumers()).toHaveLength(1)

        h.mqtt.setConnected(false)
        await flush()

        expect(activeConsumers()).toHaveLength(0)
      })

      it('does not start a consumer when AMQP reconnects', async () => {
        expect(activeConsumers()).toHaveLength(1)
        h.mqtt.setConnected(false)
        await flush()

        h.amqp.setConnected(false)
        h.amqp.setConnected(true)
        await flush()

        expect(activeConsumers()).toHaveLength(0)
      })

      it('publishes no command that still arrives', async () => {
        const consumer = activeConsumers().at(-1)!
        h.mqtt.setConnected(false)
        await flush()

        const message = delivery(KEY, COMMAND)
        void consumer.callback(message)
        await flush()

        expect(mqttPublishes).toHaveLength(0)
        // it waits in RabbitMQ, where the TTL still applies
        expect(h.amqpCalls.rejected).toContainEqual({ message, requeue: true })
        expect(isAcked(message)).toBe(false)
      })

      it('lets no second command in flight after MQTT dropped and came back', async () => {
        // the first command waits for its MQTT confirmation while the connection drops
        await deliver(delivery(KEY, COMMAND))
        expect(mqttPublishes).toHaveLength(1)
        h.mqtt.setConnected(false)
        await flush()
        h.mqtt.setConnected(true)
        await flush()

        await deliver(delivery(KEY, COMMAND))
        expect(h.amqpCalls.inFlight.size).toBeLessThanOrEqual(1)

        await finishAll()
        await deliver(delivery(KEY, COMMAND))
        await finishAll()
        expect(h.amqpCalls.inFlight.size).toBeLessThanOrEqual(1)
      })

      it('ends up consuming after a failed attempt to start the consumer', async () => {
        h.mqtt.setConnected(false)
        await flush()
        expect(activeConsumers()).toHaveLength(0)

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        h.failConsumes = 1
        h.mqtt.setConnected(true)
        await flush()
        // however the bridge retries, a minute is plenty
        await vi.advanceTimersByTimeAsync(60_000)

        expect(activeConsumers()).toHaveLength(1)
      })

      it('resumes consuming once MQTT is back', async () => {
        h.mqtt.setConnected(false)
        await flush()
        h.mqtt.setConnected(true)
        await flush()

        expect(activeConsumers()).toHaveLength(1)
        await deliver(delivery(KEY, COMMAND))
        expect(mqttPublishes).toHaveLength(1)
      })
    })
  })

  describe('GET /health', () => {
    const health = async () => (await fetch(`http://localhost:${app.port}/health`)).status

    it('answers 200 while both broker connections are up', async () => {
      expect(await health()).toBe(200)
    })

    it('does not answer 200 while AMQP is down', async () => {
      expect(await health()).toBe(200)
      h.amqp.setConnected(false)
      await flush()

      expect(await health()).not.toBe(200)
    })

    it('does not answer 200 while MQTT is down', async () => {
      expect(await health()).toBe(200)
      h.mqtt.setConnected(false)
      await flush()

      expect(await health()).not.toBe(200)
    })

    it('answers 200 again once both connections are back', async () => {
      h.amqp.setConnected(false)
      h.mqtt.setConnected(false)
      await flush()
      h.amqp.setConnected(true)
      h.mqtt.setConnected(true)
      await flush()

      expect(await health()).toBe(200)
    })
  })
})
