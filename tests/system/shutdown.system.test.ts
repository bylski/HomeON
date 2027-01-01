import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// what integration tests can't see: the signal `docker stop` sends reaches the service inside its
// image, and the process ends by itself instead of being killed after the grace period

const ROOT = path.resolve(import.meta.dirname, '../..')
const COMPOSE = ['compose', '-p', 'homeon-system', '-f', 'compose.yml', '-f', 'compose.system.yml']

const docker = (...args: string[]) =>
  execFileSync('docker', args, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe' }).trim()

const containers: string[] = []

/** One more container of a service next to the stack's own, so stopping it disturbs no other test. */
const runExtra = (service: string, env: string[] = [], command: string[] = []) => {
  const settings = env.flatMap((setting) => ['-e', setting])
  const id = docker(...COMPOSE, 'run', '-d', '--no-deps', ...settings, service, ...command)
  containers.push(id)
  return id
}

const waitForHealthy = (id: string) =>
  vi.waitFor(
    () => expect(docker('inspect', '-f', '{{.State.Health.Status}}', id)).toBe('healthy'),
    { timeout: 40_000, interval: 500 },
  )

/** everything a container has printed; warnings and errors go to stderr */
const logs = (id: string) => {
  const { stdout, stderr } = spawnSync('docker', ['logs', id], { encoding: 'utf-8' })
  return stdout + stderr
}

const exitCodeAfterStop = (id: string) => {
  docker('stop', id)
  return Number(docker('inspect', '-f', '{{.State.ExitCode}}', id))
}

describe('a service stopped by docker', () => {
  afterEach(() => {
    for (const id of containers.splice(0)) docker('rm', '-f', id)
  })

  it.each(['devices', 'device-ingest'])(
    '%s exits cleanly within the grace period',
    async (service) => {
      const id = runExtra(service)
      await waitForHealthy(id)

      expect(exitCodeAfterStop(id), logs(id)).toBe(0)
    },
    90_000,
  )

  // a broken setup is when an operator stops a service that has not got anywhere yet
  it.each([
    {
      service: 'devices',
      missing: 'database',
      env: ['POSTGRES_HOST=nowhere'],
      // without the migration the stack runs first, which would fail before the service starts
      command: ['node', 'services/devices/dist/src/main.js'],
      waiting: /database is not reachable/,
    },
    {
      service: 'device-ingest',
      missing: 'RabbitMQ',
      env: ['ENV_AMQP_URL=amqp://test:test@nowhere:5672'],
      command: [],
      waiting: /could not connect to RabbitMQ/,
    },
  ])(
    '$service exits cleanly while it still waits for its $missing',
    async ({ service, env, command, waiting }) => {
      const id = runExtra(service, env, command)
      await vi.waitFor(() => expect(logs(id)).toMatch(waiting), { timeout: 20_000, interval: 250 })

      expect(exitCodeAfterStop(id), logs(id)).toBe(0)
    },
    60_000,
  )

  // a stop that hangs is ended by the service itself after 8 s, with a log line and its own exit code
  it.each(['devices', 'device-ingest'])('%s is given more time than it takes itself', (service) => {
    const id = runExtra(service)

    expect(Number(docker('inspect', '-f', '{{.Config.StopTimeout}}', id))).toBeGreaterThan(8)
  })
})
