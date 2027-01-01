import { connectBridgeAmqp } from '../amqp/index.js'
import { connectMqtt } from '../mqtt/index.js'
import { createAmqpConnectionHandler } from './handlers/handleAmqpConnection.js'
import { createCommandHandler } from './handlers/handleCommand.js'
import { createMessageHandler } from './handlers/handleMessage.js'
import { createForwarder } from './services/forward.js'
import { createCommandForwarder } from './services/forwardCommand.js'
import { createReplay } from './services/replay.js'

const DISCOVERY_TOPIC = 'home-on/v1/discovery/#'
const TELEMETRY_TOPIC = 'home-on/v1/telemetry/#'
const IN_FLIGHT_COMMAND_WAIT_MS = 2000

/**
 * Connects both brokers, forwards device discovery and telemetry upward and commands downward. It
 * never subscribes to command topics on MQTT, so a command it publishes cannot come back as one.
 */
export const startForwarding = (amqpUrl: string) => {
  const mqtt = connectMqtt()
  const inFlightCommands = new Set<Promise<void>>()

  const handleCommand = createCommandHandler(createCommandForwarder(mqtt))

  // the AMQP listeners and the replay need each other, so the listeners look the replay up late
  const amqp = connectBridgeAmqp(amqpUrl, {
    onConnect: () => connectionHandler.connected(),
    onDisconnect: () => connectionHandler.disconnected(),
    onUnblocked: () => connectionHandler.unblocked(),
    onReturn: () => connectionHandler.returned(),
    onCommand: (delivery) => {
      const handling = handleCommand(delivery).finally(() => inFlightCommands.delete(handling))
      inFlightCommands.add(handling)
    },
  })
  const replay = createReplay({
    isAmqpConnected: () => amqp.isConnected(),
    resubscribe: () => mqtt.resubscribe(DISCOVERY_TOPIC),
  })
  const connectionHandler = createAmqpConnectionHandler(replay)

  const handleMessage = createMessageHandler(createForwarder(amqp, replay))
  mqtt.onMessage((topic, payload) => void handleMessage(topic, payload))
  mqtt.subscribe(DISCOVERY_TOPIC)
  mqtt.subscribe(TELEMETRY_TOPIC)

  // commands wait in RabbitMQ, where the TTL expires them, while MQTT cannot take them
  mqtt.onConnectionChange((connected) => void amqp.setConsumingCommands(connected))
  void amqp.setConsumingCommands(mqtt.isConnected())

  return {
    isHealthy: () => mqtt.isConnected() && amqp.isReady(),
    stop: async () => {
      replay.stop()
      // a command published to MQTT must be acked before its channel closes, or it is delivered again
      await amqp.setConsumingCommands(false).catch(() => {})
      // bounded, because a publish that MQTT never acknowledges must not block the shutdown
      let giveUp: ReturnType<typeof setTimeout> | undefined
      const gaveUp = await Promise.race([
        Promise.allSettled([...inFlightCommands]).then(() => false),
        new Promise<boolean>(
          (resolve) => (giveUp = setTimeout(() => resolve(true), IN_FLIGHT_COMMAND_WAIT_MS)),
        ),
      ])
      clearTimeout(giveUp)
      // closing the channel returns an abandoned command to its queue
      await Promise.all([mqtt.disconnect({ abandonPublishes: gaveUp }), amqp.close()])
    },
  }
}
