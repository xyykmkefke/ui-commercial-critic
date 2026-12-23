import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';

const configs = [
  { name: 'galgame', path: '/galgame-library/index.html', key: 'yuc_gl_mine_v1', del: 'yuc_gl_deleted_v1', sel: '.card[data-id]' },
  { name: 'ln', path: '/light-novel-library/index.html', key: 'yuc_ln_mine_v1', sel: '.card[data-id]' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', key: 'yuc_my_anime_v1', sel: '.row[data-id]' },
];

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
const out = {};

for (const cfg of configs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 1000 } });
  const A = await ctx.newPage();
  const B = await ctx.newPage();
  await A.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await A.waitForSelector(cfg.sel, { timeout: 30000 });
  await A.evaluate((k) => { localStorage.removeItem(k); }, cfg.key);
  await A.reload({ waitUntil: 'domcontentloaded' });
  await A.waitForSelector(cfg.sel, { timeout: 30000 });
  await A.waitForTimeout(800);
  await B.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await B.waitForSelector(cfg.sel, { timeout: 30000 });
  await B.waitForTimeout(800);

  const ids = await A.evaluate((sel) => [...document.querySelectorAll(sel)].slice(0, 2).map((e) => e.dataset.id), cfg.sel);
  const [idA, idB] = ids;

  const hook = (p) => p.evaluate(() => {
    window.__toasts = [];
    const t = document.getElementById('toast');
    if (t) new MutationObserver(() => { const x = (t.textContent || '').trim(); if (x && window.__toasts.at(-1) !== x) window.__toasts.push(x); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
    window.__storageEvents = [];
    window.addEventListener('storage', (e) => window.__storageEvents.push(e.key));
  });
  await hook(A); await hook(B);

  const clickToggle = (p, id) => p.evaluate(({ id, sel }) => {
    const card = document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`));
    if (!card) return 'no-card';
    const btn = card.querySelector('[data-act="toggle"]');
    if (!btn) return 'no-btn';
    btn.click();
    return 'clicked';
  }, { id, sel: cfg.sel });

  const rA = await clickToggle(A, idA);
  await A.waitForTimeout(1500);
  const afterA = { localStorage: await A.evaluate((k) => localStorage.getItem(k), cfg.key), toasts: await A.evaluate(() => window.__toasts.slice()) };
  const bSawStorage = await B.evaluate(() => window.__storageEvents.slice());

  const rB = await clickToggle(B, idB);
  await B.waitForTimeout(1500);
  const afterB = {
    localStorage: await B.evaluate((k) => localStorage.getItem(k), cfg.key),
    toasts: await B.evaluate(() => window.__toasts.slice()),
  };

  await A.reload({ waitUntil: 'domcontentloaded' });
  await A.waitForSelector(cfg.sel, { timeout: 30000 });
  await A.waitForTimeout(1200);
  const aFinal = await A.evaluate((k) => localStorage.getItem(k), cfg.key);
  const aMineView = await A.evaluate(() => {
    const n = document.querySelectorAll('.card[data-id].in-mine, .row[data-id].in-mine').length;
    return { inMineClass: n, cards: document.querySelectorAll('.card[data-id], .row[data-id]').length };
  });

  out[cfg.name] = {
    ids: { A: idA, B: idB, clickA: rA, clickB: rB },
    afterA, afterB, bSawStorage, aFinal, aMineView,
    hasBothAfterA: !!aFinal && !!idA && aFinal.includes('"' + idA + '"') && aFinal.includes('"' + idB + '"'),
  };
  console.log(`=== ${cfg.name} 并发 ===`, 'A写后:', afterA.localStorage, '| B写后:', afterB.localStorage, '| A刷新后:', aFinal, '| B 收到 storage 事件:', JSON.stringify(bSawStorage));
  await ctx.close();
}

fs.writeFileSync(`${OUT}/concurrency.json`, JSON.stringify(out, null, 1));
await browser.close();
