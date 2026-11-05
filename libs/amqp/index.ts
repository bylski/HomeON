import amqp, { type AmqpConnectionManager } from 'amqp-connection-manager'
import type { Channel } from 'amqplib'
import { buildLogger } from '@home-on/logger/index'

const logger = buildLogger('[Amqp]')

export const EXCHANGE_NAME = 'home-on'
export const DEAD_LETTER_EXCHANGE_NAME = 'home-on.dead-letter'
export const DEAD_LETTER_QUEUE_NAME = 'dead-letter'

// bounds RAM and disk use while keeping the most recent failures, which are the ones worth reading
const MAX_DEAD_LETTERS = 1000

type DeclareChannel = Pick<Channel, 'assertExchange' | 'assertQueue' | 'bindQueue'>

// every service declares this on each (re)connect; declaring is idempotent as long as the
// arguments match, so whichever service starts first creates it
export const declareDeadLetterTopology = async (channel: DeclareChannel) => {
  await channel.assertExchange(EXCHANGE_NAME, 'topic', { durable: true })
  await channel.assertExchange(DEAD_LETTER_EXCHANGE_NAME, 'fanout', { durable: true })
  // no dead-letter exchange of its own, so a dead letter can never loop
  await channel.assertQueue(DEAD_LETTER_QUEUE_NAME, {
    durable: true,
    arguments: { 'x-max-length': MAX_DEAD_LETTERS, 'x-overflow': 'drop-head' },
  })
  await channel.bindQueue(DEAD_LETTER_QUEUE_NAME, DEAD_LETTER_EXCHANGE_NAME, '')
}

export const connectAmqp = (url: string): AmqpConnectionManager => {
  const connection = amqp.connect([url])
  connection.on('connect', () => logger.info('connected to RabbitMQ'))
  connection.on('disconnect', ({ err }) =>
    logger.warn(`disconnected from RabbitMQ: ${err?.message}`),
  )
  connection.on('blocked', ({ reason }) =>
    logger.warn(`RabbitMQ is blocking publishers: ${reason}`),
  )
  connection.on('unblocked', () => logger.info('RabbitMQ accepts publishers again'))
  return connection
}
