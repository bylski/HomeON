import { buildLogger } from '@home-on/logger/index'
import { validateBaseTopicEvent } from '../../../contract/validation.js'
import type { CommandDelivery } from '../../amqp/index.js'
import type { MqttConnection } from '../../mqtt/index.js'
import { mapTopic } from './topics.js'

const logger = buildLogger('[Command]')

const COMMANDS_PREFIX = 'home-on/v1/commands/'
const MQTT_WILDCARDS = /[+#]/

/**
 * Publishes a command from RabbitMQ to its device, or settles it without publishing. The routing
 * key decides the topic; headers may only repeat it.
 */
export const createCommandForwarder =
  (mqtt: Pick<MqttConnection, 'isConnected' | 'publishCommand'>) =>
  async (delivery: CommandDelivery) => {
    // in flight when the consumer was cancelled: wait in RabbitMQ, where the TTL still applies
    if (!mqtt.isConnected()) {
      delivery.requeue()
      return
    }

    const body = delivery.content.toString()
    const topic = `home-on/${delivery.routingKey.replaceAll('.', '/')}`
    const mapped = mapTopic(topic)
    if (
      !mapped ||
      mapped.prefix !== COMMANDS_PREFIX ||
      // a slash inside a segment would become a topic level and address another device
      mapped.routingKey !== delivery.routingKey ||
      MQTT_WILDCARDS.test(topic)
    ) {
      logger.error(`Dead-lettering command with unmappable key ${delivery.routingKey}: ${body}`)
      delivery.deadLetter()
      return
    }

    // a missing header is fine, the key is authoritative; only a disagreeing one is suspicious
    const disagreeing = Object.entries(mapped.headers)
      .filter(([name, id]) => delivery.headers[name] !== undefined && delivery.headers[name] !== id)
      .map(([name]) => name)
    if (disagreeing.length > 0) {
      logger.error(
        `Dead-lettering command ${delivery.routingKey}, headers ${disagreeing.join(', ')} disagree with the key: ${body}`,
      )
      delivery.deadLetter()
      return
    }

    try {
      validateBaseTopicEvent(mapped.prefix, JSON.parse(body))
    } catch (e) {
      logger.error(`Dead-lettering invalid command ${delivery.routingKey}: ${body}, error: ${e}`)
      delivery.deadLetter()
      return
    }

    try {
      await mqtt.publishCommand(topic, delivery.content)
    } catch (e) {
      logger.warn(`Publishing command ${topic} failed, it stays in RabbitMQ: ${e}`)
      delivery.requeue()
      return
    }
    delivery.ack()
  }
