import type { ComponentCommandEvent } from '@home-on/generated/events'
import {
  drainQueue,
  pauseContainer,
  startContainer,
  stopContainer,
  unpauseContainer,
} from '@home-on/test-helpers'
import type { ChannelModel } from 'amqplib'
import * as mqttLib from 'mqtt'
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { start } from '../../src/server.js'
import { COMMAND_QUEUE, connectTestAmqp, DEAD_LETTER_QUEUE, EXCHANGE } from '../setup/amqpClient.js'

const testEnv = inject('testEnv')

const KEY = 'v1.commands.lamp.led.switch'
const TOPIC = 'home-on/v1/commands/lamp/led/switch'
const HEADERS = { device_id: 'lamp', component_id: 'led', command: 'switch' }

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel
let device: mqttLib.MqttClient
let received: ComponentCommandEvent[]

const command = (timestamp: number): ComponentCommandEvent => ({
  timestamp,
  command: 'switch',
  value: 'ON',
})

const sendCommands = async (...commands: ComponentCommandEvent[]) => {
  const channel = await amqp.createConfirmChannel()
  for (const event of commands) {
    channel.publish(EXCHANGE, KEY, Buffer.from(JSON.stringify(event)), {
      persistent: true,
      contentType: 'application/json',
      headers: HEADERS,
    })
  }
  await channel.waitForConfirms()
  await channel.close()
}

/** the command queue as RabbitMQ sees it: waiting messages and attached consumers */
const inspectQueue = async () => {
  const channel = await amqp.createChannel()
  // a queue the bridge has not declared yet closes the channel, and the check itself reports that
  channel.on('error', () => {})
  const { messageCount, consumerCount } = await channel.checkQueue(COMMAND_QUEUE)
  await channel.close()
  return { messageCount, consumerCount }
}

describe('the bridge when Mosquitto is unavailable', () => {
  beforeEach(async () => {
    received = []
    // a persistent session: the broker keeps commands for the device even if the bridge is back
    // before the device is
    device = await mqttLib.connectAsync(
      `mqtt://${testEnv.ENV_MQTT_HOST}:${testEnv.ENV_MQTT_PORT}`,
      { clientId: 'lamp', clean: false },
    )
    device.on('error', () => {})
    device.on('message', (_topic, payload) => received.push(JSON.parse(payload.toString())))
    await device.subscribeAsync(TOPIC, { qos: 1 })
    amqp = await connectTestAmqp()
    app = await start(0)
  })

  afterEach(async () => {
    await app?.stop()
    app = undefined
    await amqp.close()
    // ends the session, so the broker stops keeping commands for it
    await device.unsubscribeAsync(TOPIC)
    await device.endAsync()
  })

  it('leaves commands in RabbitMQ while Mosquitto is down and publishes them in order afterwards', async () => {
    await vi.waitFor(async () => expect((await inspectQueue()).consumerCount).toBe(1), {
      timeout: 10_000,
      interval: 100,
    })
    await sendCommands(command(1))
    await vi.waitFor(() => expect(received).toEqual([command(1)]), { timeout: 10_000 })

    await stopContainer(testEnv.MOSQUITTO_CONTAINER_ID)
    try {
      await vi.waitFor(async () => expect((await inspectQueue()).consumerCount).toBe(0), {
        timeout: 10_000,
        interval: 100,
      })
      await sendCommands(command(2), command(3), command(4))
      // all of them are ready, so the bridge holds none
      expect(await inspectQueue()).toEqual({ messageCount: 3, consumerCount: 0 })
    } finally {
      await startContainer(testEnv.MOSQUITTO_CONTAINER_ID)
    }

    // sooner than the 30 s after which a waiting command expires
    await vi.waitFor(() => expect(received).toEqual([1, 2, 3, 4].map(command)), {
      timeout: 25_000,
      interval: 100,
    })
    await vi.waitFor(async () =>
      expect(await inspectQueue()).toEqual({ messageCount: 0, consumerCount: 1 }),
    )
    expect(await drainQueue(amqp, DEAD_LETTER_QUEUE)).toEqual([])
  }, 90_000)

  it.each([
    { what: 'a command it never acknowledges', commands: [command(1)] },
    { what: 'nothing in flight', commands: [] },
  ])(
    'stops in time while Mosquitto does not answer, with $what',
    async ({ commands }) => {
      await vi.waitFor(async () => expect((await inspectQueue()).consumerCount).toBe(1), {
        timeout: 10_000,
        interval: 100,
      })
      await pauseContainer(testEnv.MOSQUITTO_CONTAINER_ID)
      let stopping: Promise<void> | undefined
      try {
        await sendCommands(...commands)
        // the bridge holds the command, so it is not ready any more
        await vi.waitFor(async () => expect((await inspectQueue()).messageCount).toBe(0))

        let stopped = false
        stopping = app!.stop().then(() => void (stopped = true))
        // shorter than the time the process allows itself before it gives up
        await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 5000, interval: 50 })
        // an unacknowledged command is not lost
        expect((await inspectQueue()).messageCount).toBe(commands.length)
      } finally {
        await unpauseContainer(testEnv.MOSQUITTO_CONTAINER_ID)
        await stopping
        app = undefined
      }
    },
    30_000,
  )
})
