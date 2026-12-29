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

- **Intervention-Only Color** — Routine activity stays monochrome. Purple flags decisions and permissions. Blue marks important unread replies and due reminders.
- **Progressive Session Lifecycle** — Move a conversation through `NORMAL ⇄ WATCH ⇄ TASK` as it needs more or less attention.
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

![Two rows of task controls, a due review and a remote task with scheduling controls open](media/feature-03-tasks.png)

- Choose **Task** on a session or **+ New Task** for a standalone item. Filter by Doing, Today or Later, then narrow any view to **P0–P1**.
- Group by schedule or priority and save Smart or Manual sorting. Expand a card to set a target or review it in 30 minutes or two hours. **To Watch** keeps the original chat on the Active watch list and deletes the task, including its schedule, notes and alias. With Mirror enabled, the deletion syncs to the other device.
- **P0** alerts on decisions, unread replies, targets and reviews. By default, P0 sends one follow-up after 30 minutes only if a **Needs you** question remains unanswered or a new reply remains unread. **P1** covers decisions, targets and reviews. **P2** covers targets and reviews. **P3** only alerts on reviews and skips unread counts.

### 4. Paired-Host Mirror Sync & Pluggable TUI Presets

![Notification rules and paired hosts alongside Checkout, Mono and Soft cards](media/feature-04-sync-themes.png)

- **Sessions** brings remote conversations into Active. **Mirror** shares pins, watches, ignored chats, read markers, tasks, bindings, grouping, sorting and reminder rules.
- In **Notification rules**, adjust P0–P3 alerts and switch between EN and CN. Language, Follow and host selections stay local.
- Preview **Checkout**, **Mono** or **Soft** without changing the layout. To add a preset, define its colors in `src/styles/presets.css` and register it in `src/panel-ui.js`.

## Installation & Paired-Machine Sync Setup

Use Orca 1.4.248 or later. After publication, find **Task Hub** by **tianming-liu** in the [Orca Community Marketplace](https://onorca.dev/plugins), or install from the repository.

```sh
orca plugin install Tianming-Liu/orca-task-hub
```

1. Install Task Hub on both machines. On the secondary machine, pair the primary host as a remote environment in Orca.
2. On the primary machine, click the two-slider icon in the Task Hub toolbar to open **Notification rules**. Under **Environments & Sync**, enable **Local Sync Hub**. Keep the plugin running.
3. On the secondary machine, enable **Sessions** and **Mirror** for that host. Select one hub only. Allow a few 15-second cycles for the first sync.

Sync uses Orca’s paired connection without a third-party cloud. The hub creates a hidden Git repository at `~/.orca/plugin-data/task-hub-sync/hub-repo` and stores one snapshot per `runtimeId` in a worktree comment (`worktree set --comment`). Offline hosts keep their cached list and retry independently. On reconnect, a hybrid logical clock (HLC) resolves conflicts per key. Compact deletion markers prevent old records from reappearing.

**Use trusted hosts only.** Anyone who can read worktree metadata can see task text and read markers, which may include replies. Disabling sync retains existing data. At the 128 KB compressed snapshot limit, writes pause with a warning and edits remain local.

## Permissions & Development

| Capability | Purpose |
| --- | --- |
| `storage:own` | Save tasks, watches, read markers and preferences |
| `notifications:show` | Show local alerts for permissions, replies and deadlines |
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
