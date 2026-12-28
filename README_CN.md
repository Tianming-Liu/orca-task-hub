<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-zh-dark.svg">
    <img src="assets/banner-zh-light.svg" width="540" alt="Task Hub — 在 Orca 侧栏跟进会话、答复问题、安排任务">
  </picture>
</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

Task Hub 把多个 Bot 的会话集中到 Orca 右侧栏。你可以一边跟进其他会话，一边回答问题、查看授权请求，或给后续工作设定提醒。

![亮色与暗色模式下的活跃会话](media/cover.png)

## 默认使用黑白，只在需要你介入时突出颜色

**活跃盯盘（Active）** 汇集正在运行、等待拍板或最近 12 小时有活动的会话。置顶可让重要会话保持在前面。点击标题跳到原会话，开启「跟随」后，Task Hub 会尝试在目标工作区重新打开面板。

**待拍板（Needs you）** 将相关问题放在同一张卡片里。你可以检查推荐预选项，逐题修改，也能仅提交部分答案，备注可留空。需要**快捷回复**时，点击预览下的「回复」，按 Enter 发送，Shift+Enter 换行。拍板与回复都会向所选会话发送真实消息。

**待授权（Allow / Deny）** 会话排在活跃列表前面。点击提示条跳转到 Orca，查看工具请求并决定允许或拒绝。Task Hub 不会自动放行。

![展开多问题拍板与快捷回复草稿](media/screenshot-active-decisions.png)

## 计划任务（Tasks）

将会话转为计划，或新建独立任务。按排期或优先级分组，展开任务设置目标和回看时间，或在今日、进行中、稍后之间移动。退回盯盘会删除计划并保留会话。

| 等级 | 默认提醒 |
| --- | --- |
| P0 | 待拍板、未读回复、目标与回看到期。持续未处理时，默认 30 分钟后再催一次 |
| P1 | 待拍板、目标与回看到期 |
| P2 | 目标与回看到期 |
| P3 | 仅回看到期，不计入未读 |

打开「分级提醒规则」可调整通知和切换预设。**L1–L5 终端界面层级**依次区分页签、筛选、卡片、分段控件与弹窗。Checkout、Mono 和 Soft 共用同一套布局。添加预设时，在 `src/styles/presets.css` 中定义样式变量，并在 `src/panel-ui.js` 的预设列表中注册。

初次使用默认英文。顶栏显示可以切换到的语言，点击 **CN** 切换到中文，点击 **EN** 切回英文。设置弹窗共用同一份语言偏好。

![计划排期与中文提醒规则弹窗](media/screenshot-tasks-themes.png)

## 安装

需要 Orca 1.4.248 或更高版本。发布后可在 [Orca 社区插件广场](https://onorca.dev/plugins) 搜索 **tianming-liu** 发布的 **Task Hub**，也可从仓库安装。

```sh
orca plugin install Tianming-Liu/orca-task-hub
```

启用前请阅读 Orca 的信任提示。插件标识为 `tianming-liu.task-hub`。使用不同标识的开发版可能有独立的存储空间。

## 权限与本地数据

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 保存任务、盯盘记录、已读标记、语言与提醒规则 |
| `notifications:show` | 显示授权、回复与到期提醒 |
| `agent:read` | 监听代理状态变化并刷新会话列表 |

插件作为可信 Node 工作进程运行，拥有当前用户的本机访问权限。它通过本地 Orca CLI 读取会话、同步已读、打开工作区和发送你的回复。面板在本地保存界面预设和分组方式。工作进程优先使用 `ORCA_CLI_COMMAND`，未指定时使用 macOS Orca 应用内的 CLI。

## 本地开发

工作进程入口为 `src/worker.ts`，面板入口为 `src/panel.html`。在仓库根目录用 Orca CLI 运行以下检查。隐私测试扫描 Git 跟踪的文件，请先暂存新增媒体。最后一条命令读取已提交的 HEAD。

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry . --json
```

[MIT 许可证](LICENSE) · © 2026 Tianming Liu
