<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-en-dark.svg">
    <img src="assets/banner-en-light.svg" width="840" alt="Task Hub — Cross-Bot Session Co-Management &amp; Seamless Switching for Orca">
  </picture>
</p>

<p align="center">English · <a href="README_CN.md">简体中文</a></p>

When bots run in separate Orca workspaces and on paired hosts, checking each chat breaks your concentration. A decision can sit unanswered while you work elsewhere. **Task Hub** keeps those sessions in the right sidebar so you can answer questions, send replies and schedule follow-ups where you are.

## Overall Interface

![Light and dark Active panels with an unread reply, a decision and a remote run](media/cover.png)

- **Intervention-Only Color** — Routine activity stays monochrome. Purple flags decisions and permissions. Blue marks important unread replies and schedule risks.
- **Progressive Session Lifecycle** — In `NORMAL ⇄ WATCH ⇄ TASK`, **Active** is a curated watchlist. Only sessions added via **+ Add Session** or linked to open tasks appear. **Ignore** removes the session and unlinks any open task without deleting it. New activity never adds it back.
- **Zero Focus Hijack** — Background refreshes and local tests leave your current window focused.

## Core Workflows

### 1. Cross-Bot & Cross-Host Session Co-Management

![Active with Follow enabled, a pinned reply and two workers on @MacStudio](media/feature-01-sessions.png)

- In **Active**, filter by Pending, Watch or Task. Use **+ Add Session** to find a chat by host and pin it for quick access.
- **RUN(2)** means two workers are running. Toggle the unread dot to update the read state in Orca’s sidebar too.
- Click a title to open the chat. **Follow** asks Orca to reopen Task Hub in the destination workspace. For remote bots, you may still need to select the chat tab locally.

### 2. Zero-Switch Inline Decisions, `Other...` & Quick Reply

![Two numbered questions with a recommended choice and a custom rollout threshold above a reply draft](media/feature-02-decisions-reply.png)

- Expand **Needs you** to review the recommended choices and their details. Choose **Other...** on any question to enter your own answer. Add an optional note and press Enter to submit.
- **Full message** and **Reply** open independently. Enter sends the draft to that session. Shift+Enter inserts a line break.
- For tool permissions, click **Auth needed** to inspect the request and choose **Allow** or **Deny** in Orca. Task Hub never grants access automatically.

### 3. Structured Task Planning & Graded Reminders

![Task cards and schedule controls](media/feature-03-tasks.png)

- Choose **Task** on a session or **+ New Task** for a standalone item. Set a goal, priority and quick deadline. Bound tasks can use **Agent Estimate**. Doing, Today and Later update automatically.
- The agent checks feasibility on its first reply and checks off roughly four-hour Todo lists during the configurable **14:00–22:00** workday. Only unattended runs need an optional overnight **[AUTO]** checkpoint. Expand a card to check items or request a new plan.
- Schedule alerts cover explicit deadline risks and stalled progress only. **Dismiss** hides the current Decision across paired hosts without replying. **Status?** asks for progress and refreshed checklists without interrupting background work.
- **To Watch** keeps the chat on the Active watch list and deletes the task and its schedule on paired hosts.

### 4. Panel Sync & TUI Presets

![Notification rules and paired hosts alongside Checkout, Mono and Soft cards](media/feature-04-sync-themes.png)

- Open **+ ADD SESSION** or the task binding picker. Choose **Local** or a paired **@computer**, then select a Bot chat. Home is included. Results appear as they load, and **Retry** reconnects immediately. Standalone SSH terminals have no Bot chat to watch.
- Watching a remote chat works without panel sync. Background scans run only for a selected source, watched chats, open task bindings or the sync destination. Language, Follow and the destination stay local.
- Preview **Checkout**, **Mono** or **Soft** without changing the layout. To add a preset, define its colors in `src/styles/presets.css` and register it in `src/panel-ui.js`.

## Installation & Paired-Machine Sync Setup

Use Orca 1.4.248 or later. After publication, find **Task Hub** by **tianming-liu** in the [Orca Community Marketplace](https://onorca.dev/plugins), or install from the repository.

```sh
orca plugin install Tianming-Liu/orca-task-hub
```

1. Install Task Hub on both machines. On the secondary machine, pair the primary host as a remote environment in Orca.
2. In **Notification rules → Panel Sync** on the secondary Mac, select the primary **@computer**. If prompted, choose **This Mac** once on the primary, then click **Retry** on the secondary. Keep Task Hub running on both Macs.
3. A computer with a recognized local sync repository connects automatically at startup or within 30 seconds. **Off** pauses sync across restarts. **This Mac** resumes sharing from this computer. Allow a few 15-second cycles for the first exchange. Watches, pins, ignored chats, read state, tasks, schedules, grouping, sorting and reminder rules sync together.

Sync uses Orca’s paired connection without a third-party cloud. The hub creates a hidden Git repository at `~/.orca/plugin-data/task-hub-sync/hub-repo` and stores one snapshot per persistent writer ID (retained across Orca restarts) in a worktree comment (`worktree set --comment`). Offline hosts keep their cached list and retry independently. On reconnect, a hybrid logical clock (HLC) resolves conflicts per key. Compact deletion markers prevent old records from reappearing.

**Use trusted hosts only.** Anyone who can read worktree metadata can see task text and read markers, which may include replies. Disabling sync retains existing data. At the 128 KB compressed snapshot limit, writes pause with a warning and edits remain local.

## Permissions & Development

| Capability | Purpose |
| --- | --- |
| `storage:own` | Save tasks, watches, read markers and preferences |
| `notifications:show` | Show local alerts for permissions, replies and schedule risks |
| `agent:read` | Track agent status and refresh sessions |
| `workspace:write` | Open a remote bot’s workspace on this client when you click its title |

Review Orca’s trust prompt. Task Hub runs as a trusted Node worker with your account’s access and uses the local Orca CLI to read chats, sync unread state and send your replies.

Run these checks from the repository root. Stage new images first so the privacy test scans their bytes. The release entry uses committed HEAD.

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry . --json
```

[MIT License](LICENSE) · © 2026 Tianming Liu
