import { beforeEach, inject } from 'vitest'
import { connectTestAmqp, DISCOVERY_QUEUE, purgeQueue } from './amqpClient.js'

// must run before any src module is imported: the MQTT and AMQP clients read process.env on import
Object.assign(process.env, inject('testEnv'))

// queues are durable and outlive a test, so messages left over would leak into the next one
beforeEach(async () => {
  const connection = await connectTestAmqp()
  await purgeQueue(connection, DISCOVERY_QUEUE)
  await connection.close()
})
