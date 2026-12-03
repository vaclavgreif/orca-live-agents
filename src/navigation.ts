import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type ChatLocation = { environment: string; worktreeId: string; sessionId: string }
export type RuntimeConnection = { call(method: string, params: unknown): Promise<{ result: unknown }> }
export type ChatNavigation = { revealChat(location: ChatLocation): Promise<void> }
export type RemoteSender = (connection: unknown, method: string, params: unknown, timeout: number, envelope: undefined, validateStatus: undefined, signal: undefined, capabilities: readonly string[]) => Promise<{ result: unknown }>

export function nativeTabReader(connection: unknown, send: RemoteSender, capabilities: readonly string[]): RuntimeConnection {
  return { call: async (method, params) => {
    if (method !== 'session.tabs.list') throw new Error('Only tab discovery is supported by this connection.')
    return send(connection, method, params, 15000, undefined, undefined, undefined, capabilities)
  } }
}

type RuntimeClientConstructor = new (profile?: string, timeout?: number, pairing?: null, environment?: string | null) => RuntimeConnection

const initializedStores = new Set<string>()

export function initializeEnvironmentStore(file: string): void {
  const execution = join(dirname(file), '..', '..', 'shared', 'remote-runtime', 'host-store', 'runtime-environment-store-execution.js')
  // Older Orca releases predate worker-backed environment storage.
  if (initializedStores.has(execution) || !existsSync(execution)) return
  const { useInlineEnvironmentStoreForCli } = createRequire(file)(execution) as { useInlineEnvironmentStoreForCli(): void }
  // We embed the CLI client in a Node plugin worker, not Orca's Electron main
  // process. Match the CLI bootstrap before the first pairing-store operation:
  // its background worker entry cannot be resolved in every packaged layout.
  useInlineEnvironmentStoreForCli()
  initializedStores.add(execution)
}

