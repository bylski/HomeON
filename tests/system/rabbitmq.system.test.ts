import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// what integration tests can't see: the limits the shipped compose config gives the broker
// (config/rabbitmq/, decided in the spec's D-10)

const ROOT = path.resolve(import.meta.dirname, '../..')
const COMPOSE = ['compose', '-p', 'homeon-system', '-f', 'compose.yml', '-f', 'compose.system.yml']

const MEMORY_WATERMARK_BYTES = 256 * 1024 * 1024
// RabbitMQ reads "500MB" as decimal megabytes
const FREE_DISK_LIMIT_BYTES = 500 * 1000 * 1000

const inBroker = (...command: string[]) =>
  execFileSync('docker', [...COMPOSE, 'exec', '-T', 'rabbitmq', ...command], {
    cwd: ROOT,
    encoding: 'utf-8',
  })

describe('the RabbitMQ in the shipped stack', () => {
  it('reports the configured memory watermark', () => {
    const status = JSON.parse(
      inBroker('rabbitmq-diagnostics', '-q', 'status', '--formatter', 'json'),
    )

    expect(status.vm_memory_high_watermark_limit).toBe(MEMORY_WATERMARK_BYTES)
  })

  it('reports the configured free-disk limit', () => {
    const status = JSON.parse(
      inBroker('rabbitmq-diagnostics', '-q', 'status', '--formatter', 'json'),
    )

    expect(status.disk_free_limit).toBe(FREE_DISK_LIMIT_BYTES)
  })
})
