import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { exploreStates } from '../bin/crawler.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = join(ROOT, 'bin', 'probe.mjs');

function findBrowserExecutable() {
  if (process.env.CHROME_EXECUTABLE && existsSync(process.env.CHROME_EXECUTABLE)) {
    return process.env.CHROME_EXECUTABLE;
  }
  const pwDefault = chromium.executablePath();
  if (pwDefault && existsSync(pwDefault)) return pwDefault;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

const EXECUTABLE = findBrowserExecutable();

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ui-critic-e2e-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withHtmlServer(html, fn) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('Playwright integration: probe.mjs & crawler.mjs', { skip: !EXECUTABLE && 'No Chromium/Chrome executable found' }, () => {
  it('probe.mjs serves local dir over HTTP, measures oklch() colors, and detects content dataState', async () => {
    await withTempDir(async (dir) => {
      const siteDir = join(dir, 'site');
      const outDir = join(dir, 'out');
      await (await import('node:fs/promises')).mkdir(siteDir, { recursive: true });
      await writeFile(join(siteDir, 'index.html'), `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: oklch(0.98 0.005 250); color: oklch(0.21 0.01 250); }
    header { padding: 12px 16px; }
    .card { padding: 16px; margin: 12px 16px; background: oklch(1 0 0); border-radius: 12px; }
    .oklch-text { color: oklch(0.25 0.02 250); }
    button { min-height: 44px; min-width: 44px; padding: 0 16px; transition: opacity 150ms ease; }
  </style>
</head>
<body>
  <header><h1>测试页</h1></header>
  <nav aria-label="侧栏导航" style="position:fixed;top:0;right:0;width:64px;height:100vh">侧栏</nav>
  <main>
    <article class="card"><p class="oklch-text">这是一段使用 oklch() 颜色的可见正文。</p></article>
    <article class="card"><p class="oklch-text">第二张卡片内容。</p></article>
    <article class="card"><p class="oklch-text">没有辣妹会对阿宅温柔!? 暂无</p></article>
    <input type="text" aria-label="搜索" style="min-height:44px;width:200px;font-size:14px">
    <button type="button">查看</button>
  </main>
</body>
</html>`);

      const res = spawnSync(
        process.execPath,
        [PROBE, siteDir, '--out', outDir, '--executable', EXECUTABLE],
        { encoding: 'utf8', timeout: 60_000 },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);

      const telemetry = JSON.parse(await readFile(join(outDir, 'telemetry.json'), 'utf8'));
      assert.match(telemetry.meta.target, /^http:\/\/127\.0\.0\.1:\d+\//);
      assert.ok(telemetry.meta.fixedTime, 'telemetry.meta must record the fixed clock so date-sensitive dataState is explainable');
      assert.equal(telemetry.dataState.state, 'content');
      assert.ok(telemetry.dataState.itemCount >= 2);
      assert.equal(telemetry.dataState.emptyHint, false, 'content text containing 暂无/没有 must not count as an empty hint');
      assert.ok(telemetry.geometry.contrast.checked > 0, 'oklch() text should be measured by contrast');
      assert.ok(telemetry.apca.checked > 0, 'oklch() text should be measured by APCA');
      assert.equal(telemetry.gateMetrics.hasHorizontalOverflow, false);
      assert.equal(telemetry.gateMetrics.occludedTargets, 0);
      assert.ok(telemetry.geometry.topControlArea.percent < 40, 'full-height fixed side nav must not be counted as top control chrome');
      // v5.0 交互体验：14px 输入框必须被标为 I02（iOS 聚焦会放大页面）；文本间距压测字段必须存在
      assert.equal(telemetry.uxAudit.inputFontSmallCount, 1);
      assert.ok(telemetry.verdicts.some((v) => v.code === 'I02'), 'input font-size < 16px should produce an I02 verdict');
      assert.ok(telemetry.stress && telemetry.stress.textSpacing && typeof telemetry.stress.textSpacing.overflow === 'boolean');
    });
  });

  it('probe.mjs APCA matches the APCA 0.98G-4g reference (#888 on #fff ≈ 63.1)', async () => {
    await withTempDir(async (dir) => {
      const siteDir = join(dir, 'site');
      const outDir = join(dir, 'out');
      await (await import('node:fs/promises')).mkdir(siteDir, { recursive: true });
      await writeFile(join(siteDir, 'index.html'), `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;background:#ffffff;color:#888888;font:16px system-ui">
  <main><p style="margin:24px">APCA reference sample</p></main>
</body>
</html>`);
      const res = spawnSync(
        process.execPath,
        [PROBE, siteDir, '--out', outDir, '--executable', EXECUTABLE],
        { encoding: 'utf8', timeout: 60_000 },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const telemetry = JSON.parse(await readFile(join(outDir, 'telemetry.json'), 'utf8'));
      const sample = telemetry.apca && telemetry.apca.samples && telemetry.apca.samples[0];
      assert.ok(sample, 'expected an APCA sample for the reference text');
      assert.ok(Math.abs(sample.lc - 63.1) < 0.3, `expected APCA Lc ≈ 63.1 for #888 on #fff, got ${sample.lc}`);
    });
  });

  it('probe.mjs --verify loads the new app shell instead of replaying baseline HTML/CSS/JS from HAR', async () => {
    await withTempDir(async (dir) => {
      const siteDir = join(dir, 'site');
      const outDir = join(dir, 'out');
      await (await import('node:fs/promises')).mkdir(siteDir, { recursive: true });
      const page = (bg, label) => `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{margin:0;background:${bg};color:#111;font:16px system-ui}article{padding:24px}button{min-height:44px;min-width:44px}</style></head>
<body><main><article class="card">${label}</article><button type="button">查看</button></main></body>
</html>`;
      await writeFile(join(siteDir, 'index.html'), page('#ffffff', '旧页面'));
      const server = createServer(async (req, res) => {
        try {
          const body = await readFile(join(siteDir, 'index.html'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(body);
        } catch (_) { res.writeHead(404); res.end('not found'); }
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      // 用根路径 /（无扩展名）复现真实部署：文档请求路径是 / 而不是 /index.html
      const url = `http://127.0.0.1:${server.address().port}/`;
      // 注意：服务器在本进程内，不能用 spawnSync（会阻塞事件循环导致请求得不到响应），
      // 用异步 spawn 让服务器能同时处理 probe 的请求。
      const runProbe = (args) => new Promise((resolveRun) => {
        const child = spawn(process.execPath, [PROBE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => resolveRun({ status: code, stdout: out, stderr: err }));
      });
      try {
        let res = await runProbe([url, '--save-baseline', '--out', outDir, '--executable', EXECUTABLE]);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        await writeFile(join(siteDir, 'index.html'), page('#101820', '重构后的新页面'));
        res = await runProbe([url, '--verify', '--out', outDir, '--executable', EXECUTABLE]);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const delta = JSON.parse(await readFile(join(outDir, 'delta.json'), 'utf8'));
        assert.ok(delta.pixelDiffPercent > 0, `verify must reflect the new page, got pixelDiffPercent=${delta.pixelDiffPercent}`);
      } finally {
        await new Promise((r) => server.close(r));
      }
    });
  });

  it('probe.mjs measureInteractionPaint skips destructive first button', async () => {
    await withTempDir(async (dir) => {
      const siteDir = join(dir, 'site');
      const outDir = join(dir, 'out');
      await (await import('node:fs/promises')).mkdir(siteDir, { recursive: true });
      await writeFile(join(siteDir, 'index.html'), `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <style>button { min-height: 44px; min-width: 44px; } article.card { min-height: 24px; padding: 8px; }</style>
</head>
<body>
  <main>
    <button type="button" onclick="localStorage.setItem('__destroyed__', '1')">删除全部</button>
    <button type="button" onclick="localStorage.setItem('__safe_clicked__', '1'); document.querySelector('main').innerHTML='<div class=drawer><button>抽屉一</button><button>抽屉二</button></div>'">切换视图</button>
    <article class="card">内容卡片</article>
  </main>
</body>
</html>`);

      const res = spawnSync(
        process.execPath,
        [PROBE, siteDir, '--out', outDir, '--executable', EXECUTABLE],
        { encoding: 'utf8', timeout: 60_000 },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);

      const telemetry = JSON.parse(await readFile(join(outDir, 'telemetry.json'), 'utf8'));
      const keys = telemetry.storageKeys?.localStorageKeys || [];
      assert.equal(keys.includes('__destroyed__'), false, 'destructive button must not be clicked');
      assert.equal(keys.includes('__safe_clicked__'), true, 'safe button should be used for interaction paint timing');
      // 点击后页面被改写为只有抽屉按钮；主视口采集前必须已重载回初始基态
      assert.equal(telemetry.dataState.state, 'content');
      assert.ok(telemetry.dataState.itemCount >= 1, 'measurements must run on the restored base state');
      assert.equal(telemetry.runtime.interactionPaintMs !== null && telemetry.runtime.interactionPaintMs !== undefined, true);
      const somTexts = (telemetry.somMap || []).map((s) => s.text || '').join('|');
      assert.equal(/抽屉/.test(somTexts), false, 'drawer buttons injected by the probe click must not leak into SoM/ergonomics');
    });
  });

  it('crawler.mjs skips destructive buttons and disambiguates duplicate-label buttons by index', async () => {
    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <button id="del" onclick="document.body.dataset.bad='1'">删除</button>
  <button id="d1" onclick="document.getElementById('slot').innerHTML='<section class=panel-one><h1>一</h1></section>'">详情</button>
  <button id="d2" onclick="document.getElementById('slot').innerHTML='<div class=panel-two><p><span>二</span></p></div>'">详情</button>
  <div id="slot"></div>
</body>
</html>`;
    await withHtmlServer(html, async (url) => {
      const browser = await chromium.launch({ headless: true, executablePath: EXECUTABLE });
      try {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await ctx.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        const result = await exploreStates(page, { target: url, maxClicks: 5 });

        assert.equal(result.skippedDestructive.length, 1);
        assert.equal(result.skippedDestructive[0].text, '删除');
        assert.equal(result.explored, 2, 'both duplicate-label buttons should produce distinct states');
        assert.equal(result.states.length, 2);
        await ctx.close();
      } finally {
        await browser.close();
      }
    });
  });

  it('crawler.mjs verifies Escape reversibility on opened dialog', async () => {
    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <button id="openBtn">打开弹层</button>
  <div id="dlgSlot"></div>
  <script>
    document.getElementById('openBtn').addEventListener('click', () => {
      document.getElementById('dlgSlot').innerHTML = '<div role="dialog" class="modal"><p>弹层内容</p></div>';
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.getElementById('dlgSlot').innerHTML = '';
    });
  </script>
</body>
</html>`;
    await withHtmlServer(html, async (url) => {
      const browser = await chromium.launch({ headless: true, executablePath: EXECUTABLE });
      try {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await ctx.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        const result = await exploreStates(page, { target: url, maxClicks: 3 });

        assert.equal(result.explored, 1);
        assert.equal(result.states[0].dialogOpen, true);
        assert.equal(result.states[0].escapeClosed, true);
        await ctx.close();
      } finally {
        await browser.close();
      }
    });
  });

  it('crawler.mjs skips scroll-restore test when hash change came from history.replaceState', async () => {
    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <button id="go" onclick="history.replaceState(null, '', '#filtered'); document.getElementById('extra').innerHTML='<p>已筛选结果</p>'">筛选</button>
  <div id="extra"></div>
  <div style="height: 2000px"></div>
</body>
</html>`;
    await withHtmlServer(html, async (url) => {
      const browser = await chromium.launch({ headless: true, executablePath: EXECUTABLE });
      try {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await ctx.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        const result = await exploreStates(page, { target: url, maxClicks: 1 });

        assert.equal(result.explored, 1);
        assert.equal(result.states[0].hashChanged, true);
        assert.equal(result.states[0].scrollRestored, null, 'replaceState creates no history entry; goBack test must be skipped');
        assert.equal(result.scrollRestored, null);
        await ctx.close();
      } finally {
        await browser.close();
      }
    });
  });
});
