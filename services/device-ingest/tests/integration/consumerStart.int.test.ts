import { setImmediate as nextLoop } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import type { ChannelModel } from 'amqplib'
import { connectBridgeAmqp, type AmqpConnection } from '../../src/amqp/index.js'
import { COMMAND_QUEUE, connectTestAmqp } from '../setup/amqpClient.js'

// MQTT can drop in the one round trip in which RabbitMQ has not answered the start of the command
// consumer yet. Only a real broker shows what is left then, so the connection is driven directly.

const noop = () => {}

let bridge: AmqpConnection
let amqp: ChannelModel

const consumerCount = async () => {
  const channel = await amqp.createChannel()
  const { consumerCount: count } = await channel.checkQueue(COMMAND_QUEUE)
  await channel.close()
  return count
}

describe('the command consumer when MQTT drops while it starts', () => {
  beforeEach(async () => {
    amqp = await connectTestAmqp()
    bridge = connectBridgeAmqp(inject('testEnv').ENV_AMQP_URL, {
      onConnect: noop,
      onDisconnect: noop,
      onUnblocked: noop,
      onReturn: noop,
      onCommand: noop,
    })
  })

  afterEach(async () => {
    await bridge.close()
    await amqp.close()
  })

  it('leaves no consumer on the queue', async () => {
    // wanted before RabbitMQ is connected, so the consumer starts right after the channel setup
    await bridge.setConsumingCommands(true)
    // the setup ends and the consumer is requested in the same turn of the event loop, and the
    // answer needs at least one more
    while (!bridge.isReady()) await nextLoop()

    await bridge.setConsumingCommands(false)

    await vi.waitFor(async () => expect(await consumerCount()).toBe(0), {
      timeout: 3000,
      interval: 50,
    })
  })

  it('starts a consumer again when MQTT comes back', async () => {
    await bridge.setConsumingCommands(true)
    while (!bridge.isReady()) await nextLoop()
    await bridge.setConsumingCommands(false)

    await bridge.setConsumingCommands(true)

    await vi.waitFor(async () => expect(await consumerCount()).toBe(1), {
      timeout: 3000,
      interval: 50,
    })
  })
})
