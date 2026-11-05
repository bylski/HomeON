import * as mqtt from 'mqtt'
import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[MQTT]')

export type MqttConnection = {
  isConnected: () => boolean
  /** Every subscribe makes the broker send the retained messages of the topic again. */
  subscribe: (topic: string) => void
  onMessage: (listener: (topic: string, payload: Buffer) => void) => void
  disconnect: () => Promise<void>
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
    onMessage: (listener) => {
      client.on('message', (topic, payload) => listener(topic, payload))
    },
    disconnect: async () => {
      await client.endAsync()
    },
  }
}
