import type { FullDeviceDTO } from '@home-on/devices-contract/devices'
import type { ChannelModel } from 'amqplib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { start } from '../../src/server.js'
import { connectTestAmqp, DISCOVERY_QUEUE, publishDiscovery } from '../setup/amqpClient.js'

// Pins the recovery the service gets from its libraries: a channel that RabbitMQ closes while the
// connection stays up is not replaced by the connection manager itself. It recovers because
// amqplib rethrows the unhandled error of the raw channel, which drops the connection, and the
// manager then reconnects. A listener for that error on the raw channel would break the recovery.

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel

const getDevices = async (): Promise<FullDeviceDTO[]> => {
  const res = await fetch(`http://localhost:${app!.port}/discovery/devices`)
  return res.json()
}

describe('devices when RabbitMQ closes only its channel', () => {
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

  it('stores a discovery again once a queue name that was held by another connection is free', async () => {
    // another connection holds the queue's name exclusively, so the consumer and the next setup
    // are refused with a channel error while the connection itself stays up
    const holder = await connectTestAmqp()
    try {
      const channel = await amqp.createChannel()
      await channel.deleteQueue(DISCOVERY_QUEUE)
      await channel.close()
      const holderChannel = await holder.createChannel()
      await holderChannel.assertQueue(DISCOVERY_QUEUE, { exclusive: true })
      // nothing can be polled for the refused attempts, so give them time to happen: the
      // manager reconnects about 5 s after the first refusal, and that setup is refused too
      await new Promise((resolve) => setTimeout(resolve, 8000))
    } finally {
      // an exclusive queue is deleted with its connection
      await holder.close().catch(() => {})
    }

    // a discovery published while the queue is missing is lost, so the poll publishes again
    await vi.waitFor(
      async () => {
        await publishDiscovery(amqp, { device_id: 'kitchen', name: 'Kitchen', components: [] })
        const devices = await getDevices()
        expect(devices.map(({ id }) => id)).toContain('kitchen')
      },
      { timeout: 30_000, interval: 500 },
    )
  }, 60_000)
})
