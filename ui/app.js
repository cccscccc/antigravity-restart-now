import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Antigravity Restart Now', version: '1.0.0' }, {});

let currentData = null;
let pendingConfirm = null; // { action: 'restart'|'close', mode: 'confirm'|'busy', message: string }
let busyLoading = false;
let toastTimer = null;

const $ = (id) => document.getElementById(id);

function extractPayload(res) {
  if (!res) return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const blocks = Array.isArray(res.content) ? res.content : [];
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') {
      const t = b.text.trim();
      if (t.startsWith('{') && t.endsWith('}')) {
        try {
          return JSON.parse(t);
        } catch {
          // Not JSON text
        }
      }
    }
  }
  return null;
}

function showBannerError(msg) {
  const badge = $('status-badge');
  if (badge) {
    badge.textContent = '连接异常';
    badge.className = 'badge badge-danger';
  }
  const progressBox = $('progress-banner');
  if (progressBox) {
    progressBox.className = 'banner banner-danger';
    progressBox.innerHTML = `<div class="banner-row"><strong>面板通信异常</strong><div class="sub">${esc(msg)}</div></div>`;
  }
}

function showToast(msg, tone = 'info') {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show tone-${tone}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, 4200);
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function render(data) {
  if (!data) return;
  currentData = data;

  const { environment: env = {}, config = {}, state = {}, receipt = {}, activeTasks = {}, cooldown = {}, blockers = [], warnings = [], ready } = data;
  const phase = state.phase || 'idle';
  const inProgress = phase === 'restarting' || phase === 'closing';
  const isWaiting = phase === 'waiting';

  // Status badge
  const badge = $('status-badge');
  if (inProgress) {
    badge.textContent = phase === 'closing' ? '正在关闭…' : '正在重启…';
    badge.className = 'badge badge-warn';
  } else if (isWaiting) {
    badge.textContent = '等待空闲中';
    badge.className = 'badge badge-info';
  } else if (!config.allowRestart) {
    badge.textContent = '总开关已关闭';
    badge.className = 'badge badge-muted';
  } else if (ready) {
    badge.textContent = '就绪';
    badge.className = 'badge badge-ok';
  } else {
    badge.textContent = '未就绪';
    badge.className = 'badge badge-danger';
  }

  // Action buttons
  const btnRestart = $('btn-restart');
  const btnClose = $('btn-close');
  const disabledCommon = inProgress || busyLoading || !config.allowRestart || !env.supported;
  btnRestart.disabled = disabledCommon || !env.exeExists;
  btnClose.disabled = disabledCommon;

  btnRestart.innerHTML = phase === 'restarting'
    ? '<span class="spinner"></span> 正在重启…'
    : '<span class="icon">⟳</span> 一键重启';
  btnClose.innerHTML = phase === 'closing'
    ? '<span class="spinner"></span> 正在关闭…'
    : '<span class="icon">⏻</span> 仅关闭';

  // Progress / Waiting Banner
  const progressBox = $('progress-banner');
  if (inProgress) {
    progressBox.className = 'banner banner-warn';
    progressBox.innerHTML = `
      <div class="banner-row">
        <span class="spinner"></span>
        <div>
          <strong>${phase === 'closing' ? '正在关闭 Antigravity 桌面版…' : '正在重启 Antigravity 桌面版…'}</strong>
          <div class="sub">${phase === 'closing' ? '应用退出后不会自动重新打开。' : '窗口将短暂关闭并在宿主落盘后自动拉起。'}</div>
        </div>
      </div>`;
  } else if (isWaiting) {
    progressBox.className = 'banner banner-info';
    progressBox.innerHTML = `
      <div class="banner-row between">
        <div>
          <strong>等待活跃会话空闲后自动重启</strong>
          <div class="sub">${esc(state.reason || '等待中…')}（截止 ${esc(fmtTime(state.waitDeadline))}）</div>
        </div>
        <button id="btn-cancel-wait" class="btn btn-ghost btn-sm">撤销等待</button>
      </div>`;
    const cancelBtn = $('btn-cancel-wait');
    if (cancelBtn) cancelBtn.onclick = handleCancelWait;
  } else {
    progressBox.className = 'banner hidden';
    progressBox.innerHTML = '';
  }

  // Confirm / Busy prompt card
  const confirmBox = $('confirm-box');
  if (pendingConfirm && !inProgress) {
    confirmBox.className = 'confirm-card';
    if (pendingConfirm.mode === 'confirm') {
      const isClose = pendingConfirm.action === 'close';
      confirmBox.innerHTML = `
        <div class="confirm-title">${isClose ? '确认「仅关闭」Antigravity？' : '确认立即重启 Antigravity？'}</div>
        <div class="confirm-desc">${isClose
          ? '应用将安全退出且<strong>不会自动重启</strong>，之后需要手动打开。正在进行的输出会被中断。'
          : '应用将关闭并自动重新拉起（复用安全启动参数）。正在进行的输出会被中断，重启后不会自动续接会话。'
        }</div>
        <div class="confirm-actions">
          <button id="btn-confirm-go" class="btn ${isClose ? 'btn-danger' : 'btn-primary'} btn-sm">${isClose ? '确认关闭' : '确认重启'}</button>
          <button id="btn-confirm-cancel" class="btn btn-ghost btn-sm">取消</button>
        </div>`;
      $('btn-confirm-go').onclick = () => executeDispatch(pendingConfirm.action, { force: false, wait: false });
      $('btn-confirm-cancel').onclick = () => { pendingConfirm = null; render(currentData); };
    } else if (pendingConfirm.mode === 'busy') {
      const isClose = pendingConfirm.action === 'close';
      confirmBox.innerHTML = `
        <div class="confirm-title">检测到活跃会话正在运行</div>
        <div class="confirm-desc">${esc(pendingConfirm.message)}</div>
        <div class="confirm-actions">
          ${isClose ? '' : '<button id="btn-busy-wait" class="btn btn-primary btn-sm">等待空闲后重启</button>'}
          <button id="btn-busy-force" class="btn btn-danger btn-sm">${isClose ? '仍然强制关闭' : '强制立即重启'}</button>
          <button id="btn-busy-cancel" class="btn btn-ghost btn-sm">取消</button>
        </div>`;
      const waitBtn = $('btn-busy-wait');
      if (waitBtn) waitBtn.onclick = () => executeDispatch('restart', { force: false, wait: true });
      $('btn-busy-force').onclick = () => executeDispatch(pendingConfirm.action, { force: true, wait: false });
      $('btn-busy-cancel').onclick = () => { pendingConfirm = null; render(currentData); };
    }
    try { confirmBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
  } else {
    confirmBox.className = 'confirm-card hidden';
    confirmBox.innerHTML = '';
  }

  // Receipt card
  const receiptEl = $('receipt-body');
  const rcptStatusClass = {
    ok: 'badge-ok',
    closed: 'badge-muted',
    failed: 'badge-danger',
    unconfirmed: 'badge-warn',
    none: 'badge-muted',
  }[receipt.status || 'none'] || 'badge-muted';

  let receiptHtml = `
    <div class="row between">
      <span class="label">回执状态</span>
      <span class="badge ${rcptStatusClass}">${esc(receipt.label || '无记录')}</span>
    </div>`;

  if (receipt.status && receipt.status !== 'none') {
    receiptHtml += `
      <div class="kv-grid">
        <div class="kv"><span>发起时间</span><strong>${esc(fmtTime(receipt.at))}</strong></div>
        <div class="kv"><span>动作类型</span><strong>${receipt.action === 'close' ? '仅关闭' : '重启'}</strong></div>
        ${receipt.downtimeMs != null ? `<div class="kv"><span>总停机耗时</span><strong>${esc(fmtMs(receipt.downtimeMs))}</strong></div>` : ''}
        ${receipt.newPid ? `<div class="kv"><span>新实例 PID</span><strong>${esc(receipt.newPid)}</strong></div>` : ''}
        ${receipt.webListen ? `<div class="kv"><span>服务监听观测</span><strong>${esc(receipt.webListen.verdict)}${receipt.webListen.port ? ` (:${receipt.webListen.port})` : ''}</strong></div>` : ''}
      </div>`;
    if (receipt.stages) {
      const s = receipt.stages;
      const pills = [
        s.prepMs != null ? `准备 ${fmtMs(s.prepMs)}` : null,
        s.stopMainMs != null ? `停主进程 ${fmtMs(s.stopMainMs)}` : null,
        s.hostExitMs != null ? `宿主退出 ${fmtMs(s.hostExitMs)}` : null,
        s.relaunchMs != null ? `拉起 ${fmtMs(s.relaunchMs)}` : null,
        s.webListenMs != null ? `监听 ${fmtMs(s.webListenMs)}` : null,
      ].filter(Boolean);
      if (pills.length) {
        receiptHtml += `<div class="stage-pills">${pills.map((p) => `<span class="pill">${esc(p)}</span>`).join('')}</div>`;
      }
    }
    if (receipt.status === 'failed') {
      receiptHtml += `<div class="alert-inline danger">失败原因：${esc(receipt.reason || 'unknown')}${receipt.detail ? ` — ${esc(receipt.detail)}` : ''}</div>`;
    }
    if (receipt.logPath) {
      receiptHtml += `<div class="mono-note">日志：${esc(receipt.logPath)}</div>`;
    }
  } else {
    receiptHtml += `<div class="sub">尚未执行过重启或关闭操作，不推断历史重启。</div>`;
  }
  receiptEl.innerHTML = receiptHtml;

  // Preflight card
  const preEl = $('preflight-body');
  let preHtml = `
    <div class="kv-grid">
      <div class="kv"><span>运行平台</span><strong>${esc(env.platform || '—')}${env.supported ? '' : ' (不支持)'}</strong></div>
      <div class="kv"><span>主进程 PID</span><strong>${env.mainPid || '未检测到'}</strong></div>
      <div class="kv"><span>宿主 LS PID</span><strong>${env.hostPid || '未检测到'}</strong></div>
      <div class="kv"><span>冷却状态</span><strong>${cooldown.active ? `剩余 ${Math.ceil(cooldown.remainingMs / 1000)}s` : '空闲'}</strong></div>
      <div class="kv full"><span>目标可执行文件</span><strong class="mono">${esc(env.effectiveExePath || '(未定位)')} ${env.exeExists ? '✓' : '✗'}</strong></div>
      <div class="kv full"><span>活跃会话</span><strong>${activeTasks.available ? (activeTasks.runningCount > 0 ? `${activeTasks.runningCount} 个运行中` : '0 个运行中') : esc(activeTasks.note || '未探测')}</strong></div>
    </div>`;

  if (blockers.length) {
    preHtml += blockers.map((b) => `<div class="alert-inline danger">阻塞：${esc(b)}</div>`).join('');
  }
  if (warnings.length) {
    preHtml += warnings.map((w) => `<div class="alert-inline warn">提示：${esc(w)}</div>`).join('');
  }
  preEl.innerHTML = preHtml;

  // Settings form sync
  $('cfg-allow').checked = Boolean(config.allowRestart);
  $('cfg-confirm').checked = Boolean(config.confirm);
  $('cfg-reuse-args').checked = Boolean(config.reuseLaunchArgs);
  const exeInput = $('cfg-exe');
  if (document.activeElement !== exeInput) {
    exeInput.value = config.exePath || '';
    exeInput.placeholder = env.autoExePath ? `自动推导：${env.autoExePath}` : '留空自动推导 Antigravity 可执行路径';
  }
  const cdInput = $('cfg-cooldown');
  if (document.activeElement !== cdInput) {
    cdInput.value = String(config.cooldownSec ?? 10);
  }
  const graceInput = $('cfg-grace');
  if (document.activeElement !== graceInput) {
    graceInput.value = String(config.hostGraceMs ?? 15000);
  }
}

async function refreshPreflight(silent = false) {
  try {
    const res = await app.callServerTool({ name: 'app_preflight', arguments: {} });
    const payload = extractPayload(res);
    if (payload) {
      render(payload);
      if (!silent) showToast('预检状态已刷新', 'info');
    } else if (!silent || !currentData) {
      showBannerError('服务器未返回结构化预检数据');
      showToast('刷新未返回数据', 'danger');
    }
  } catch (err) {
    const msg = err?.message || String(err);
    if (!currentData) showBannerError(msg);
    showToast(`刷新失败：${msg}`, 'danger');
  }
}

async function requestAction(action) {
  if (!currentData) {
    showToast('正在获取状态，请稍候…', 'info');
    await refreshPreflight(true);
    if (!currentData) return;
  }
  if (currentData.config?.confirm) {
    pendingConfirm = { action, mode: 'confirm', message: '' };
    render(currentData);
  } else {
    executeDispatch(action, { force: false, wait: false });
  }
}

async function executeDispatch(action, opts = {}) {
  pendingConfirm = null;
  busyLoading = true;
  render(currentData);
  try {
    const res = await app.callServerTool({
      name: 'app_dispatch',
      arguments: {
        action,
        force: Boolean(opts.force),
        wait: Boolean(opts.wait),
      },
    });
    const payload = extractPayload(res) || {};
    if (payload.ok) {
      showToast(payload.message || '指令已派发', 'ok');
      if (payload.waiting) {
        await refreshPreflight(true);
      } else if (currentData) {
        currentData = {
          ...currentData,
          state: {
            phase: action === 'close' ? 'closing' : 'restarting',
            action,
            startedAt: new Date().toISOString(),
          },
        };
        render(currentData);
      }
    } else if (payload.code === 'busy') {
      pendingConfirm = {
        action,
        mode: 'busy',
        message: payload.error || '当前有活跃会话正在运行，重启将中断输出。',
      };
      if (payload.preflight) currentData = payload.preflight;
      render(currentData);
    } else {
      showToast(payload.error || '操作未执行', 'danger');
      if (payload.preflight) render(payload.preflight);
    }
  } catch (err) {
    showToast(`请求异常：${err?.message || String(err)}`, 'danger');
  } finally {
    busyLoading = false;
    render(currentData);
  }
}

async function handleCancelWait() {
  try {
    const res = await app.callServerTool({ name: 'app_cancel_wait', arguments: {} });
    const payload = extractPayload(res) || {};
    showToast(payload.message || '已撤销等待', 'info');
    await refreshPreflight(true);
  } catch (err) {
    showToast(`撤销失败：${err?.message || String(err)}`, 'danger');
  }
}

async function saveConfig(patch) {
  try {
    const res = await app.callServerTool({ name: 'app_update_config', arguments: patch });
    const payload = extractPayload(res) || {};
    if (payload.preflight) render(payload.preflight);
    if (payload.ok) {
      showToast('配置已保存', 'ok');
    } else {
      showToast(payload.error || '配置校验失败', 'danger');
    }
  } catch (err) {
    showToast(`保存失败：${err?.message || String(err)}`, 'danger');
  }
}

function bindEvents() {
  $('btn-restart').onclick = () => requestAction('restart');
  $('btn-close').onclick = () => requestAction('close');
  $('btn-refresh').onclick = () => refreshPreflight(false);

  $('cfg-allow').onchange = (e) => saveConfig({ allowRestart: e.target.checked });
  $('cfg-confirm').onchange = (e) => saveConfig({ confirm: e.target.checked });
  $('cfg-reuse-args').onchange = (e) => saveConfig({ reuseLaunchArgs: e.target.checked });
  $('cfg-exe').onblur = (e) => saveConfig({ exePath: e.target.value.trim() });
  $('cfg-cooldown').onchange = (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) saveConfig({ cooldownSec: v });
  };
  $('cfg-grace').onchange = (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) saveConfig({ hostGraceMs: v });
  };
}

// Register MCP App handlers BEFORE connect()
app.ontoolresult = (result) => {
  const payload = extractPayload(result);
  if (payload) {
    render(payload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

(async () => {
  bindEvents();
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!currentData) {
      await refreshPreflight(true);
    }
  } catch (err) {
    showBannerError(err?.message || String(err));
  }
})();
