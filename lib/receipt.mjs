import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RECEIPT_FILE = 'restart-now.last.json';

const STAGE_KEYS = Object.freeze([
  'prepMs',
  'stopMainMs',
  'hostExitMs',
  'relaunchMs',
  'totalMs',
  'webListenMs',
]);

export function receiptPath(dataDir) {
  return dataDir ? join(dataDir, RECEIPT_FILE) : '';
}

export function readReceipt(dataDir) {
  const file = receiptPath(dataDir);
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeReceipt(dataDir, data) {
  const file = receiptPath(dataDir);
  if (!file) return false;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function beginReceipt(dataDir, info) {
  const now = Number(info?.now) || Date.now();
  const data = {
    action: info?.action === 'close' ? 'close' : 'restart',
    at: new Date(now).toISOString(),
    atMs: now,
    stamp: info?.stamp || '',
    hostPid: Number(info?.hostPid) || 0,
    mainPid: Number(info?.mainPid) || 0,
    helperPid: Number(info?.helperPid) || 0,
    exePath: info?.exePath || '',
    logPath: info?.logPath || '',
  };
  writeReceipt(dataDir, data);
  return data;
}

export function failReceipt(dataDir, failed) {
  const current = readReceipt(dataDir) || {};
  const data = { ...current, failed };
  writeReceipt(dataDir, data);
  return data;
}

function summarizeStages(stages) {
  if (!stages || typeof stages !== 'object') return null;
  const out = {};
  let any = false;
  for (const key of STAGE_KEYS) {
    if (typeof stages[key] !== 'number') continue;
    const val = Math.round(stages[key]);
    if (Number.isFinite(val) && val >= 0) {
      out[key] = val;
      any = true;
    }
  }
  return any ? out : null;
}

export function summarizeReceipt(receipt, now = Date.now()) {
  if (!receipt || typeof receipt !== 'object') {
    return { status: 'none', label: '无记录' };
  }
  const atMs = Number(receipt.atMs) || (receipt.at ? Date.parse(receipt.at) : 0) || 0;
  const base = {
    action: receipt.action || 'restart',
    at: receipt.at || '',
    ageMs: atMs ? Math.max(0, now - atMs) : null,
    hostPid: Number(receipt.hostPid) || 0,
    mainPid: Number(receipt.mainPid) || 0,
    logPath: typeof receipt.logPath === 'string' ? receipt.logPath : '',
  };
  const failed = receipt.failed && typeof receipt.failed === 'object' ? receipt.failed : null;

  if (receipt.action === 'close' && receipt.closedAt && !failed) {
    const stages = summarizeStages(receipt.stages);
    return {
      ...base,
      status: 'closed',
      label: '已关闭',
      closedAt: receipt.closedAt,
      ...(stages ? { stages } : {}),
    };
  }
  if (receipt.respawnedAt) {
    const stages = summarizeStages(receipt.stages);
    return {
      ...base,
      status: 'ok',
      label: '已完成',
      respawnedAt: receipt.respawnedAt,
      downtimeMs: Number.isFinite(Number(receipt.downtimeMs)) ? Math.max(0, Number(receipt.downtimeMs)) : null,
      newPid: Number(receipt.newPid) || 0,
      ...(stages ? { stages } : {}),
      ...(receipt.webListen && ['ok', 'timeout', 'unsupported'].includes(receipt.webListen.verdict)
        ? { webListen: receipt.webListen }
        : {}),
    };
  }
  if (failed) {
    return {
      ...base,
      status: 'failed',
      label: '失败',
      reason: typeof failed.reason === 'string' ? failed.reason : 'unknown',
      detail: typeof failed.detail === 'string' ? failed.detail : '',
      failedAt: typeof failed.at === 'string' ? failed.at : '',
    };
  }
  return {
    ...base,
    status: 'unconfirmed',
    label: '已发起，未确认',
  };
}
