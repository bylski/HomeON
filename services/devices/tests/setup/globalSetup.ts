import path from 'node:path'
import drizzle, { migrate } from '@home-on/drizzle'
import { findFreePort } from '@home-on/test-helpers'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { GenericContainer, Wait } from 'testcontainers'
import type { TestProject } from 'vitest/node'
import { relations } from '../../src/db/relations/index.js'

const AMQP_USER = 'test'
const AMQP_PASSWORD = 'test'

/** Starts Postgres and RabbitMQ once per run and hands their addresses to the test workers. */
export default async (project: TestProject) => {
  // fixed, so restarting a container keeps the address the service connects to
  const [postgresPort, amqpPort] = await Promise.all([findFreePort(), findFreePort()])
  const [postgres, rabbitmq] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('devices')
      .withExposedPorts({ container: 5432, host: postgresPort })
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

  const testEnv = {
    POSTGRES_HOST: postgres.getHost(),
    POSTGRES_PORT: String(postgresPort),
    POSTGRES_USER: postgres.getUsername(),
    POSTGRES_PASSWORD: postgres.getPassword(),
    POSTGRES_CONTAINER_ID: postgres.getId(),
    RABBITMQ_CONTAINER_ID: rabbitmq.getId(),
    ENV_AMQP_URL: `amqp://${AMQP_USER}:${AMQP_PASSWORD}@${rabbitmq.getHost()}:${amqpPort}`,
  }

  // the db factory reads its connection from process.env
  Object.assign(process.env, testEnv)
  const db = drizzle('devices', relations)
  await migrate(db, { migrationsFolder: path.resolve(import.meta.dirname, '../../drizzle') })
  await db.$client.end()

  project.provide('testEnv', testEnv)

  return async () => {
    await Promise.all([postgres.stop(), rabbitmq.stop()])
  }
}

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- module augmentation only works with interfaces
  export interface ProvidedContext {
    testEnv: Record<string, string>
  }
}
