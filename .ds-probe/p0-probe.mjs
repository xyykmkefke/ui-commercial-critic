import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8899';
const repos = [
  { name: 'galgame', path: '/galgame-library/index.html', sel: '.card[data-id]' },
  { name: 'ln', path: '/light-novel-library/index.html', sel: '.card[data-id]' },
  { name: 'bangumi', path: '/bangumi-anime-library/index.html', sel: '.row[data-id]' },
];

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});
for (const r of repos) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  await page.goto(BASE + r.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(r.sel, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const info = await page.evaluate((sel) => {
    const els = [...document.querySelectorAll(sel)];
    return {
      count: els.length,
      ids: els.slice(0, 12).map((e) => e.dataset.id),
      hidden: ['exportBtn', 'importBtn', 'clearBtn', 'fileInput'].map((id) => {
        const el = document.getElementById(id);
        return id + ':' + (el ? (el.hidden ? 'hidden' : 'visible') : 'MISSING');
      }),
      toastId: !!document.getElementById('toast'),
      storageWarn: !!document.getElementById('storageWarn'),
      keys: Object.keys(localStorage),
      mineTotalText: (document.body.innerText.match(/收藏\s*\d+/g) || []).slice(0, 3),
      swCtrl: !!navigator.serviceWorker?.controller,
    };
  }, r.sel);
  console.log('=== ' + r.name + ' ===');
  console.log(JSON.stringify(info, null, 1));
  console.log('pageerrors:', errs);
  await ctx.close();
}
await browser.close();
