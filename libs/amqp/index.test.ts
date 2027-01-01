import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  connectAmqp,
  DEAD_LETTER_EXCHANGE_NAME,
  DEAD_LETTER_QUEUE_NAME,
  EXCHANGE_NAME,
} from './index.js'

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@home-on/logger/index', () => ({ buildLogger: () => logger }))

// only the names are checked here: what the dead-letter queue is declared with depends on the
// broker accepting or refusing it, so that is checked against a real broker in an integration test
describe('shared AMQP topology', () => {
  it('names the exchanges and the dead-letter queue as the contract says', () => {
    expect(EXCHANGE_NAME).toBe('home-on')
    expect(DEAD_LETTER_EXCHANGE_NAME).toBe('home-on.dead-letter')
    expect(DEAD_LETTER_QUEUE_NAME).toBe('dead-letter')
  })
})

describe('a connection attempt that fails', () => {
  let connection: ReturnType<typeof connectAmqp> | undefined
  let server: Server | undefined

  const logged = () => Object.values(logger).flatMap((log) => log.mock.calls.flat().map(String))

  /** a port that accepts a connection and drops it at once, or refuses it once closed */
  const listen = async () => {
    server = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    return (server.address() as { port: number }).port
  }

  afterEach(async () => {
    await connection?.close()
    connection = undefined
    server?.close()
    vi.clearAllMocks()
  })

  it.each([
    {
      problem: 'nothing listens on the port',
      buildUrl: async () => {
        const port = await listen()
        await new Promise((resolve) => server!.close(resolve))
        return `amqp://someone:s3cret@localhost:${port}`
      },
      reason: /ECONNREFUSED/,
    },
    {
      problem: 'the server drops the connection',
      buildUrl: async () => `amqp://someone:s3cret@localhost:${await listen()}`,
      reason: /closed|ended|ECONNRESET/i,
    },
    {
      problem: 'the url is malformed',
      buildUrl: async () => 'amqp://someone:s3cret@localhost:port',
      reason: /invalid url/i,
    },
  ])('is logged with its reason and without the login when $problem', async (attempt) => {
    connection = connectAmqp(await attempt.buildUrl())

    await vi.waitFor(() => expect(logged().join('\n')).toMatch(attempt.reason))
    expect(logged().join('\n')).not.toMatch(/s3cret|someone|amqp:\/\//)
  })
})