export function runtimeClientModule(): string {
  const contents = process.execPath.indexOf('/Contents/')
  const roots = [
    process.env.ORCA_CLI_BIN_DIR ? dirname(process.env.ORCA_CLI_BIN_DIR) : '',
    contents >= 0 ? process.execPath.slice(0, contents) + '/Contents/Resources' : '',
    join(dirname(process.execPath), 'resources'),
    '/Applications/Orca.app/Contents/Resources'
  ]
  for (const root of roots) {
    if (!root) continue
    const file = join(root, 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
    if (existsSync(file)) return file
  }
  throw new Error('This Orca installation does not expose its desktop navigation client.')
}

export function localRuntimeClient(): RuntimeConnection {
  const file = runtimeClientModule()
  initializeEnvironmentStore(file)
  const { RuntimeClient } = createRequire(file)(file) as { RuntimeClient: RuntimeClientConstructor }
  return new RuntimeClient(undefined, 15000, null, null)
}

export type LocalChat = { sessionId: string; worktreeId: string; title: string; agent: string; state: 'working' | 'blocked' | 'waiting' | 'done'; updatedAt: number }

export async function listLocalChats(client: RuntimeConnection = localRuntimeClient()): Promise<LocalChat[]> {
  const reply = await client.call('agent.list', {})
  const result = reply.result as { agents?: unknown; truncated?: boolean }
  if (!Array.isArray(result?.agents)) throw new Error('Orca returned no native agent inventory.')
  if (result.truncated) throw new Error('Orca returned an incomplete native agent inventory.')
  return result.agents.flatMap((agent) => {
    if (agent?.kind !== 'chat') return []
    if (typeof agent.orcaSessionId !== 'string' || typeof agent.worktreeId !== 'string' || !['working', 'blocked', 'waiting', 'done'].includes(agent.state)) throw new Error('Orca returned an invalid native agent identity.')
    return [{ sessionId: agent.orcaSessionId, worktreeId: agent.worktreeId, title: typeof agent.title === 'string' ? agent.title.slice(0, 512) : '', agent: typeof agent.agent === 'string' ? agent.agent : 'Agent', state: agent.state, updatedAt: typeof agent.updatedAt === 'number' && Number.isFinite(agent.updatedAt) ? agent.updatedAt : 0 }]
  })
}

function worktreeSelector(id: string): string {
  return id.startsWith('folder:') ? id : `id:${id}`
}

export async function activateLocalChat(client: RuntimeConnection, location: ChatLocation): Promise<void> {
  const params = { worktree: worktreeSelector(location.worktreeId) }
  const reply = await client.call('session.tabs.list', params)
  type Tabs = { worktree?: string; tabs?: { id: string; type: string; sessionId?: string; isActive?: boolean }[] }
  const snapshot = reply.result as Tabs
  if (snapshot?.worktree !== location.worktreeId || !Array.isArray(snapshot.tabs)) throw new Error('Orca did not return the requested local workspace.')
  const matches = snapshot.tabs.filter((tab) => tab.type === 'agent-session' && tab.sessionId === location.sessionId)
  const tab = matches.find((item) => item.isActive) ?? matches[0]
  if (!tab?.id) throw new Error('Could not locate this chat in the local tab listing.')
  const revealed = (await client.call('agentSession.reveal', { sessionId: location.sessionId })).result as { ok?: boolean; sessionId?: string; workspaceId?: string }
  if (revealed?.ok !== true || revealed.sessionId !== location.sessionId || revealed.workspaceId !== location.worktreeId) throw new Error('Orca did not confirm the requested local chat identity.')
  const confirmed = (await client.call('session.tabs.list', params)).result as Tabs
  if (confirmed?.worktree !== location.worktreeId || !confirmed.tabs?.some((item) => item.id === tab.id && item.sessionId === location.sessionId && item.isActive)) throw new Error('Orca did not confirm that the selected chat became active.')
}

export async function revealChatWithConnections(remote: RuntimeConnection, desktop: RuntimeConnection, location: ChatLocation): Promise<void> {
  // The agent status pane key is synthetic; only the tab snapshot gives the real tab ID.
  const reply = await remote.call('session.tabs.list', { worktree: worktreeSelector(location.worktreeId) })
  const snapshot = reply.result as { worktree?: string; tabs?: { id?: string; type?: string; sessionId?: string; isActive?: boolean }[] }
  if (snapshot?.worktree !== location.worktreeId || !Array.isArray(snapshot.tabs)) {
    throw new Error('Orca did not return the requested chat workspace.')
  }
  const matches = snapshot.tabs.filter((tab) => tab.type === 'agent-session' && tab.sessionId === location.sessionId && typeof tab.id === 'string')
  const tab = matches.find((item) => item.isActive) ?? matches[0]
  if (!tab?.id) throw new Error("Could not locate this chat in the server tab listing.")
  // Same local-only reveal request Orca's paired terminal CLI uses. It selects the
  // execution host in the renderer instead of resolving a remote ID in the local database.
  const revealed = await desktop.call('terminal.reveal', {
    worktreeId: snapshot.worktree,
    tabId: tab.id,
    executionHostId: `runtime:${encodeURIComponent(location.environment)}`
  })
  const result = revealed.result as { reveal?: { navigated?: boolean } }
  if (result?.reveal?.navigated !== true) throw new Error('Orca did not confirm that the remote workspace was shown.')
}

export const desktopNavigation: ChatNavigation = {
  async revealChat(location) {
    if (location.environment === 'local') return activateLocalChat(localRuntimeClient(), location)
    const file = runtimeClientModule()
    initializeEnvironmentStore(file)
    const { RuntimeClient } = createRequire(file)(file) as { RuntimeClient: RuntimeClientConstructor }
    const runtimeDir = dirname(file)
    const out = join(runtimeDir, '..', '..')
    const require = createRequire(file)
    const { getDefaultUserDataPath } = require(join(runtimeDir, 'profile', 'metadata.js')) as { getDefaultUserDataPath(): string }
    const { resolveRemoteConnection } = require(join(runtimeDir, 'pairing', 'runtime-remote-pairing.js')) as { resolveRemoteConnection(profile: string, pairing: null, environment: string): Promise<unknown> }
    const { sendRemoteRuntimeRequestOnSocket } = require(join(out, 'shared', 'remote-runtime', 'requests', 'remote-runtime-request-socket.js')) as { sendRemoteRuntimeRequestOnSocket: RemoteSender }
    const session = require(join(out, 'shared', 'agent-session', 'capabilities', 'agent-session-runtime-capabilities.js')) as Record<string, string>
    const surface = require(join(out, 'shared', 'agent-session', 'capabilities', 'structured-agent-session-surface-capabilities.js')) as Record<string, string>
    // The generic paired CLI transport intentionally hides native chat tabs.
    // Negotiate the same four chat-reader capabilities used by Orca's agent-read CLI.
    const capabilities = [
      session.STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
      session.CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
      surface.STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
      surface.PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY
    ]
    if (capabilities.some((value) => typeof value !== 'string')) throw new Error('This Orca build does not expose native chat discovery capabilities.')
    const connection = await resolveRemoteConnection(getDefaultUserDataPath(), null, location.environment)
    const remote = nativeTabReader(connection, sendRemoteRuntimeRequestOnSocket, capabilities)
    const desktop = new RuntimeClient(undefined, 15000, null, null)
    await revealChatWithConnections(remote, desktop, location)
  }
}
