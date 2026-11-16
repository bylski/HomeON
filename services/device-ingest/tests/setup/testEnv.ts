import { purgeQueue } from '@home-on/test-helpers'
import { beforeEach, inject } from 'vitest'
import { COMMAND_QUEUE, connectTestAmqp, DEAD_LETTER_QUEUE, DISCOVERY_QUEUE } from './amqpClient.js'

// must run before any src module is imported: the MQTT and AMQP clients read process.env on import
Object.assign(process.env, inject('testEnv'))

// queues are durable and outlive a test, so messages left over would leak into the next one
beforeEach(async () => {
  const connection = await connectTestAmqp()
  for (const queue of [DISCOVERY_QUEUE, COMMAND_QUEUE, DEAD_LETTER_QUEUE]) {
    await purgeQueue(connection, queue)
  }
  await connection.close()
})
