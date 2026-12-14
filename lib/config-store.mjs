import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const CONFIG_FILE = 'restart-now.config.json';

export const DEFAULT_CONFIG = Object.freeze({
  allowRestart: true,
  confirm: true,
  exePath: '',
  cooldownSec: 10,
  hostGraceMs: 15000,
  relaunchRetries: 3,
  reuseLaunchArgs: true,
});

export function configPath(dataDir) {
  return dataDir ? join(dataDir, CONFIG_FILE) : '';
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cooldownSec = Number(src.cooldownSec);
  const hostGraceMs = Number(src.hostGraceMs);
  const relaunchRetries = Number(src.relaunchRetries);
  return {
    allowRestart: typeof src.allowRestart === 'boolean' ? src.allowRestart : DEFAULT_CONFIG.allowRestart,
    confirm: typeof src.confirm === 'boolean' ? src.confirm : DEFAULT_CONFIG.confirm,
    exePath: typeof src.exePath === 'string' ? src.exePath.trim() : DEFAULT_CONFIG.exePath,
    cooldownSec: Number.isFinite(cooldownSec) && cooldownSec >= 0 && cooldownSec <= 300
      ? Math.round(cooldownSec)
      : DEFAULT_CONFIG.cooldownSec,
    hostGraceMs: Number.isFinite(hostGraceMs) && hostGraceMs >= 1000 && hostGraceMs <= 60000
      ? Math.round(hostGraceMs)
      : DEFAULT_CONFIG.hostGraceMs,
    relaunchRetries: Number.isFinite(relaunchRetries) && relaunchRetries >= 1 && relaunchRetries <= 5
      ? Math.round(relaunchRetries)
      : DEFAULT_CONFIG.relaunchRetries,
    reuseLaunchArgs: typeof src.reuseLaunchArgs === 'boolean' ? src.reuseLaunchArgs : DEFAULT_CONFIG.reuseLaunchArgs,
  };
}

export function validateExePath(exePath, platform = process.platform) {
  const trimmed = typeof exePath === 'string' ? exePath.trim() : '';
  if (!trimmed) return { ok: true, value: '' };
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: '可执行文件路径包含非法控制字符' };
  }
  const looksAbs = platform === 'win32'
    ? /^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\/.test(trimmed)
    : isAbsolute(trimmed);
  if (!looksAbs) {
    return { ok: false, error: '可执行文件路径必须是绝对路径' };
  }
  if (!existsSync(trimmed)) {
    return { ok: false, error: `找不到指定的可执行文件：${trimmed}` };
  }
  return { ok: true, value: trimmed };
}

export function readConfig(dataDir) {
  const file = configPath(dataDir);
  if (!file) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return normalizeConfig(parsed);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function writeConfig(dataDir, config) {
  const file = configPath(dataDir);
  if (!file) throw new Error('未配置持久化数据目录');
  mkdirSync(dataDir, { recursive: true });
  const normalized = normalizeConfig(config);
  const payload = JSON.stringify(normalized, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, payload, 'utf8');
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, payload, 'utf8');
  }
  return normalized;
}
