import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';
const cfgs = [
  { name: 'galgame', path: '/galgame-library/index.html', key: 'yuc_gl_mine_v1', del: 'yuc_gl_deleted_v1', sel: '.card[data-id]' },
  { name: 'ln', path: '/light-novel-library/index.html', key: 'yuc_ln_mine_v1', del: null, sel: '.card[data-id]' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', key: 'yuc_my_anime_v1', del: 'yuc_my_anime_del_v1', sel: '.row[data-id]' },
];
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const out = {};
for (const c of cfgs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE + c.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(c.sel, { timeout: 30000 });
  const ids = await page.evaluate((sel) => [...document.querySelectorAll(sel)].slice(0, 2).map((e) => e.dataset.id), c.sel);
  // 先用真实点击加入 2 条（走正常写入链路），再看 DEL 键名
  await page.evaluate((k) => localStorage.removeItem(k), c.key);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(c.sel, { timeout: 30000 });
  await page.waitForTimeout(600);
  const clicked = await page.evaluate(({ ids, sel }) => {
    const res = [];
    for (const id of ids) {
      const card = document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`));
      const btn = card && card.querySelector('[data-act="toggle"]');
      if (btn) { btn.click(); res.push(id); }
    }
    return res;
  }, { ids, sel: c.sel });
  await page.waitForTimeout(1200);
  const keys1 = await page.evaluate(() => Object.keys(localStorage));
  // 删掉一条 → 看墓碑键
  await page.evaluate(({ id, sel }) => {
    const card = document.querySelector(sel.replace('[data-id]', `[data-id="${id}"]`));
    const btn = card && card.querySelector('[data-act="toggle"]');
    if (btn) btn.click();
  }, { id: ids[0], sel: c.sel });
  await page.waitForTimeout(1200);
  const delKeys = await page.evaluate(() => Object.keys(localStorage).filter((k) => /delet|del_/i.test(k)).map((k) => k + '=' + localStorage.getItem(k)));
  out[c.name] = { ids, clicked, keys1, delKeys };
  console.log(`=== ${c.name} 写链路 ===`, JSON.stringify(out[c.name]));
  await ctx.close();
}
fs.writeFileSync(`${OUT}/write-path.json`, JSON.stringify(out, null, 1));
await browser.close();
