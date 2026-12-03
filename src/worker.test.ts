import { beforeEach, afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ChatLocation } from './navigation'

const noFeed = () => ({ sync() {}, get() { return undefined }, isLive() { return false }, dispose() {} })
const revealedChats: ChatLocation[] = []
const workerModule = { default: (orca: OrcaWorkerApi) => main.default(orca, { revealChat: async (location) => { revealedChats.push(location) } }, async () => undefined, noFeed) }

let originalCli: string | undefined
beforeEach(async () => {
  const { resolve } = await import('node:path')
  revealedChats.length = 0
  originalCli = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = resolve('src/fixtures/fake-orca')
})
afterEach(() => {
  main.deactivate()
  if (originalCli === undefined) delete process.env.ORCA_CLI_COMMAND
  else process.env.ORCA_CLI_COMMAND = originalCli
  delete process.env.LIVE_AGENTS_TEST_CLI_MODE
})

const workspaces = ['alpha', 'beta'].map((id) => ({ id, name: id, kind: 'folder', path: '/tmp/' + id, branch: null, hostId: 'local' }))
const agent = { terminalId: 't1', sessionId: 's1', title: 'Build theme', agent: 'codex', state: 'working', stateStartedAt: 1 }

test('collects separate workspaces and opens the chosen terminal', async () => {
  const host = mockHost({ results: {
    'workspace.list': { workspaces, truncated: false },
    'agents.list': { agents: [agent] },
    'terminal.focus': { focused: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 2)
    assert.equal(new Set(data.agents.map((row) => row.key)).size, 2)
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: 'alpha' }, { workspaceId: 'beta' }])
    assert.deepEqual(await worker.request('agents.open', { key: data.agents[0].key }), { opened: true })
    assert.equal(host.callsOf('terminal.focus').length, 1)
    await assert.rejects(() => worker.request('agents.open', { key: 'unknown' }))
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('reports incomplete workspace data and falls back to workspace navigation', async () => {
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [workspaces[0]], truncated: true },
    'agents.list': { agents: [agent] },
    'terminal.focus': () => { throw hostError('action_failed', 'Terminal closed') },
    'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.warnings.length, 1)
    await worker.request('agents.open', { key: data.agents[0].key })
    assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'alpha' })
  } finally { await worker.deactivate() }
})

test('includes agents on a paired runtime when desktop agents.list is empty', async () => {
  const { resolve } = await import('node:path')
  const previous = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = resolve('src/fixtures/fake-orca')
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ id: 'remote-w1', kind: 'worktree', name: 'feature/cart', project: 'Example', path: '/remote/shop', branch: 'feature/cart', hostId: 'runtime:test-remote' }], truncated: false },
    'agents.list': { agents: [] },
    'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 1)
    assert.equal(data.agents[0].title, 'Implement checkout')
    assert.equal(data.agents[0].state, 'working')
    assert.equal(data.agents[0].workspaceId, 'remote-w1')
    assert.equal(data.agents[0].unread, true)
    assert.equal(data.agents[0].project, 'Example')
    assert.equal(data.agents[0].lastActivityAt, 100)
    assert.deepEqual(data.warnings, [])
    assert.equal(JSON.stringify(data).includes('PRIVATE_PREVIEW'), false)
    assert.deepEqual(await worker.request('agents.open', { key: data.agents[0].key }), { opened: true })
    assert.deepEqual(revealedChats, [{ environment: 'test-remote', worktreeId: 'repo::/remote/shop', sessionId: 'remote-session' }])
    assert.equal(host.callsOf('workspace.open').length, 0)
  } finally {
    await worker.deactivate()
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previous
  }
})

test('remote connection failure preserves local agents and reports the coverage gap', async () => {
  const { resolve } = await import('node:path')
  const previous = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = resolve('src/fixtures/fake-orca')
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'offline'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [workspaces[0], { id: 'remote-w1', kind: 'folder', name: 'remote', path: '/remote/shop', branch: null, hostId: 'runtime:test-remote' }], truncated: false },
    'agents.list': { agents: [agent] }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 1)
    assert.equal(data.agents[0].workspaceId, 'alpha')
    assert.ok(data.warnings[0].includes('test-remote'))
    assert.equal(host.callsOf('agents.list').length, 1)
  } finally {
    await worker.deactivate()
    delete process.env.LIVE_AGENTS_TEST_CLI_MODE
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previous
  }
})

test('discovers paired hosts even when desktop workspace.list has no remote workspaces', async () => {
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'paired'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [], truncated: false },
    'agents.list': { agents: [] },
    'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 1)
    assert.equal(data.agents[0].title, 'Implement checkout')
    assert.equal(data.agents[0].workspaceId, '')
    assert.deepEqual(await worker.request('agents.open', { key: data.agents[0].key }), { opened: true })
    assert.deepEqual(revealedChats, [{ environment: 'test-remote', worktreeId: 'repo::/remote/shop', sessionId: 'remote-session' }])
    assert.equal(host.callsOf('workspace.open').length, 0)
    assert.deepEqual(data.warnings, [])
  } finally { await worker.deactivate() }
})

test('requests native workspace unread status and attaches it to local agents', async () => {
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ ...workspaces[0], project: 'Example', status: { state: 'done', unread: true, terminalCount: 1, lastActivityAt: 500 } }], truncated: false },
    'agents.list': { agents: [{ ...agent, state: 'done' }] }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents[0].unread, true)
    assert.equal(data.agents[0].project, 'Example')
    assert.equal(data.agents[0].lastActivityAt, 500)
    assert.deepEqual(host.callsOf('workspace.list'), [{ includeStatus: true }])
  } finally { await worker.deactivate() }
})

