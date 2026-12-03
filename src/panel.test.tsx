import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { Snapshot } from './protocol'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())
const data: Snapshot = { warnings: [], agents: [
  { key: 'working', workspaceId: 'w1', workspace: 'Example / redesign', title: 'Build theme', agent: 'codex', state: 'working', since: 0, terminalId: 't1' },
  { key: 'blocked', workspaceId: 'w2', workspace: 'Shop', title: 'Approve release', agent: 'claude', state: 'blocked', since: 0, terminalId: 't2' },
  { key: 'done', workspaceId: 'w3', workspace: 'Store', title: 'Completed export', agent: 'codex', state: 'done', since: 0, terminalId: 't3' }
] }

test('shows active agents across workspaces, filters done, opens a selected agent', async () => {
  let opened = ''
  const host = mockHost({ requests: {
    'agents.snapshot': () => data,
    'agents.open': ({ key }) => { opened = key; return { opened: true } }
  } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ testId: 'working' }))
  assert.ok(panel.find({ testId: 'blocked' }))
  assert.equal(panel.find({ testId: 'done' }), null)
  await panel.press({ text: 'Show done (1)' })
  assert.ok(panel.find({ testId: 'done' }))
  await panel.press({ testId: 'working' })
  assert.equal(opened, 'working')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('agent event refreshes status and closed agents disappear', async () => {
  let current = data
  const host = mockHost({ requests: { 'agents.snapshot': () => current } })
  panel = await mount(panelModule, { host })
  current = { agents: [], warnings: [] }
  await panel.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'pane', state: 'done', receivedAt: 1 })
  assert.equal(panel.find({ testId: 'working' }), null)
  assert.ok(panel.find({ type: 'EmptyState' }))
  assert.deepEqual(panel.refusals, [])
})

test('refresh failure keeps the last result visible and reports it', async () => {
  let fails = false
  const host = mockHost({ requests: { 'agents.snapshot': () => {
    if (fails) throw hostError('action_failed', 'Host disconnected')
    return data
  } } })
  panel = await mount(panelModule, { host })
  fails = true
  await panel.press({ label: 'Refresh agents' })
  assert.ok(panel.find({ testId: 'working' }))
  assert.ok(panel.find({ text: 'Showing the last successful refresh.' }))
})

