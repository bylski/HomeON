import { connectBridgeAmqp } from '../amqp/index.js'
import { connectMqtt } from '../mqtt/index.js'
import { createCommandHandler } from './handlers/handleCommand.js'
import { createMessageHandler } from './handlers/handleMessage.js'
import { createForwarder } from './services/forward.js'
import { createCommandForwarder } from './services/forwardCommand.js'
import { createReplay } from './services/replay.js'

const DISCOVERY_TOPIC = 'home-on/v1/discovery/#'
const TELEMETRY_TOPIC = 'home-on/v1/telemetry/#'

/**
 * Connects both brokers, forwards device discovery and telemetry upward and commands downward. It
 * never subscribes to command topics on MQTT, so a command it publishes cannot come back as one.
 */
export const startForwarding = (amqpUrl: string) => {
  const mqtt = connectMqtt()

  const handleCommand = createCommandHandler(createCommandForwarder(mqtt))

  // the AMQP listeners and the replay need each other, so the listeners look the replay up late
  const amqp = connectBridgeAmqp(amqpUrl, {
    onConnect: () => replay.run(),
    onDisconnect: () => replay.suspend(),
    onUnblocked: () => replay.run(),
    onReturn: () => replay.markPending(),
    onCommand: (delivery) => void handleCommand(delivery),
  })
  const replay = createReplay({
    isAmqpConnected: () => amqp.isConnected(),
    resubscribe: () => mqtt.subscribe(DISCOVERY_TOPIC),
  })

  const handleMessage = createMessageHandler(createForwarder(amqp, replay))
  mqtt.onMessage((topic, payload) => void handleMessage(topic, payload))
  mqtt.subscribe(DISCOVERY_TOPIC)
  mqtt.subscribe(TELEMETRY_TOPIC)

  // commands wait in RabbitMQ, where the TTL expires them, while MQTT cannot take them
  mqtt.onConnectionChange((connected) => void amqp.setConsumingCommands(connected))
  void amqp.setConsumingCommands(mqtt.isConnected())

  return {
    isHealthy: () => mqtt.isConnected() && amqp.isConnected(),
    stop: async () => {
      replay.stop()
      await Promise.all([mqtt.disconnect(), amqp.close()])
    },
  }
}
