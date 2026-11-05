import { connectBridgeAmqp } from '../amqp/index.js'
import { connectMqtt } from '../mqtt/index.js'
import { createMessageHandler } from './handlers/handleMessage.js'
import { createForwarder } from './services/forward.js'
import { createReplay } from './services/replay.js'

const DISCOVERY_TOPIC = 'home-on/v1/discovery/#'
const TELEMETRY_TOPIC = 'home-on/v1/telemetry/#'

/**
 * Connects both brokers and forwards device discovery and telemetry upward. It never subscribes
 * to commands, so a command the bridge publishes cannot come back as one.
 */
export const startForwarding = (amqpUrl: string) => {
  const mqtt = connectMqtt()

  // the AMQP listeners and the replay need each other, so the listeners look the replay up late
  const amqp = connectBridgeAmqp(amqpUrl, {
    onConnect: () => replay.run(),
    onDisconnect: () => replay.suspend(),
    onUnblocked: () => replay.run(),
    onReturn: () => replay.markPending(),
  })
  const replay = createReplay({
    isAmqpConnected: () => amqp.isConnected(),
    resubscribe: () => mqtt.subscribe(DISCOVERY_TOPIC),
  })

  const handleMessage = createMessageHandler(createForwarder(amqp, replay))
  mqtt.onMessage((topic, payload) => void handleMessage(topic, payload))
  mqtt.subscribe(DISCOVERY_TOPIC)
  mqtt.subscribe(TELEMETRY_TOPIC)

  return {
    isHealthy: () => mqtt.isConnected() && amqp.isConnected(),
    stop: async () => {
      replay.stop()
      await Promise.all([mqtt.disconnect(), amqp.close()])
    },
  }
}
