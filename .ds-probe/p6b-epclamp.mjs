import { chromium } from 'playwright';
import fs from 'node:fs';
const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
const page = await ctx.newPage();
page.on('dialog', (d) => d.accept());
await page.goto(BASE + '/bangumi-anime-library/index.html', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.row[data-id]', { timeout: 30000 });
await page.waitForTimeout(1200);
const pick = await page.evaluate(() => {
  const els = [...document.querySelectorAll('.row[data-id]')];
  for (const e of els) {
    const m = (e.innerText || '').match(/(\d+)\s*话/);
    if (m) return { id: e.dataset.id, total: Number(m[1]), text: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 60) };
  }
  return null;
});
const ep = pick.total + 5;
const seed = { [pick.id]: { s: 'doing', t: 1700000000000, ep, u: 1700000000000 } };
await page.evaluate(({ k, seed }) => localStorage.setItem(k, JSON.stringify(seed)), { k: 'yuc_my_anime_v1', seed });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.row[data-id]', { timeout: 30000 });
await page.waitForTimeout(1000);
const stored = await page.evaluate(() => localStorage.getItem('yuc_my_anime_v1'));
const dlP = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
await page.evaluate(() => { const b = document.getElementById('exportBtn'); b.hidden = false; b.click(); });
const dl = await dlP;
const text = fs.readFileSync(await dl.path(), 'utf8');
await page.evaluate(() => document.getElementById('clearBtn').click());
await page.waitForTimeout(500);
await page.setInputFiles('#fileInput', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
await page.waitForTimeout(3500);
const after = await page.evaluate(() => ({ mine: localStorage.getItem('yuc_my_anime_v1'), toast: document.getElementById('toast').textContent }));
const res = { pick, seededEp: ep, stored, exported: JSON.parse(text).items, after };
console.log(JSON.stringify(res, null, 1));
fs.writeFileSync(`${OUT}/bangumi-ep-clamp.json`, JSON.stringify(res, null, 1));
await browser.close();
