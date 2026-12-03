import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Snapshot } from './protocol'
import type { InventoryRow } from './inventory'
import type { ChatLocation } from './navigation'
import type { OrcaWorkerApi } from 'orca/worker'
import * as main from './worker'

afterEach(() => main.deactivate())
const chat: InventoryRow = { key: 'chat', workspaceId: 'w', workspace: 'master', project: 'Shop', title: 'Build shop',
  agent: 'codex', state: 'working', since: 1, terminalId: null,
  route: { environment: 'local', workspaceId: 'w', sessionId: 'orca-chat', kind: 'chat', paneKey: '' } }
const data: Snapshot = { agents: [chat], warnings: [], live: true }

test('native inventory is returned without host enumeration and routing stays out of panel payloads', async () => {
  const revealed: ChatLocation[] = [], refresh: boolean[] = []
  const host = mockHost({ results: { 'workspace.open': { opened: true } } })
  const module = { default: (orca: OrcaWorkerApi) => main.default(orca, { revealChat: async (location) => { revealed.push(location) } }, () => ({
    read: async (force = false) => { refresh.push(force); return data }, snapshot: () => data, dispose() {}
  })) }
  const worker = await mountWorker(module, { host })
  try {
    const result = await worker.request('agents.snapshot')
    assert.equal(JSON.stringify(result).includes('route'), false)
    assert.deepEqual(host.callsOf('workspace.list'), [])
    assert.deepEqual(host.callsOf('agents.list'), [])
    await worker.request('agents.open', { key: 'chat' })
    assert.deepEqual(revealed, [{ environment: 'local', worktreeId: 'w', sessionId: 'orca-chat' }])
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'w' }])
    await worker.request('agents.snapshot', { refresh: true })
    assert.deepEqual(refresh, [false, true])
  } finally { await worker.deactivate() }
})

test('inventory pushes replace membership immediately and closed agents cannot be clicked', async () => {
  let current = data, changed = () => {}, disposed = false
  const host = mockHost()
  const module = { default: (orca: OrcaWorkerApi) => main.default(orca, undefined, (cb) => {
    changed = cb
    return { read: async () => current, snapshot: () => current, dispose() { disposed = true } }
  }), deactivate: main.deactivate }
  const worker = await mountWorker(module, { host })
  const before = await worker.request('agents.snapshot')
  current = { ...data, agents: [] }; changed()
  const after = worker.posts.at(-1)?.payload as Snapshot
  assert.equal(after.agents.length, 0)
  assert.ok(after.revision! > before.revision!)
  assert.equal(after.epoch, before.epoch)
  await assert.rejects(() => worker.request('agents.open', { key: 'chat' }), /no longer listed/)
  await worker.deactivate()
  assert.equal(disposed, true)
})

test('remote terminal focus uses native RPC and rejects unconfirmed navigation', async () => {
  const calls: string[] = []
  const terminal: InventoryRow = { ...chat, route: { ...chat.route, environment: 'remote', kind: 'terminal', sessionId: 'terminal-session' } }
  const host = mockHost()
  const module = { default: (orca: OrcaWorkerApi) => main.default(orca, undefined, () => ({
    read: async () => ({ ...data, agents: [terminal] }), snapshot: () => data, dispose() {}
  }), async (_host, method) => {
    calls.push(method)
    if (method === 'terminal.focus') return { focus: { navigated: false } }
    return { terminal: { worktreeId: 'wrong-workspace' } }
  }) }
  const worker = await mountWorker(module, { host })
  try {
    await worker.request('agents.snapshot')
    await assert.rejects(() => worker.request('agents.open', { key: 'chat' }), /did not confirm/)
    assert.deepEqual(calls, ['terminal.focus', 'terminal.show'])
    assert.deepEqual(host.callsOf('workspace.open'), [])
  } finally { await worker.deactivate() }
})
