import type { FullDeviceDTO } from '@home-on/devices-contract/devices'
import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { drainBodies } from '@home-on/test-helpers'
import type { ChannelModel } from 'amqplib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { start } from '../../src/server.js'
import {
  connectTestAmqp,
  DEAD_LETTER_QUEUE,
  DISCOVERY_QUEUE,
  EXCHANGE,
  publishDiscovery,
  publishRawDiscovery,
  readyCount,
} from '../setup/amqpClient.js'

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel

const getDevices = async (): Promise<FullDeviceDTO[]> => {
  const res = await fetch(`http://localhost:${app!.port}/discovery/devices`)
  return res.json()
}

/** polls the REST API until the device shows up and matches the given expectation */
const waitForDevice = (deviceId: string, check: (device: FullDeviceDTO) => void = () => {}) =>
  vi.waitFor(
    async () => {
      const device = (await getDevices()).find(({ id }) => id === deviceId)
      expect(device).toBeDefined()
      check(device!)
      return device!
    },
    { timeout: 5000, interval: 100 },
  )

const waitForDeadLetters = async (count: number) => {
  const received: string[] = []
  await vi.waitFor(
    async () => {
      received.push(...(await drainBodies(amqp, DEAD_LETTER_QUEUE)))
      expect(received).toHaveLength(count)
    },
    { timeout: 5000, interval: 100 },
  )
  return received
}

// every table has rows and every optional column is filled, so a replay is compared in full
const sensorDevice = (deviceId: string, name = 'Sensor device'): DeviceDiscoveryEvent => ({
  device_id: deviceId,
  name,
  components: [
    {
      id: 'ultrasonic_sensor',
      name: 'Distance sensor',
      type: 'SENSOR',
      metrics: [
        {
          metric_id: `${deviceId}_distance`,
          name: 'Distance',
          metric: 'distance',
          unit: 'cm',
          min_value: 0,
          max_value: 400,
        },
      ],
      commands: [
        {
          command_id: `${deviceId}_calibrate`,
          name: 'Calibrate',
          command: 'CALIBRATE',
          command_topic: '/ultrasonic_sensor/calibrate',
          allowed_values: ['FAST', 'SLOW'],
          min_value: 1,
          max_value: 5,
          description: 'Calibrates the sensor',
        },
      ],
    },
  ],
})

// the topology tests start the service themselves, after removing what it must declare
const deleteTopology = async () => {
  const channel = await amqp.createChannel()
  await channel.deleteQueue(DISCOVERY_QUEUE)
  await channel.deleteQueue(DEAD_LETTER_QUEUE)
  await channel.deleteExchange('home-on.dead-letter')
  await channel.deleteExchange(EXCHANGE)
  await channel.close()
}

