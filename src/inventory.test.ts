import { assert, test } from 'orca/testing'
import { NativeInventory, parseWorkspaces, type InventoryServices } from './inventory'
import type { NativeStatus } from './native-feed'
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const agent = { orcaSessionId: 'a', paneKey: 'structured-agent-session-a:surface', state: 'done', agentType: 'codex', conversationName: 'First', updatedAt: 1 }
const workspace = { worktreeId: 'w', displayName: 'master', repo: 'Shop', unread: false, agents: [agent] }
const tab = (id = 'a') => ({ id: `tab-${id}`, type: 'agent-session', sessionId: id, title: id, agent: 'codex', chatStatus: { state: 'working', updatedAt: 2 } })
function fixture(saved: { id: string; name: string }[] = []) {
  let metadata: unknown = { worktrees: [workspace, { ...workspace, worktreeId: 'bot', bot: 'Monitor' }] }
  let calls = 0, changed = () => {}
  const streams: { host: string; method: string; receive(value: unknown): void; lost(): void; signal: AbortSignal; closed: boolean }[] = []
  const statuses = new Map<string, NativeStatus>()
  const io: InventoryServices = {
    hosts: async () => saved,
    request: async () => { calls++; return metadata },
    subscribe: async (host, method, receive, lost, signal) => {
      const stream = { host, method, receive, lost, signal, closed: false }; streams.push(stream)
      return { close() { stream.closed = true } }
    },
    status: (cb) => { changed = cb; return { sync() {}, isLive() { return true }, get(host, id) { return statuses.get(`${host}:${id}`) }, dispose() {} } }
  }
  const hub = new NativeInventory(() => {}, io, 5)
  const stream = (method: string, host = 'local') => streams.filter((s) => s.method === method && s.host === host).at(-1)!
  const ready = () => {
    stream('session.tabs.subscribeAll').receive({ type: 'snapshots', authoritative: true, snapshots: [{ worktree: 'w', tabs: [tab()] }, { worktree: 'bot', tabs: [tab()] }] })
    stream('runtime.clientEvents.subscribe').receive({ type: 'ready' })
  }
  return { hub, io, streams, stream, ready, statuses, push: () => changed(), calls: () => calls, metadata: (value: unknown) => { metadata = value } }
}

test('cached native inventory renders open chats, excludes bots and performs no periodic reads', async () => {
  const f = fixture()
  try {
    await f.hub.read(); f.ready()
    const first = f.hub.snapshot()
    assert.equal(first.agents.length, 1)
    assert.equal(first.live, true)
    await f.hub.read(); await f.hub.read(); await pause(150)
    assert.equal(f.calls(), 1)
    f.statuses.set('local:a', { sessionId: 'a', workspaceId: 'w', state: 'waiting', updatedAt: 30, since: 20 })
    f.push()
    assert.equal(f.hub.snapshot().agents[0].state, 'waiting')
    assert.equal(f.calls(), 1)
  } finally { f.hub.dispose() }
})

test('tab open and close events change membership without an inventory fetch', async () => {
  const f = fixture()
  try {
    await f.hub.read(); f.ready()
    f.stream('session.tabs.subscribeAll').receive({ type: 'updated', worktree: 'w', tabs: [tab(), tab('new')] })
    assert.equal(f.hub.snapshot().agents.length, 2)
    f.stream('session.tabs.subscribeAll').receive({ type: 'updated', worktree: 'w', tabs: [tab('new')] })
    assert.equal(f.hub.snapshot().agents.length, 1)
    assert.equal(f.hub.snapshot().agents[0].title, 'new')
    await pause(150)
    assert.equal(f.calls(), 1)
  } finally { f.hub.dispose() }
})

test('native metadata invalidations update unread state and are coalesced', async () => {
  const f = fixture()
  try {
    await f.hub.read(); f.ready()
    f.metadata({ worktrees: [{ ...workspace, unread: true }] })
    for (let i = 0; i < 10; i++) f.stream('runtime.clientEvents.subscribe').receive({ type: 'worktreeRowsChanged' })
    await pause(150)
    assert.equal(f.calls(), 2)
    assert.equal(f.hub.snapshot().agents[0].unread, true)
  } finally { f.hub.dispose() }
})

