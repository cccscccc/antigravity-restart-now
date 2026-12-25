# antigravity-restart-now

**One-click restart and close plugin for Antigravity Desktop** (Windows 10/11 & macOS 12+), inspired by the safety mechanisms of [Mr54233/dsh-restart-now](https://github.com/Mr54233/dsh-restart-now).

When you install or update plugins, encounter UI freezes, or need a clean desktop restart, one click completes **"verify main process identity -> gracefully exit host -> automatically relaunch -> record staged timing receipts"** without manually closing windows and hunting for shortcuts.

## Installation (Ready Out of the Box, No `npm install` Required)

Prebuilt `dist/server.cjs` and `dist/app.html` bundles are included. You only need Node.js installed locally (Node 20+ recommended):

### Option 1: Install via AGY Market

Search for **Restart Now** in AGY Market (`azwosile/agy-market`), or run:

```bash
npx --yes github:azwosile/agy-market add https://github.com/cccscccc/antigravity-restart-now
```

### Option 2: `git clone`

**Windows (PowerShell)**:

```powershell
git clone https://github.com/cccscccc/antigravity-restart-now.git "$env:USERPROFILE\.gemini\config\plugins\restart-now"
```

**macOS (Terminal)**:

```bash
git clone https://github.com/cccscccc/antigravity-restart-now.git ~/.gemini/config/plugins/restart-now
```

Once placed in `~/.gemini/config/plugins/restart-now`, Antigravity automatically discovers and loads the plugin (manage enable/disable toggles under **Customizations / Plugins**).

## Entry Points

| Entry Point | Location / Usage |
| --- | --- |
| **Left Sidebar Panel** | Click **Restart App** (`重启应用`) in the left sidebar |
| **Right Auxiliary Pane** | `+` menu in the right pane -> **Restart App** (`重启应用`) |
| **In-Chat Interactive Card** | Ask the AI to open the restart panel or run `/restart --panel` |
| **Slash Command `/restart`** | `/restart`, `--force`, `--wait`, `--close`, `--cancel`, `--preflight`, `--panel` |
| **MCP Tools** | `open_restart_panel`, `preflight_check`, `restart_now`, `close_now`, `cancel_wait` |

## Core Safety & Diagnostic Mechanisms

1. **Detached Helper Outside Windows Job Object**: Antigravity on Windows manages child processes with a `KILL_ON_JOB_CLOSE` Job Object. This plugin spawns a standalone Node helper outside the Job Object via WMI `Win32_Process.Create` (hidden window `ShowWindow=0`) and waits for an `.ack` handshake to confirm the helper is alive before shutting down the main process.
2. **Main Process Identity Double-Check**: Before stopping the main process, the helper verifies both the executable path and process creation timestamp. On mismatch, it aborts, writes a failure receipt, and shows a native system alert.
3. **Graceful Exit First, Escalate Only on Timeout**:
   - **Windows**: Sends `taskkill /PID <mainPid>` (graceful `WM_CLOSE`, 8s grace), escalates to `taskkill /PID <mainPid> /F` (without `/T`) if needed, and waits for `language_server` to flush and exit before relaunching.
   - **macOS**: Sends `SIGTERM` (10s grace), escalating to `SIGKILL` if needed.
4. **Auto-Relaunch & Liveness Verification**: Scrubs stale session environment variables and relaunches with safe launch arguments (up to 3 retries, verifying liveness for 2.5s each). If all attempts fail, displays a native dialog with the log path.
5. **Close Only**: Safely exits Antigravity Desktop without relaunching.
6. **Read-Only Preflight, Timing Receipts & Crash-Resilient Config**:
   - Records per-stage timings: `prepMs`, `stopMainMs`, `hostExitMs`, `relaunchMs`, `totalMs`, and `webListenMs`.
   - Persists configuration (`allowRestart`, `confirm`, `reuseLaunchArgs`, `exePath`, `cooldownSec`, `hostGraceMs`) to `${PLUGIN_DATA}/restart-now.config.json`.

## Development, Testing & Packaging

```bash
npm install
npm run build         # Rebuild dist/app.html and dist/server.cjs
npm test              # Run unit & MCP stdio protocol tests (never triggers a real restart)
npm run pack:release  # Build deterministic dist/restart-now.tar.gz and .sha256
```

## Acknowledgments & License

- Design ideas, receipt schema, and cross-platform safety mechanisms are inspired by [Mr54233/dsh-restart-now](https://github.com/Mr54233/dsh-restart-now).
- Released under the [MIT License](LICENSE).