describe('devices discovery consumer', () => {
  beforeAll(async () => {
    amqp = await connectTestAmqp()
  })

  beforeEach(async () => {
    app = await start(0)
  })

  afterEach(async () => {
    await app?.stop()
    app = undefined
  })

  afterAll(async () => {
    await amqp.close()
  })

  it('saves a discovery from its queue and returns it over REST', async () => {
    await publishDiscovery(amqp, sensorDevice('kitchen', 'Kitchen sensor'))

    const device = await waitForDevice('kitchen')
    expect(device.name).toBe('Kitchen sensor')
    expect(device.components).toHaveLength(1)
    expect(device.components[0].metricsMetadata).toHaveLength(1)
    expect(device.components[0].commandsMetadata).toHaveLength(1)
  })

  it('updates a known device instead of duplicating it when it is rediscovered', async () => {
    await publishDiscovery(amqp, sensorDevice('kitchen', 'Old name'))
    await waitForDevice('kitchen')

    await publishDiscovery(amqp, sensorDevice('kitchen', 'New name'))

    await waitForDevice('kitchen', (device) => expect(device.name).toBe('New name'))
    const devices = await getDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0].components).toHaveLength(1)
  })

  it('only receives discovery messages on the discovery queue', async () => {
    const channel = await amqp.createChannel()
    channel.publish(EXCHANGE, 'v1.telemetry.kitchen.ultrasonic_sensor', Buffer.from('{}'))
    await channel.close()
    await publishDiscovery(amqp, sensorDevice('kitchen'))

    await waitForDevice('kitchen')
    expect(await getDevices()).toHaveLength(1)
    expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
  })

  describe('replayed discovery', () => {
    // xmin is the id of the transaction that last wrote a row, so it moves on every rewrite
    const readXmins = async () => {
      const { default: db } = await import('../../src/db/index.js')
      const { sql } = await import('@home-on/drizzle')
      const xmins: Record<string, string[]> = {}
      for (const table of ['devices', 'components', 'metrics_metadata', 'commands_metadata']) {
        const { rows } = await db.execute<{ xmin: string }>(
          sql`select xmin::text as xmin from ${sql.identifier(table)} order by 1`,
        )
        xmins[table] = rows.map((row) => row.xmin)
        expect(xmins[table].length).toBeGreaterThan(0)
      }
      return xmins
    }

    it('leaves one device and rewrites no row', async () => {
      const event = sensorDevice('kitchen')
      await publishDiscovery(amqp, event)
      await waitForDevice('kitchen')
      const before = await readXmins()

      await publishDiscovery(amqp, event)
      // the queue is processed in order, so once the marker is stored the replay was handled
      await publishDiscovery(amqp, sensorDevice('marker'))
      await waitForDevice('marker')

      const devices = await getDevices()
      expect(devices.filter(({ id }) => id === 'kitchen')).toHaveLength(1)
      const after = await readXmins()
      // the marker adds rows of its own, so compare only the rows that existed before
      for (const [table, xmins] of Object.entries(before)) {
        for (const xmin of xmins) {
          expect(after[table]).toContain(xmin)
        }
      }
      expect(await readyCount(amqp, DISCOVERY_QUEUE)).toBe(0)
      expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
    })
  })

  it('stores a discovery published while the service was stopped', async () => {
    // the queue exists because the service has started once in this test
    await app!.stop()
    await publishDiscovery(amqp, sensorDevice('kitchen'))

    app = await start(0)

    await waitForDevice('kitchen')
  })

  describe('failures', () => {
    it('dead-letters a message that is not JSON and keeps handling later ones', async () => {
      await publishRawDiscovery(amqp, 'broken', 'not json')
      await publishDiscovery(amqp, sensorDevice('kitchen'))

      await waitForDevice('kitchen')
      expect(await waitForDeadLetters(1)).toEqual(['not json'])
      expect(await getDevices()).toHaveLength(1)
    })

    it('dead-letters a message whose rows the database rejects', async () => {
      // the name column holds 100 characters at most
      const rejected = JSON.stringify(sensorDevice('long', 'x'.repeat(101)))
      await publishRawDiscovery(amqp, 'long', rejected)
      await publishDiscovery(amqp, sensorDevice('kitchen'))

      await waitForDevice('kitchen')
      expect(await waitForDeadLetters(1)).toEqual([rejected])
      expect((await getDevices()).map(({ id }) => id)).toEqual(['kitchen'])
    })

    it('dead-letters a rejected message whose name reads like a lost connection', async () => {
      const name = `Connection terminated unexpectedly ${'x'.repeat(100)}`
      const rejected = JSON.stringify(sensorDevice('long', name))
      await publishRawDiscovery(amqp, 'long', rejected)
      await publishDiscovery(amqp, sensorDevice('kitchen'))

      await waitForDevice('kitchen')
      expect(await waitForDeadLetters(1)).toEqual([rejected])
    })

    it('does not redeliver a dead-lettered message', async () => {
      await publishRawDiscovery(amqp, 'broken', 'not json')
      await waitForDeadLetters(1)

      // a redelivery would be dead-lettered again, so a later message is the point to look from
      await publishDiscovery(amqp, sensorDevice('kitchen'))
      await waitForDevice('kitchen')
      await vi.waitFor(async () => expect(await readyCount(amqp, DISCOVERY_QUEUE)).toBe(0))
      expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
    })
  })

  describe('topology', () => {
    it('has declared its exchanges and queues once start resolves', async () => {
      await app!.stop()
      app = undefined
      await deleteTopology()

      app = await start(0)

      // passive checks fail when the entity is missing
      const channel = await amqp.createChannel()
      await channel.checkExchange(EXCHANGE)
      await channel.checkExchange('home-on.dead-letter')
      await channel.checkQueue(DEAD_LETTER_QUEUE)
      await channel.checkQueue(DISCOVERY_QUEUE)
      await channel.close()
      expect((await fetch(`http://localhost:${app.port}/discovery/devices`)).ok).toBe(true)
    })

    it('declares its queue with a dead-letter exchange so rejected messages are kept', async () => {
      await app!.stop()
      app = undefined
      await deleteTopology()
      app = await start(0)

      // a queue declared without the dead-letter exchange argument would be rejected as different
      const channel = await amqp.createChannel()
      channel.on('error', () => {})
      await expect(channel.assertQueue(DISCOVERY_QUEUE, { durable: true })).rejects.toThrow()

      // the argument takes effect: a rejected message ends up in the dead-letter queue
      await publishRawDiscovery(amqp, 'broken', 'not json')
      expect(await waitForDeadLetters(1)).toEqual(['not json'])
    })
  })
})
