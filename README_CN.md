<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-zh-dark.svg">
    <img src="assets/banner-zh-light.svg" width="540" alt="Task Hub — Orca 跨 Bot 会话统一共管与无缝切换边栏">
  </picture>
</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

在 Orca 里同时驱动多个领域的 Bot 时，会话分散在不同工作区和配对主机上。来回切窗容易打断思路，也容易漏掉等你拍板的问题。**Task Hub** 把这些会话集中到固定的右侧栏，让你在当前工作区盯进度、回消息、安排后续任务。

## 总体界面

![浅色与深色的活跃会话面板，展示置顶未读、待拍板问题和远端运行状态](media/cover.png)

- **仅需介入时着色** — 常态保持黑白。紫色提示拍板或授权，蓝色标出重要未读和排期风险。
- **会话渐进流转** — 在 `NORMAL ⇄ WATCH ⇄ TASK` 中，「活跃」只显示手动通过「+ 加入会话」盯盘或已绑定未完成任务的会话。移出后会解绑并保留任务，新消息不会让会话自动回到列表。
- **不抢焦点** — 后台刷新与本地测试都让焦点留在当前窗口。

## 核心功能

### 1. 跨 Bot 与跨主机会话统一共管

![已开启跟随，置顶会话有新回复，@MacStudio 上有两个工作进程正在运行](media/feature-01-sessions.png)

- 在「活跃」中按待处理、仅盯盘或任务筛选。点击「加入会话」按主机查找对话，置顶后就能随时查看。
- **RUN(2)** 表示有两个工作进程正在运行。点击未读圆点，Orca 左侧栏的已读状态也会同步更新。
- 点击标题跳转到会话。开启「跟随」后，插件会尝试在目标工作区重新打开右侧栏。跳转远端 Bot 后，可能还需在本机选中对应的聊天标签页。

### 2. 免切窗原地拍板、逐题自定义输入与快捷回复

![第一题采用推荐方案，第二题自定义放量条件，下方是另一会话的快捷回复草稿](media/feature-02-decisions-reply.png)

- 展开「待拍板」（**Needs you**），查看预选的推荐项和选项说明。每道题都能选 **Other...** 输入自己的答案，还可补充备注，按 Enter 提交。
- 「展开全文」与「回复」可独立打开。按 Enter 将草稿发送到对应会话，Shift+Enter 换行。
- 工具等待授权时，点击「待授权」进入 Orca 核对请求，再选 **Allow** 或 **Deny**。插件不会自动放行。

### 3. 双层任务排期与 P0–P3 分级提醒

![任务卡片与排期控件](media/feature-03-tasks.png)

- 在会话上点「任务」，或点「新建任务」创建独立事项。填写目标、优先级并选择快捷截止时间，绑定会话后也可交由 Agent 估时。任务自动归入进行中、今日或稍后。
- Agent 首轮评估工期，在可调的 **14:00–22:00** 工作窗内按约 4 小时拆分 Todo 并自行勾选。仅无人值守长跑可选过夜 **[AUTO]** 节点。展开卡片可手勾或重排期。
- 排期只在明确工期风险或进度失速时提醒。「忽略」跨机静默收起当前 Decision，不向会话发送消息。「问进度」请 Agent 汇报进展并刷新清单，保持后台任务运行。
- 「退回盯盘」保留原会话，删除任务及排期，开启镜像后同步删除。

### 4. 配对主机镜像同步与可插拔 TUI 主题

![分级提醒规则、配对主机与 Checkout、Mono、Soft 三种卡片预设](media/feature-04-sync-themes.png)

- **Sessions** 让远端会话出现在「加入会话」的候选列表中。**Mirror** 同步置顶、盯盘、忽略、已读标记、任务及绑定关系、分组、排序和提醒规则。
- 打开「分级提醒规则」调整 P0–P3 通知，切换 EN 或 CN。语言、跟随和环境选择保留在本机。
- **Checkout**、**Mono** 和 **Soft** 共用同一布局，可即时预览。新增主题时，在 `src/styles/presets.css` 定义配色，并在 `src/panel-ui.js` 注册预设。

## 安装与双机镜像同步配置

需要 Orca 1.4.248 或更新版本。上架后可在 [Orca 插件广场](https://onorca.dev/plugins) 搜索 **tianming-liu** 发布的 **Task Hub**，也可从仓库安装。

```sh
orca plugin install Tianming-Liu/orca-task-hub
```

1. 两台设备都安装 Task Hub。在副机上使用 Orca 原生远程环境配对功能连接主机。
2. 在主机上点击 Task Hub 面板顶栏的双轨滑块图标，打开「分级提醒规则」。在「远程环境与跨机同步」中开启 **Local Sync Hub**（本机同步中心），保持插件运行。
3. 在副机为目标主机勾选 **Sessions**（会话）和 **Mirror**（镜像同步）。只选一个同步中心。首次同步可能需要等待几个 15 秒的刷新周期。

同步只走 Orca 配对通道，无需第三方云。主机会在 `~/.orca/plugin-data/task-hub-sync/hub-repo` 创建隐藏 Git 仓库，按跨重启保留的写入者 ID 分槽，将快照写入各自的工作树备注（`worktree set --comment`）。离线环境自动隔离，保留缓存列表并独立重试。重连时按键比较混合逻辑时钟（HLC），采用较新的记录。每个已删除的键保留精简墓碑，防止旧数据重新出现。

**只与可信设备同步。** 能读取工作树元数据的人可以看到任务文本和已读标记，后者可能包含回复内容。关闭同步会保留已有数据。压缩快照达到 128 KB 时，插件会提示并暂停写入，修改仍保存在本机。

## 权限与开发

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 保存任务、盯盘、已读标记和偏好设置 |
| `notifications:show` | 在本机显示授权、回复和排期风险 |
| `agent:read` | 监听代理状态变化并刷新会话 |
| `workspace:write` | 点击远端会话标题时，在当前客户端打开对应 Bot 的工作区 |

启用前请确认 Orca 的信任提示。Task Hub 以受信任的 Node 工作进程运行，拥有当前账户的访问权限，并通过本机 Orca CLI 读取会话、同步未读状态和发送回复。

在仓库根目录运行以下命令。先将新图片加入 Git 暂存区，让隐私测试扫描图片字节。最后一条命令读取已提交的 HEAD。

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry . --json
```

[MIT 许可证](LICENSE) · © 2026 Tianming Liu
