import { describe, expect, it } from 'vitest'
import { DEAD_LETTER_EXCHANGE_NAME, DEAD_LETTER_QUEUE_NAME, EXCHANGE_NAME } from './index.js'

// only the names are checked here: what the dead-letter queue is declared with depends on the
// broker accepting or refusing it, so that is checked against a real broker in an integration test
describe('shared AMQP topology', () => {
  it('names the exchanges and the dead-letter queue as the contract says', () => {
    expect(EXCHANGE_NAME).toBe('home-on')
    expect(DEAD_LETTER_EXCHANGE_NAME).toBe('home-on.dead-letter')
    expect(DEAD_LETTER_QUEUE_NAME).toBe('dead-letter')
  })
})
