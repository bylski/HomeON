import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { DeviceDiscoveryEvent } from '@home-on/generated/events'
import { drainQueue, startContainer, stopContainer } from '@home-on/test-helpers'
import * as mqttLib from 'mqtt'
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { start } from '../../src/server.js'
import {
  connectTestAmqp,
  declareQueue,
  DISCOVERY_BINDING,
  DISCOVERY_QUEUE,
} from '../setup/amqpClient.js'

// Each test first lets a witness device's discovery through. Nothing sends it a second time except a
// replay, so its second arrival proves one, where the failed discovery alone could also come from a
// publish the library held back.

const testEnv = inject('testEnv')
const WITNESS = 'witness'
// the share of the RAM RabbitMQ may use unless it is configured
const DEFAULT_MEMORY_WATERMARK = 0.6
// how long after a failure the bridge replays on a healthy connection
const FIRST_RETRY_MS = 5000

let app: Awaited<ReturnType<typeof start>> | undefined
let publisher: mqttLib.MqttClient
let warnings: string[]
const topics = new Set<string>()

const publishDiscovery = async (deviceId: string) => {
  const event: DeviceDiscoveryEvent = { device_id: deviceId, name: 'Device', components: [] }
  const topic = `home-on/v1/discovery/${deviceId}`
  topics.add(topic)
  await publisher.publishAsync(topic, JSON.stringify(event), { qos: 0, retain: true })
}

/** Collects the devices whose discoveries arrive, on a connection of its own for every look. */
const waitForDiscoveries = async (expected: string[], timeout: number) => {
  const arrived = new Set<string>()
  await vi.waitFor(
    async () => {
      const amqp = await connectTestAmqp()
      try {
        for (const message of await drainQueue(amqp, DISCOVERY_QUEUE)) {
          arrived.add(JSON.parse(message.content.toString()).device_id)
        }
      } finally {
        await amqp.close().catch(() => {})
      }
      expect([...arrived].sort()).toEqual([...expected].sort())
    },
    { timeout, interval: 200 },
  )
}

/** The bridge has given up on the publish, which is what makes it want a replay. */
const waitForFailedPublish = (deviceId: string) =>
  vi.waitFor(
    () =>
      expect(warnings.join('\n')).toMatch(new RegExp(`discovery v1.discovery.${deviceId} failed`)),
    { timeout: 15_000, interval: 50 },
  )

const rabbitmqctl = (...args: string[]) =>
  promisify(execFile)('docker', ['exec', testEnv.RABBITMQ_CONTAINER_ID, 'rabbitmqctl', ...args])

describe('the bridge replays discoveries RabbitMQ did not take', () => {
  beforeEach(async () => {
    warnings = []
    vi.spyOn(console, 'warn').mockImplementation((text) => void warnings.push(String(text)))
    const amqp = await connectTestAmqp()
    await declareQueue(amqp, DISCOVERY_QUEUE, DISCOVERY_BINDING)
    await amqp.close()
    publisher = await mqttLib.connectAsync(
      `mqtt://${testEnv.ENV_MQTT_HOST}:${testEnv.ENV_MQTT_PORT}`,
    )
    app = await start(0)
    await publishDiscovery(WITNESS)
    await waitForDiscoveries([WITNESS], 10_000)
  })

  afterEach(async () => {
    await app?.stop()
    app = undefined
    for (const topic of topics) await publisher.publishAsync(topic, '', { retain: true })
    topics.clear()
    await publisher.endAsync()
    vi.restoreAllMocks()
  })

  it('once it is connected again after RabbitMQ was down', async () => {
    await stopContainer(testEnv.RABBITMQ_CONTAINER_ID)
    try {
      await publishDiscovery('attic')
      await waitForFailedPublish('attic')
    } finally {
      await startContainer(testEnv.RABBITMQ_CONTAINER_ID)
    }

    await waitForDiscoveries([WITNESS, 'attic'], 60_000)
  }, 120_000)

  it('once RabbitMQ accepts publishers again after an alarm', async () => {
    let failedAt: number
    // a limit of one byte raises the memory alarm at once, which blocks whoever publishes
    await rabbitmqctl('set_vm_memory_high_watermark', 'absolute', '1')
    try {
      await publishDiscovery('cellar')
      await waitForFailedPublish('cellar')
      failedAt = Date.now()
    } finally {
      await rabbitmqctl('set_vm_memory_high_watermark', String(DEFAULT_MEMORY_WATERMARK))
    }

    // the retry timer replays as well, so only an earlier replay comes from the unblock
    const beforeTheTimer = failedAt + FIRST_RETRY_MS - 500 - Date.now()
    await waitForDiscoveries([WITNESS, 'cellar'], beforeTheTimer)
  }, 60_000)
})