test('unavailable unread status does not hide remote agents or invent a read state', async () => {
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'unread-offline'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ id: 'remote-w1', kind: 'folder', name: 'remote', path: '/remote/shop', branch: null, hostId: 'runtime:test-remote' }], truncated: false },
    'agents.list': { agents: [] },
    'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 1)
    assert.equal(data.agents[0].unread, undefined)
    assert.deepEqual(data, JSON.parse(JSON.stringify(data)))
    assert.ok(data.diagnostics?.some((line) => line.includes('unread status could not be read')))
  } finally { await worker.deactivate() }
})

test('remote terminal agents still use verified terminal navigation', async () => {
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'terminal'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ id: 'remote-w1', kind: 'folder', name: 'remote', path: '/remote/shop', branch: null, hostId: 'runtime:test-remote' }], truncated: false },
    'agents.list': { agents: [] }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.deepEqual(await worker.request('agents.open', { key: data.agents[0].key }), { opened: true })
    assert.equal(host.callsOf('workspace.open').length, 0)
  } finally { await worker.deactivate() }
})

test('remote CLI reports useful error codes and refuses unverified focus', async () => {
  const { focusRemoteAgent } = await import('./remote')
  await assert.rejects(() => focusRemoteAgent('test-remote', 'remote-session'), /terminal_unsupported_for_agent_session/)
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'focus-unavailable'
  await assert.rejects(() => focusRemoteAgent('test-remote', 'terminal-session'), /could not bring that terminal into view/)
})


test('excludes bot homes and bot-owned workspaces locally without filtering by title', async () => {
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [
      { ...workspaces[0], id: 'bot-home', path: '/tmp/test-bot' },
      { ...workspaces[0], id: 'different-api-id', path: '/tmp/test-bot-child' },
      workspaces[1]
    ], truncated: false },
    'agents.list': { agents: [{ ...agent, title: 'Swissblanc Monitor' }] }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 1)
    assert.equal(data.agents[0].workspaceId, 'beta')
    assert.equal(data.agents[0].title, 'Swissblanc Monitor')
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: 'beta' }])
  } finally { await worker.deactivate() }
})

test('excludes bot-owned remote agents from snapshots and navigation', async () => {
  process.env.LIVE_AGENTS_TEST_CLI_MODE = 'bot'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ ...workspaces[0], hostId: 'runtime:test-remote' }], truncated: false }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 0)
    assert.deepEqual(data.warnings, [])
    await assert.rejects(() => worker.request('agents.open', { key: JSON.stringify(['test-remote', 'remote-session']) }), /no longer listed/)
  } finally { await worker.deactivate() }
})


test('local chat clicks use native Orca identities and select the chosen chat after opening its workspace', async () => {
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [workspaces[0]], truncated: false },
    'agents.list': { agents: [
      { ...agent, terminalId: null, sessionId: 'provider-session-first' },
      { ...agent, terminalId: null, sessionId: 'provider-session-second' }
    ] },
    'workspace.open': { opened: true }
  } })
  const module = { default: (orca: OrcaWorkerApi) => main.default(orca, { revealChat: async (location) => { revealedChats.push(location) } }, async () => [
    { sessionId: 'orca-first', worktreeId: 'repo::/tmp/alpha', title: 'First chat', agent: 'codex', state: 'done', updatedAt: 1 },
    { sessionId: 'orca-second', worktreeId: 'repo::/tmp/alpha', title: 'Second chat', agent: 'codex', state: 'working', updatedAt: 2 }
  ], noFeed) }
  const worker = await mountWorker(module, { host })
  try {
    const data = await worker.request('agents.snapshot')
    assert.equal(data.agents.length, 2)
    assert.equal(JSON.stringify(data).includes('provider-session'), false)
    const selected = data.agents.find((row) => row.title === 'Second chat')!
    await worker.request('agents.open', { key: selected.key })
    assert.deepEqual(revealedChats, [{ environment: 'local', worktreeId: 'repo::/tmp/alpha', sessionId: 'orca-second' }])
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'alpha' }])
    assert.equal(host.callsOf('terminal.focus').length, 0)
  } finally { await worker.deactivate() }
})


test('native push patches only inventoried agents and performs no additional host reads', async () => {
  let changed = () => {}
  let live = false
  let latest = { sessionId: 'native', workspaceId: 'repo::/tmp/alpha', state: 'waiting' as const, updatedAt: 20, since: 10 }
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [workspaces[0]], truncated: false },
    'agents.list': { agents: [] }
  } })
  const module = { default: (orca: OrcaWorkerApi) => main.default(orca, { revealChat: async () => {} }, async () => [
    { sessionId: 'native', worktreeId: 'repo::/tmp/alpha', title: 'Shop', agent: 'codex', state: 'working', updatedAt: 1 }
  ], (cb) => { changed = cb; return { sync() {}, isLive() { return live }, get(_host, id) { return id === 'native' ? latest : undefined }, dispose() {} } }) }
  const worker = await mountWorker(module, { host })
  try {
    await worker.request('agents.snapshot')
    const reads = host.callsOf('workspace.list').length
    live = true; changed()
    await new Promise((resolve) => setTimeout(resolve, 130))
    const pushed = worker.posts.at(-1)?.payload as import('./protocol').Snapshot
    assert.equal(pushed.agents.length, 1)
    assert.equal(pushed.agents[0].state, 'waiting')
    assert.equal(pushed.live, true)
    assert.equal(host.callsOf('workspace.list').length, reads)
    live = false; changed()
    await new Promise((resolve) => setTimeout(resolve, 130))
    const disconnected = worker.posts.at(-1)?.payload as import('./protocol').Snapshot
    assert.equal(disconnected.live, false)
    assert.equal(disconnected.agents[0].state, 'waiting')
  } finally { main.deactivate(); await worker.deactivate() }
})
