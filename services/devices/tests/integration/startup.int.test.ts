import { createServer, type Server, type Socket } from 'node:net'
import path from 'node:path'
import type { FullDeviceDTO } from '@home-on/devices-contract/devices'
import drizzle, { migrate, sql } from '@home-on/drizzle'
import { drainBodies } from '@home-on/test-helpers'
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
  readyCount,
} from '../setup/amqpClient.js'

const testEnv = inject('testEnv')

type Statement = ReturnType<typeof sql>

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel

/**
 * Runs statements in the server's maintenance database on a connection of their own, so they work
 * while the service's database is missing or refuses the password it has.
 */
const asAdmin = async (password: string, ...statements: Statement[]) => {
  const ownPassword = process.env.POSTGRES_PASSWORD
  process.env.POSTGRES_PASSWORD = password
  const admin = drizzle('postgres', {})
  process.env.POSTGRES_PASSWORD = ownPassword
  for (const statement of statements) {
    await admin.execute(statement)
  }
  await admin.$client.end()
}

const disconnectOthers = sql`select pg_terminate_backend(pid) from pg_stat_activity
  where datname = 'devices' and pid <> pg_backend_pid()`

const dropTables = async () => {
  const db = drizzle('devices', relations)
  await db.execute(sql`drop schema public cascade`)
  await db.execute(sql`drop schema drizzle cascade`)
  await db.execute(sql`create schema public`)
  await db.$client.end()
}

const runMigrations = async () => {
  const db = drizzle('devices', relations)
  await migrate(db, { migrationsFolder: path.resolve(import.meta.dirname, '../../drizzle') })
  await db.$client.end()
}

/** A server that accepts connections and never says anything, like a frozen Postgres. */
const startSilentServer = async () => {
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  return {
    port: String((server.address() as { port: number }).port),
    connections: sockets,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

/** Keeps the tables locked, as a migration does, until the returned function is called. */
const lockTable = async () => {
  const db = drizzle('devices', relations)
  const client = await db.$client.connect()
  await client.query('begin')
  await client.query('lock table devices in access exclusive mode')
  return async () => {
    await client.query('rollback')
    client.release()
    await db.$client.end()
  }
}

describe('devices started before its database is usable', () => {
  beforeAll(async () => {
    amqp = await connectTestAmqp()
  })

  // the queue exists only after the service has started once
  beforeEach(async () => {
    await (await start(0)).stop()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await app?.stop()
    app = undefined
  })

  afterAll(async () => {
    await amqp.close()
  })

  it.each([
    { problem: 'the migrations have not run', breakIt: dropTables, repair: runMigrations },
    {
      problem: 'the database does not exist',
      breakIt: () =>
        asAdmin(
          testEnv.POSTGRES_PASSWORD,
          disconnectOthers,
          sql`alter database devices rename to devices_moved`,
        ),
      repair: () =>
        asAdmin(testEnv.POSTGRES_PASSWORD, sql`alter database devices_moved rename to devices`),
    },
    {
      problem: 'the password is wrong',
      breakIt: () =>
        asAdmin(
          testEnv.POSTGRES_PASSWORD,
          sql`alter user ${sql.identifier(testEnv.POSTGRES_USER)} password 'another'`,
          disconnectOthers,
        ),
      repair: () =>
        asAdmin(
          'another',
          sql`alter user ${sql.identifier(testEnv.POSTGRES_USER)} password ${sql.raw(`'${testEnv.POSTGRES_PASSWORD}'`)}`,
        ),
    },
  ])(
    'leaves discoveries in the queue while $problem, and stores them afterwards',
    async ({ breakIt, repair }) => {
      const warnings = vi.spyOn(console, 'warn')
      let started = false
      let starting: Promise<void> | undefined
      await breakIt()
      try {
        await publishDiscovery(amqp, { device_id: 'kitchen', name: 'Kitchen', components: [] })
        starting = start(0).then((running) => {
          app = running
          started = true
        })

        // two reports mean it has tried, waited and tried again
        await vi.waitFor(
          () => {
            const reports = warnings.mock.calls.filter(([text]) => /database/i.test(String(text)))
            expect(reports.length).toBeGreaterThanOrEqual(2)
          },
          { timeout: 10_000, interval: 50 },
        )
        expect(started).toBe(false)
        expect(await readyCount(amqp, DISCOVERY_QUEUE)).toBe(1)
        expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
      } finally {
        await repair()
        await starting
      }

      await vi.waitFor(
        async () => {
          const res = await fetch(`http://localhost:${app!.port}/discovery/devices`)
          const devices: FullDeviceDTO[] = await res.json()
          expect(devices.map(({ id }) => id)).toEqual(['kitchen'])
        },
        { timeout: 10_000, interval: 100 },
      )
      expect(await drainBodies(amqp, DEAD_LETTER_QUEUE)).toEqual([])
    },
    60_000,
  )

  it.each([
    {
      problem: 'the server accepts the connection',
      hang: async () => {
        const server = await startSilentServer()
        process.env.POSTGRES_PORT = server.port
        return async () => {
          process.env.POSTGRES_PORT = testEnv.POSTGRES_PORT
          server.close()
        }
      },
    },
    { problem: 'a table stays locked', hang: lockTable },
  ])(
    'logs and checks again when $problem but the check gets no answer',
    async ({ hang }) => {
      const warnings = vi.spyOn(console, 'warn')
      const release = await hang()
      let starting: Promise<void> | undefined
      try {
        starting = start(0).then((running) => void (app = running))
        await vi.waitFor(() => expect(warnings.mock.calls.join('\n')).toMatch(/database.*time/i), {
          timeout: 15_000,
          interval: 50,
        })
        expect(app).toBeUndefined()
      } finally {
        await release()
        await starting
      }

      expect((await fetch(`http://localhost:${app!.port}/discovery/devices`)).ok).toBe(true)
    },
    40_000,
  )
})
