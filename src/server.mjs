import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { RestartEngine } from '../lib/engine.mjs';

const PLUGIN_ROOT = typeof __dirname === 'string'
  ? resolve(__dirname, '..')
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');

const APP_URI = 'ui://restart-now/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseArgValue(prefix) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return '';
}

const dataDir =
  parseArgValue('--data-dir=') ||
  process.env.RESTART_NOW_DATA_DIR ||
  join(PLUGIN_ROOT, '.data');

const uiHtmlPath =
  process.env.RESTART_NOW_APP_HTML ||
  join(PLUGIN_ROOT, 'dist', 'app.html');

mkdirSync(dataDir, { recursive: true });
const serverLogPath = join(dataDir, 'server.log');

function logServer(msg) {
  try {
    appendFileSync(serverLogPath, `[${new Date().toISOString()}] [pid=${process.pid}] ${msg}\n`, 'utf8');
  } catch {
    // Best-effort diagnostics
  }
}

logServer(`server starting dataDir=${dataDir}`);

const engine = new RestartEngine({ dataDir });

const server = new McpServer({
  name: 'restart-now',
  version: '1.0.0',
});

function formatPreflightText(pre) {
  const lines = [
    `[Restart Now 预检] ${pre.ready ? '就绪' : '未就绪'} (${pre.environment.platform})`,
    `- 主进程: ${pre.environment.mainPid ? `PID ${pre.environment.mainPid}` : '未检测到'}`,
    `- 语言服务宿主: ${pre.environment.hostPid ? `PID ${pre.environment.hostPid}` : '未检测到'}`,
    `- 可执行文件: ${pre.environment.effectiveExePath || '(未配置)'} (${pre.environment.exeExists ? '存在' : '缺失'})`,
    `- 活跃会话: ${pre.activeTasks.available ? `${pre.activeTasks.runningCount} 个运行中` : pre.activeTasks.note}`,
    `- 总开关: ${pre.config.allowRestart ? '开启' : '关闭'} | 二次确认: ${pre.config.confirm ? '开启' : '关闭'}`,
    `- 上次回执: ${pre.receipt.label}${pre.receipt.downtimeMs != null ? `（停机 ${pre.receipt.downtimeMs}ms）` : ''}${pre.receipt.reason ? `（原因: ${pre.receipt.reason}）` : ''}`,
  ];
  if (pre.blockers.length > 0) {
    lines.push(`- 阻塞项: ${pre.blockers.join('；')}`);
  }
  if (pre.warnings.length > 0) {
    lines.push(`- 提示项: ${pre.warnings.join('；')}`);
  }
  return lines.join('\n');
}

// 1. Register MCP App UI resource
server.registerResource(
  'restart-now-ui',
  APP_URI,
  {
    title: 'Restart Now 控制面板',
    description: 'Antigravity 桌面版一键重启与关闭控制面板',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async (uri) => {
    logServer(`resources/read ${uri.href}`);
    let html = '';
    try {
      html = readFileSync(uiHtmlPath, 'utf8');
    } catch (err) {
      logServer(`resources/read error: ${err?.message || err}`);
      html = `<!doctype html><html><body><p>UI bundle missing: ${String(err?.message || err)}</p></body></html>`;
    }
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: APP_MIME,
          text: html,
        },
      ],
    };
  },
);

// 2. Entrypoint + Inline UI tool (sidebar global + side pane aux_pane + inline)
server.registerTool(
  'open_restart_panel',
  {
    title: '重启应用',
    description: '打开 Antigravity 重启与关闭控制面板（查看预检状态、上次重启回执、设置及一键重启/仅关闭操作）。',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '重启应用' },
          { type: 'global', title: '重启应用' },
        ],
      },
    },
  },
  async () => {
    logServer('tool open_restart_panel');
    const pre = await engine.preflight();
    return {
      content: [{ type: 'text', text: formatPreflightText(pre) }],
      structuredContent: pre,
    };
  },
);

// 3. Read-only preflight check (model + app)
server.registerTool(
  'preflight_check',
  {
    title: '重启前预检',
    description: '只读检查当前 Antigravity 进程、可执行路径、活跃会话、冷却状态与上次重启回执，不执行任何关闭或重启。',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    logServer('tool preflight_check');
    const pre = await engine.preflight();
    return {
      content: [{ type: 'text', text: formatPreflightText(pre) }],
      structuredContent: pre,
    };
  },
);

