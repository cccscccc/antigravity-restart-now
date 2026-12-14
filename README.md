# antigravity-restart-now

**Antigravity 桌面版一键重启与关闭插件**（支持 Windows 10/11 与 macOS 12+），灵感与安全机制参考 [Mr54233/dsh-restart-now](https://github.com/Mr54233/dsh-restart-now)。

安装或更新插件、界面卡顿、需要重启桌面端时，点一下即可完成 **「核验主进程身份 → 优雅退出宿主 → 自动重新拉起 → 分段耗时回执」**，无需手动关窗再找快捷方式。

## 安装（开箱即用，无需 `npm install`）

仓库已包含预构建的 `dist/server.cjs` 与 `dist/app.html`，只需要本机已安装 Node.js（推荐 Node 20+）：

**Windows (PowerShell)**：

```powershell
git clone https://github.com/cccscccc/antigravity-restart-now.git "$env:USERPROFILE\.gemini\config\plugins\restart-now"
```

**macOS (Terminal)**：

```bash
git clone https://github.com/cccscccc/antigravity-restart-now.git ~/.gemini/config/plugins/restart-now
```

克隆到 `~/.gemini/config/plugins/restart-now` 后，Antigravity 会自动发现并加载插件（也可在 **Customizations / Plugins** 页面管理开关）。

## 入口

| 入口 | 位置 / 用法 |
| --- | --- |
| **左侧边栏全局面板** | 左侧边栏点击 **「重启应用」** |
| **右侧辅助面板（Aux Pane）** | 右侧面板 `+` 菜单 → **「重启应用」** |
| **对话内交互卡片** | 对 AI 说「打开重启应用控制面板」或执行 `/restart --panel` |
| **斜杠命令 `/restart`** | `/restart`、`--force`、`--wait`、`--close`、`--cancel`、`--preflight`、`--panel` |
| **AI 工具（MCP Tools）** | `open_restart_panel`、`preflight_check`、`restart_now`、`close_now`、`cancel_wait` |

## 核心安全与诊断机制

1. **脱离 Windows Job Object 派发独立助手**：Antigravity 在 Windows 上使用 `KILL_ON_JOB_CLOSE` 作业对象管理子进程。本插件在 Windows 下通过 WMI `Win32_Process.Create`（隐藏窗口 `ShowWindow=0`）在作业对象外启动独立 Node 助手，并等待 `.ack` 回执确认助手存活，避免关闭主进程时把助手一并杀掉。
2. **主进程身份二次核验**：助手在结束主进程前核对可执行文件路径与进程创建时间，不符时中止操作、写入失败回执并弹出系统告警框。
3. **先优雅退出，超时再强杀**：
   - **Windows**：先发送 `taskkill /PID <mainPid>`（WM_CLOSE 优雅退出，宽限 8s），未退出再 `taskkill /PID <mainPid> /F`（不带 `/T`），等待 `language_server` 宿主落盘退出后再拉起新实例。
   - **macOS**：先发送 `SIGTERM`（宽限 10s），未退出再升级 `SIGKILL`。
4. **自动拉起与存活校验**：清理旧会话环境变量后，尽量复用安全启动参数拉起新实例（最多重试 3 次，每次校验存活 2.5s）；全部失败时调用系统原生弹窗提示手动打开并附上日志路径。
5. **仅关闭（Close Only）**：安全退出应用，绝不自动拉起，需手动重新打开。
6. **只读预检、分段回执与抗强杀配置**：
   - 记录分段耗时：`prepMs`、`stopMainMs`、`hostExitMs`、`relaunchMs`、`totalMs`、`webListenMs`。
   - 配置（`allowRestart`、`confirm`、`reuseLaunchArgs`、`exePath`、`cooldownSec`、`hostGraceMs`）持久化到 `${PLUGIN_DATA}/restart-now.config.json`，不依赖浏览器存储，抗强杀不回弹。

## 开发与测试

```bash
npm install
npm run build   # 重新打包 dist/app.html 与 dist/server.cjs
npm test        # 运行单元测试与 MCP stdio 协议测试（不会触发真实重启）
```

## 致谢与许可

- 设计理念、回执结构与多平台安全机制参考 [Mr54233/dsh-restart-now](https://github.com/Mr54233/dsh-restart-now)。
- 本项目基于 [MIT License](LICENSE) 开源。
