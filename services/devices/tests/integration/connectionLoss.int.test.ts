import type { FullDeviceDTO } from '@home-on/devices-contract/devices'
import drizzle, { sql } from '@home-on/drizzle'
import { drainBodies, killContainer, startContainer } from '@home-on/test-helpers'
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
import { relations } from '../../src/db/relations/index.js'
import { start } from '../../src/server.js'
import {
  connectTestAmqp,
  DEAD_LETTER_QUEUE,
  DISCOVERY_QUEUE,
  publishDiscovery,
} from '../setup/amqpClient.js'

// The connection dies while the upsert's transaction holds it, which an idle connection or one that
// is still being opened does not show. A lock held by the test keeps the upsert in progress.

const testEnv = inject('testEnv')

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel
// a database client of the test's own, because the service's connection is the one that dies
let testDb: ReturnType<typeof connectTestDb>

const connectTestDb = () => {
  const db = drizzle('devices', relations)
  // killing Postgres also ends these connections
  db.$client.on('error', () => {})
  db.$client.on('connect', (client) => client.on('error', () => {}))
  return db
}

/** Locks the devices table until the returned function is called or the connection dies. */
const lockDevices = async () => {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let locked!: () => void
  const isLocked = new Promise<void>((resolve) => (locked = resolve))
  const holding = testDb
    .transaction(async (tx) => {
      await tx.execute(sql`lock table devices in access exclusive mode`)
      locked()
      await released
    })
    .catch(() => {})
  await isLocked
  return async () => {
    release()
    await holding
  }
}

/** The Postgres process that serves the upsert, once it waits for the lock. */
const waitForBlockedUpsert = () =>
  vi.waitFor(
    async () => {
      const { rows } = await testDb.execute<{ pid: number }>(
        sql`select pid from pg_stat_activity
            where wait_event_type = 'Lock' and query like 'insert into "devices"%'`,
      )
      expect(rows).toHaveLength(1)
      return rows[0].pid
    },
    { timeout: 10_000, interval: 50 },
  )

const waitForStored = (deviceId: string) =>
  vi.waitFor(
    async () => {
      const res = await fetch(`http://localhost:${app!.port}/discovery/devices`)
      const devices: FullDeviceDTO[] = await res.json()
      expect(devices.map(({ id }) => id)).toEqual([deviceId])
    },
    { timeout: 40_000, interval: 250 },
  )

const event = (deviceId: string) => ({ device_id: deviceId, name: 'Device', components: [] })

describe('devices when its database connection dies during an upsert', () => {
  beforeAll(async () => {
    amqp = await connectTestAmqp()
  })

  beforeEach(async () => {
    testDb = connectTestDb()
    app = await start(0)
  })

  afterEach(async () => {
    await app?.stop()
    app = undefined
    await testDb.$client.end()
  })

  afterAll(async () => {
    await amqp.close()
  })

  // a message that is stored but not acked would come back once the service lets go of its channel
  const expectAcked = async () => {
    await app!.stop()
    app = undefined
    expect(await drainBodies(amqp, DISCOVERY_QUEUE)).toEqual([])
    expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
  }

  it('retries and acks the discovery after Postgres ended the connection', async () => {
    const unlock = await lockDevices()
    try {
      await publishDiscovery(amqp, event('kitchen'))
      const pid = await waitForBlockedUpsert()
      await testDb.execute(sql`select pg_terminate_backend(${pid})`)
    } finally {
      await unlock()
    }

    await waitForStored('kitchen')
    await expectAcked()
  }, 60_000)

  it('retries and acks the discovery after Postgres was killed', async () => {
    const unlock = await lockDevices()
    try {
      await publishDiscovery(amqp, event('hallway'))
      await waitForBlockedUpsert()
      await killContainer(testEnv.POSTGRES_CONTAINER_ID)
    } finally {
      await startContainer(testEnv.POSTGRES_CONTAINER_ID)
      await unlock()
    }

    await waitForStored('hallway')
    await expectAcked()
  }, 90_000)
})
