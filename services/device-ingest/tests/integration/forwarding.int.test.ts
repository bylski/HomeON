import type { ComponentTelemetryEvent, DeviceDiscoveryEvent } from '@home-on/generated/events'
import type { ChannelModel, GetMessage } from 'amqplib'
import * as mqttLib from 'mqtt'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { drainQueue } from '@home-on/test-helpers'
import { start } from '../../src/server.js'
import {
  connectTestAmqp,
  declareQueue,
  DISCOVERY_BINDING,
  DISCOVERY_QUEUE,
  EXCHANGE,
} from '../setup/amqpClient.js'

const testEnv = inject('testEnv')

let app: Awaited<ReturnType<typeof start>> | undefined
let publisher: mqttLib.MqttClient
let amqp: ChannelModel
const retainedTopics = new Set<string>()

/** publishes like a device does: retained, QoS 0 (docs/conventions/mqtt.md) */
const publishDiscovery = async (event: DeviceDiscoveryEvent) => {
  const topic = `home-on/v1/discovery/${event.device_id}`
  retainedTopics.add(topic)
  await publisher.publishAsync(topic, JSON.stringify(event), { qos: 0, retain: true })
}

const sensorDevice = (deviceId: string): DeviceDiscoveryEvent => ({
  device_id: deviceId,
  name: 'Sensor device',
  components: [
    {
      id: 'ultrasonic_sensor',
      name: 'Distance sensor',
      type: 'SENSOR',
      metrics: [
        { metric_id: `${deviceId}_distance`, name: 'Distance', metric: 'distance', unit: 'cm' },
      ],
    },
  ],
})

/** polls a queue until it holds `count` messages, and returns them */
const waitForMessages = async (queue: string, count: number, timeout = 10_000) => {
  const received: GetMessage[] = []
  await vi.waitFor(
    async () => {
      received.push(...(await drainQueue(amqp, queue)))
      expect(received).toHaveLength(count)
    },
    { timeout, interval: 100 },
  )
  return received
}

const body = (message: GetMessage) => JSON.parse(message.content.toString())

describe('forwarding to RabbitMQ', () => {
  beforeAll(async () => {
    amqp = await connectTestAmqp()
    await declareQueue(amqp, DISCOVERY_QUEUE, DISCOVERY_BINDING)
    publisher = await mqttLib.connectAsync({
      host: testEnv.ENV_MQTT_HOST,
      port: +testEnv.ENV_MQTT_PORT,
    })
    app = await start(0)
  })

  // retained messages outlive a test, so clear them (an empty retained payload deletes one)
  afterEach(async () => {
    for (const topic of retainedTopics) {
      await publisher.publishAsync(topic, '', { retain: true })
    }
    retainedTopics.clear()
  })

  afterAll(async () => {
    await app?.stop()
    await publisher?.endAsync()
    await amqp?.close()
  })

  it('delivers a discovery with its body, routing key, headers and persistence', async () => {
    const event = sensorDevice('kitchen')
    await publishDiscovery(event)

    const [message] = await waitForMessages(DISCOVERY_QUEUE, 1)

    expect(body(message)).toEqual(event)
    expect(message.fields.exchange).toBe(EXCHANGE)
    expect(message.fields.routingKey).toBe('v1.discovery.kitchen')
    expect(message.properties.headers).toMatchObject({ device_id: 'kitchen' })
    expect(message.properties.deliveryMode).toBe(2)
    expect(message.properties.contentType).toBe('application/json')
    expect(message.properties.type).toBe('discovery')
    expect(message.properties.messageId).toEqual(expect.any(String))
  })

  it('delivers a discovery that was retained before the bridge started', async () => {
    await app!.stop()
    app = undefined
    await publishDiscovery(sensorDevice('hallway'))

    app = await start(0)

    const [message] = await waitForMessages(DISCOVERY_QUEUE, 1)
    expect(message.fields.routingKey).toBe('v1.discovery.hallway')
    expect(body(message)).toEqual(sensorDevice('hallway'))
  })

  it('delivers a telemetry transient to a queue bound to its routing key', async () => {
    const channel = await amqp.createChannel()
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, EXCHANGE, 'v1.telemetry.#')
    const reading: ComponentTelemetryEvent = {
      id: 'ultrasonic_sensor',
      metric: 'distance',
      value: 42,
      unit: 'cm',
    }

    try {
      await publisher.publishAsync(
        'home-on/v1/telemetry/kitchen/ultrasonic_sensor',
        JSON.stringify(reading),
        { qos: 0 },
      )

      const [message] = await waitForMessages(queue, 1)
      expect(body(message)).toEqual(reading)
      expect(message.fields.routingKey).toBe('v1.telemetry.kitchen.ultrasonic_sensor')
      expect(message.properties.headers).toMatchObject({
        device_id: 'kitchen',
        component_id: 'ultrasonic_sensor',
      })
      expect(message.properties.deliveryMode).not.toBe(2)
    } finally {
      await channel.close()
    }
  })

  it('publishes nothing for payloads that are not JSON or fail their schema', async () => {
    await publisher.publishAsync('home-on/v1/discovery/broken', 'not json')
    await publisher.publishAsync('home-on/v1/discovery/broken', JSON.stringify({ device_id: 1 }))
    await publisher.publishAsync(
      'home-on/v1/discovery/broken',
      JSON.stringify({ ...sensorDevice('broken'), surprise: true }),
    )
    // one client's messages are handled in order, so once this valid one is through, a wrongly
    // forwarded message from above would be in the queue as well and fail the count
    await publishDiscovery(sensorDevice('kitchen'))

    const messages = await waitForMessages(DISCOVERY_QUEUE, 1)

    expect(messages.map((message) => message.fields.routingKey)).toEqual(['v1.discovery.kitchen'])
  })

  it('replays a returned discovery to Mosquitto once its queue exists again', async () => {
    const channel = await amqp.createChannel()
    const telemetryChannel = await amqp.createChannel()
    try {
      await channel.deleteQueue(DISCOVERY_QUEUE)
      const { queue: telemetryQueue } = await telemetryChannel.assertQueue('', { exclusive: true })
      await telemetryChannel.bindQueue(telemetryQueue, EXCHANGE, 'v1.telemetry.#')

      // no queue takes it, so RabbitMQ returns it and the bridge has to ask Mosquitto again
      await publishDiscovery(sensorDevice('attic'))
      // the bridge handles one client's messages in order, so once the reading is through, the
      // discovery has been published (and returned) before the queue is declared again
      await publisher.publishAsync(
        'home-on/v1/telemetry/attic/ultrasonic_sensor',
        JSON.stringify({ id: 'ultrasonic_sensor', metric: 'distance', value: 1, unit: 'cm' }),
      )
      await waitForMessages(telemetryQueue, 1)

      await declareQueue(amqp, DISCOVERY_QUEUE, DISCOVERY_BINDING)

      // longer than the first retry delay of 5 s
      const [message] = await waitForMessages(DISCOVERY_QUEUE, 1, 20_000)
      expect(message.fields.routingKey).toBe('v1.discovery.attic')
      expect(body(message)).toEqual(sensorDevice('attic'))
    } finally {
      await declareQueue(amqp, DISCOVERY_QUEUE, DISCOVERY_BINDING)
      await channel.close().catch(() => {})
      await telemetryChannel.close().catch(() => {})
    }
  }, 30_000)
})
