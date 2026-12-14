import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const HOST_GRACE_MS = 15000;
export const RESPAWN_ATTEMPTS = 3;
export const RESPAWN_ALIVE_MS = 2500;
export const MAIN_STOP_WAIT_MS = 30000;
export const MAIN_STOP_GRACE_MAC_MS = 10000;
export const RELISTEN_MS = 20000;
export const RELISTEN_POLL_MS = 500;

export const ARTIFACT_RE =
  /^antigravity-restart-now-(?:helper-)?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3})\.(?:cjs|ack|err\.log)$/;

export function makeStamp(now = Date.now()) {
  return new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 23);
}

export function pruneRestartArtifacts(dir, keep = 10) {
  const result = { removed: 0, kept: 0 };
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return result;
  }
  const groups = new Map();
  for (const name of names) {
    const m = ARTIFACT_RE.exec(name);
    if (!m) continue;
    const stamp = m[1];
    if (!groups.has(stamp)) groups.set(stamp, []);
    groups.get(stamp).push(name);
  }
  const stamps = Array.from(groups.keys()).sort();
  const drop = Math.max(0, stamps.length - Math.max(0, keep));
  for (let i = 0; i < drop; i += 1) {
    for (const name of groups.get(stamps[i])) {
      try {
        unlinkSync(join(dir, name));
        result.removed += 1;
      } catch {
        // Ignore locked log files; cleaned up on a subsequent run
      }
    }
  }
  result.kept = Math.min(stamps.length, Math.max(0, keep));
  return result;
}

/**
 * Generate a self-contained CommonJS detached helper script.
 * Runs completely independent of Antigravity.exe and language_server.exe.
 */
