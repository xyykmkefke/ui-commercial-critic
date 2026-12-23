import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8899';
const cfgs = [
  { name: 'galgame', path: '/galgame-library/index.html', key: 'yuc_gl_mine_v1', sel: '.card[data-id]' },
  { name: 'ln', path: '/light-novel-library/index.html', key: 'yuc_ln_mine_v1', sel: '.card[data-id]' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', key: 'yuc_my_anime_v1', sel: '.row[data-id]' },
];
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
for (const c of cfgs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  const p = await ctx.newPage();
  await p.goto(BASE + c.path, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector(c.sel, { timeout: 30000 });
  const ids = await p.evaluate((s) => [...document.querySelectorAll(s)].slice(0, 2).map((e) => e.dataset.id), c.sel);
  const seed = {}; ids.forEach((id, i) => seed[id] = { s: 'want', t: 1700000000000 + i, u: 1700000000000 + i, ep: 0, vol: 0 });
  await p.evaluate(({ k, seed }) => localStorage.setItem(k, JSON.stringify(seed)), { k: c.key, seed });
  await p.reload({ waitUntil: 'domcontentloaded' });
  await p.waitForSelector(c.sel, { timeout: 30000 });
  await p.waitForTimeout(800);
  await p.setInputFiles('#fileInput', { name: 'g.json', mimeType: 'application/json', buffer: Buffer.from('{"items":[{"id":1', 'utf8') });
  await p.waitForTimeout(2500);
  const r = await p.evaluate((k) => ({ n: Object.keys(JSON.parse(localStorage.getItem(k) || '{}')).length, toast: document.getElementById('toast').textContent }), c.key);
  console.log(c.name, JSON.stringify(r));
  await ctx.close();
}
await browser.close();
