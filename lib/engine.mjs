import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, validateExePath, writeConfig } from './config-store.mjs';
import { CooldownTracker } from './cooldown.mjs';
import {
  detectAntigravityProcesses,
  extractSafeLaunchArgs,
  isSupportedPlatform,
  probeActiveConversations,
} from './environment.mjs';
import { buildHelperSource, makeStamp, pruneRestartArtifacts } from './helper-src.mjs';
import { beginReceipt, failReceipt, readReceipt, receiptPath, summarizeReceipt } from './receipt.mjs';

const MAX_WAIT_MS = 30 * 60 * 1000;
const WAIT_POLL_MS = 3000;
const ACK_TIMEOUT_MS = 12000;

/**
 * Windows: Antigravity runs its children inside a KILL_ON_JOB_CLOSE job object without breakaway,
 * so a plain detached child would be killed together with the app. Launch the helper through
 * WMI Win32_Process.Create (parented by the WMI service, outside the job) with a hidden window.
 */
function spawnOutsideJobWindows(file, args, cwd) {
  const quote = (s) => `"${String(s).replace(/"/g, '')}"`;
  const commandLine = [file, ...args].map(quote).join(' ');
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const ps = [
    '$ErrorActionPreference = "Stop"',
    `$cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(commandLine)}'))`,
    `$cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(cwd)}'))`,
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $cwd; ProcessStartupInformation = $si }',
    'Write-Output ("" + $r.ReturnValue + " " + $r.ProcessId)',
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`WMI Create failed: ${String(stderr || err.message).trim()}`));
        const [rv, pid] = String(stdout).trim().split(/\s+/).map(Number);
        if (rv !== 0 || !pid) return reject(new Error(`WMI Create returned ${rv}`));
        resolve(pid);
      });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RestartEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || join(tmpdir(), 'antigravity-restart-now-data');
    this.tempDir = options.tempDir || tmpdir();
    this.platform = options.platform || process.platform;
    this.cooldown = new CooldownTracker();
    this.state = {
      phase: 'idle', // 'idle' | 'waiting' | 'restarting' | 'closing'
      action: null,
      startedAt: null,
      waitDeadline: null,
      reason: '',
    };
    this._waitTimer = null;
    mkdirSync(this.dataDir, { recursive: true });
  }

  getConfig() {
    return readConfig(this.dataDir);
  }

  updateConfig(patch) {
    const current = this.getConfig();
    const next = { ...current, ...(patch && typeof patch === 'object' ? patch : {}) };
    if (typeof next.exePath === 'string' && next.exePath.trim()) {
      const check = validateExePath(next.exePath, this.platform);
      if (!check.ok) {
        return { ok: false, error: check.error, config: current };
      }
      next.exePath = check.value;
    }
    const saved = writeConfig(this.dataDir, next);
    return { ok: true, config: saved };
  }

  getStatus() {
    const config = this.getConfig();
    const rawReceipt = readReceipt(this.dataDir);
    const receipt = summarizeReceipt(rawReceipt);
    const cooldown = this.cooldown.check(config.cooldownSec, rawReceipt);
    return {
      platform: this.platform,
      supported: isSupportedPlatform(this.platform),
      config,
      state: { ...this.state },
      cooldown,
      receipt,
    };
  }

  async preflight() {
    const config = this.getConfig();
    const env = await detectAntigravityProcesses(this.platform);
    const tasks = await probeActiveConversations();
    const rawReceipt = readReceipt(this.dataDir);
    const receipt = summarizeReceipt(rawReceipt);
    const cooldown = this.cooldown.check(config.cooldownSec, rawReceipt);

    const effectiveExePath = config.exePath || env.autoExePath || '';
    const exeExists = Boolean(effectiveExePath && existsSync(effectiveExePath));
    const launchArgs = env.main && config.reuseLaunchArgs
      ? extractSafeLaunchArgs(env.main.commandLine, effectiveExePath, this.platform)
      : [];

    const blockers = [];
    const warnings = [];

    if (!env.supported) {
      blockers.push(`当前系统 (${this.platform}) 不受支持，仅支持 Windows 和 macOS`);
    }
    if (!config.allowRestart) {
      blockers.push('总开关 allowRestart 已关闭');
    }
    if (!effectiveExePath || !exeExists) {
      blockers.push(effectiveExePath ? `可执行文件不存在：${effectiveExePath}` : '未能自动定位 Antigravity 可执行文件，请在设置中手动填写 exePath');
    }
    if (!env.main) {
      warnings.push('未检测到运行中的 Antigravity 主进程（可能未以桌面版启动或已退出）');
    }
    if (cooldown.active) {
      warnings.push(`冷却中，还需等待 ${Math.ceil(cooldown.remainingMs / 1000)} 秒`);
    }
    if (tasks.runningCount > 0) {
      warnings.push(`当前有 ${tasks.runningCount} 个活跃会话正在运行，重启将中断输出`);
    }
    if (this.state.phase !== 'idle') {
      warnings.push(`当前已有操作进行中：${this.state.phase}`);
    }

    return {
      checkedAt: new Date().toISOString(),
      ready: blockers.length === 0,
      blockers,
      warnings,
      environment: {
        platform: this.platform,
        supported: env.supported,
        mainPid: env.main?.pid || 0,
        mainCreated: env.main?.created || '',
        hostPid: env.host?.pid || 0,
        autoExePath: env.autoExePath || '',
        effectiveExePath,
        exeExists,
        launchArgs,
        detectError: env.error || '',
      },
      activeTasks: tasks,
      cooldown,
      config,
      state: { ...this.state },
      receipt,
      note: '预检为即时只读快照；派发前助手将再次核验主进程身份与启动参数。',
    };
  }

  cancelWait() {
    if (this._waitTimer) {
      clearTimeout(this._waitTimer);
      this._waitTimer = null;
    }
    if (this.state.phase === 'waiting') {
      this.state = { phase: 'idle', action: null, startedAt: null, waitDeadline: null, reason: '' };
      return { ok: true, cancelled: true, message: '已撤销等待中的重启请求' };
    }
    return { ok: true, cancelled: false, message: '当前没有处于等待状态的任务' };
  }

  async dispatch(options = {}) {
    const action = options.action === 'close' ? 'close' : 'restart';
    const force = Boolean(options.force);
    const wait = action === 'restart' && Boolean(options.wait);
    const dryRun = Boolean(options.dryRun);

    const pre = await this.preflight();

    if (!pre.config.allowRestart) {
      return { ok: false, code: 'disabled', error: '总开关 allowRestart 已关闭，无法执行操作。', preflight: pre };
    }
    if (!pre.environment.supported) {
      return { ok: false, code: 'unsupported', error: `不支持的操作系统：${this.platform}`, preflight: pre };
    }
    if (this.state.phase === 'restarting' || this.state.phase === 'closing') {
      return { ok: false, code: 'in_flight', error: `已有操作正在进行中（${this.state.phase}），请勿重复触发。`, preflight: pre };
    }
    if (action === 'restart' && (!pre.environment.effectiveExePath || !pre.environment.exeExists)) {
      return {
        ok: false,
        code: 'exe_missing',
        error: `找不到 Antigravity 可执行文件：${pre.environment.effectiveExePath || '(未配置)'}`,
        preflight: pre,
      };
    }
    if (!force && pre.cooldown.active) {
      const sec = Math.ceil(pre.cooldown.remainingMs / 1000);
      return {
        ok: false,
        code: 'cooldown',
        error: `操作冷却中，请等待 ${sec} 秒后再试（或使用 force 强制执行）。`,
        remainingMs: pre.cooldown.remainingMs,
        preflight: pre,
      };
    }

    // Active conversation check (note: if invoked from an AI turn, there may be >= 1 running conversation)
    const minBusyThreshold = options.ignoreSelfConversation ? 1 : 0;
    const busy = pre.activeTasks.available && pre.activeTasks.runningCount > minBusyThreshold;
    if (busy && !force) {
      if (wait) {
        return this._scheduleWaitForIdle(pre);
      }
      return {
        ok: false,
        code: 'busy',
        error: `检测到 ${pre.activeTasks.runningCount} 个活跃会话正在运行。可选择强制执行（force）或等待空闲（wait，仅重启支持）。`,
        activeTasks: pre.activeTasks,
        preflight: pre,
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action,
        message: `[Dry Run] 校验通过，准备执行 ${action === 'close' ? '仅关闭' : '重启'}`,
        preflight: pre,
      };
    }

    return this._spawnHelper(action, pre);
  }

  _scheduleWaitForIdle(pre) {
    if (this._waitTimer) clearTimeout(this._waitTimer);
    const now = Date.now();
    const deadline = now + MAX_WAIT_MS;
    this.state = {
      phase: 'waiting',
      action: 'restart',
      startedAt: new Date(now).toISOString(),
      waitDeadline: new Date(deadline).toISOString(),
      reason: `等待 ${pre.activeTasks.runningCount} 个活跃会话结束`,
    };

    const poll = async () => {
      if (this.state.phase !== 'waiting') return;
      const tasks = await probeActiveConversations();
      if (!tasks.available || tasks.runningCount === 0 || Date.now() >= deadline) {
        this._waitTimer = null;
        const latestPre = await this.preflight();
        await this._spawnHelper('restart', latestPre);
        return;
      }
      this.state.reason = `等待 ${tasks.runningCount} 个活跃会话结束`;
      this._waitTimer = setTimeout(poll, WAIT_POLL_MS);
    };

    this._waitTimer = setTimeout(poll, WAIT_POLL_MS);
    return {
      ok: true,
      waiting: true,
      state: { ...this.state },
      message: '当前存在活跃会话，已进入等待空闲模式（最长 30 分钟，可随时撤销）。',
    };
  }

  async _spawnHelper(action, pre) {
    if (this._waitTimer) {
      clearTimeout(this._waitTimer);
      this._waitTimer = null;
    }

    pruneRestartArtifacts(this.tempDir, 10);

    const now = Date.now();
    const stamp = makeStamp(now);
    const helperPath = join(this.tempDir, `antigravity-restart-now-helper-${stamp}.cjs`);
    const ackFile = join(this.tempDir, `antigravity-restart-now-${stamp}.ack`);
    const errLog = join(this.tempDir, `antigravity-restart-now-${stamp}.err.log`);
    const rcptFile = receiptPath(this.dataDir);

    const src = buildHelperSource({
      platform: this.platform,
      action,
      mainPid: pre.environment.mainPid,
      hostPid: pre.environment.hostPid,
      exePath: pre.environment.effectiveExePath,
      expectedExePath: pre.environment.effectiveExePath,
      expectedCreated: pre.environment.mainCreated,
      launchArgs: pre.environment.launchArgs,
      receiptFile: rcptFile,
      ackFile,
      errLog,
      hostGraceMs: pre.config.hostGraceMs,
      relaunchRetries: pre.config.relaunchRetries,
    });

    writeFileSync(helperPath, src, 'utf8');

    this.state = {
      phase: action === 'close' ? 'closing' : 'restarting',
      action,
      startedAt: new Date(now).toISOString(),
      waitDeadline: null,
      reason: action === 'close' ? '正在关闭 Antigravity…' : '正在重启 Antigravity…',
    };
    this.cooldown.record(now);

    let helperPid = 0;
    try {
      if (this.platform === 'win32') {
        helperPid = await spawnOutsideJobWindows(process.execPath, [helperPath], this.tempDir);
      } else {
        const child = spawn(process.execPath, [helperPath], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        helperPid = child.pid || 0;
      }
    } catch (err) {
      this.state = { phase: 'idle', action: null, startedAt: null, waitDeadline: null, reason: '' };
      failReceipt(this.dataDir, {
        at: new Date().toISOString(),
        reason: 'helper-spawn-failed',
        detail: err?.message || String(err),
      });
      return {
        ok: false,
        code: 'spawn_failed',
        error: `无法派发重启助手：${err?.message || String(err)}`,
      };
    }

    beginReceipt(this.dataDir, {
      now,
      action,
      stamp,
      hostPid: pre.environment.hostPid,
      mainPid: pre.environment.mainPid,
      helperPid,
      exePath: pre.environment.effectiveExePath,
      logPath: errLog,
    });

    // Wait for helper .ack so we know the detached process is actually running
    const ackDeadline = Date.now() + ACK_TIMEOUT_MS;
    let acked = false;
    while (Date.now() < ackDeadline) {
      if (existsSync(ackFile)) {
        acked = true;
        break;
      }
      await sleep(80);
    }

    if (!acked) {
      this.state = { phase: 'idle', action: null, startedAt: null, waitDeadline: null, reason: '' };
      failReceipt(this.dataDir, {
        at: new Date().toISOString(),
        reason: 'helper-ack-timeout',
        detail: `helper pid=${helperPid} 未在 ${ACK_TIMEOUT_MS}ms 内写入 ack`,
      });
      return {
        ok: false,
        code: 'ack_timeout',
        error: '重启助手启动超时（未收到确认回执），已放弃操作。请检查安全软件拦截或查看日志。',
        logPath: errLog,
      };
    }

    return {
      ok: true,
      dispatched: true,
      action,
      helperPid,
      mainPid: pre.environment.mainPid,
      hostPid: pre.environment.hostPid,
      logPath: errLog,
      message: action === 'close'
        ? '已派发「仅关闭」指令，Antigravity 即将退出（不会自动重启）。'
        : '已派发重启指令，Antigravity 将关闭并自动重新拉起。',
    };
  }
}
