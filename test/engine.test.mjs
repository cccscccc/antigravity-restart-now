import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { DEFAULT_CONFIG, readConfig, validateExePath, writeConfig } from '../lib/config-store.mjs';
import { CooldownTracker } from '../lib/cooldown.mjs';
import { RestartEngine } from '../lib/engine.mjs';
import { detectAntigravityProcesses, extractSafeLaunchArgs } from '../lib/environment.mjs';
import { buildHelperSource, pruneRestartArtifacts } from '../lib/helper-src.mjs';
import { beginReceipt, failReceipt, readReceipt, summarizeReceipt, writeReceipt } from '../lib/receipt.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('ui bundle: inlined script parses and contains no unescaped closing tags', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const html = readFileSync(join(ROOT, 'dist', 'app.html'), 'utf8');
  const start = html.indexOf('<script>') + '<script>'.length;
  const end = html.lastIndexOf('</script>');
  assert.ok(start > 8 && end > start, 'script tag present');
  const js = html.slice(start, end);
  assert.equal(js.includes('</script'), false);
  assert.equal(js.includes('<!-- __APP_BUNDLE__ -->'), false);
  new vm.Script(js);
});

test('config-store: defaults, persistence, and exePath validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rn-cfg-'));
  try {
    assert.deepEqual(readConfig(dir), DEFAULT_CONFIG);
    const saved = writeConfig(dir, { allowRestart: false, confirm: false, cooldownSec: 25 });
    assert.equal(saved.allowRestart, false);
    assert.equal(saved.confirm, false);
    assert.equal(saved.cooldownSec, 25);
    assert.equal(readConfig(dir).cooldownSec, 25);

    assert.equal(validateExePath('').ok, true);
    assert.equal(validateExePath('relative/path.exe', 'win32').ok, false);
    assert.equal(validateExePath('C:\\definitely-missing-ag.exe', 'win32').ok, false);
    assert.equal(validateExePath(process.execPath).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt: lifecycle summary states (none, unconfirmed, ok, closed, failed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rn-rcpt-'));
  try {
    assert.equal(summarizeReceipt(readReceipt(dir)).status, 'none');

    beginReceipt(dir, { action: 'restart', mainPid: 100, hostPid: 200, helperPid: 300, now: 1000 });
    assert.equal(summarizeReceipt(readReceipt(dir), 2000).status, 'unconfirmed');

    writeReceipt(dir, {
      ...readReceipt(dir),
      respawnedAt: new Date(5000).toISOString(),
      newPid: 400,
      downtimeMs: 4000,
      stages: { prepMs: 500, stopMainMs: 800, hostExitMs: 1200, relaunchMs: 1500, totalMs: 4000 },
      webListen: { verdict: 'ok', port: 5387 },
    });
    const okSummary = summarizeReceipt(readReceipt(dir), 6000);
    assert.equal(okSummary.status, 'ok');
    assert.equal(okSummary.downtimeMs, 4000);
    assert.equal(okSummary.stages.relaunchMs, 1500);
    assert.equal(okSummary.webListen.verdict, 'ok');

    beginReceipt(dir, { action: 'close', mainPid: 100, hostPid: 200, now: 1000 });
    writeReceipt(dir, { ...readReceipt(dir), closedAt: new Date(3000).toISOString(), stages: { totalMs: 2000 } });
    assert.equal(summarizeReceipt(readReceipt(dir)).status, 'closed');

    beginReceipt(dir, { action: 'restart', mainPid: 100, now: 1000 });
    failReceipt(dir, { at: new Date(2000).toISOString(), reason: 'identity-mismatch', detail: 'exe mismatch' });
    const failSummary = summarizeReceipt(readReceipt(dir));
    assert.equal(failSummary.status, 'failed');
    assert.equal(failSummary.reason, 'identity-mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cooldown: enforces cooldown window', () => {
  const cd = new CooldownTracker();
  assert.equal(cd.check(10, null, 10000).active, false);
  cd.record(10000);
  const hit = cd.check(10, null, 13000);
  assert.equal(hit.active, true);
  assert.equal(hit.remainingMs, 7000);
  assert.equal(cd.check(10, null, 25000).active, false);
});

test('environment: extracts safe launch args and strips internal Chromium flags', () => {
  const cmd = '"C:\\Users\\Demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --remote-debugging-port=0 --type=renderer /prefetch:1';
  const args = extractSafeLaunchArgs(cmd, 'C:\\Users\\Demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe', 'win32');
  assert.deepEqual(args, ['--remote-debugging-port=0']);
});

test('helper-src: generated CJS helper passes node --check and prunes old artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rn-helper-'));
  try {
    const src = buildHelperSource({
      platform: process.platform,
      action: 'restart',
      mainPid: 12345,
      hostPid: 67890,
      exePath: process.execPath,
      expectedExePath: process.execPath,
      expectedCreated: '2026-12-14T00:00:00.000Z',
      launchArgs: ['--remote-debugging-port=0'],
      receiptFile: join(dir, 'last.json'),
      ackFile: join(dir, 'run.ack'),
      errLog: join(dir, 'run.err.log'),
    });
    const helperPath = join(dir, 'helper.cjs');
    writeFileSync(helperPath, src, 'utf8');
    await execFileAsync(process.execPath, ['--check', helperPath]);

    // Pruning test
    for (let i = 1; i <= 5; i += 1) {
      const stamp = `2026-12-14T01-00-0${i}-000`;
      writeFileSync(join(dir, `antigravity-restart-now-helper-${stamp}.cjs`), '//');
      writeFileSync(join(dir, `antigravity-restart-now-${stamp}.ack`), '{}');
    }
    const pruned = pruneRestartArtifacts(dir, 2);
    assert.equal(pruned.kept, 2);
    assert.equal(pruned.removed, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine: live read-only preflight and dryRun dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rn-eng-'));
  try {
    const engine = new RestartEngine({ dataDir: dir });
    const pre = await engine.preflight();
    assert.equal(pre.environment.supported, true);
    assert.ok(pre.environment.effectiveExePath.length > 0, 'should detect Antigravity executable');
    assert.equal(pre.environment.exeExists, true);
    assert.ok(pre.environment.mainPid > 0, 'should detect running Antigravity main process');
    assert.ok(pre.environment.hostPid > 0, 'should detect running language_server host process');

    const dry = await engine.dispatch({ action: 'restart', force: true, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp server (bundled dist/server.cjs): initialize, tools/list, resources/read, and preflight_check over stdio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rn-mcp-'));
  const child = spawn(process.execPath, [join(ROOT, 'dist', 'server.cjs'), `--data-dir=${dir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        const resolveFn = pending.get(msg.id);
        pending.delete(msg.id);
        resolveFn(msg);
      }
    }
  });

  let nextId = 1;
  const sendRpc = (method, params = {}) => {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolveFn, rejectFn) => {
      const t = setTimeout(() => rejectFn(new Error(`RPC timeout: ${method}`)), 10000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolveFn(msg);
      });
      child.stdin.write(payload);
    });
  };

  try {
    const init = await sendRpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.ok(init.result?.serverInfo?.name === 'restart-now');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await sendRpc('tools/list');
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('open_restart_panel'));
    assert.ok(toolNames.includes('restart_now'));
    assert.ok(toolNames.includes('close_now'));
    assert.ok(toolNames.includes('preflight_check'));
    assert.ok(toolNames.includes('app_dispatch'));

    const panelTool = toolsRes.result.tools.find((t) => t.name === 'open_restart_panel');
    assert.equal(panelTool._meta?.ui?.resourceUri, 'ui://restart-now/app.html');
    assert.equal(panelTool._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

    const resList = await sendRpc('resources/list');
    assert.ok(resList.result.resources.some((r) => r.uri === 'ui://restart-now/app.html'));

    const uiDoc = await sendRpc('resources/read', { uri: 'ui://restart-now/app.html' });
    assert.equal(uiDoc.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(uiDoc.result.contents[0].text.includes('Restart Now'));

    const preRes = await sendRpc('tools/call', { name: 'preflight_check', arguments: {} });
    assert.equal(preRes.result.isError, undefined);
    assert.ok(preRes.result.structuredContent.environment.mainPid > 0);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
