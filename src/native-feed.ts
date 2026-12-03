import { createRequire } from 'node:module'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { initializeEnvironmentStore, localRuntimeClient, runtimeClientModule } from './navigation'
import type { AgentRow } from './protocol'

export type NativeStatus = {
  sessionId: string; workspaceId: string; state: AgentRow['state']; updatedAt: number; since: number; title?: string
}
export type StatusEvent = { type: 'snapshot'; sessions: NativeStatus[] } | { type: 'status'; session: NativeStatus }
export type Stream = { close(): void }
export type StreamConnector = (environment: string, receive: (event: StatusEvent) => void, lost: () => void, signal: AbortSignal) => Promise<Stream>
export interface FeedBridge {
  sync(hosts: string[]): void
  get(host: string, sessionId: string): NativeStatus | undefined
  isLive(host: string): boolean
  dispose(): void
}

function status(value: unknown): NativeStatus | undefined {
  if (!value || typeof value !== 'object') return
  const v = value as Record<string, unknown>
  if (typeof v.sessionId !== 'string' || typeof v.workspaceId !== 'string') return
  const state = v.status === 'permission' ? 'waiting' : v.status
  if (!['working', 'blocked', 'waiting', 'done'].includes(String(state))) return
  const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  return {
    sessionId: v.sessionId, workspaceId: v.workspaceId, state: state as AgentRow['state'],
    updatedAt: time(v.updatedAt), since: time(v.statusStartedAt),
    ...(typeof v.conversationName === 'string' && v.conversationName.trim() ? { title: v.conversationName.slice(0, 512) } : {})
  }
}

export function parseStatusEvent(value: unknown): StatusEvent | undefined {
  if (!value || typeof value !== 'object') return
  const event = value as Record<string, unknown>
  if (event.type === 'snapshot' && Array.isArray(event.sessions)) {
    return { type: 'snapshot', sessions: event.sessions.slice(0, 2000).flatMap((s) => { const parsed = status(s); return parsed ? [parsed] : [] }).slice(0, 2000) }
  }
  if (event.type === 'status') {
    const parsed = status(event.session)
    if (parsed) return { type: 'status', session: parsed }
  }
}

/** Uses Orca's own authenticated/E2EE transport. No credentials enter panel messages or storage. */
export const connectNativeStatusStream: StreamConnector = async (environment, receive, lost, signal) => {
  const file = runtimeClientModule()
  initializeEnvironmentStore(file)
  const require = createRequire(file)
  const runtime = dirname(file)
  const out = join(runtime, '..', '..')
  const chunks = join(out, 'main', 'chunks')
  const files = readdirSync(chunks).filter((name) => /^remote-runtime-subscription-transport-[\w-]+\.js$/.test(name))
  if (files.length !== 1) throw new Error('Native streaming transport is unavailable in this Orca build.')
  type Connection = { endpoint: string }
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
  signal.throwIfAborted()
  const session = require(join(out, 'shared/agent-session/capabilities/agent-session-runtime-capabilities.js'))
  const surface = require(join(out, 'shared/agent-session/capabilities/structured-agent-session-surface-capabilities.js'))
  const capabilities = [session.STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY, session.CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
    surface.STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY, surface.PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY]
  if (capabilities.some((c) => typeof c !== 'string')) throw new Error('Native status capabilities are unavailable.')
  type Subscribe = (connection: Connection, method: string, params: undefined, timeout: number,
    callbacks: { onResponse(frame: { ok?: boolean; result?: unknown }): void; onError(): void; onClose(): void },
    options: { clientCapabilities: string[]; signal: AbortSignal; idlePassive: boolean }) => Promise<Stream>
  const subscribe = require(join(chunks, files[0])).t as Subscribe
  if (typeof subscribe !== 'function') throw new Error('Native streaming interface changed.')
  let failed = false
  const disconnect = () => { if (!failed && !signal.aborted) { failed = true; lost() } }
  return subscribe(connection, 'agentSession.subscribeStatus', undefined, 12000, {
    onResponse(frame) {
      if (frame.ok === false) { disconnect(); return }
      if (failed || signal.aborted) return
      const event = parseStatusEvent(frame.result)
      if (event) receive(event)
    },
    onError: disconnect, onClose: disconnect
  }, { clientCapabilities: capabilities, signal, idlePassive: true })
}

type HostFeed = {
  controller: AbortController; stream?: Stream; retry?: ReturnType<typeof setTimeout>; ready: boolean
  statuses: Map<string, NativeStatus>; failures: number; generation: number
}

export class NativeStatusFeed implements FeedBridge {
  private hosts = new Map<string, HostFeed>()
  private disposed = false
  constructor(private connect: StreamConnector, private changed: () => void, private retryMs = 1000) {}
  sync(hosts: string[]): void {
    if (this.disposed) return
    const wanted = new Set(hosts.slice(0, 16))
    for (const [host, feed] of this.hosts) if (!wanted.has(host)) { this.close(feed); this.hosts.delete(host) }
    for (const host of wanted) if (!this.hosts.has(host)) {
      const feed: HostFeed = { controller: new AbortController(), ready: false, statuses: new Map(), failures: 0, generation: 0 }
      this.hosts.set(host, feed)
      this.start(host, feed)
    }
  }
  get(host: string, sessionId: string): NativeStatus | undefined {
    const feed = this.hosts.get(host)
    return feed?.ready ? feed.statuses.get(sessionId) : undefined
  }
  isLive(host: string): boolean { return this.hosts.get(host)?.ready === true }
  private start(host: string, feed: HostFeed): void {
    const generation = ++feed.generation
    const current = () => !this.disposed && this.hosts.get(host) === feed && feed.generation === generation
    const lost = () => {
      if (!current() || feed.retry) return
      feed.ready = false
      feed.generation++ // Retire all callbacks from the failed connection.
      feed.controller.abort()
      feed.stream?.close()
      feed.stream = undefined
      this.changed()
      feed.retry = setTimeout(() => {
        feed.retry = undefined
        if (this.disposed || this.hosts.get(host) !== feed) return
        feed.controller = new AbortController()
        this.start(host, feed)
      }, Math.min(30000, this.retryMs * 2 ** Math.min(feed.failures++, 5)))
      feed.retry.unref?.()
    }
    void this.connect(host, (event) => {
      if (!current()) return
      const sessions = event.type === 'snapshot' ? event.sessions : [event.session]
      if (event.type === 'snapshot') feed.statuses.clear()
      for (const session of sessions) {
        const previous = feed.statuses.get(session.sessionId)
        if ((!previous || session.updatedAt >= previous.updatedAt) && (feed.statuses.has(session.sessionId) || feed.statuses.size < 2000)) feed.statuses.set(session.sessionId, session)
      }
      feed.ready = true
      feed.failures = 0
      this.changed()
    }, lost, feed.controller.signal).then((stream) => {
      if (current()) feed.stream = stream
      else stream.close()
    }, lost)
  }
  private close(feed: HostFeed): void {
    feed.generation++
    clearTimeout(feed.retry)
    feed.controller.abort()
    feed.stream?.close()
    feed.ready = false
  }
  dispose(): void {
    this.disposed = true
    for (const feed of this.hosts.values()) this.close(feed)
    this.hosts.clear()
  }
}
