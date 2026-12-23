import { chromium } from 'playwright';
import fs from 'node:fs';
const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';
const cfgs = [
  { name: 'galgame', path: '/galgame-library/index.html', key: 'yuc_gl_mine_v1', del: 'yuc_gl_deleted_v1', sel: '.card[data-id]' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', key: 'yuc_my_anime_v1', del: 'yuc_deleted_v1', sel: '.row[data-id]' },
];
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const out = {};
for (const c of cfgs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE + c.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(c.sel, { timeout: 30000 });
  const ids = await page.evaluate((sel) => [...document.querySelectorAll(sel)].slice(0, 3).map((e) => e.dataset.id), c.sel);
  const seed = {};
  ids.forEach((id, i) => { seed[id] = { s: ['want', 'doing', 'hold'][i], t: 1700000000000 + i, u: 1700000000000 + i }; });
  if (c.name === 'bangumi') { seed[ids[0]].ep = 8; }
  await page.evaluate(({ k, seed }) => localStorage.setItem(k, JSON.stringify(seed)), { k: c.key, seed });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(c.sel, { timeout: 30000 });
  await page.waitForTimeout(800);
  const dlP = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
  await page.evaluate(() => { const b = document.getElementById('exportBtn'); b.hidden = false; b.click(); });
  const dl = await dlP;
  const text = dl ? fs.readFileSync(await dl.path(), 'utf8') : '{}';
  await page.evaluate(() => document.getElementById('clearBtn').click());
  await page.waitForTimeout(600);
  const afterClear = await page.evaluate(({ key, del }) => ({ mine: localStorage.getItem(key), del: localStorage.getItem(del) }), c);
  await page.setInputFiles('#fileInput', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
  await page.waitForTimeout(4000);
  const afterImport = await page.evaluate(({ key, del }) => ({ mine: localStorage.getItem(key), del: localStorage.getItem(del) }), c);
  const toast = await page.evaluate(() => (document.getElementById('toast') || {}).textContent);
  out[c.name] = { ids, afterClear, afterImport, toast };
  console.log(`=== ${c.name} clear→import 墓碑 ===`, JSON.stringify(out[c.name]));
  await ctx.close();
}
fs.writeFileSync(`${OUT}/tombstone.json`, JSON.stringify(out, null, 1));
await browser.close();
