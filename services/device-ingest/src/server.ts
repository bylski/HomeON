import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buildLogger } from '@home-on/logger/index'
import { startForwarding } from './forwarding/index.js'

const logger = buildLogger('[APP]')

/**
 * Starts forwarding and the health endpoint. Port 0 lets the OS pick a free port (used by tests).
 */
export const start = async (port: number) => {
  const amqpUrl = process.env.ENV_AMQP_URL
  if (!amqpUrl) {
    throw new Error('ENV_AMQP_URL is not set')
  }
  const forwarding = startForwarding(amqpUrl)

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = forwarding.isHealthy() ? 200 : 503
    } else {
      res.statusCode = 404
    }
    res.end()
  }).listen(port)
  await once(server, 'listening')
  const actualPort = (server.address() as AddressInfo).port
  logger.info(`Device-ingest listens on port ${actualPort}`)

  const stop = async () => {
    server.close()
    await Promise.all([once(server, 'close'), forwarding.stop()])
  }

  return { port: actualPort, stop }
}
