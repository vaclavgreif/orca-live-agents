import { assert, test } from 'orca/testing'
import { activateLocalChat, listLocalChats, nativeTabReader, revealChatWithConnections, type RuntimeConnection, type RemoteSender } from './navigation'

const location = { environment: 'paired server', worktreeId: 'server-repo::/remote/shop', sessionId: 'chat-2' }
function connections(navigated = true, tabs = [
  { id: 'actual-tab-1', type: 'agent-session', sessionId: 'chat-1', isActive: true },
  { id: 'actual-tab-2', type: 'agent-session', sessionId: 'chat-2', isActive: false }
]) {
  const calls: { target: string; method: string; params: unknown }[] = []
  const remote: RuntimeConnection = { call: async (method, params) => {
    calls.push({ target: 'remote', method, params })
    // This reproduces the failed public-plugin route: remote workspaces are absent locally.
    if (method !== 'session.tabs.list') throw new Error('no workspace has this id')
    return { result: { worktree: location.worktreeId, tabs } }
  } }
  const desktop: RuntimeConnection = { call: async (method, params) => {
    calls.push({ target: 'desktop', method, params })
    if (method !== 'terminal.reveal') throw new Error('no workspace has this id')
    return { result: { reveal: { navigated } } }
  } }
  return { remote, desktop, calls }
}

test('reveals the remote chat workspace using its observed tab ID and host', async () => {
  const c = connections()
  await revealChatWithConnections(c.remote, c.desktop, location)
  assert.deepEqual(c.calls, [
    { target: 'remote', method: 'session.tabs.list', params: { worktree: 'id:server-repo::/remote/shop' } },
    { target: 'desktop', method: 'terminal.reveal', params: { worktreeId: location.worktreeId, tabId: 'actual-tab-2', executionHostId: 'runtime:paired%20server' } }
  ])
})

test('does not claim success when the desktop refuses navigation', async () => {
  const c = connections(false)
  await assert.rejects(() => revealChatWithConnections(c.remote, c.desktop, location), /did not confirm/)
})

test('does not open another chat when the selected chat tab has closed', async () => {
  const c = connections(true, [{ id: 'actual-tab-1', type: 'agent-session', sessionId: 'chat-1', isActive: true }])
  await assert.rejects(() => revealChatWithConnections(c.remote, c.desktop, location), /Could not locate/)
  assert.equal(c.calls.length, 1)
})


test('paired discovery advertises native chat support instead of receiving a filtered CLI snapshot', async () => {
  const c = connections()
  const capability = 'agent-session.structured.v1'
  let observed: readonly string[] = []
  const send: RemoteSender = async (_connection, method, params, _timeout, _envelope, _status, _signal, capabilities) => {
    observed = capabilities
    const reply = await c.remote.call(method, params)
    if (!capabilities.includes(capability)) return { result: { worktree: location.worktreeId, tabs: [] } }
    return reply
  }
  // The old transport's capability list yields the exact false-closed symptom.
  await assert.rejects(() => revealChatWithConnections(nativeTabReader({}, send, []), c.desktop, location), /Could not locate/)
  c.calls.length = 0
  await revealChatWithConnections(nativeTabReader({}, send, [capability]), c.desktop, location)
  assert.deepEqual(observed, [capability])
  assert.equal(c.calls[1].target, 'desktop')
})


test('native local inventory retains Orca chat identities and discards reply previews', async () => {
  const client: RuntimeConnection = { call: async () => ({ result: { agents: [
    { kind: 'chat', orcaSessionId: 'orca-chat', worktreeId: 'folder:example', title: 'Review', agent: 'codex', state: 'done', updatedAt: 12, lastAssistantMessage: 'PRIVATE_PREVIEW' },
    { kind: 'terminal', orcaSessionId: 'terminal-agent' }
  ] } }) }
  const chats = await listLocalChats(client)
  assert.equal(chats.length, 1)
  assert.equal(chats[0].sessionId, 'orca-chat')
  assert.equal(JSON.stringify(chats).includes('PRIVATE_PREVIEW'), false)
})

for (const accepts of [true, false]) test(`local chat activation verifies the exact tab (accepted=${accepts})`, async () => {
  let activated = false
  const calls: { method: string; params: unknown }[] = []
  const client: RuntimeConnection = { call: async (method, params) => {
    calls.push({ method, params })
    if (method === 'agentSession.reveal') { activated = accepts; return { result: { ok: true, sessionId: 'orca-chat', workspaceId: 'folder:example' } } }
    if (method !== 'session.tabs.list') throw new Error('Unexpected terminal navigation')
    return { result: { worktree: 'folder:example', tabs: [
      { id: 'tab-first', type: 'agent-session', sessionId: 'other-chat', isActive: !activated },
      { id: 'observed-second-tab', type: 'agent-session', sessionId: 'orca-chat', isActive: activated }
    ] } }
  } }
  const open = () => activateLocalChat(client, { environment: 'local', worktreeId: 'folder:example', sessionId: 'orca-chat' })
  if (accepts) await open()
  else await assert.rejects(open, /did not confirm/)
  assert.deepEqual(calls[1], { method: 'agentSession.reveal', params: { sessionId: 'orca-chat' } })
})

test('missing local chat cannot silently select another chat', async () => {
  const calls: string[] = []
  const client: RuntimeConnection = { call: async (method) => {
    calls.push(method)
    return { result: { worktree: 'folder:example', tabs: [{ id: 'other', type: 'agent-session', sessionId: 'other-chat', isActive: true }] } }
  } }
  await assert.rejects(() => activateLocalChat(client, { environment: 'local', worktreeId: 'folder:example', sessionId: 'missing' }), /Could not locate/)
  assert.deepEqual(calls, ['session.tabs.list'])
})


test('local reveal refuses success when Orca returns another chat identity', async () => {
  const client: RuntimeConnection = { call: async (method) => method === 'agentSession.reveal'
    ? { result: { ok: true, sessionId: 'other-chat', workspaceId: 'folder:example' } }
    : { result: { worktree: 'folder:example', tabs: [{ id: 'tab', type: 'agent-session', sessionId: 'requested-chat', isActive: true }] } }
  }
  await assert.rejects(() => activateLocalChat(client, { environment: 'local', worktreeId: 'folder:example', sessionId: 'requested-chat' }), /requested local chat identity/)
})


test('partial native inventories do not silently replace complete public agent listings', async () => {
  const client: RuntimeConnection = { call: async () => ({ result: { agents: [], truncated: true } }) }
  await assert.rejects(() => listLocalChats(client), /incomplete native agent inventory/)
})
