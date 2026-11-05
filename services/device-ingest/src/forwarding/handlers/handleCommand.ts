import { buildLogger } from '@home-on/logger/index'
import type { CommandDelivery } from '../../amqp/index.js'

const logger = buildLogger('[Command]')

type ForwardCommand = (delivery: CommandDelivery) => Promise<void>

/** Entry point for a command from RabbitMQ. Nothing may escape, or one bad message could crash the bridge. */
export const createCommandHandler =
  (forward: ForwardCommand) => async (delivery: CommandDelivery) => {
    try {
      await forward(delivery)
    } catch (e) {
      logger.error(`Error while handling command ${delivery.routingKey}: ${e}`)
      delivery.requeue()
    }
  }
