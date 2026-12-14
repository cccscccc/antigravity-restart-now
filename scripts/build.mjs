import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

mkdirSync(join(ROOT, 'dist'), { recursive: true });

// 1. Build self-contained MCP App HTML
const uiResult = await build({
  entryPoints: [join(ROOT, 'ui', 'app.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  write: false,
});

const js = uiResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const template = readFileSync(join(ROOT, 'ui', 'template.html'), 'utf8');
const marker = '<!-- __APP_BUNDLE__ -->';
if (!template.includes(marker)) throw new Error('bundle marker missing from template');
const html = template.replace(marker, () => `<script>${js}</script>`);

// Verify inlined UI script parses cleanly
const start = html.indexOf('<script>') + '<script>'.length;
new vm.Script(html.slice(start, html.lastIndexOf('</script>')));

const uiOut = join(ROOT, 'dist', 'app.html');
writeFileSync(uiOut, html, 'utf8');
console.log(`Built ${uiOut} (${Buffer.byteLength(html, 'utf8')} bytes)`);

// 2. Bundle MCP server so users can install the plugin from GitHub without running npm install
const serverOut = join(ROOT, 'dist', 'server.cjs');
await build({
  entryPoints: [join(ROOT, 'src', 'server.mjs')],
  bundle: true,
  minify: false,
  platform: 'node',
  target: ['node20'],
  format: 'cjs',
  outfile: serverOut,
  banner: {
    js: '// Bundled Antigravity Restart Now MCP server (built from src/server.mjs)',
  },
});
console.log(`Built ${serverOut}`);
