import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';
const PATH = '/bangumi-anime-library/index.html';
const KEY = 'yuc_my_anime_v1';

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 1000 } });
const A = await ctx.newPage();
const B = await ctx.newPage();
const hook = (p) => p.evaluate(() => {
  window.__toasts = []; window.__se = [];
  window.addEventListener('storage', (e) => window.__se.push(e.key));
  const t = document.getElementById('toast');
  if (t) new MutationObserver(() => { const x = (t.textContent || '').trim(); if (x && window.__toasts.at(-1) !== x) window.__toasts.push(x); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
});

await A.goto(BASE + PATH, { waitUntil: 'domcontentloaded' });
await A.waitForSelector('.row[data-id]', { timeout: 30000 });
await A.evaluate((k) => localStorage.removeItem(k), KEY);
await A.reload({ waitUntil: 'domcontentloaded' });
await A.waitForSelector('.row[data-id]', { timeout: 30000 });
await A.waitForTimeout(800);
const ids = await A.evaluate(() => [...document.querySelectorAll('.row[data-id]')].slice(0, 2).map((e) => e.dataset.id));
await hook(A);
await B.goto(BASE + PATH, { waitUntil: 'domcontentloaded' });
await B.waitForSelector('.row[data-id]', { timeout: 30000 });
await B.waitForTimeout(800);
await hook(B);

const addViaDetail = async (p, id) => {
  await p.evaluate((id) => document.querySelector(`.row[data-id="${id}"] .row-title`).click(), id);
  await p.waitForSelector('#detailToggle', { timeout: 20000 });
  await p.waitForTimeout(800);
  const label = await p.evaluate(() => document.getElementById('detailToggle').textContent);
  await p.click('#detailToggle');
  await p.waitForTimeout(1200);
  const after = await p.evaluate(() => document.getElementById('detailToggle').textContent);
  await p.keyboard.press('Escape');
  await p.waitForTimeout(400);
  return { before: label, after };
};

const lblA = await addViaDetail(A, ids[0]);
const afterA = await A.evaluate((k) => localStorage.getItem(k), KEY);
const bSe = await B.evaluate(() => ({se:(window.__se||[]).slice(), url: location.href, hasHook: !!window.__se}));
const lblB = await addViaDetail(B, ids[1]);
const afterB = await B.evaluate((k) => localStorage.getItem(k), KEY);
const bToasts = await B.evaluate(() => (window.__toasts||[]).slice());
await A.reload({ waitUntil: 'domcontentloaded' });
await A.waitForTimeout(1500);
const aFinal = await A.evaluate((k) => localStorage.getItem(k), KEY);
const Atoasts = await A.evaluate(() => (window.__toasts||[]).slice());
const result = { ids, lblA, lblB, afterA, afterB, aFinal, bStorageEvents: bSe, bToasts, Atoasts, both: !!aFinal && aFinal.includes(ids[0]) && aFinal.includes(ids[1]) };
console.log(JSON.stringify(result, null, 1));
fs.writeFileSync(`${OUT}/concurrency-bangumi.json`, JSON.stringify(result, null, 1));
await browser.close();