test('unread completed work stays visible and clears after opening and refresh', async () => {
  let current: Snapshot = { warnings: [], agents: [{ ...data.agents[2], project: 'Store', branch: 'master', unread: true }] }
  const host = mockHost({ requests: {
    'agents.snapshot': () => current,
    'agents.open': () => {
      current = { warnings: [], agents: [{ ...current.agents[0], unread: false }] }
      return { opened: true }
    }
  } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ testId: 'done' }))
  assert.ok(panel.findAll({ type: 'Image' }).some((node) => node.props?.alt === 'Unread updates'))
  assert.equal(panel.find({ type: 'EmptyState' }), null)
  await panel.press({ testId: 'done' })
  assert.equal(panel.find({ testId: 'done' }), null)
  assert.ok(panel.find({ type: 'EmptyState' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('navigation errors are labelled separately from refresh failures', async () => {
  const host = mockHost({ requests: {
    'agents.snapshot': () => data,
    'agents.open': () => { throw hostError('action_failed', 'Workspace unavailable') }
  } })
  panel = await mount(panelModule, { host })
  await panel.press({ testId: 'working' })
  const callout = panel.find({ type: 'Callout' })
  assert.equal(callout?.props?.title, 'Could not open agent')
  assert.equal(panel.find({ text: 'Showing the last successful refresh.' }), null)
  assert.ok(panel.find({ testId: 'working' }))
})


test('search filters across agent metadata, respects Show done, and clearing restores rows', async () => {
  const host = mockHost({ requests: { 'agents.snapshot': () => ({
    ...data, agents: [
      { ...data.agents[0], project: 'Acme', branch: 'feature/header' },
      ...data.agents.slice(1)
    ]
  }) } })
  panel = await mount(panelModule, { host })
  for (const query of ['  ACME  ', 'build theme', 'redesign', 'feature/header']) {
    await panel.type({ label: 'Search agents' }, query, { replace: true })
    assert.ok(panel.find({ testId: 'working' }))
    assert.equal(panel.find({ testId: 'blocked' }), null)
  }
  await panel.type({ label: 'Search agents' }, 'not-present', { replace: true })
  assert.equal(panel.find({ testId: 'working' }), null)
  assert.equal(panel.find({ type: 'EmptyState' })?.props?.title, 'No matching agents')
  await panel.type({ label: 'Search agents' }, 'export', { replace: true })
  assert.equal(panel.find({ testId: 'done' }), null)
  await panel.press({ text: 'Show done (1)' })
  assert.ok(panel.find({ testId: 'done' }))
  await panel.type({ label: 'Search agents' }, '', { replace: true })
  assert.ok(panel.find({ testId: 'working' }))
  assert.ok(panel.find({ testId: 'blocked' }))
  assert.ok(panel.find({ testId: 'done' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})


test('defaults to recent activity, supports saved order choices, and reorders live updates', async () => {
  let current: Snapshot = { warnings: [], agents: [
    { ...data.agents[0], key: 'alpha', project: 'Alpha', lastActivityAt: 100, unread: true },
    { ...data.agents[0], key: 'zeta', project: 'Zeta', lastActivityAt: 300 },
    { ...data.agents[0], key: 'missing', project: 'Missing', lastActivityAt: 0 }
  ] }
  const host = mockHost({ requests: { 'agents.snapshot': () => current } })
  panel = await mount(panelModule, { host })
  const keys = () => panel!.findAll({ type: 'ListItem' }).map((row) => row.key)
  assert.deepEqual(keys(), ['zeta', 'alpha', 'missing'])
  await panel.select({ label: 'Order agents' }, 'oldest')
  assert.deepEqual(keys(), ['alpha', 'zeta', 'missing'])
  await panel.select({ label: 'Order agents' }, 'project')
  assert.deepEqual(keys(), ['alpha', 'missing', 'zeta'])
  await panel.select({ label: 'Order agents' }, 'unread')
  assert.deepEqual(keys(), ['alpha', 'zeta', 'missing'])
  assert.equal(panel.persisted.plugin['sort-order'], 'unread')
  await panel.select({ label: 'Order agents' }, 'newest')
  current = { ...current, agents: current.agents.map((row) => row.key === 'alpha' ? { ...row, lastActivityAt: 500 } : row) }
  await panel.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'pane', state: 'working', receivedAt: 500 })
  assert.deepEqual(keys(), ['alpha', 'zeta', 'missing'])
  await panel.type({ label: 'Search agents' }, 'zeta')
  assert.deepEqual(keys(), ['zeta'])
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})


test('pushed status updates the panel without another inventory request and ignores old revisions', async () => {
  let requests = 0
  const host = mockHost({ requests: { 'agents.snapshot': () => { requests++; return { ...data, revision: 1, live: true } } } })
  panel = await mount(panelModule, { host })
  await panel.post('agents.updated', { ...data, revision: 3, live: true, agents: [{ ...data.agents[0], title: 'Live title', state: 'waiting' }] })
  assert.ok(panel.find({ text: 'Live title' }))
  await panel.post('agents.updated', { ...data, revision: 2, live: true })
  assert.ok(panel.find({ text: 'Live title' }))
  await panel.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'pane', state: 'working', receivedAt: 4 })
  assert.equal(requests, 1)
  await panel.post('agents.updated', { ...data, revision: 4, live: false })
  await panel.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'pane', state: 'working', receivedAt: 5 })
  assert.equal(requests, 2)
})


test('a restarted worker can publish fresh snapshots with its revision counter reset', async () => {
  const host = mockHost({ requests: { 'agents.snapshot': () => ({ ...data, epoch: 'before', revision: 50 }) } })
  panel = await mount(panelModule, { host })
  await panel.post('agents.updated', { ...data, epoch: 'after', revision: 1, agents: [{ ...data.agents[0], title: 'After restart' }] })
  assert.ok(panel.find({ text: 'After restart' }))
  await panel.post('agents.updated', { ...data, epoch: 'after', revision: 0 })
  assert.ok(panel.find({ text: 'After restart' }))
})
