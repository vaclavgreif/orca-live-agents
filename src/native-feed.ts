import { subscribeNative } from './native-runtime'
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

export const connectNativeStatusStream: StreamConnector = (environment, receive, lost, signal) =>
  subscribeNative(environment, 'agentSession.subscribeStatus', (value) => {
    const event = parseStatusEvent(value)
    if (event) receive(event)
  }, lost, signal)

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
    return feed?.statuses.get(sessionId)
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
