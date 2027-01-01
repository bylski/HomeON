import type { ComponentCommandEvent } from '@home-on/generated/events'
import type { ChannelModel } from 'amqplib'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest'
import { restartContainer } from '@home-on/test-helpers'
import { createVirtualDevice, firmwareDiscovery } from '@home-on/virtual-device'
import { start } from '../../src/server.js'
import { connectTestAmqp, EXCHANGE } from '../setup/amqpClient.js'

const testEnv = inject('testEnv')
const brokerUrl = `mqtt://${testEnv.ENV_MQTT_HOST}:${testEnv.ENV_MQTT_PORT}`

const KEY = 'v1.commands.lamp.led.switch'
const HEADERS = { device_id: 'lamp', component_id: 'led', command: 'switch' }

let app: Awaited<ReturnType<typeof start>> | undefined
let device: Awaited<ReturnType<typeof createVirtualDevice>>
let received: ComponentCommandEvent[]

/** publishes with a confirm, on a connection of its own, and retries while the broker is down */
const sendCommand = async (command: ComponentCommandEvent) => {
  await vi.waitFor(
    async () => {
      const connection: ChannelModel = await connectTestAmqp()
      try {
        const channel = await connection.createConfirmChannel()
        // a missing exchange closes the channel, and waitForConfirms reports it for the retry
        channel.on('error', () => {})
        channel.publish(EXCHANGE, KEY, Buffer.from(JSON.stringify(command)), {
          persistent: true,
          contentType: 'application/json',
          headers: HEADERS,
        })
        await channel.waitForConfirms()
      } finally {
        await connection.close().catch(() => {})
      }
    },
    { timeout: 40_000, interval: 500 },
  )
}

describe('the bridge when RabbitMQ restarts', () => {
  beforeAll(async () => {
    app = await start(0)
  })

  beforeEach(async () => {
    received = []
    device = await createVirtualDevice({ brokerUrl, discovery: firmwareDiscovery('lamp') })
    await device.onCommand('led', 'switch', (event) => received.push(event))
  })

  afterEach(async () => {
    await device.disconnect()
  })

  afterAll(async () => {
    await app?.stop()
  })

  it('still delivers a command published after the broker restarted', async () => {
    // the first command proves the bridge consumed before the restart
    await sendCommand({ timestamp: 1, command: 'switch', value: 'ON' })
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000, interval: 100 })

    await restartContainer(testEnv.RABBITMQ_CONTAINER_ID)
    const after: ComponentCommandEvent = { timestamp: 2, command: 'switch', value: 'OFF' }
    await sendCommand(after)

    // the command waits at most 30 s in the queue, so the bridge must be back before that
    await vi.waitFor(() => expect(received).toContainEqual(after), {
      timeout: 30_000,
      interval: 200,
    })
  }, 90_000)

  it('answers /health 200 again once it is connected again', async () => {
    const health = async () => (await fetch(`http://localhost:${app!.port}/health`)).status
    await vi.waitFor(async () => expect(await health()).toBe(200), {
      timeout: 30_000,
      interval: 500,
    })

    await restartContainer(testEnv.RABBITMQ_CONTAINER_ID)

    await vi.waitFor(async () => expect(await health()).toBe(200), {
      timeout: 30_000,
      interval: 500,
    })
  }, 90_000)
})

// Pins the recovery the bridge gets from its libraries: a channel that RabbitMQ closes while the
// connection stays up is not replaced by the connection manager itself. It recovers because
// amqplib rethrows the unhandled error of the raw channel, which drops the connection, and the
// manager then reconnects. A listener for that error on the raw channel would break the recovery.
describe('the bridge when RabbitMQ closes only its channel', () => {
  beforeAll(async () => {
    app = await start(0)
  })

  beforeEach(async () => {
    received = []
    device = await createVirtualDevice({ brokerUrl, discovery: firmwareDiscovery('lamp') })
    await device.onCommand('led', 'switch', (event) => received.push(event))
  })

  afterEach(async () => {
    await device.disconnect()
  })

  afterAll(async () => {
    await app?.stop()
  })

  it('delivers commands again after RabbitMQ closed its publishing channel', async () => {
    await sendCommand({ timestamp: 1, command: 'switch', value: 'ON' })
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000, interval: 100 })

    // publishing to a missing exchange makes RabbitMQ close the publishing channel, which is also
    // the command channel, while the connection stays up
    const connection = await connectTestAmqp()
    try {
      const channel = await connection.createChannel()
      await channel.deleteExchange(EXCHANGE)
      await channel.close()
    } finally {
      await connection.close().catch(() => {})
    }
    await device.sendTelemetry({ id: 'dist', metric: 'distance', value: 12, unit: 'cm' })

    // the bridge declares the exchange and the binding again once it is back
    const after: ComponentCommandEvent = { timestamp: 2, command: 'switch', value: 'OFF' }
    await sendCommand(after)
    await vi.waitFor(() => expect(received).toContainEqual(after), {
      timeout: 30_000,
      interval: 200,
    })
  }, 90_000)
})
