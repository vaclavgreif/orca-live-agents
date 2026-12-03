import { NativeStatusFeed, connectNativeStatusStream, type FeedBridge } from './native-feed'
import { listNativeHosts, requestNative, subscribeNative, type NativeSubscriber } from './native-runtime'
import type { AgentRow, Snapshot } from './protocol'

export type Route = { environment: string; workspaceId: string; sessionId: string | null; kind: 'chat' | 'terminal'; paneKey: string }
export type InventoryRow = AgentRow & { route: Route }
type BaseAgent = { sessionId: string | null; paneKey: string; native: boolean; title: string; agent: string; state: AgentRow['state']; updatedAt: number; since: number; unread?: boolean }
type Workspace = { id: string; name: string; project: string; bot: boolean; unread?: boolean; agents: BaseAgent[] }
type Tab = { id: string; kind: string; sessionId?: string; title: string; agent: string; state?: AgentRow['state']; updatedAt: number; unread?: boolean }
type Host = {
  id: string; name: string; workspaces: Workspace[]; tabs: Map<string, Tab[]>; tabsReady: boolean; eventsReady: boolean
  metadataReady: boolean; pending?: Promise<void>; again: boolean; error?: string; partial: boolean
  controller: AbortController; streams: { close(): void }[]; generation: number; retry?: ReturnType<typeof setTimeout>; debounce?: ReturnType<typeof setTimeout>; failures: number
}
export type InventoryServices = {
  hosts: typeof listNativeHosts
  request: typeof requestNative
  subscribe: NativeSubscriber
  status: (changed: () => void) => FeedBridge
}
const services: InventoryServices = {
  hosts: listNativeHosts, request: requestNative, subscribe: subscribeNative,
  status: (changed) => new NativeStatusFeed(connectNativeStatusStream, changed)
}
const states = ['working', 'blocked', 'waiting', 'done']
const text = (value: unknown, fallback = '') => typeof value === 'string' ? value.slice(0, 512) : fallback
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
const state = (value: unknown): AgentRow['state'] | undefined => states.includes(String(value)) ? value as AgentRow['state'] : undefined

export function parseWorkspaces(value: unknown): { workspaces: Workspace[]; partial: boolean } {
  const data = value as { worktrees?: unknown; truncated?: boolean }
  if (!Array.isArray(data?.worktrees)) throw new Error('Invalid native workspace inventory.')
  // Each host is queried separately. omittedHostIds names other execution hosts,
  // not missing rows from this host; those hosts have their own connection health.
  return { partial: data.truncated === true, workspaces: data.worktrees.flatMap((w) => {
    if (!w || typeof w.worktreeId !== 'string') return []
    const name = text(w.displayName, text(w.branch, w.worktreeId))
    const project = text(w.repo, name)
    const agents: BaseAgent[] = Array.isArray(w.agents) ? w.agents.flatMap((a: Record<string, unknown>) => {
      const current = state(a?.state)
      if (!current || typeof a.paneKey !== 'string') return []
      return [{ sessionId: typeof a.orcaSessionId === 'string' ? a.orcaSessionId : null, paneKey: a.paneKey,
        native: a.paneKey.startsWith('structured-agent-session-'), title: text(a.conversationName, text(a.displayName, text(a.taskTitle))),
        agent: text(a.agentType, 'Agent'), state: current, updatedAt: time(a.updatedAt), since: time(a.stateStartedAt),
        ...(a.activity && typeof a.activity === 'object' && typeof (a.activity as { unread?: unknown }).unread === 'boolean'
          ? { unread: (a.activity as { unread: boolean }).unread } : {}) }]
    }) : []
    return [{ id: w.worktreeId, name, project, bot: w.botHome === true || (typeof w.bot === 'string' && !!w.bot.trim()),
      ...(typeof w.unread === 'boolean' ? { unread: w.unread } : {}), agents }]
  }) }
}

function parseTabs(snapshot: Record<string, unknown>): Tab[] {
  if (!Array.isArray(snapshot.tabs)) throw new Error('Invalid native tab inventory.')
  return snapshot.tabs.flatMap((t) => {
    if (!t || typeof t.id !== 'string' || typeof t.type !== 'string') return []
    return [{ id: t.id, kind: t.type, ...(typeof t.sessionId === 'string' ? { sessionId: t.sessionId } : {}),
      title: text(t.title), agent: text(t.agent, 'Agent'), ...(state(t.chatStatus?.state) ? { state: state(t.chatStatus.state)! } : {}), updatedAt: time(t.chatStatus?.updatedAt),
      ...(typeof t.unread === 'boolean' ? { unread: t.unread } : {}) }]
  })
}

