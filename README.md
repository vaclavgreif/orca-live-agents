# Live Agents for Orca

An always-visible right-sidebar panel listing agents across local and paired Orca hosts. Keep the project tree on the left and Live Agents on the right.

- Defaults to newest activity within each status group. The order selector also offers oldest activity, project name and unread first; your choice is saved. Unknown activity times sort last.
- Search instantly by project, task title, workspace, branch or agent name.
- Compact two-line rows show a bold project name and task title.
- Hides bot homes and bot-owned workspaces using native workspace ownership metadata.
- Groups agents into Needs you, Working and optional Done. Unread completed work remains visible with Show done off.
- Small colored dots show status, with a separate blue unread dot.
- Uses Orca's native components, keyboard controls and current theme.
- Connection details contains version, per-host connection state and diagnostics; errors and partial inventories are reported.

Requires Orca 1.4.285 or newer. Remote hosts must already be paired in the desktop app. Version 0.3.0 replaces CLI inventory collection with direct native runtime requests and subscriptions.

## Install on the computer running the Orca desktop app

Use **Install plugin → Git** with:

```text
https://github.com/vaclavgreif/orca-live-agents#v0.3.2
```

Or install with the desktop computer's CLI:

```sh
orca plugin install vaclavgreif/orca-live-agents --json
```

Orca prints the requested access and an approval fingerprint. Review it and run the exact command it prints with `--approve <fingerprint>`. Open **Live Agents** using the activity icon in the right sidebar, or:

```sh
orca plugin open vaclavgreif.live-agents --panel live-agents --json
```

Installing on a headless server alone cannot open a desktop panel. For development, use:

```sh
orca plugin dev load /absolute/path/to/orca-live-agents --json
```

## Native inventory and updates

The worker reads an initial `worktree.ps` snapshot directly through Orca's native runtime client, discovers saved paired hosts through Orca's environment store, and maintains a cached inventory from three native subscriptions per host:

- `session.tabs.subscribeAll`: authoritative open-tab membership, including chat opens and closes.
- `agentSession.subscribeStatus`: chat state, title and activity changes.
- `runtime.clientEvents.subscribe`: workspace, ownership, unread and terminal metadata invalidations. Related invalidations are coalesced into a direct native metadata read.

Healthy connections have no periodic inventory polling and launch no CLI subprocesses. Panels read the worker's cache and receive pushed updates. An initial native snapshot is still necessary when the worker starts. Manual refresh requests a new native snapshot; while a connection is unavailable, a visible panel also retries native snapshots every 15 seconds. Streams reconnect independently with backoff and reject callbacks from retired connections. An unavailable remote host does not delay a healthy local host's first snapshot.

Open tabs control chat membership. Retained closed chats and bot sessions in the status feed cannot create rows. Terminal agents come from native workspace metadata, constrained by open terminal tabs. Up to 16 hosts receive chat status subscriptions, with up to 2,000 status records per host; additional hosts retain native inventory snapshots and recovery refreshes. Truncated workspace inventories are reported. Remote hosts excluded from a local response are read and monitored through their separate connections; their exclusion does not mean the local inventory is truncated.

The native transport uses Orca internals, which may change between releases. If subscriptions are unavailable, Connection details reports native snapshot fallback. If the native inventory itself fails, existing cached rows are retained and a warning is shown.

## Navigation

Local chats use `agentSession.reveal`, followed by verification of the selected session. Terminal rows use native terminal focus/reveal requests and require navigation confirmation. Remote native chats resolve their actual tab on the paired server, then reveal its workspace in the desktop. With multiple chats in a remote workspace, Orca may retain the currently selected chat; exact remote chat selection is not guaranteed by that endpoint.

## Access and data

The trusted Node worker runs under your local user account. Its declared capabilities remain:

- `workspace:read`: read workspace metadata.
- `agent:read`: read agent metadata and statuses.
- `workspace:write`: navigate when you click a row.

Remote requests reuse the desktop's saved pairings. Local subscriptions use an authenticated loopback runtime pairing without desktop control; its credentials remain in worker memory. On worker-backed Orca releases, the embedded client selects Orca's in-process CLI storage implementation before reading pairings, avoiding missing background-worker entry files after updates. This does not execute the CLI.

Prompts, tool inputs and reply text are discarded at the native data boundary. Panels receive display metadata only; routing stays in the worker. The plugin does not send prompts, start or stop agents, rename projects or persist connection secrets. Only panel preferences are saved.

Unread uses Orca’s native per-agent activity verdict or tab marker when available, including explicit read markers. Older hosts without those fields fall back to the workspace indicator. Native agent-list changes invalidate the metadata cache so reading a conversation updates its dot. Activity uses native chat/status and agent metadata timestamps; unknown timestamps sort last.

## Verify

```sh
orca plugin test . --json
orca plugin check . --json
npm ci
npm run typecheck
```

Panel scenarios cover empty, busy, unread completed, connecting and disconnected states. Tests cover native membership changes, bot exclusion, cached reads, metadata invalidation coalescing, reconnects, offline hosts, navigation, sorting and filtering. Source is TypeScript/TSX with no build step or runtime dependencies.
