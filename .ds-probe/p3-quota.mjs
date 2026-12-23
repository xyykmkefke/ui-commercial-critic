import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';

const configs = [
  { name: 'galgame', path: '/galgame-library/index.html', key: 'yuc_gl_mine_v1', sel: '.card[data-id]', mode: 'toggle' },
  { name: 'ln', path: '/light-novel-library/index.html', key: 'yuc_ln_mine_v1', sel: '.card[data-id]', mode: 'toggle' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', key: 'yuc_my_anime_v1', sel: '.row[data-id]', mode: 'detail' },
];

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
const out = {};

// ---------- 1) 配额写满 ----------
for (const cfg of configs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 1000 } });
  await ctx.addInitScript((key) => {
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === key) throw new DOMException('模拟写满', 'QuotaExceededError');
      return orig.call(this, k, v);
    };
  }, cfg.key);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e).slice(0, 160)));
  await page.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.evaluate((k) => localStorage.removeItem(k), cfg.key);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    window.__toasts = [];
    const t = document.getElementById('toast');
    if (t) new MutationObserver(() => { const x = (t.textContent || '').trim(); if (x && window.__toasts.at(-1) !== x) window.__toasts.push(x); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
  });
  const id = await page.evaluate((sel) => document.querySelector(sel).dataset.id, cfg.sel);
  if (cfg.mode === 'toggle') {
    await page.evaluate(({ id, sel }) => {
      const card = document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`));
      card.querySelector('[data-act="toggle"]').click();
    }, { id, sel: cfg.sel });
  } else {
    await page.evaluate((id) => document.querySelector(`.row[data-id="${id}"] .row-title`).click(), id);
    await page.waitForSelector('#detailToggle', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.click('#detailToggle');
  }
  await page.waitForTimeout(2000);
  const snap1 = await page.evaluate(({ id, key }) => {
    const w = document.getElementById('storageWarn');
    const card = document.querySelector(`.card[data-id="${id}"], .row[data-id="${id}"]`);
    return {
      toasts: window.__toasts.slice(),
      warnVisible: w ? !w.hidden : null,
      warnText: w ? (w.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200) : null,
      storage: localStorage.getItem(key),
      cardHasOn: card ? !!card.querySelector('.ctool.on, .statusentry') : null,
      detailToggleLabel: document.getElementById('detailToggle') ? document.getElementById('detailToggle').textContent : null,
      mineCountText: (document.body.innerText.match(/我的[^\n]{0,12}(\d+)/) || [])[1] || null,
    };
  }, { id, key: cfg.key });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1500);
  const snap2 = await page.evaluate(({ id, key }) => {
    const card = document.querySelector(`.card[data-id="${id}"], .row[data-id="${id}"]`);
    return {
      storage: localStorage.getItem(key),
      cardHasOn: card ? !!card.querySelector('.ctool.on, .statusentry') : null,
      toasts: (window.__toasts || []).slice(),
      warnVisible: (() => { const w = document.getElementById('storageWarn'); return w ? !w.hidden : null; })(),
      warnText: (() => { const w = document.getElementById('storageWarn'); return w ? (w.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200) : null; })(),
    };
  }, { id, key: cfg.key });
  out[cfg.name + '_quota'] = { id, snap1, snap2, pageErrors: errs };
  console.log(`=== ${cfg.name} 配额 ===`, JSON.stringify({ id, toasts: snap1.toasts, warn: snap1.warnVisible + ' | ' + snap1.warnText, storage: snap1.storage, afterReload: snap2.storage, afterReloadWarn: snap2.warnVisible }));
  await ctx.close();
}

// ---------- 2) 双标签页 UI 陈旧度 ----------
for (const cfg of configs.filter((c) => c.name !== 'bangumi')) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 1000 } });
  const A = await ctx.newPage();
  const B = await ctx.newPage();
  await A.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await A.waitForSelector(cfg.sel, { timeout: 30000 });
  await A.evaluate((k) => localStorage.removeItem(k), cfg.key);
  await A.reload({ waitUntil: 'domcontentloaded' });
  await A.waitForSelector(cfg.sel, { timeout: 30000 });
  await A.waitForTimeout(600);
  await B.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await B.waitForSelector(cfg.sel, { timeout: 30000 });
  await B.waitForTimeout(600);
  const id = await A.evaluate((sel) => document.querySelector(sel).dataset.id, cfg.sel);
  const readB = () => B.evaluate(({ id, sel }) => {
    const card = document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`));
    return { ariaPressed: card ? card.querySelector('[data-act="toggle"]')?.getAttribute('aria-pressed') : null, text: card ? card.querySelector('[data-act="toggle"]')?.textContent : null };
  }, { id, sel: cfg.sel });
  const bBefore = await readB();
  await A.evaluate(({ id, sel }) => {
    document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`)).querySelector('[data-act="toggle"]').click();
  }, { id, sel: cfg.sel });
  await A.waitForTimeout(1500);
  const bAfter = await readB();
  out[cfg.name + '_stale'] = { id, bBefore, bAfter, aStorage: await A.evaluate((k) => localStorage.getItem(k), cfg.key) };
  console.log(`=== ${cfg.name} 双页 UI ===`, JSON.stringify({ id, bBefore, bAfter }));
  await ctx.close();
}

fs.writeFileSync(`${OUT}/quota-stale.json`, JSON.stringify(out, null, 1));
await browser.close();
