import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { NativeInventory, type InventoryRow } from './inventory'
import { desktopNavigation, localRuntimeClient, type ChatNavigation } from './navigation'
import { requestNative } from './native-runtime'
import type { Snapshot } from './protocol'

type Inventory = Pick<NativeInventory, 'read' | 'snapshot' | 'dispose'>
const active = new Set<Inventory>()
export function deactivate(): void { for (const inventory of active) inventory.dispose(); active.clear() }

export default function activate(orca: OrcaWorkerApi, navigation: ChatNavigation = desktopNavigation,
  makeInventory: (changed: () => void) => Inventory = (changed) => new NativeInventory(changed),
  request = requestNative): void {
  const epoch = randomUUID()
  let revision = 0
  let known = new Map<string, InventoryRow>()
  const present = (snapshot: Snapshot): Snapshot => {
    known = new Map((snapshot.agents as InventoryRow[]).map((row) => [row.key, row]))
    // Routing stays in the worker; panels receive display metadata only.
    return { ...snapshot, epoch, revision: ++revision, agents: snapshot.agents.map((row) => {
      const { route: _route, ...display } = row as InventoryRow
      return display
    }) }
  }
  const inventory = makeInventory(() => {
    const data = present(inventory.snapshot())
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') < 240 * 1024) orca.panels.post('agents.updated', data)
    else orca.panels.post('agents.invalidate', {})
  })
  active.add(inventory)
  orca.panels.handle('agents.snapshot', async (input) => present(await inventory.read(input?.refresh === true)))
  orca.panels.handle('agents.open', async ({ key }) => {
    const row = known.get(key)
    if (!row?.route) throw new Error('This agent is no longer listed. Refresh and try again.')
    const route = row.route
    if (route.environment === 'local') await orca.host.call('workspace.open', { workspaceId: route.workspaceId })
    if (route.kind === 'chat' && route.sessionId) {
      await navigation.revealChat({ environment: route.environment, worktreeId: route.workspaceId, sessionId: route.sessionId })
      return { opened: true }
    }
    let handle = route.sessionId ? `orca_session_id:${route.sessionId}` : ''
    if (!handle) {
      const result = await request(route.environment, 'terminal.list', { worktree: route.workspaceId.startsWith('folder:') ? route.workspaceId : `id:${route.workspaceId}`, limit: 500 }) as { terminals?: { handle?: string; worktreeId?: string; tabId?: string; leafId?: string }[] }
      const matches = result.terminals?.filter((t) => t.worktreeId === route.workspaceId && `${t.tabId}:${t.leafId}` === route.paneKey) ?? []
      if (matches.length === 1 && typeof matches[0].handle === 'string') handle = matches[0].handle
    }
    if (!handle) throw new Error('Could not resolve this terminal’s native identity.')
    const focused = await request(route.environment, 'terminal.focus', { terminal: handle, navigation: 'host' }) as { focus?: { navigated?: boolean } }
    if (focused?.focus?.navigated === true) return { opened: true }
    if (route.environment !== 'local') {
      const shown = await request(route.environment, 'terminal.show', { terminal: handle }) as { terminal?: { worktreeId: string; tabId: string; leafId: string } }
      if (shown.terminal?.worktreeId === route.workspaceId) {
        const { worktreeId, tabId, leafId } = shown.terminal
        const revealed = await localRuntimeClient().call('terminal.reveal', { worktreeId, tabId, leafId, executionHostId: `runtime:${encodeURIComponent(route.environment)}` })
        if ((revealed.result as { reveal?: { navigated?: boolean } })?.reveal?.navigated === true) return { opened: true }
      }
    }
    throw new Error('Orca did not confirm that the selected terminal was shown.')
  })
}