/** Cached native inventory. Healthy connections do no timed polling and never spawn a CLI. */
export class NativeInventory {
  private hosts = new Map<string, Host>()
  private disposed = false
  private boot?: Promise<void>
  private discovery?: Promise<void>
  private status: FeedBridge
  private notifyTimer?: ReturnType<typeof setTimeout>
  private firstReady: Promise<void>
  private ready!: () => void
  private discoveryError = ''
  constructor(private changed: () => void, private io: InventoryServices = services, private retryMs = 1000) {
    this.firstReady = new Promise((resolve) => { this.ready = resolve })
    this.status = io.status(() => this.notify())
  }
  private notify(): void {
    if (this.disposed || this.notifyTimer) return
    this.notifyTimer = setTimeout(() => { this.notifyTimer = undefined; if (!this.disposed) this.changed() }, 100)
    this.notifyTimer.unref?.()
  }
  async read(force = false): Promise<Snapshot> {
    this.boot ??= this.discover()
    await this.boot
    if (force) {
      await this.discover()
      // Do not block healthy hosts on one unreachable peer.
      void Promise.allSettled([...this.hosts.values()].map((host) => this.refresh(host)))
    }
    if (![...this.hosts.values()].some((host) => host.metadataReady)) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([this.firstReady, new Promise<void>((resolve) => { timer = setTimeout(resolve, 6000) })])
      clearTimeout(timer)
    }
    return this.snapshot()
  }
  private discover(): Promise<void> {
    if (this.discovery) return this.discovery
    this.discovery = (async () => {
      let saved: { id: string; name: string }[] = []
      try { saved = await this.io.hosts(); this.discoveryError = '' }
      catch { this.discoveryError = 'Could not read saved remote hosts; refresh to retry.'; saved = [...this.hosts.values()].filter((h) => h.id !== 'local').map(({ id, name }) => ({ id, name })) }
      if (this.disposed) return
      const wanted = new Map([{ id: 'local', name: 'Local' }, ...saved].map((h) => [h.id, h.name]))
      for (const [id, host] of this.hosts) if (!wanted.has(id)) { this.closeHost(host); this.hosts.delete(id) }
      for (const [id, name] of wanted) if (!this.hosts.has(id)) {
        const host: Host = { id, name, workspaces: [], tabs: new Map(), tabsReady: false, eventsReady: false,
          metadataReady: false, partial: false, again: false, controller: new AbortController(), streams: [], generation: 0, failures: 0 }
        this.hosts.set(id, host)
        void this.refresh(host)
        this.connect(host)
      }
      this.status.sync([...wanted.keys()])
    })().finally(() => { this.discovery = undefined })
    return this.discovery
  }
  private refresh(host: Host): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (host.pending) { host.again = true; return host.pending }
    host.pending = (async () => {
      do {
        host.again = false
        try {
          const parsed = parseWorkspaces(await this.io.request(host.id, 'worktree.ps', { limit: 2000 }))
          if (this.disposed || this.hosts.get(host.id) !== host) return
          host.workspaces = parsed.workspaces; host.partial = parsed.partial; host.metadataReady = true; host.error = undefined
          this.ready(); this.notify()
        } catch { if (!this.disposed) { host.error = 'Native workspace snapshot unavailable; refresh to retry.'; this.ready(); this.notify() } }
      } while (host.again && !this.disposed)
    })().finally(() => { host.pending = undefined })
    return host.pending
  }
  private scheduleRefresh(host: Host): void {
    if (this.disposed || host.debounce) return
    host.debounce = setTimeout(() => { host.debounce = undefined; void this.refresh(host) }, 100)
    host.debounce.unref?.()
  }
  private connect(host: Host): void {
    const generation = ++host.generation
    const current = () => !this.disposed && this.hosts.get(host.id) === host && host.generation === generation
    const lost = () => {
      if (!current()) return
      this.closeHost(host)
      this.notify()
      host.retry = setTimeout(() => {
        host.retry = undefined
        if (this.disposed || this.hosts.get(host.id) !== host) return
        host.controller = new AbortController()
        this.connect(host); void this.refresh(host)
      }, Math.min(30000, this.retryMs * 2 ** Math.min(host.failures++, 5)))
      host.retry.unref?.()
    }
    const subscribe = (method: string, receive: (event: Record<string, unknown>) => void) => {
      void this.io.subscribe(host.id, method, (value) => {
        if (!current() || !value || typeof value !== 'object') return
        try { receive(value as Record<string, unknown>) } catch { lost() }
      }, lost, host.controller.signal).then((stream) => { if (current()) host.streams.push(stream); else stream.close() }, lost)
    }
    subscribe('session.tabs.subscribeAll', (event) => {
      if (event.type === 'snapshots' && Array.isArray(event.snapshots)) {
        const next = new Map<string, Tab[]>()
        for (const snapshot of event.snapshots) if (snapshot && typeof snapshot.worktree === 'string') next.set(snapshot.worktree, parseTabs(snapshot))
        host.tabs = next; host.tabsReady = event.authoritative === true
        if (host.tabsReady && host.eventsReady) host.failures = 0
        if (host.metadataReady && [...next.keys()].some((id) => !host.workspaces.some((w) => w.id === id))) this.scheduleRefresh(host)
        this.notify()
      } else if (event.type === 'updated' && typeof event.worktree === 'string') {
        const tabs = event.removed === true ? [] : parseTabs(event)
        host.tabs.set(event.worktree, tabs)
        // New native tabs can be rendered from the tab/status streams; unknown workspace metadata is fetched once.
        if (!host.workspaces.some((w) => w.id === event.worktree) || tabs.some((t) => t.kind === 'terminal')) this.scheduleRefresh(host)
        this.notify()
      } else if (event.type === 'end') lost()
    })
    subscribe('runtime.clientEvents.subscribe', (event) => {
      if (event.type === 'ready') { host.eventsReady = true; if (host.tabsReady) host.failures = 0; this.notify() }
      else if (event.type === 'end') lost()
      else if (typeof event.type === 'string') {
        if (/environment/i.test(event.type)) void this.discover()
        if (/^(worktree|workspace|repo|folder|project)/i.test(event.type) || /unread|agentListChanged|agentOrchestration|terminalAgent|terminalExit/i.test(event.type)) this.scheduleRefresh(host)
      }
    })
  }
  snapshot(): Snapshot {
    const rows = new Map<string, InventoryRow>(), warnings: string[] = [], diagnostics = ['Live Agents 0.3.2', 'Native workspace/tab/status inventory; no CLI inventory calls.']
    let live = this.hosts.size > 0 && !this.discoveryError
    if (this.discoveryError) warnings.push(this.discoveryError)
    for (const host of this.hosts.values()) {
      const healthy = host.metadataReady && host.tabsReady && host.eventsReady && this.status.isLive(host.id) && !host.error && !host.partial
      live &&= healthy
      if (host.error) warnings.push(`${host.name}: ${host.error}`)
      if (host.partial) warnings.push(`${host.name}: Orca returned a partial workspace inventory.`)
      diagnostics.push(`${host.name}: ${healthy ? 'native push connected' : 'connecting or native snapshot fallback'}; ${host.workspaces.length} workspaces.`)
      for (const w of host.workspaces) {
        if (w.bot) continue
        const tabs = host.tabs.get(w.id)
        const nativeTabs = host.tabsReady ? (tabs ?? []).filter((t) => t.kind === 'agent-session' && t.sessionId) : undefined
        const nativeAgents: Tab[] = nativeTabs ?? w.agents.filter((a) => a.native && a.sessionId).map((a) => ({ id: '', kind: 'agent-session', sessionId: a.sessionId!, title: a.title, agent: a.agent, state: a.state, updatedAt: a.updatedAt, unread: a.unread }))
        for (const tab of nativeAgents) {
          const id = tab.sessionId!
          const pushed = this.status.get(host.id, id)
          const base = w.agents.find((a) => a.sessionId === id)
          const status = pushed?.workspaceId === w.id && (this.status.isLive(host.id) || pushed.updatedAt >= Math.max(base?.updatedAt ?? 0, tab.updatedAt)) ? pushed : undefined
          const current = status?.state ?? tab.state ?? base?.state
          const unread = tab.unread ?? base?.unread ?? w.unread
          if (!current) continue
          const key = JSON.stringify([host.id, w.id, id])
          rows.set(key, { key, workspaceId: w.id, workspace: w.name, project: w.project, branch: w.name,
            ...(unread === undefined ? {} : { unread }), title: status?.title || tab.title || base?.title || `${tab.agent} · ${w.name}`,
            agent: tab.agent, state: current, lastActivityAt: Math.max(status?.updatedAt ?? 0, tab.updatedAt, base?.updatedAt ?? 0), since: status?.since ?? base?.since ?? 0, terminalId: null,
            route: { environment: host.id, workspaceId: w.id, sessionId: id, kind: 'chat', paneKey: '' } })
        }
        for (const a of w.agents.filter((a) => !a.native)) {
          if (host.tabsReady && !(tabs ?? []).some((t) => t.kind === 'terminal' && a.paneKey.startsWith(`${t.id}:`))) continue
          const key = JSON.stringify([host.id, w.id, a.sessionId ?? a.paneKey])
          const unread = (tabs ?? []).find((t) => t.kind === 'terminal' && a.paneKey.startsWith(`${t.id}:`))?.unread ?? a.unread ?? w.unread
          rows.set(key, { key, workspaceId: w.id, workspace: w.name, project: w.project, branch: w.name,
            ...(unread === undefined ? {} : { unread }), title: a.title || `${a.agent} · ${w.name}`, agent: a.agent,
            state: a.state, lastActivityAt: a.updatedAt, since: a.since, terminalId: null,
            route: { environment: host.id, workspaceId: w.id, sessionId: a.sessionId, kind: 'terminal', paneKey: a.paneKey } })
        }
      }
    }
    return { agents: [...rows.values()], live, loading: [...this.hosts.values()].some((h) => !h.metadataReady && !h.error), warnings, diagnostics }
  }
  private closeHost(host: Host): void {
    host.generation++; host.tabsReady = false; host.eventsReady = false
    host.controller.abort(); host.streams.forEach((s) => s.close()); host.streams = []
    clearTimeout(host.retry); clearTimeout(host.debounce); host.retry = undefined; host.debounce = undefined
  }
  dispose(): void {
    this.disposed = true; clearTimeout(this.notifyTimer); this.status.dispose()
    for (const host of this.hosts.values()) this.closeHost(host)
    this.hosts.clear(); this.ready()
  }
}
