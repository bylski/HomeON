import type { ComponentCommandEvent } from '@home-on/generated/events'
import type { Channel, ChannelModel, GetMessage } from 'amqplib'
import * as mqttLib from 'mqtt'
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
import { drainQueue } from '@home-on/test-helpers'
import { createVirtualDevice, firmwareDiscovery } from '@home-on/virtual-device'
import { start } from '../../src/server.js'
import {
  COMMAND_QUEUE,
  connectTestAmqp,
  DEAD_LETTER_EXCHANGE,
  DEAD_LETTER_QUEUE,
  EXCHANGE,
} from '../setup/amqpClient.js'

const testEnv = inject('testEnv')
const brokerUrl = `mqtt://${testEnv.ENV_MQTT_HOST}:${testEnv.ENV_MQTT_PORT}`

let app: Awaited<ReturnType<typeof start>> | undefined
let amqp: ChannelModel
let producer: Channel
let device: Awaited<ReturnType<typeof createVirtualDevice>>
let received: ComponentCommandEvent[]
const observers: mqttLib.MqttClient[] = []

const COMMAND: ComponentCommandEvent = { timestamp: 1, command: 'switch', value: 'ON' }
const HEADERS = { device_id: 'lamp', component_id: 'led', command: 'switch' }
const KEY = 'v1.commands.lamp.led.switch'
const TOPIC = 'home-on/v1/commands/lamp/led/switch'

/** publishes like a command producer does: persistent, with the ids of the key in headers */
const sendCommand = (
  routingKey: string,
  content: unknown,
  headers: Record<string, string> = HEADERS,
) =>
  producer.publish(
    EXCHANGE,
    routingKey,
    Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)),
    { persistent: true, contentType: 'application/json', headers },
  )

const waitForMessages = async (queue: string, count: number, timeout = 10_000) => {
  const messages: GetMessage[] = []
  await vi.waitFor(
    async () => {
      messages.push(...(await drainQueue(amqp, queue)))
      expect(messages).toHaveLength(count)
    },
    { timeout, interval: 100 },
  )
  return messages
}

describe('forwarding commands to MQTT', () => {
  beforeAll(async () => {
    amqp = await connectTestAmqp()
    producer = await amqp.createChannel()
    app = await start(0)
    // the bridge declares the command queue and the dead-letter topology when it connects
    await vi.waitFor(async () => {
      const channel = await amqp.createChannel()
      channel.on('error', () => {})
      await channel.checkQueue(COMMAND_QUEUE)
      await channel.close()
    })
  })

  beforeEach(async () => {
    received = []
    device = await createVirtualDevice({ brokerUrl, discovery: firmwareDiscovery('lamp') })
    await device.onCommand('led', 'switch', (event) => received.push(event))
  })

  afterEach(async () => {
    await device.disconnect()
    for (const observer of observers.splice(0)) await observer.endAsync()
  })

  afterAll(async () => {
    await app?.stop()
    await amqp?.close()
  })

  it('publishes a command from RabbitMQ to its device topic', async () => {
    sendCommand(KEY, COMMAND)

    await vi.waitFor(() => expect(received).toEqual([COMMAND]), { timeout: 10_000, interval: 100 })
  })

  it('acks a command it published, so closing the bridge does not return it to the queue', async () => {
    sendCommand(KEY, COMMAND)
    await vi.waitFor(() => expect(received).toEqual([COMMAND]), { timeout: 10_000, interval: 100 })

    // a message the bridge still holds unacked is invisible to a get, but goes back to the queue
    // once the bridge's channel closes
    await app!.stop()
    app = undefined
    try {
      expect(await drainQueue(amqp, COMMAND_QUEUE)).toHaveLength(0)
    } finally {
      app = await start(0)
    }
  })

  it('publishes at QoS 1 and does not retain the command', async () => {
    const observer = await mqttLib.connectAsync(brokerUrl)
    observers.push(observer)
    const packets: mqttLib.IPublishPacket[] = []
    observer.on('message', (_topic, _payload, packet) => packets.push(packet))
    await observer.subscribeAsync(TOPIC, { qos: 1 })

    sendCommand(KEY, COMMAND)
    await vi.waitFor(() => expect(packets).toHaveLength(1), { timeout: 10_000, interval: 100 })
    expect(packets[0].qos).toBe(1)

    // a retained command would be replayed to a new subscriber before its subscribe is acknowledged
    const late = await mqttLib.connectAsync(brokerUrl)
    observers.push(late)
    const replayed: string[] = []
    late.on('message', (topic) => replayed.push(topic))
    await late.subscribeAsync(TOPIC, { qos: 1 })

    expect(replayed).toEqual([])
  })

  it.each([
    ['a missing command segment', 'v1.commands.lamp.led', COMMAND, HEADERS],
    ['an extra segment', 'v1.commands.lamp.led.switch.extra', COMMAND, HEADERS],
    ['a header that disagrees with the key', KEY, COMMAND, { ...HEADERS, device_id: 'other' }],
    ['a body that is not JSON', KEY, 'not json', HEADERS],
    ['a body that fails the schema', KEY, { ...COMMAND, surprise: true }, HEADERS],
  ] as const)(
    'dead-letters a command with %s and does not publish it',
    async (_what, routingKey, content, headers) => {
      sendCommand(routingKey, content, { ...headers })

      const [deadLetter] = await waitForMessages(DEAD_LETTER_QUEUE, 1)
      expect(deadLetter.content.toString()).toBe(
        typeof content === 'string' ? content : JSON.stringify(content),
      )

      // commands are handled in order, so once this one is through, a wrongly published one
      // from above would have been through as well
      sendCommand(KEY, { ...COMMAND, value: 'SENTINEL' })
      await vi.waitFor(() => expect(received).toEqual([{ ...COMMAND, value: 'SENTINEL' }]), {
        timeout: 10_000,
        interval: 100,
      })
    },
  )

  it('declares its command queue as durable with the TTL and the dead-letter exchange', async () => {
    // redeclaring with different arguments fails, so this passes only for exactly these ones
    const channel = await amqp.createChannel()
    try {
      await channel.assertQueue(COMMAND_QUEUE, {
        durable: true,
        arguments: { 'x-message-ttl': 30_000, 'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE },
      })
    } finally {
      await channel.close().catch(() => {})
    }
  })

  it('dead-letters a command that waited longer than 30 s in the queue', async () => {
    await app!.stop()
    app = undefined
    try {
      sendCommand(KEY, COMMAND)
      await producer.checkQueue(COMMAND_QUEUE)

      const [expired] = await waitForMessages(DEAD_LETTER_QUEUE, 1, 45_000)
      expect(JSON.parse(expired.content.toString())).toEqual(COMMAND)
      expect(expired.fields.routingKey).toBe(KEY)
      expect(await drainQueue(amqp, COMMAND_QUEUE)).toHaveLength(0)
    } finally {
      app = await start(0)
    }
  }, 60_000)
})
