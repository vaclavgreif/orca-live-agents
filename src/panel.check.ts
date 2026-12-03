import { defineCheck, hostError } from 'orca/testing'
import type { Snapshot } from './protocol'
const base = { workspaceId: 'w1', workspace: 'redesign', project: 'Example', branch: 'main', since: 0, terminalId: null }
const busy: Snapshot = { live: true, warnings: [], agents: [
  { ...base, key: 'working', title: 'Refactor redesign into project conventions', agent: 'codex', state: 'working' },
  { ...base, key: 'waiting', title: 'Approve production deployment', agent: 'claude', state: 'waiting' },
  { ...base, key: 'done', title: 'Check product feed', agent: 'codex', state: 'done' }
] }
export default defineCheck({
  empty: { requests: { 'agents.snapshot': { live: true, agents: [], warnings: [] } } },
  busy: { requests: { 'agents.snapshot': busy } },
  unreadDone: { requests: { 'agents.snapshot': { ...busy, agents: [{ ...busy.agents[2], unread: true }] } } },
  connecting: { requests: { 'agents.snapshot': { loading: true, live: false, agents: [], warnings: [] } } },
  unavailable: { requests: { 'agents.snapshot': () => { throw hostError('action_failed', 'Host disconnected') } } }
})
