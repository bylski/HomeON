import type { ConsumeMessage } from 'amqplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processMessage } from './consumer.js'

const message = {
  content: Buffer.from('{}'),
  fields: { routingKey: 'v1.discovery.kitchen' },
} as unknown as ConsumeMessage

describe('processMessage shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('ends a retry wait without settling the message or leaving a timer', async () => {
    const channel = { ack: vi.fn(), reject: vi.fn() }
    const handle = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
    const controller = new AbortController()

    const processing = processMessage(channel as never, message, handle, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await processing

    expect(vi.getTimerCount()).toBe(0)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(channel.ack).not.toHaveBeenCalled()
    expect(channel.reject).not.toHaveBeenCalled()
  })
})
