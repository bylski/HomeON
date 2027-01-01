import { findFreePort } from '@home-on/test-helpers'
import { GenericContainer, Wait } from 'testcontainers'
import type { TestProject } from 'vitest/node'

const AMQP_USER = 'test'
const AMQP_PASSWORD = 'test'

// mosquitto 2 only accepts local connections unless a listener is configured. With persistence a
// client's session survives a restart, so a test can receive what is published before it is back
const MOSQUITTO_CONF =
  'listener 1883\nallow_anonymous true\npersistence true\npersistence_location /mosquitto/data/\n'

/**
 * Starts Mosquitto and RabbitMQ once per run and hands their addresses to the test workers. The
 * bridge has no database, so there is no Postgres here.
 */
export default async (project: TestProject) => {
  // fixed, so restarting a broker keeps the address the bridge connects to
  const [mqttPort, amqpPort] = await Promise.all([findFreePort(), findFreePort()])
  const [mosquitto, rabbitmq] = await Promise.all([
    new GenericContainer('eclipse-mosquitto:2')
      .withCopyContentToContainer([
        { content: MOSQUITTO_CONF, target: '/mosquitto/config/mosquitto.conf' },
      ])
      .withExposedPorts({ container: 1883, host: mqttPort })
      .start(),
    // same pinned tag as the system test stack
    new GenericContainer('rabbitmq:4.1.4-alpine')
      .withEnvironment({
        RABBITMQ_DEFAULT_USER: AMQP_USER,
        RABBITMQ_DEFAULT_PASS: AMQP_PASSWORD,
      })
      .withExposedPorts({ container: 5672, host: amqpPort })
      .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
      .start(),
  ])

  project.provide('testEnv', {
    ENV_MQTT_HOST: mosquitto.getHost(),
    ENV_MQTT_PORT: String(mqttPort),
    ENV_MQTT_USERNAME: 'test',
    ENV_MQTT_PASSWORD: 'test',
    MOSQUITTO_CONTAINER_ID: mosquitto.getId(),
    RABBITMQ_CONTAINER_ID: rabbitmq.getId(),
    ENV_AMQP_URL: `amqp://${AMQP_USER}:${AMQP_PASSWORD}@${rabbitmq.getHost()}:${amqpPort}`,
  })

  return async () => {
    await Promise.all([mosquitto.stop(), rabbitmq.stop()])
  }
}

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- module augmentation only works with interfaces
  export interface ProvidedContext {
    testEnv: Record<string, string>
  }
}
