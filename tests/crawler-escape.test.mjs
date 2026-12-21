import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { exploreStates } from '../bin/crawler.mjs';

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

async function crawl(html) {
  return withHtmlServer(html, async (url) => {
    const browser = await chromium.launch({ headless: true, executablePath: EXECUTABLE });
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const result = await exploreStates(page, { target: url, maxClicks: 2 });
      await ctx.close();
      return result;
    } finally {
      await browser.close();
    }
  });
}

function pageWithScript(handler) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <button id="open">打开编辑器</button>
  <div id="slot"></div>
  <script>
    document.getElementById('open').addEventListener('click', () => {
      document.getElementById('slot').innerHTML = '<div role="dialog" class="modal"><p>编辑内容</p></div>';
    });
    ${handler}
  </script>
</body>
</html>`;
}

describe('crawler.mjs two-stage Escape confirmation', { skip: !EXECUTABLE && 'No Chromium/Chrome executable found' }, () => {
  it('keeps one-press Escape unchanged (backward compatible: no escapeAction field)', async () => {
    const html = pageWithScript(`
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') document.getElementById('slot').innerHTML = '';
      });
    `);
    const result = await crawl(html);
    assert.equal(result.explored, 1);
    const st = result.states[0];
    assert.equal(st.dialogOpen, true);
    assert.equal(st.escapeClosed, true, 'single Escape must still close the overlay');
    assert.equal(Object.hasOwn(st, 'escapeAction'), false, 'normal path must not gain a new field');
  });

  it("classifies second-Esc confirm-cancel as escapeAction='confirm-cancelled' with escapeClosed=false", async () => {
    const html = pageWithScript(`
      let escCount = 0;
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        escCount++;
        if (escCount === 1) {
          // 首次 Esc：弹出确认条，编辑器（dialog）保持打开
          document.getElementById('slot').insertAdjacentHTML('beforeend',
            '<div class="confirm-bar">确定要放弃本次编辑吗？</div>');
        } else if (escCount === 2) {
          // 二次 Esc：取消确认条，编辑器仍打开
          const bar = document.querySelector('.confirm-bar');
          if (bar) bar.remove();
        }
      });
    `);
    const result = await crawl(html);
    assert.equal(result.explored, 1);
    const st = result.states[0];
    assert.equal(st.dialogOpen, true);
    assert.equal(st.escapeClosed, false, 'the editor is still open, so the dialog is not closed');
    assert.equal(st.escapeAction, 'confirm-cancelled');
    // 数据契约：裁判可凭 escapeAction 将本态与真正"Escape 关不掉"区分开。
    assert.equal(st.escapeClosed === false && st.escapeAction !== 'confirm-cancelled', false);
  });

  it('preserves genuine no-confirm failure (escapeClosed=false, no escapeAction)', async () => {
    const html = pageWithScript(`
      // Escape 完全无效：无确认条，浮层不关闭
      document.addEventListener('keydown', () => {});
    `);
    const result = await crawl(html);
    assert.equal(result.explored, 1);
    const st = result.states[0];
    assert.equal(st.escapeClosed, false);
    assert.equal(Object.hasOwn(st, 'escapeAction'), false, 'genuine failure must remain a plain escapeClosed=false');
  });

  it('records confirm-then-closed when the second Esc also closes the dialog', async () => {
    const html = pageWithScript(`
      let escCount = 0;
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        escCount++;
        if (escCount === 1) {
          document.getElementById('slot').insertAdjacentHTML('beforeend',
            '<div class="confirm-bar">确定要放弃本次编辑吗？</div>');
        } else if (escCount === 2) {
          document.getElementById('slot').innerHTML = '';
        }
      });
    `);
    const result = await crawl(html);
    assert.equal(result.explored, 1);
    const st = result.states[0];
    assert.equal(st.escapeClosed, true);
    assert.equal(st.escapeAction, 'confirm-then-closed');
  });
});
