import { describe, expect, it } from 'vitest'
import { DEAD_LETTER_EXCHANGE_NAME, DEAD_LETTER_QUEUE_NAME, EXCHANGE_NAME } from './index.js'

// what the dead-letter queue is declared with is checked against a real broker, see
// services/devices/tests/integration/deadLetterTopology.int.test.ts
describe('shared AMQP topology', () => {
  it('names the exchanges and the dead-letter queue as the contract says', () => {
    expect(EXCHANGE_NAME).toBe('home-on')
    expect(DEAD_LETTER_EXCHANGE_NAME).toBe('home-on.dead-letter')
    expect(DEAD_LETTER_QUEUE_NAME).toBe('dead-letter')
  })
})
