export type AgentRow = {
  key: string
  workspaceId: string
  workspace: string
  project?: string
  branch?: string
  unread?: boolean
  title: string
  agent: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  lastActivityAt?: number
  since: number
  terminalId: string | null
}
export type Snapshot = { loading?: boolean; epoch?: string; live?: boolean; revision?: number; agents: AgentRow[]; warnings: string[]; diagnostics?: string[] }
declare module 'orca' {
  interface PluginPanelEvents { 'agents.updated': Snapshot; 'agents.invalidate': Record<string, never> }
  interface PluginRequests {
    'agents.snapshot': { input: { refresh?: boolean } | undefined; output: Snapshot }
    'agents.open': { input: { key: string }; output: { opened: boolean } }
  }
}
