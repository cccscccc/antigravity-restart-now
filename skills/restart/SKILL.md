---
name: restart
description: 一键重启或关闭 Antigravity 桌面版，支持只读预检、等待空闲重启、强制重启与打开图形控制面板（对应 /restart 斜杠命令）。
---

# `/restart` — Antigravity 桌面版一键重启与关闭

本技能由 `restart-now` 插件提供，驱动内置 MCP 工具完成 Antigravity 桌面版的安全重启、仅关闭与重启前预检。

## 支持的参数与用法

根据用户输入决定调用哪个工具：

| 用户意图 / 参数 | 调用工具 | 说明 |
| --- | --- | --- |
| `/restart` 或「重启应用」 | `restart_now` (`{}`) | 若检测到其他活跃会话会返回 `busy`，再询问用户选择「等待空闲 (`wait: true`)」「强制重启 (`force: true`)」或取消 |
| `/restart --force` 或「强制重启」 | `restart_now` (`{ "force": true }`) | 忽略冷却时间与其他活跃会话，立即派发重启 |
| `/restart --wait` 或「等空闲再重启」 | `restart_now` (`{ "wait": true }`) | 若有其他活跃会话则排队等待空闲（最长 30 分钟），空闲后自动重启 |
| `/restart --close` 或「仅关闭应用」 | `close_now` (`{}`) | 安全退出 Antigravity 桌面版，**不会自动重启**（支持 `--force`） |
| `/restart --cancel` 或「撤销等待重启」 | `cancel_wait` (`{}`) | 撤销排队中的等待空闲重启 |
| `/restart --preflight` 或「重启预检 / 查看回执」 | `preflight_check` (`{}`) | 只读查看当前进程 PID、可执行路径、活跃会话、冷却与上次操作回执 |
| `/restart --panel` 或「打开重启面板」 | `open_restart_panel` (`{}`) | 在对话或侧边辅助面板中打开交互式控制界面 |

## 执行守则

1. **禁止直接用 shell 强杀进程替代本插件工具**：始终优先通过 `restart-now` MCP 工具执行，以保证独立助手进程、主进程身份核验、宿主优雅落盘与回执记录完整生效。
2. **仅关闭需明确提示**：调用 `close_now` 前若用户未明确表示「仅关闭且不自动重启」，可简短确认；派发成功后提醒用户需要手动重新打开 Antigravity。
3. **不承诺重启后续接**：本插件不会在重启后自动发送消息续接当前会话，派发成功后简洁告知用户窗口即将重启即可。
4. **遇 `busy` 或 `cooldown` 友好引导**：若工具返回 `busy`，向用户展示活跃会话数量并询问是否使用 `--wait` 或 `--force`；若返回 `disabled`，提示用户在「重启应用」面板的设置中重新开启 `allowRestart`。
