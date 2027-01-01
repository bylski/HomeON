import { connectAmqp } from '@home-on/amqp'
import { afterEach, expect, inject, it, vi } from 'vitest'

let connection: ReturnType<typeof connectAmqp> | undefined

afterEach(async () => {
  await connection?.close()
  vi.restoreAllMocks()
})

it('logs that RabbitMQ refused the login, without the login itself', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const url = new URL(inject('testEnv').ENV_AMQP_URL)
  url.username = 'someone'
  url.password = 'wr0ng-s3cret'

  connection = connectAmqp(url.toString())

  await vi.waitFor(() => expect(errors.mock.calls.join('\n')).toContain('ACCESS_REFUSED'), {
    timeout: 10_000,
    interval: 50,
  })
  expect(errors.mock.calls.join('\n')).not.toMatch(/wr0ng-s3cret|someone/)
})
