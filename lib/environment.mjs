import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SUPPORTED_PLATFORMS = Object.freeze(['win32', 'darwin']);

export function isSupportedPlatform(platform = process.platform) {
  return SUPPORTED_PLATFORMS.includes(platform);
}

function getDefaultExeCandidates(platform = process.platform) {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    return [
      join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(programFiles, 'Antigravity', 'Antigravity.exe'),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      join(homedir(), 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity'),
    ];
  }
  return [];
}

function isMainAntigravityCommand(cmdLine) {
  if (!cmdLine || typeof cmdLine !== 'string') return false;
  if (/--type=/.test(cmdLine)) return false;
  if (/sidecar_sdk/i.test(cmdLine)) return false;
  if (/--import=/i.test(cmdLine)) return false;
  if (/ELECTRON_RUN_AS_NODE/i.test(cmdLine)) return false;
  return true;
}

async function inspectWindowsProcesses() {
  const psScript = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$procs = @(Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\' OR Name=\'language_server.exe\' OR Name=\'node.exe\'")',
    '$out = foreach ($p in $procs) {',
    '  [PSCustomObject]@{',
    '    pid = [int]$p.ProcessId',
    '    ppid = [int]$p.ParentProcessId',
    '    name = [string]$p.Name',
    '    exe = [string]$p.ExecutablePath',
    '    cmd = [string]$p.CommandLine',
    '    created = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" }',
    '  }',
    '}',
    '$out | ConvertTo-Json -Compress -Depth 3',
  ].join('\n');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
  );
  const text = (stdout || '').trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function inspectDarwinProcesses() {
  const { stdout } = await execFileAsync(
    'ps',
    ['-axo', 'pid=,ppid=,lstart=,command='],
    { timeout: 6000, maxBuffer: 4 * 1024 * 1024 },
  );
  const rows = [];
  for (const line of (stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // pid ppid Day Mon DD HH:MM:SS YYYY command...
    const match = /^(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const created = match[3];
    const cmd = match[4];
    const isAg = /Antigravity\.app\/Contents\/MacOS\/Antigravity/.test(cmd);
    const isLs = /language_server/.test(cmd);
    if (!isAg && !isLs && pid !== process.pid && pid !== process.ppid) continue;
    let exe = '';
    if (isAg) {
      const m = /^(.*?Antigravity\.app\/Contents\/MacOS\/Antigravity)/.exec(cmd.replace(/^["']/, ''));
      exe = m ? m[1] : '';
    }
    rows.push({
      pid,
      ppid,
      name: isLs ? 'language_server' : (isAg ? 'Antigravity' : 'node'),
      exe,
      cmd,
      created,
    });
  }
  return rows;
}

export async function detectAntigravityProcesses(platform = process.platform) {
  if (!isSupportedPlatform(platform)) {
    return {
      supported: false,
      platform,
      main: null,
      host: null,
      autoExePath: '',
      error: `不支持的操作系统：${platform}`,
    };
  }

  let procs = [];
  try {
    procs = platform === 'win32'
      ? await inspectWindowsProcesses()
      : await inspectDarwinProcesses();
  } catch (err) {
    return {
      supported: true,
      platform,
      main: null,
      host: null,
      autoExePath: getDefaultExeCandidates(platform).find((p) => existsSync(p)) || '',
      error: `进程探测失败：${err?.message || String(err)}`,
    };
  }

  const byPid = new Map(procs.map((p) => [p.pid, p]));

  // Walk ancestors of our MCP server to locate our own language_server and Antigravity main process
  const ancestors = [];
  let cursor = process.pid;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const p = byPid.get(cursor);
    if (!p) break;
    ancestors.push(p);
    cursor = p.ppid;
  }

  const isLsProc = (p) => /language_server/i.test(p?.name || '') || /language_server/i.test(p?.exe || '');
  const isAgMainProc = (p) => {
    const nameMatch = platform === 'win32'
      ? /^antigravity\.exe$/i.test(p?.name || '')
      : /Antigravity\.app\/Contents\/MacOS\/Antigravity/.test(p?.exe || p?.cmd || '');
    return nameMatch && isMainAntigravityCommand(p?.cmd || '');
  };

  let host = ancestors.find(isLsProc) || null;
  if (!host) {
    host = procs.find((p) => isLsProc(p) && /antigravity/i.test(p.cmd || p.exe || '')) || null;
  }

  let main = ancestors.find(isAgMainProc) || null;
  if (!main && host && byPid.has(host.ppid)) {
    const hostParent = byPid.get(host.ppid);
    if (isAgMainProc(hostParent)) {
      main = hostParent;
    }
  }
  if (!main) {
    main = procs.find(isAgMainProc) || null;
  }

  const autoExePath = main?.exe || getDefaultExeCandidates(platform).find((p) => existsSync(p)) || '';

  return {
    supported: true,
    platform,
    main: main
      ? {
          pid: main.pid,
          ppid: main.ppid,
          exePath: main.exe,
          created: main.created,
          commandLine: main.cmd,
        }
      : null,
    host: host
      ? {
          pid: host.pid,
          ppid: host.ppid,
          exePath: host.exe,
          created: host.created,
        }
      : null,
    autoExePath,
    error: '',
  };
}

export async function probeActiveConversations() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return {
      available: false,
      runningCount: 0,
      running: [],
      note: '当前 MCP 进程未注入 LS 环境变量，跳过活跃会话探测',
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ pageSize: 50, includeArchived: false }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return {
        available: false,
        runningCount: 0,
        running: [],
        note: `LS 探测返回 HTTP ${res.status}`,
      };
    }
    const json = await res.json();
    const list = Array.isArray(json?.conversations) ? json.conversations : [];
    const running = list
      .filter((c) => c?.state?.runState === 'RUN_STATE_RUNNING' || c?.state?.runState === 'RUN_STATE_CANCELLING')
      .map((c) => ({
        id: c.id,
        title: c?.annotations?.title || c?.state?.summary || '未命名会话',
        runState: c?.state?.runState,
      }));
    return {
      available: true,
      runningCount: running.length,
      running,
      note: running.length > 0 ? `检测到 ${running.length} 个运行中的会话` : '当前无运行中的会话',
    };
  } catch (err) {
    return {
      available: false,
      runningCount: 0,
      running: [],
      note: `活跃会话探测不可用：${err?.message || String(err)}`,
    };
  }
}

export function extractSafeLaunchArgs(commandLine, exePath, platform = process.platform) {
  if (!commandLine || typeof commandLine !== 'string') return [];
  const tokens = [];
  let cur = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (platform !== 'win32' && ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || (platform !== 'win32' && ch === "'")) {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);

  if (tokens.length <= 1) return [];

  // Strip argv[0] (the executable path)
  const rest = tokens.slice(1);
  // Keep only safe, well-formed flags (drop Chromium internal flags if any ever appear)
  const blockedPrefixes = [
    '--type=',
    '--mojo-platform-channel-handle=',
    '--field-trial-handle=',
    '--service-sandbox-type=',
    '--renderer-client-id=',
    '--launch-time-ticks=',
    '/prefetch:',
  ];
  return rest.filter((arg) => {
    if (!arg || /[\r\n\0]/.test(arg)) return false;
    return !blockedPrefixes.some((prefix) => arg.startsWith(prefix));
  });
}
