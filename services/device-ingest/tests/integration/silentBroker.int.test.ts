import { once } from 'node:events'
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { connectMqtt } from '../../src/mqtt/index.js'

const CONNACK = Buffer.from([0x20, 2, 0, 0])

let broker: Server
let sockets: Socket[]

// A paused container is not enough to test this everywhere: Docker Desktop's port proxy closes the
// connection on behalf of the broker. This one accepts a client and then never answers or closes.
beforeEach(async () => {
  sockets = []
  broker = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.once('data', () => socket.write(CONNACK))
  }).listen(0)
  await once(broker, 'listening')
  vi.stubEnv('ENV_MQTT_HOST', 'localhost')
  vi.stubEnv('ENV_MQTT_PORT', String((broker.address() as AddressInfo).port))
})

afterEach(() => {
  vi.unstubAllEnvs()
  sockets.forEach((socket) => socket.destroy())
  broker.close()
})

it.each([
  { what: 'nothing outstanding', topics: [] },
  { what: 'an unanswered subscribe', topics: ['home-on/v1/discovery/#'] },
])('disconnects from a broker that went silent, with $what', async ({ topics }) => {
  const mqtt = connectMqtt()
  await vi.waitFor(() => expect(mqtt.isConnected()).toBe(true))
  topics.forEach(mqtt.subscribe)

  let disconnected = false
  void mqtt.disconnect({ abandonPublishes: false }).then(() => (disconnected = true))

  await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 3000 })
  await vi.waitFor(() => expect(mqtt.isConnected()).toBe(false))
})
