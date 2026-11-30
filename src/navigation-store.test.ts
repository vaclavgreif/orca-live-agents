import { assert, test } from 'orca/testing'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { initializeEnvironmentStore, runtimeClientModule } from './navigation'

test('embedded pairing reads use the CLI inline store without spawning the missing worker entry', async () => {
  const file = runtimeClientModule()
  const out = join(dirname(file), '..', '..')
  const execution = join(out, 'shared/remote-runtime/host-store/runtime-environment-store-execution.js')
  if (!existsSync(execution)) return // Older releases have no worker-backed store.
  const require = createRequire(file)
  const threads = require('node:worker_threads') as { Worker: unknown }
  const original = threads.Worker
  let spawned = false
  const profile = mkdtempSync(join(tmpdir(), 'live-agents-pairing-'))
  const store = require(join(out, 'shared/remote-runtime/host-store/runtime-environment-store-worker-client.js')) as { closeEnvironmentStore(): Promise<void> }
  threads.Worker = class {
    constructor(path: string) {
      spawned = true
      throw new Error(`Cannot find module '${path}'`)
    }
  }
  try {
    initializeEnvironmentStore(file)
    const pairing = require(join(dirname(file), 'pairing/runtime-remote-pairing.js')) as {
      resolveRemoteConnection(profile: string, pairing: null, environment: string): Promise<unknown>
    }
    // Uses an isolated empty profile: no saved credentials or real pairing touched.
    await assert.rejects(() => pairing.resolveRemoteConnection(profile, null, 'missing-test-host'), /Unknown environment/)
    assert.equal(spawned, false)
    // Clicking again must not attempt to reconfigure a store already in use.
    initializeEnvironmentStore(file)
    await assert.rejects(() => pairing.resolveRemoteConnection(profile, null, 'missing-test-host'), /Unknown environment/)
  } finally {
    threads.Worker = original
    await store.closeEnvironmentStore()
    rmSync(profile, { recursive: true, force: true })
  }
})
