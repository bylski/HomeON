import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[Forward]')

type Forward = (topic: string, content: Buffer) => Promise<void>

/** Entry point for an MQTT message. Nothing may escape, or one bad message could crash the bridge. */
export const createMessageHandler =
  (forward: Forward) => async (topic: string, content: Buffer) => {
    try {
      await forward(topic, content)
    } catch (e) {
      logger.error(`Error while handling message for topic ${topic}: ${e}`)
    }
  }
