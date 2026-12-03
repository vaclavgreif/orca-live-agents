import { createRequire } from 'node:module'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { initializeEnvironmentStore, localRuntimeClient, runtimeClientModule } from './navigation'
import type { Stream } from './native-feed'
export type NativeSubscriber = (host: string, method: string, receive: (event: unknown) => void, lost: () => void, signal: AbortSignal) => Promise<Stream>
type Connection = { endpoint: string }
const connections = new Map<string, Promise<Connection>>()
async function connectionFor(environment: string): Promise<Connection> {
  const existing = connections.get(environment)
  if (existing) return existing
  const pending = (async () => {
    const file = runtimeClientModule(); initializeEnvironmentStore(file)
    const require = createRequire(file), runtime = dirname(file), out = join(runtime, '..', '..')
    let connection: Connection
    if (environment === 'local') {
      const result = (await localRuntimeClient().call('pairing.createOffer', {
        scope: 'runtime', address: '127.0.0.1', grantDesktopControl: false
      })).result as { available?: boolean; pairingUrl?: string }
      if (!result.available || typeof result.pairingUrl !== 'string') throw new Error('Local streaming connection is unavailable.')
      const { parsePairingCode } = require(join(out, 'shared/remote-runtime/pairing/pairing.js'))
      const { pairedRuntimeConnectionFromOffer } = require(join(out, 'shared/remote-runtime/pairing/paired-runtime-connection.js'))
      const offer = parsePairingCode(result.pairingUrl)
      if (!offer) throw new Error('Invalid local streaming connection.')
      connection = pairedRuntimeConnectionFromOffer(offer)
      const url = new URL(connection.endpoint)
      url.hostname = '127.0.0.1'
      connection.endpoint = url.toString()
    } else {
      const { getDefaultUserDataPath } = require(join(runtime, 'profile/metadata.js'))
      const { resolveRemoteConnection } = require(join(runtime, 'pairing/runtime-remote-pairing.js'))
      connection = await resolveRemoteConnection(getDefaultUserDataPath(), null, environment)
    }
    return connection
  })()
  connections.set(environment, pending)
  void pending.catch(() => { if (connections.get(environment) === pending) connections.delete(environment) })
  return pending
}
function modules() {
  const file = runtimeClientModule(); initializeEnvironmentStore(file)
  const require = createRequire(file), runtime = dirname(file), out = join(runtime, '..', '..')
  const session = require(join(out, 'shared/agent-session/capabilities/agent-session-runtime-capabilities.js'))
  const surface = require(join(out, 'shared/agent-session/capabilities/structured-agent-session-surface-capabilities.js'))
  const capabilities = [session.STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY, session.CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
    surface.STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY, surface.PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY,
    'session-tabs.authoritative-inventory.v1']
  if (capabilities.some((c) => typeof c !== 'string')) throw new Error('Native runtime capabilities are unavailable.')
  return { require, runtime, out, capabilities }
}
export async function listNativeHosts(): Promise<{ id: string; name: string }[]> {
  const { require, runtime, out } = modules()
  const { getDefaultUserDataPath } = require(join(runtime, 'profile/metadata.js'))
  const { listEnvironments } = require(join(out, 'shared/remote-runtime/host-store/runtime-environment-store.js'))
  const saved = await listEnvironments(getDefaultUserDataPath())
  if (!Array.isArray(saved)) throw new Error('Invalid saved host list.')
  return saved.flatMap((host) => host && typeof host.id === 'string' && host.source !== 'ephemeral-vm' ? [{ id: host.id, name: typeof host.name === 'string' ? host.name : host.id }] : [])
}
export async function requestNative(host: string, method: string, params?: unknown): Promise<unknown> {
  if (host === 'local') return (await localRuntimeClient().call(method, params)).result
  const { require, out, capabilities } = modules()
  const { sendRemoteRuntimeRequestOnSocket } = require(join(out, 'shared/remote-runtime/requests/remote-runtime-request-socket.js'))
  const reply = await sendRemoteRuntimeRequestOnSocket(await connectionFor(host), method, params, 12000, undefined, undefined, undefined, capabilities)
  if (reply.ok === false) throw new Error('Native runtime request was refused.')
  return reply.result
}
/** Uses Orca's own authenticated/E2EE transport. No credentials enter panel messages or storage. */
export const subscribeNative: NativeSubscriber = async (environment, method, receive, lost, signal) => {
  const { require, out, capabilities } = modules()
  const chunks = join(out, 'main', 'chunks')
  const files = readdirSync(chunks).filter((name) => /^remote-runtime-subscription-transport-[\w-]+\.js$/.test(name))
  if (files.length !== 1) throw new Error('Native streaming transport is unavailable in this Orca build.')
  const connection = await connectionFor(environment)
  signal.throwIfAborted()
  type Subscribe = (connection: Connection, method: string, params: unknown, timeout: number,
    callbacks: { onResponse(frame: { ok?: boolean; result?: unknown }): void; onError(): void; onClose(): void },
    options: { clientCapabilities: string[]; signal: AbortSignal; idlePassive: boolean }) => Promise<Stream>
  const subscribe = require(join(chunks, files[0])).t as Subscribe
  if (typeof subscribe !== 'function') throw new Error('Native streaming interface changed.')
  let failed = false
  const disconnect = () => { if (!failed && !signal.aborted) { failed = true; connections.delete(environment); lost() } }
  return subscribe(connection, method, method === 'runtime.clientEvents.subscribe' ? {} : undefined, 12000, {
    onResponse(frame) {
      if (frame.ok === false) { disconnect(); return }
      if (failed || signal.aborted) return
      receive(frame.result)
    },
    onError: disconnect, onClose: disconnect
  }, { clientCapabilities: capabilities, signal, idlePassive: true })
}