export function buildHelperSource(params) {
  const cfg = {
    platform: params.platform || process.platform,
    action: params.action === 'close' ? 'close' : 'restart',
    mainPid: Number(params.mainPid) || 0,
    hostPid: Number(params.hostPid) || 0,
    exePath: String(params.exePath || ''),
    expectedExePath: String(params.expectedExePath || params.exePath || ''),
    expectedCreated: String(params.expectedCreated || ''),
    launchArgs: Array.isArray(params.launchArgs) ? params.launchArgs : [],
    receiptFile: String(params.receiptFile || ''),
    ackFile: String(params.ackFile || ''),
    errLog: String(params.errLog || ''),
    hostGraceMs: Number(params.hostGraceMs) || HOST_GRACE_MS,
    relaunchRetries: Number(params.relaunchRetries) || RESPAWN_ATTEMPTS,
    respawnAliveMs: Number(params.respawnAliveMs) || RESPAWN_ALIVE_MS,
    mainStopWaitMs: Number(params.mainStopWaitMs) || MAIN_STOP_WAIT_MS,
    macStopGraceMs: Number(params.macStopGraceMs) || MAIN_STOP_GRACE_MAC_MS,
    relistenMs: Number(params.relistenMs) || RELISTEN_MS,
    relistenPollMs: Number(params.relistenPollMs) || RELISTEN_POLL_MS,
  };

  return `'use strict';
// Antigravity Restart Now — detached restart/close helper
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const CFG = ${JSON.stringify(cfg, null, 2)};

const ENV_DROP = [
  'ELECTRON_RUN_AS_NODE',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_ENVIRONMENT_ID',
];

function log(level, msg) {
  try {
    fs.appendFileSync(CFG.errLog, '[' + new Date().toISOString() + '] [' + level + '] ' + msg + '\\n', 'utf8');
  } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function runExec(file, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function readReceipt() {
  if (!CFG.receiptFile) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(CFG.receiptFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function mergeReceipt(patch) {
  if (!CFG.receiptFile) return;
  try {
    const cur = readReceipt();
    const next = Object.assign({}, cur, patch);
    fs.writeFileSync(CFG.receiptFile, JSON.stringify(next, null, 2) + '\\n', 'utf8');
  } catch (err) {
    log('WARN', 'writeReceipt failed: ' + (err && err.message || String(err)));
  }
}

async function alertUser(message) {
  try {
    if (CFG.platform === 'win32') {
      const b64 = Buffer.from(message, 'utf8').toString('base64');
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$msg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("' + b64 + '"))',
        '[System.Windows.Forms.MessageBox]::Show($msg, "Antigravity Restart Now", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null',
      ].join('; ');
      await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 60000);
      return true;
    }
    if (CFG.platform === 'darwin') {
      const escaped = message.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/\\n/g, '\\\\n');
      await runExec('osascript', ['-e', 'display dialog "' + escaped + '" with title "Antigravity Restart Now" buttons {"OK"} default button "OK" with icon caution'], 60000);
      return true;
    }
  } catch {}
  return false;
}

async function verifyMainIdentity() {
  if (!CFG.mainPid) return { ok: true, skipped: true };
  if (!isAlive(CFG.mainPid)) return { ok: true, alreadyGone: true };

  if (CFG.platform === 'win32') {
    const ps = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + CFG.mainPid + '"',
      'if (-not $p) { Write-Output "GONE"; exit 0 }',
      '$obj = [PSCustomObject]@{ exe = [string]$p.ExecutablePath; created = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" } }',
      '$obj | ConvertTo-Json -Compress',
    ].join('\\n');
    const res = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 8000);
    const out = res.stdout.trim();
    if (!out || out === 'GONE') return { ok: true, alreadyGone: true };
    try {
      const info = JSON.parse(out);
      if (CFG.expectedExePath && info.exe && info.exe.toLowerCase() !== CFG.expectedExePath.toLowerCase()) {
        return { ok: false, detail: 'exe mismatch: expected ' + CFG.expectedExePath + ', got ' + info.exe };
      }
      if (CFG.expectedCreated && info.created && info.created !== CFG.expectedCreated) {
        return { ok: false, detail: 'creation time mismatch: expected ' + CFG.expectedCreated + ', got ' + info.created };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: 'identity parse failed: ' + (err && err.message || String(err)) };
    }
  }

  if (CFG.platform === 'darwin') {
    const res = await runExec('ps', ['-p', String(CFG.mainPid), '-o', 'lstart=,command='], 5000);
    const out = res.stdout.trim();
    if (!out) return { ok: true, alreadyGone: true };
    if (CFG.expectedExePath && !out.includes(CFG.expectedExePath)) {
      return { ok: false, detail: 'command mismatch for pid ' + CFG.mainPid };
    }
    if (CFG.expectedCreated && !out.startsWith(CFG.expectedCreated)) {
      return { ok: false, detail: 'creation time mismatch for pid ' + CFG.mainPid };
    }
    return { ok: true };
  }

  return { ok: true };
}

async function waitProcessGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(150);
  }
  return !isAlive(pid);
}

async function stopMainProcess() {
  if (!CFG.mainPid || !isAlive(CFG.mainPid)) return true;
  if (CFG.platform === 'win32') {
    // Graceful first (WM_CLOSE lets Electron run its quit handlers), then force.
    await runExec('taskkill.exe', ['/PID', String(CFG.mainPid)], 10000);
    if (await waitProcessGone(CFG.mainPid, 8000)) return true;
    log('WARN', 'mainPid did not exit on WM_CLOSE within 8s; forcing');
    await runExec('taskkill.exe', ['/PID', String(CFG.mainPid), '/F'], 10000);
    return waitProcessGone(CFG.mainPid, CFG.mainStopWaitMs);
  }
  if (CFG.platform === 'darwin') {
    try { process.kill(CFG.mainPid, 'SIGTERM'); } catch {}
    const graceful = await waitProcessGone(CFG.mainPid, CFG.macStopGraceMs);
    if (graceful) return true;
    log('WARN', 'mainPid did not exit on SIGTERM within grace window; escalating to SIGKILL');
    try { process.kill(CFG.mainPid, 'SIGKILL'); } catch {}
    return waitProcessGone(CFG.mainPid, Math.max(5000, CFG.mainStopWaitMs - CFG.macStopGraceMs));
  }
  return false;
}

async function waitOrKillHost() {
  if (!CFG.hostPid || !isAlive(CFG.hostPid)) return;
  const exitedCleanly = await waitProcessGone(CFG.hostPid, CFG.hostGraceMs);
  if (exitedCleanly) {
    log('INFO', 'hostPid ' + CFG.hostPid + ' exited gracefully');
    return;
  }
  log('WARN', 'hostPid ' + CFG.hostPid + ' exceeded grace window; force terminating');
  if (CFG.platform === 'win32') {
    await runExec('taskkill.exe', ['/PID', String(CFG.hostPid), '/F'], 8000);
  } else {
    try { process.kill(CFG.hostPid, 'SIGKILL'); } catch {}
  }
  await waitProcessGone(CFG.hostPid, 5000);
}

async function observeNewListen(newPid) {
  const start = Date.now();
  if (CFG.platform === 'win32') {
    const ps = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$main = ' + Math.trunc(Number(newPid) || 0),
      '$limit = (Get-Date).AddMilliseconds(' + Math.trunc(CFG.relistenMs) + ')',
      'while ((Get-Date) -lt $limit) {',
      '  $ids = @($main)',
      '  foreach ($c in (Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $main))) { $ids += $c.ProcessId }',
      '  $hit = Get-NetTCPConnection -State Listen | Where-Object { $ids -contains $_.OwningProcess } | Select-Object -First 1',
      '  if ($hit) { Write-Output ("ok " + $hit.LocalPort); exit 0 }',
      '  Start-Sleep -Milliseconds ' + Math.trunc(CFG.relistenPollMs),
      '}',
      'Write-Output "timeout"',
    ].join('\\n');
    const res = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], CFG.relistenMs + 5000);
    const out = res.stdout.trim();
    const wait = Date.now() - start;
    if (out.startsWith('ok ')) {
      return { verdict: 'ok', port: Number(out.slice(3)) || 0, wait };
    }
    return { verdict: 'timeout', port: 0, wait };
  }

  if (CFG.platform === 'darwin') {
    const deadline = Date.now() + CFG.relistenMs;
    while (Date.now() < deadline) {
      const psRes = await runExec('ps', ['-axo', 'pid=,ppid='], 4000);
      const ids = new Set([newPid]);
      for (const line of psRes.stdout.split('\\n')) {
        const m = /^\\s*(\\d+)\\s+(\\d+)/.exec(line);
        if (m && Number(m[2]) === newPid) ids.add(Number(m[1]));
      }
      const lsofRes = await runExec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'], 4000);
      let curPid = 0;
      for (const line of lsofRes.stdout.split('\\n')) {
        if (line.startsWith('p')) curPid = Number(line.slice(1));
        else if (line.startsWith('n') && ids.has(curPid)) {
          const pm = /:(\\d+)$/.exec(line);
          return { verdict: 'ok', port: pm ? Number(pm[1]) : 0, wait: Date.now() - start };
        }
      }
      await sleep(CFG.relistenPollMs);
    }
    return { verdict: 'timeout', port: 0, wait: Date.now() - start };
  }

  return { verdict: 'unsupported', port: 0, wait: 0 };
}

(async () => {
  const T0 = Date.now();
  try {
    fs.writeFileSync(CFG.ackFile, JSON.stringify({ pid: process.pid, at: new Date(T0).toISOString() }), 'utf8');
  } catch (err) {
    log('ERROR', 'ack write failed: ' + (err && err.message || String(err)));
  }

  log('INFO', 'helper started pid=' + process.pid + ' action=' + CFG.action + ' mainPid=' + CFG.mainPid + ' hostPid=' + CFG.hostPid);

  // 1. Verify main process identity before stopping
  const identity = await verifyMainIdentity();
  if (!identity.ok) {
    log('ERROR', 'identity verification failed: ' + identity.detail);
    mergeReceipt({
      failed: {
        at: new Date().toISOString(),
        reason: 'identity-mismatch',
        detail: identity.detail,
      },
    });
    await alertUser('操作已中止：目标进程身份核验失败。\\n\\n原因：' + identity.detail + '\\n\\n日志：' + CFG.errLog);
    process.exit(1);
  }

  // Allow MCP tool response to flush back to the UI before terminating
  await sleep(450);
  const T1 = Date.now();

  // 2. Stop main Antigravity process (without tree-kill so helper survives & host exits gracefully)
  const mainStopped = await stopMainProcess();
  const T2 = Date.now();
  if (!mainStopped) {
    const detail = 'mainPid ' + CFG.mainPid + ' did not exit within ' + CFG.mainStopWaitMs + 'ms';
    log('ERROR', detail);
    mergeReceipt({
      failed: {
        at: new Date().toISOString(),
        reason: 'stop-timeout',
        detail,
      },
    });
    await alertUser('重启/关闭失败：主进程未能在超时时间内退出。\\n\\n日志：' + CFG.errLog);
    process.exit(1);
  }

  // 3. Wait for language_server host to flush state & exit cleanly
  await waitOrKillHost();
  const T3 = Date.now();

  // 4. Close-only path: never respawn
  if (CFG.action === 'close') {
    const stages = {
      prepMs: T1 - T0,
      stopMainMs: T2 - T1,
      hostExitMs: T3 - T2,
      totalMs: T3 - T0,
    };
    mergeReceipt({
      closedAt: new Date().toISOString(),
      stages,
    });
    log('INFO', 'close completed totalMs=' + stages.totalMs);
    process.exit(0);
  }

  // 5. Relaunch Antigravity Desktop with cleaned env & survival verification
  const env = Object.assign({}, process.env);
  for (const key of ENV_DROP) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('CODEIUM_')) delete env[key];
  }

  let newPid = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= CFG.relaunchRetries; attempt += 1) {
    await sleep(attempt === 1 ? 800 : 1200);
    let child;
    try {
      child = spawn(CFG.exePath, CFG.launchArgs, {
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(CFG.exePath),
        env,
      });
    } catch (err) {
      lastError = (err && err.message) || String(err);
      log('ERROR', 'spawn attempt ' + attempt + ' threw: ' + lastError);
      continue;
    }
    child.on('error', (err) => {
      lastError = (err && err.message) || String(err);
      log('ERROR', 'spawn attempt ' + attempt + ' error: ' + lastError);
    });
    try { child.unref(); } catch {}
    const pid = child.pid || 0;
    await sleep(CFG.respawnAliveMs);
    if (pid && isAlive(pid)) {
      newPid = pid;
      break;
    }
    lastError = 'exited within ' + CFG.respawnAliveMs + 'ms';
    log('WARN', 'spawn attempt ' + attempt + ' ' + lastError);
  }

  const T4 = Date.now();
  if (!newPid) {
    log('ERROR', 'all relaunch attempts failed: ' + lastError);
    mergeReceipt({
      failed: {
        at: new Date().toISOString(),
        reason: 'respawn-failed',
        detail: lastError,
      },
    });
    await alertUser(
      '重启失败：Antigravity 新实例未能成功拉起。\\n\\n原因：' + (lastError || 'unknown')
      + '\\n\\n请手动打开 Antigravity。\\n日志：' + CFG.errLog
    );
    process.exit(1);
  }

  const startAtMs = Number(readReceipt().atMs) || T0;
  const baseStages = {
    prepMs: T1 - T0,
    stopMainMs: T2 - T1,
    hostExitMs: T3 - T2,
    relaunchMs: T4 - T3,
    totalMs: T4 - T0,
  };
  mergeReceipt({
    respawnedAt: new Date().toISOString(),
    newPid,
    downtimeMs: Math.max(0, T4 - startAtMs),
    stages: baseStages,
  });
  log('INFO', 'respawn succeeded newPid=' + newPid + ' totalMs=' + baseStages.totalMs);

  // 6. Post-relaunch listen observation (advisory only)
  const listen = await observeNewListen(newPid);
  mergeReceipt({
    webListen: { verdict: listen.verdict, ...(listen.port ? { port: listen.port } : {}) },
    stages: Object.assign({}, baseStages, { webListenMs: listen.wait }),
  });
  log('INFO', 'listen observation verdict=' + listen.verdict + ' port=' + listen.port + ' wait=' + listen.wait + 'ms');
  process.exit(0);
})().catch(async (err) => {
  const detail = (err && err.stack) || String(err);
  log('ERROR', 'unhandled error: ' + detail);
  mergeReceipt({
    failed: {
      at: new Date().toISOString(),
      reason: 'helper-exception',
      detail: (err && err.message) || String(err),
    },
  });
  await alertUser('重启助手发生异常：\\n\\n' + ((err && err.message) || String(err)) + '\\n\\n日志：' + CFG.errLog);
  process.exit(1);
});
`;
}
