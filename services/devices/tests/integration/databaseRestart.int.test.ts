import type { FullDeviceDTO } from '@home-on/devices-contract/devices'
import { drainBodies, restartContainer, startContainer, stopContainer } from '@home-on/test-helpers'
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
import { start } from '../../src/server.js'
import {
  connectTestAmqp,
  DEAD_LETTER_QUEUE,
  DISCOVERY_QUEUE,
  publishDiscovery,
  readyCount,
} from '../setup/amqpClient.js'

const testEnv = inject('testEnv')

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel

const getDevices = async (): Promise<FullDeviceDTO[]> => {
  const res = await fetch(`http://localhost:${app!.port}/discovery/devices`)
  return res.json()
}

// the REST API fails too while the database is down, so the poll keeps asking
const waitForDevice = (deviceId: string, timeout = 40_000) =>
  vi.waitFor(
    async () => {
      const device = (await getDevices()).find(({ id }) => id === deviceId)
      expect(device).toBeDefined()
      return device!
    },
    { timeout, interval: 250 },
  )

const event = (deviceId: string) => ({
  device_id: deviceId,
  name: `Device ${deviceId}`,
  components: [],
})

describe('devices when Postgres restarts', () => {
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

  it('stores a discovery that was handled while Postgres was down, once it is back', async () => {
    await stopContainer(testEnv.POSTGRES_CONTAINER_ID)
    try {
      await publishDiscovery(amqp, event('kitchen'))
      // the message leaves the ready count once the service holds it unacked, retrying
      await vi.waitFor(async () => expect(await readyCount(amqp, DISCOVERY_QUEUE)).toBe(0), {
        timeout: 10_000,
        interval: 100,
      })
    } finally {
      await startContainer(testEnv.POSTGRES_CONTAINER_ID)
    }

    await waitForDevice('kitchen')
    expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
    const stored = (await getDevices()).filter(({ id }) => id === 'kitchen')
    expect(stored).toHaveLength(1)
  }, 90_000)

  it('stores a discovery published while Postgres restarts', async () => {
    const restarting = restartContainer(testEnv.POSTGRES_CONTAINER_ID)
    try {
      await publishDiscovery(amqp, event('hallway'))
    } finally {
      await restarting
    }

    await waitForDevice('hallway')
    expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
  }, 90_000)

  it('keeps handling discoveries after Postgres came back', async () => {
    await restartContainer(testEnv.POSTGRES_CONTAINER_ID)

    await publishDiscovery(amqp, event('garage'))

    await waitForDevice('garage')
  }, 90_000)
})
