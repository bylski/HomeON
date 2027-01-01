import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * A free host port, to publish a container on a fixed one: a restart then keeps the address the
 * service connects to, where a random mapped port would change.
 */
export const findFreePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

// the containers belong to the global setup process, so a test reaches them by id through Docker
export const stopContainer = async (id: string) => {
  await run('docker', ['stop', id])
}

export const startContainer = async (id: string) => {
  await run('docker', ['start', id])
}

export const restartContainer = async (id: string) => {
  await run('docker', ['restart', id])
}

/** Ends the container at once, like a crash, so nothing in it gets to close its connections. */
export const killContainer = async (id: string) => {
  await run('docker', ['kill', id])
}

/** Freezes the container: its connections stay open, but nothing answers on them any more. */
export const pauseContainer = async (id: string) => {
  await run('docker', ['pause', id])
}

export const unpauseContainer = async (id: string) => {
  await run('docker', ['unpause', id])
}