// 4. Restart Antigravity Desktop (model + app)
server.registerTool(
  'restart_now',
  {
    title: '一键重启 Antigravity',
    description: '安全重启 Antigravity 桌面版：通过独立助手核验主进程身份、关闭主进程、等待宿主优雅落盘后自动拉起新实例，并记录分段回执。不会在重启后自动续接会话。',
    inputSchema: {
      force: z.boolean().optional().describe('是否忽略冷却时间与其他活跃会话直接强制重启'),
      wait: z.boolean().optional().describe('若检测到其他活跃会话，是否进入等待空闲模式（最长 30 分钟）'),
      dryRun: z.boolean().optional().describe('仅校验不实际执行重启'),
    },
    annotations: { destructiveHint: true },
  },
  async ({ force, wait, dryRun }) => {
    logServer(`tool restart_now force=${Boolean(force)} wait=${Boolean(wait)} dryRun=${Boolean(dryRun)}`);
    const res = await engine.dispatch({
      action: 'restart',
      force: Boolean(force),
      wait: Boolean(wait),
      dryRun: Boolean(dryRun),
      ignoreSelfConversation: true,
    });
    logServer(`tool restart_now result ok=${res.ok} code=${res.code || ''}`);
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: res.ok ? res.message : `重启未执行：${res.error}` }],
      structuredContent: res,
    };
  },
);

// 5. Close-only Antigravity Desktop (model + app)
server.registerTool(
  'close_now',
  {
    title: '仅关闭 Antigravity',
    description: '安全退出 Antigravity 桌面版且不会自动重启（需用户手动重新打开）。',
    inputSchema: {
      force: z.boolean().optional().describe('是否忽略冷却时间与其他活跃会话直接强制关闭'),
      dryRun: z.boolean().optional().describe('仅校验不实际执行关闭'),
    },
    annotations: { destructiveHint: true },
  },
  async ({ force, dryRun }) => {
    logServer(`tool close_now force=${Boolean(force)} dryRun=${Boolean(dryRun)}`);
    const res = await engine.dispatch({
      action: 'close',
      force: Boolean(force),
      dryRun: Boolean(dryRun),
      ignoreSelfConversation: true,
    });
    logServer(`tool close_now result ok=${res.ok} code=${res.code || ''}`);
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: res.ok ? res.message : `关闭未执行：${res.error}` }],
      structuredContent: res,
    };
  },
);

// 6. Cancel waiting restart (model + app)
server.registerTool(
  'cancel_wait',
  {
    title: '撤销等待中的重启',
    description: '撤销当前处于「等待空闲」状态的重启请求。',
    inputSchema: {},
  },
  async () => {
    logServer('tool cancel_wait');
    const res = engine.cancelWait();
    return {
      content: [{ type: 'text', text: res.message }],
      structuredContent: res,
    };
  },
);

// 7. App-only tools for interactive UI (return JSON in both structuredContent and content text)
const APP_ONLY_META = { ui: { visibility: ['app'] } };

server.registerTool(
  'app_preflight',
  {
    title: '刷新面板状态',
    description: '仅供 UI 面板刷新预检与状态数据。',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    logServer('tool app_preflight');
    const pre = await engine.preflight();
    return {
      content: [{ type: 'text', text: JSON.stringify(pre) }],
      structuredContent: pre,
    };
  },
);

server.registerTool(
  'app_dispatch',
  {
    title: '面板派发重启或关闭',
    description: '仅供 UI 面板派发重启或仅关闭请求。',
    inputSchema: {
      action: z.enum(['restart', 'close']),
      force: z.boolean().optional(),
      wait: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, force, wait }) => {
    logServer(`tool app_dispatch action=${action} force=${Boolean(force)} wait=${Boolean(wait)}`);
    const res = await engine.dispatch({
      action,
      force: Boolean(force),
      wait: Boolean(wait),
      ignoreSelfConversation: false,
    });
    logServer(`tool app_dispatch result ok=${res.ok} code=${res.code || ''} err=${res.error || ''}`);
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'app_cancel_wait',
  {
    title: '面板撤销等待',
    description: '仅供 UI 面板撤销等待中的重启。',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    logServer('tool app_cancel_wait');
    const res = engine.cancelWait();
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  },
);

server.registerTool(
  'app_update_config',
  {
    title: '保存插件配置',
    description: '仅供 UI 面板更新并持久化插件配置。',
    inputSchema: {
      allowRestart: z.boolean().optional(),
      confirm: z.boolean().optional(),
      reuseLaunchArgs: z.boolean().optional(),
      exePath: z.string().optional(),
      cooldownSec: z.number().optional(),
      hostGraceMs: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (patch) => {
    logServer(`tool app_update_config keys=${Object.keys(patch || {}).join(',')}`);
    const res = engine.updateConfig(patch);
    const pre = await engine.preflight();
    const payload = { ...res, preflight: pre };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logServer('server connected on stdio');
}

main().catch((err) => {
  logServer(`fatal error: ${err?.stack || String(err)}`);
  process.exit(1);
});
