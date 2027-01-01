import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadServiceEnv } from './env.js'

// the names are made up, so nothing the machine has set can make a test pass
const NAMES = ['RUNTIME_TEST_SHARED', 'RUNTIME_TEST_OWN']

describe('loadServiceEnv', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'home-on-env-'))
    mkdirSync(path.join(root, 'services/lamp/src'), { recursive: true })
    mkdirSync(path.join(root, 'services/lamp/dist/src'), { recursive: true })
    writeFileSync(path.join(root, '.env.shared'), 'RUNTIME_TEST_SHARED = from-shared\n')
    writeFileSync(path.join(root, 'services/lamp/.env'), 'RUNTIME_TEST_OWN=from-own\n')
  })

  afterEach(() => {
    for (const name of NAMES) delete process.env[name]
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ['the sources', 'services/lamp/src'],
    ['the built output', 'services/lamp/dist/src'],
  ])('loads the shared and the service env file when it runs from %s', (_what, directory) => {
    loadServiceEnv(path.join(root, directory))

    expect(process.env.RUNTIME_TEST_SHARED).toBe('from-shared')
    expect(process.env.RUNTIME_TEST_OWN).toBe('from-own')
  })

  it('keeps a variable that the environment already sets', () => {
    process.env.RUNTIME_TEST_OWN = 'from-environment'

    loadServiceEnv(path.join(root, 'services/lamp/src'))

    expect(process.env.RUNTIME_TEST_OWN).toBe('from-environment')
  })

  it('runs without any env file, as in a container', () => {
    rmSync(path.join(root, '.env.shared'))
    rmSync(path.join(root, 'services/lamp/.env'))

    expect(() => loadServiceEnv(path.join(root, 'services/lamp/dist/src'))).not.toThrow()
  })
})
