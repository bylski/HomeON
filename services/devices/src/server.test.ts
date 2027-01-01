import type { EventEmitter as EventEmitterType } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { start } from './server.js'

// `start()` is tested with the AMQP library replaced by a fake that behaves like
// amqp-connection-manager: a setup that throws is only reported as an 'error' event, the raw channel
// stays open, and waitForConnect() still resolves. Nothing else of the service is real except the
// HTTP app, so a listening port is the only sign of "healthy".

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@home-on/logger/index', () => ({ buildLogger: () => logger }))

vi.mock('./discovery/index.js', async () => {
  const { Router } = await import('express')
  return { router: Router(), handleDiscovery: vi.fn(async () => undefined) }
})

vi.mock('./db/readiness.js', () => ({ waitForDatabase: vi.fn(async () => undefined) }))

const amqp = vi.hoisted(() => ({
  // how many of the next runs of the setups fail on a channel that stays open
  failSetupsKeepOpen: 0,
  reconnect: undefined as unknown as { mock: { calls: unknown[] } },
}))

vi.mock('@home-on/amqp', async () => {
  const { EventEmitter } = await import('node:events')
  type Fn = (...args: never[]) => unknown

  const createRawChannel = (failing: boolean) =>
    Object.assign(new EventEmitter(), {
      assertQueue: vi.fn(async (queue: string) => {
        if (failing) throw new Error('setup failed')
        return { queue }
      }),
      bindQueue: vi.fn(async () => undefined),
      prefetch: vi.fn(async () => undefined),
      consume: vi.fn(async () => ({ consumerTag: 'tag' })),
      cancel: vi.fn(async () => undefined),
      ack: vi.fn(),
      reject: vi.fn(),
    })

  const createWrapper = (
    connection: EventEmitterType & { runners: (() => Promise<void>)[] },
    options?: { setup?: Fn },
  ) => {
    const setups: Fn[] = options?.setup ? [options.setup] : []
    const consumers: { queue: string; onMessage: Fn; options: unknown }[] = []
    let channel: ReturnType<typeof createRawChannel> | undefined

    const wrapper = Object.assign(new EventEmitter(), {
      addSetup: vi.fn(async (setup: Fn) => {
        setups.push(setup)
        await ready
        if (channel) await (setup as (c: unknown) => unknown)(channel)
      }),
      // like the library: resolves once the first run of the setups is over, failed or not
      waitForConnect: vi.fn(async () => ready),
      consume: vi.fn(async (queue: string, onMessage: Fn, options: unknown = {}) => {
        await ready
        consumers.push({ queue, onMessage, options })
        return { consumerTag: 'tag' }
      }),
      cancel: vi.fn(async () => undefined),
      cancelAll: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    })

    const runSetups = async () => {
      const failing = amqp.failSetupsKeepOpen > 0
      if (failing) amqp.failSetupsKeepOpen -= 1
      const raw = createRawChannel(failing)
      channel = raw
      for (const setup of [...setups]) {
        try {
          await (setup as (c: unknown) => unknown)(raw)
        } catch (error) {
          // the channel stays open: the failed setup is only reported
          wrapper.emit('error', error)
        }
      }
    }
    const ready: Promise<void> = Promise.resolve().then(runSetups)
    connection.runners.push(runSetups)
    return wrapper
  }

  return {
    EXCHANGE_NAME: 'home-on',
    DEAD_LETTER_EXCHANGE_NAME: 'home-on.dead-letter',
    declareDeadLetterTopology: vi.fn(async () => undefined),
    connectAmqp: vi.fn(() => {
      const runners: (() => Promise<void>)[] = []
      const connection = Object.assign(new EventEmitter(), {
        runners,
        isConnected: () => true,
        createChannel: vi.fn((options?: { setup?: Fn }) => createWrapper(connection, options)),
        close: vi.fn(async () => undefined),
        // drops the connection and connects again, which runs every setup on a fresh channel
        reconnect: vi.fn(async () => {
          for (const run of runners) await run()
        }),
      })
      amqp.reconnect = connection.reconnect as never
      return connection
    }),
  }
})

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

/** whether something accepts connections on the port; no timers, so fake ones do not matter */
const listens = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

describe('start', () => {
  const RETRY_MS = 5000
  let port: number
  let stopApp: (() => Promise<void>) | undefined

  beforeEach(async () => {
    process.env.ENV_AMQP_URL = 'amqp://fake'
    amqp.failSetupsKeepOpen = 0
    port = await freePort()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })

  afterEach(async () => {
    await stopApp?.()
    stopApp = undefined
    vi.useRealTimers()
  })

  it('listens straight away when the setup works', async () => {
    const app = await start(port)
    stopApp = app.stop

    expect(await listens(port)).toBe(true)
  })

  it('opens its HTTP port only once a setup has succeeded, after the 5 s reconnect', async () => {
    // our own setup throws while the channel stays open, so the library still reports it connected
    amqp.failSetupsKeepOpen = 1
    let app: Awaited<ReturnType<typeof start>> | undefined
    const starting = start(port).then((started) => (app = started))
    stopApp = async () => {
      await starting.catch(() => undefined)
      await app?.stop()
    }

    await vi.advanceTimersByTimeAsync(RETRY_MS - 1)
    await flush()
    expect(app).toBeUndefined()
    expect(await listens(port)).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await starting

    expect(amqp.reconnect.mock.calls).toHaveLength(1)
    expect(await listens(port)).toBe(true)
  })

  it('keeps its port closed while every setup keeps failing', async () => {
    amqp.failSetupsKeepOpen = 3
    let app: Awaited<ReturnType<typeof start>> | undefined
    const starting = start(port).then((started) => (app = started))
    stopApp = async () => {
      // the fourth setup works, so the pending start can finish and be stopped
      await vi.advanceTimersByTimeAsync(4 * RETRY_MS)
      await starting.catch(() => undefined)
      await app?.stop()
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      await vi.advanceTimersByTimeAsync(RETRY_MS)
      await flush()
      expect(app).toBeUndefined()
      expect(await listens(port)).toBe(false)
    }
  })
})
