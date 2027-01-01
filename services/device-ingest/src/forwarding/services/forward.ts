import { randomUUID } from 'node:crypto'
import { buildLogger } from '@home-on/logger/index'
import type { AmqpConnection } from '../../amqp/index.js'
import { validateBaseTopicEvent } from '../../../contract/validation.js'
import type { Replay } from './replay.js'
import { mapTopic } from './topics.js'

const logger = buildLogger('[Forward]')

const DISCOVERY_PREFIX = 'home-on/v1/discovery/'
const TELEMETRY_PREFIX = 'home-on/v1/telemetry/'
const CONFIRM_TIMEOUT_MS = 5000
const MAX_UNCONFIRMED_DISCOVERIES = 100
const MAX_IN_FLIGHT_TELEMETRY = 100

type PublishOptions = Parameters<AmqpConnection['publish']>[2]

/**
 * Validates a device message and publishes it to RabbitMQ with the delivery rules of
 * docs/conventions/amqp.md. Anything invalid is logged and dropped.
 */
export const createForwarder = (amqp: AmqpConnection, replay: Replay) => {
  let unconfirmed = 0
  let telemetryInFlight = 0

  const publishDiscovery = async (routingKey: string, content: Buffer, options: PublishOptions) => {
    if (unconfirmed >= MAX_UNCONFIRMED_DISCOVERIES) {
      logger.warn(`Too many unconfirmed discoveries, ${routingKey} will be replayed`)
      replay.markPending()
      return
    }
    unconfirmed += 1
    try {
      // persistent and mandatory: a discovery must not be lost, and an unroutable one comes back
      await amqp.publish(routingKey, content, {
        ...options,
        persistent: true,
        mandatory: true,
        timeout: CONFIRM_TIMEOUT_MS,
      })
      unconfirmed -= 1
      if (unconfirmed === 0) {
        replay.resetDelay()
      }
    } catch (e) {
      unconfirmed -= 1
      logger.warn(`Publishing discovery ${routingKey} failed, it will be replayed: ${e}`)
      replay.markPending()
    }
  }

  const publishTelemetry = async (routingKey: string, content: Buffer, options: PublishOptions) => {
    // the library would queue the reading in memory until the reconnect or the unblock
    if (!amqp.isReady() || amqp.isBlocked() || telemetryInFlight >= MAX_IN_FLIGHT_TELEMETRY) {
      return
    }
    telemetryInFlight += 1
    try {
      await amqp.publish(routingKey, content, options)
    } catch (e) {
      logger.warn(`Publishing telemetry ${routingKey} failed, reading dropped: ${e}`)
    } finally {
      telemetryInFlight -= 1
    }
  }

  return async (topic: string, content: Buffer) => {
    const mapped = mapTopic(topic)
    if (!mapped || (mapped.prefix !== DISCOVERY_PREFIX && mapped.prefix !== TELEMETRY_PREFIX)) {
      logger.error(`Received message under unsupported topic: ${topic} - message not handled.`)
      return
    }

    let payload
    try {
      payload = validateBaseTopicEvent(mapped.prefix, JSON.parse(content.toString()))
    } catch (e) {
      logger.error(`Invalid payload for topic ${topic} - message not handled, error: ${e}`)
      return
    }
    // consumers trust the payload's id, so a device could overwrite the entry of another one
    if ('device_id' in payload && payload.device_id !== mapped.headers.device_id) {
      logger.error(
        `Payload for topic ${topic} names another device, ${payload.device_id} - message not handled.`,
      )
      return
    }

    const options = {
      contentType: 'application/json',
      type: mapped.type,
      headers: mapped.headers,
      messageId: randomUUID(),
      // AMQP timestamps count seconds
      timestamp: Math.floor(Date.now() / 1000),
    }
    if (mapped.prefix === DISCOVERY_PREFIX) {
      await publishDiscovery(mapped.routingKey, content, options)
    } else {
      await publishTelemetry(mapped.routingKey, content, options)
    }
  }
}
