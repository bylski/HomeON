import type { Replay } from '../services/replay.js'

/** Entry points for AMQP connection events; they decide when discoveries are replayed. */
export const createAmqpConnectionHandler = (replay: Replay) => ({
  connected: () => replay.run(),
  disconnected: () => replay.suspend(),
  unblocked: () => replay.run(),
  returned: () => replay.markPending(),
})