test('native per-agent unread verdicts override the older workspace marker and update when read', async () => {
  const f = fixture()
  const second = { ...agent, orcaSessionId: 'b', paneKey: 'structured-agent-session-b:surface', activity: { listed: true, unread: false } }
  f.metadata({ worktrees: [{ ...workspace, unread: false, agents: [{ ...agent, activity: { listed: true, unread: true } }, second] }] })
  try {
    await f.hub.read(); f.ready()
    f.stream('session.tabs.subscribeAll').receive({ type: 'updated', worktree: 'w', tabs: [tab(), tab('b')] })
    assert.deepEqual(f.hub.snapshot().agents.map((row) => row.unread), [true, false])
    f.metadata({ worktrees: [{ ...workspace, unread: true, agents: [{ ...agent, activity: { listed: true, unread: false } }, second] }] })
    f.stream('runtime.clientEvents.subscribe').receive({ type: 'agentListChanged' })
    await pause(150)
    assert.equal(f.calls(), 2)
    assert.deepEqual(f.hub.snapshot().agents.map((row) => row.unread), [false, false])
  } finally { f.hub.dispose() }
})

test('native tab unread markers are retained when no per-agent verdict is available', async () => {
  const f = fixture()
  try {
    await f.hub.read(); f.ready()
    f.stream('session.tabs.subscribeAll').receive({ type: 'updated', worktree: 'w', tabs: [{ ...tab(), unread: true }] })
    assert.equal(f.hub.snapshot().agents[0].unread, true)
    f.stream('session.tabs.subscribeAll').receive({ type: 'updated', worktree: 'w', tabs: [{ ...tab(), unread: false }] })
    assert.equal(f.hub.snapshot().agents[0].unread, false)
  } finally { f.hub.dispose() }
})

test('disconnects preserve inventory, reconnect and ignore callbacks from retired sockets', async () => {
  const f = fixture()
  try {
    await f.hub.read(); f.ready()
    const old = f.stream('session.tabs.subscribeAll')
    old.lost()
    assert.equal(f.hub.snapshot().live, false)
    assert.equal(f.hub.snapshot().agents.length, 1)
    assert.equal(old.signal.aborted, true)
    old.receive({ type: 'updated', worktree: 'w', tabs: [] })
    await pause(30)
    f.ready()
    assert.equal(f.hub.snapshot().agents.length, 1)
    assert.equal(f.hub.snapshot().live, true)
  } finally { f.hub.dispose() }
})

test('unreachable remote hosts do not block the local native snapshot', async () => {
  const f = fixture([{ id: 'offline', name: 'Offline server' }])
  const request = f.io.request
  f.io.request = (host, ...args) => host === 'offline' ? new Promise(() => {}) : request(host, ...args)
  try {
    const result = await f.hub.read()
    assert.equal(result.agents.length, 1)
    assert.equal(result.loading, true)
    assert.equal(result.live, false)
  } finally { f.hub.dispose() }
})

test('native boundary drops transcript content and reports partial inventory', () => {
  const parsed = parseWorkspaces({ worktrees: [{ ...workspace, agents: [{ ...agent, prompt: 'PRIVATE', toolInput: 'PRIVATE', lastAssistantMessage: 'PRIVATE' }] }], truncated: true })
  assert.equal(parsed.partial, true)
  assert.equal(JSON.stringify(parsed).includes('PRIVATE'), false)
})

test('a complete per-host snapshot is not partial merely because it excludes paired hosts', async () => {
  const f = fixture([{ id: 'server', name: 'Server' }])
  const request = f.io.request
  f.io.request = (host, ...args) => host === 'local'
    ? Promise.resolve({ worktrees: [workspace], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: ['runtime:server'] } })
    : request(host, ...args)
  try {
    await f.hub.read(); f.ready()
    f.stream('session.tabs.subscribeAll', 'server').receive({ type: 'snapshots', authoritative: true, snapshots: [{ worktree: 'w', tabs: [tab()] }] })
    f.stream('runtime.clientEvents.subscribe', 'server').receive({ type: 'ready' })
    const snapshot = f.hub.snapshot()
    assert.deepEqual(snapshot.warnings, [])
    assert.equal(snapshot.live, true)
    assert.equal(snapshot.agents.length, 2)
  } finally { f.hub.dispose() }
})

test('real truncation and failed paired-host reads still warn', async () => {
  const f = fixture([{ id: 'server', name: 'Server' }])
  f.io.request = async (host) => {
    if (host === 'server') throw new Error('Offline')
    return { worktrees: [workspace], truncated: true, hostScope: { hostIds: ['local'], omittedHostIds: ['runtime:server'] } }
  }
  try {
    await f.hub.read(); f.ready()
    const snapshot = f.hub.snapshot()
    assert.ok(snapshot.warnings.includes('Local: Orca returned a partial workspace inventory.'))
    assert.ok(snapshot.warnings.some((warning) => warning.startsWith('Server: Native workspace snapshot unavailable')))
    assert.equal(snapshot.live, false)
  } finally { f.hub.dispose() }
})
