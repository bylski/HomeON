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
  subscribed: string[]
  setConnected: (connected: boolean) => void
}

type FakeAmqpConnection = FakeEmitter & {
  setConnected: (connected: boolean) => void
  isConnected: () => boolean
}

const h = vi.hoisted(() => ({
  mqtt: undefined as unknown as FakeMqttClient,
  amqp: undefined as unknown as FakeAmqpConnection,
  rawChannels: [] as FakeEmitter[],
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
    const channel = lenient(new EventEmitter())
    h.rawChannels.push(channel as unknown as FakeEmitter)
    return channel
  }

  const createWrapper = (options?: { setup?: (channel: unknown) => unknown }) => {
    const wrapper = lenient(
      Object.assign(new EventEmitter(), {
        publish: (...args: unknown[]) => h.publish(...args),
        addSetup: vi.fn(async (setup: (channel: unknown) => unknown) => setup(createRawChannel())),
        waitForConnect: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      }),
    )
    if (options?.setup) {
      void Promise.resolve().then(() => options.setup?.(createRawChannel()))
    }
    return wrapper
  }

  const createConnection = () => {
    let connected = false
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
        } else {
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
