<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-en-dark.svg">
    <img src="assets/banner-en-light.svg" width="840" alt="Task Hub — Cross-Bot Session Co-Management &amp; Seamless Switching for Orca">
  </picture>
</p>

<p align="center">English · <a href="README_CN.md">简体中文</a></p>

When you work across bots and project workspaces in Orca, each conversation sits under a different entry in the left sidebar. Switching windows to check on each bot breaks your train of thought, and a request can go unanswered. **Task Hub** brings watched and active sessions together in the right sidebar.

- **Manage sessions across bots and switch seamlessly.** Click a title to jump to that chat. With `FOLLOW` on, the panel follows you to the target workspace. Unread status syncs both ways with Orca’s left sidebar, and `RUN(n)` shows how many workers are running.
- **Decide and reply without switching windows.** Expand the full message, answer multiple **Needs you** questions or send a quick reply in place. Live **Allow / Deny** alerts flag tools waiting for permission.
- **See color only when you need to act.** Routine activity and background runs stay monochrome. Purple flags decisions and permissions. Blue marks unread replies in priority sessions and due reminders.
- **Plan follow-ups with P0–P3 alerts.** Move a session between `NORMAL ⇄ WATCH ⇄ TASK`, then set a target time and a review reminder.

![Active sessions in light and dark modes](media/cover.png)

## Working in Active

**Active Watch** brings together running chats, questions and recent activity from the last 12 hours. Pin a chat to keep it in view. Open its title to jump to the conversation. With **FOLLOW** on, Task Hub attempts to reopen in the destination workspace.

**Needs you** groups related questions in one card. Review the recommended choices, change individual answers and submit even a partial response. A note is optional. For a **Quick Reply**, expand the preview, choose Reply and press Enter to send. Shift+Enter adds a line. Both actions send real messages to the selected chat.

**Allow / Deny permission alerts** appear at the top of Active. Click the alert to inspect the tool request and approve or deny it in Orca. Task Hub never grants permission automatically.

![Inline decisions and a quick reply draft](media/screenshot-active-decisions.png)

## Planned Tasks

Promote a chat to a plan or create a standalone task. Group by schedule or priority, then expand a task to set a target, schedule a review or move it between Today, In Progress and Later. Returning a plan to Watch removes its schedule and keeps the chat.

| Priority | Default notifications |
| --- | --- |
| P0 | Decisions, unread replies, targets and reviews. One follow-up after 30 minutes if still pending |
| P1 | Decisions, targets and reviews |
| P2 | Targets and reviews |
| P3 | Reviews only. Excluded from unread counts |

Open **Rules** to adjust reminders and switch visual presets. The **L1–L5 TUI hierarchy** separates tabs, filters, cards, segmented controls and dialogs. Checkout, Mono and Soft share the same layout. Add a preset by extending the CSS roles in `src/styles/presets.css` and the preset list in `src/panel-ui.js`.

English is the default. The toolbar shows the language you can switch to, **CN** or **EN**. Rules uses the same saved preference.

![Task scheduling and the Chinese Rules dialog](media/screenshot-tasks-themes.png)

## Install

Requires Orca 1.4.248 or newer. After publication, search for **Task Hub** by **tianming-liu** in the [Orca Community Marketplace](https://onorca.dev/plugins), or install from the repository.

```sh
orca plugin install Tianming-Liu/orca-task-hub
```

Review Orca’s trust prompt before enabling the plugin. The plugin key is `tianming-liu.task-hub`. A development install under a different key may have separate storage.

## Capabilities and local data

| Capability | Why Task Hub needs it |
| --- | --- |
| `storage:own` | Persist tasks, watches, read markers, language and reminder rules |
| `notifications:show` | Display local alerts for permissions, replies and deadlines |
| `agent:read` | Listen for agent status changes and refresh the session list |

Task Hub runs as a trusted Node worker with your account’s access. It uses the local Orca CLI to read chats, synchronize read status, open workspaces and send your replies. The panel stores its preset and grouping locally. The worker uses `ORCA_CLI_COMMAND` when provided and otherwise looks for the CLI in the macOS Orca app.

## Local development

Edit the worker in `src/worker.ts` or the HTML panel in `src/panel.html` and its sibling modules. From the repository root, run the following checks with the Orca CLI. Stage new media before testing so the privacy test can inspect tracked files. The last command reads committed HEAD.

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry . --json
```

[MIT License](LICENSE) · © 2026 Tianming Liu
