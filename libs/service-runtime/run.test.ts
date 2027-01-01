import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runService } from './run.js'

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@home-on/logger/index', () => ({ buildLogger: () => logger }))

const SIGNALS = ['SIGTERM', 'SIGINT'] as const

describe('runService', () => {
  const ownListeners = new Map<string, unknown[]>()
  let exit: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    for (const signal of SIGNALS) ownListeners.set(signal, process.listeners(signal))
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })

  afterEach(() => {
    for (const signal of SIGNALS) {
      for (const listener of process.listeners(signal)) {
        if (!ownListeners.get(signal)!.includes(listener)) process.off(signal, listener)
      }
    }
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each(SIGNALS)(
    'stops the service once on %s and lets the process end by itself',
    async (signal) => {
      const stop = vi.fn(async () => undefined)
      await runService(async () => ({ stop }))
      expect(stop).not.toHaveBeenCalled()

      process.emit(signal)
      process.emit(signal)
      await vi.advanceTimersByTimeAsync(0)

      expect(stop).toHaveBeenCalledTimes(1)
      expect(exit).not.toHaveBeenCalled()
    },
  )

  it('exits at once when the signal comes before the service has started', async () => {
    void runService(() => new Promise(() => {}))

    process.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(0)

    expect(exit).toHaveBeenCalledWith(0)
  })

  it('exits with a failure before the grace period is over when the stop hangs', async () => {
    await runService(async () => ({ stop: () => new Promise<void>(() => {}) }))

    process.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(10_000 - 1)

    expect(exit).toHaveBeenCalledWith(1)
    expect(logger.error).toHaveBeenCalled()
  })

  it('exits with a failure when the stop fails', async () => {
    await runService(async () => ({ stop: () => Promise.reject(new Error('STOP_FAILED')) }))

    process.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(0)

    expect(exit).toHaveBeenCalledWith(1)
    expect(logger.error.mock.calls.flat().join('\n')).toContain('STOP_FAILED')
  })

  it('passes on a failure to start', async () => {
    await expect(runService(() => Promise.reject(new Error('no broker url')))).rejects.toThrow(
      'no broker url',
    )
  })
})
