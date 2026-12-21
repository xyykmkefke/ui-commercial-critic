import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = join(ROOT, 'bin', 'probe.mjs');

function findBrowserExecutable() {
  if (process.env.CHROME_EXECUTABLE && existsSync(process.env.CHROME_EXECUTABLE)) return process.env.CHROME_EXECUTABLE;
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ];
  return candidates.find((p) => existsSync(p)) || null;
}
const EXECUTABLE = findBrowserExecutable();

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ui-critic-v51-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

async function withHtmlServer(html, fn) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try { return await fn(`http://127.0.0.1:${port}/`); }
  finally { await new Promise((r) => server.close(r)); }
}

async function runProbe(target, outDir) {
  // 服务器在本进程内：必须用 async spawn，spawnSync 会阻塞事件循环导致请求挂死。
  const args = [PROBE, target, '--out', outDir];
  if (EXECUTABLE) args.push('--executable', EXECUTABLE);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => child.kill(), 90_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

describe('probe.mjs v5.1 口径修复', { skip: !EXECUTABLE && 'No Chromium/Chrome executable found' }, () => {
  it('occlusion 裁剪到滚动容器可见区；固定底栏可滚动到达的不算 P0', async () => {
    await withTempDir(async (dir) => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
body{margin:0;height:1800px;background:#fff;color:#111}
#strip{display:flex;width:120px;overflow-x:auto;gap:8px;margin:20px}
#strip button{flex:0 0 90px;height:44px}
#bar{position:fixed;left:0;right:0;bottom:0;height:60px;background:#ddd;z-index:9}
#bar button{height:44px;width:80px}
#target{position:absolute;top:780px;height:44px;width:120px}
</style></head><body>
<div id="strip"><button>全部</button><button>已过期</button><button>待复核</button></div>
<button id="target">滚动可达</button>
<div id="bar"><button>底栏</button></div>
</body></html>`;
      await withHtmlServer(html, async (url) => {
        const out = join(dir, 'out');
        const res = await runProbe(url, out);
        assert.equal(res.status, 0, res.stderr);
        const t = JSON.parse(await readFile(join(out, 'telemetry.json'), 'utf8'));
        assert.equal(t.deep.occludedTargets.length, 0, JSON.stringify(t.deep.occludedTargets));
        assert.ok(t.deep.scrollRemediableOcclusions.length >= 1, '固定底栏可滚动到达应记为 remediable');
        assert.equal(t.gateMetrics.occludedTargets, 0);
      });
    });
  });

  it('readingOrder 使用真实 Tab 顺序，roving tabindex 不再误报', async () => {
    await withTempDir(async (dir) => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>body{margin:0;background:#fff;color:#111}button{height:44px;width:80px}</style>
</head><body>
<!-- DOM 序右→左；tabindex 让真实焦点序左→右 -->
<button style="position:absolute;left:240px;top:20px" tabindex="2">右</button>
<button style="position:absolute;left:20px;top:20px" tabindex="1">左</button>
</body></html>`;
      await withHtmlServer(html, async (url) => {
        const out = join(dir, 'out');
        const res = await runProbe(url, out);
        assert.equal(res.status, 0, res.stderr);
        const t = JSON.parse(await readFile(join(out, 'telemetry.json'), 'utf8'));
        assert.equal(t.ergonomics.readingOrderMethod, 'keyboard-tab');
        assert.ok(t.ergonomics.domOrderReadingOrderViolations >= 1, 'DOM 序口径应当仍会误报');
        assert.equal(t.ergonomics.readingOrderViolations, 0, JSON.stringify(t.ergonomics.keyboardTabOrder.samples));
        assert.equal(t.gateMetrics.readingOrderViolations, 0);
      });
    });
  });

  it('长任务取三次冷启动 p50(max)，并记录非文本对比度信号', async () => {
    await withTempDir(async (dir) => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
</head><body style="background:#fff;color:#111">
<button style="height:44px;border:2px solid #eee;background:#fff;color:#111">低对比边框</button>
</body></html>`;
      await withHtmlServer(html, async (url) => {
        const out = join(dir, 'out');
        const res = await runProbe(url, out);
        assert.equal(res.status, 0, res.stderr);
        const t = JSON.parse(await readFile(join(out, 'telemetry.json'), 'utf8'));
        assert.equal(t.runtime.longTasks.coldStartSamples.length, 3);
        assert.equal(typeof t.runtime.longTasks.p50Max, 'number');
        assert.ok(t.nonTextContrast.below3to1 >= 1, JSON.stringify(t.nonTextContrast.samples));
        assert.ok(t.nonTextContrast.samples[0].contrast < 3);
      });
    });
  });

  it('二段确认 Esc 不再触发 N03-State 误报', async () => {
    await withTempDir(async (dir) => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>body{margin:0;background:#fff;color:#111}.hidden{display:none}#dialog{border:1px solid #999;padding:12px}</style>
</head><body>
<button id="open">记一笔</button>
<div id="dialog" role="dialog" class="hidden"><textarea>已改</textarea><button>关闭</button></div>
<div id="confirm" class="confirm hidden"><button>放弃修改</button></div>
<script>
document.getElementById('open').addEventListener('click',()=>document.getElementById('dialog').classList.remove('hidden'));
document.addEventListener('keydown',(e)=>{if(e.key!=='Escape')return;const d=document.getElementById('dialog');const c=document.getElementById('confirm');if(d.classList.contains('hidden'))return;e.preventDefault();if(c.classList.contains('hidden'))c.classList.remove('hidden');else c.classList.add('hidden');});
</script></body></html>`;
      await withHtmlServer(html, async (url) => {
        const out = join(dir, 'out');
        const res = await runProbe(url, out);
        assert.equal(res.status, 0, res.stderr);
        const t = JSON.parse(await readFile(join(out, 'telemetry.json'), 'utf8'));
        const state = (t.crawl.states || []).find((s) => s.candidate.text === '记一笔');
        assert.ok(state, '漫游应点击「记一笔」');
        assert.equal(state.escapeAction, 'confirm-cancelled');
        assert.equal(t.verdicts.some((v) => v.code === 'N03-State'), false, JSON.stringify(t.verdicts));
      });
    });
  });
});
