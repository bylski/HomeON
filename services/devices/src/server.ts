import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { buildLogger } from '@home-on/logger/index'
import { createApp } from './app.js'
import { startDiscoveryConsumer } from './amqp/consumer.js'
import { waitForDatabase } from './db/readiness.js'
import * as discovery from './discovery/index.js'

const logger = buildLogger('[APP]')

/**
 * Waits for the database, declares the AMQP topology, starts consuming and then starts the HTTP
 * server, so a listening port means the service can receive messages and store them. Port 0 lets the
 * OS pick a free port (used by tests).
 */
export const start = async (port: number) => {
  const amqpUrl = process.env.ENV_AMQP_URL
  if (!amqpUrl) {
    throw new Error('ENV_AMQP_URL is not set')
  }
  // a discovery consumed earlier could not be stored, so it waits in its queue instead
  await waitForDatabase()
  const consumer = await startDiscoveryConsumer(amqpUrl, discovery.handleDiscovery)

  const server = createApp().listen(port)
  await once(server, 'listening')
  const actualPort = (server.address() as AddressInfo).port
  logger.info(`Devices listens on port ${actualPort}`)

  const stop = async () => {
    server.close()
    await Promise.all([once(server, 'close'), consumer.stop()])
  }

  return { port: actualPort, stop }
}
