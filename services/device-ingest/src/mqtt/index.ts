import * as mqtt from 'mqtt'
import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[MQTT]')

const DISCONNECT_WAIT_MS = 1000

export type MqttConnection = {
  isConnected: () => boolean
  /** Subscribes once; a topic the client already holds is skipped, so no retained messages are resent. */
  subscribe: (topic: string) => void
  /** Subscribes again even to a topic already subscribed, so the broker resends its retained messages. */
  resubscribe: (topic: string) => void
  onMessage: (listener: (topic: string, payload: Buffer) => void) => void
  onConnectionChange: (listener: (connected: boolean) => void) => void
  /** Resolves once the broker acknowledged the message (QoS 1). Commands are never retained. */
  publishCommand: (topic: string, payload: Buffer) => Promise<void>
  /**
   * Gives the broker a moment to acknowledge outstanding publishes, unless it is told to abandon
   * them, and to close its side. A broker that stopped answering is cut off.
   */
  disconnect: (options: { abandonPublishes: boolean }) => Promise<void>
}

export const connectMqtt = (): MqttConnection => {
  const host = process.env.ENV_MQTT_HOST
  const port = +(process.env.ENV_MQTT_PORT ?? '')

  const client = mqtt.connect({
    host,
    username: process.env.ENV_MQTT_USERNAME,
    password: process.env.ENV_MQTT_PASSWORD,
    protocol: 'mqtt',
    port,
  })

  client.on('connect', () => {
    logger.info(`Successfully connected to MQTT client ${host} on port ${port}`)
  })
  client.on('close', () => {
    logger.info(`Connection closed for MQTT client ${host}, port ${port}`)
  })
  client.on('error', (error) => {
    logger.error(`MQTT client error: ${error}`)
  })

  return {
    isConnected: () => client.connected,
    subscribe: (topic) => {
      // QoS 0 matches how devices publish discovery and telemetry (docs/conventions/mqtt.md)
      client.subscribe(topic, { qos: 0 }, (error) => {
        if (error) {
          logger.error(`Subscribing to ${topic} failed: ${error}`)
        }
      })
    },
    resubscribe: (topic) => {
      // the client sends nothing for a topic it already holds, so the subscription is dropped first
      client.unsubscribe(topic, () => {
        client.subscribe(topic, { qos: 0 }, (error) => {
          if (error) {
            logger.error(`Subscribing to ${topic} again failed: ${error}`)
          }
        })
      })
    },
    onMessage: (listener) => {
      client.on('message', (topic, payload) => listener(topic, payload))
    },
    onConnectionChange: (listener) => {
      client.on('connect', () => listener(true))
      client.on('close', () => listener(false))
    },
    publishCommand: async (topic, payload) => {
      await client.publishAsync(topic, payload, { qos: 1, retain: false })
    },
    disconnect: async ({ abandonPublishes }) => {
      let giveUp: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        client.endAsync(abandonPublishes),
        new Promise<void>((resolve) => {
          giveUp = setTimeout(() => {
            logger.warn('The MQTT broker does not answer the disconnect, closing the connection')
            client.stream.destroy()
            // the client never reports its end while e.g. a subscribe is unanswered
            resolve()
          }, DISCONNECT_WAIT_MS)
        }),
      ])
      clearTimeout(giveUp)
    },
  }
}
