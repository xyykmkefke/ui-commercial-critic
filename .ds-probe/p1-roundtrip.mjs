import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8899';
const OUT = 'C:/Users/ASUS/Desktop/git sample/ui-commercial-critic/.ds-probe/out';
fs.mkdirSync(OUT, { recursive: true });

const NOW = Date.now();
const OLD = Date.UTC(2016, 0, 1); // 2016-01-01
const MID = 1700000000000;

const configs = [
  {
    name: 'galgame',
    path: '/galgame-library/index.html',
    key: 'yuc_gl_mine_v1',
    sel: '.card[data-id]',
    statuses: ['want', 'doing', 'hold', 'done', 'drop'],
    make: (id, i, status) => {
      const t = [MID + 123.7, MID, OLD, NOW - 86400000 * 30, NOW][i];
      const u = [MID + 123.7, MID + 500000, OLD, NOW - 86400000 * 29, NOW][i];
      return { s: status, t, u };
    },
    fields: ['s', 't', 'u'],
  },
  {
    name: 'ln',
    path: '/light-novel-library/index.html',
    key: 'yuc_ln_mine_v1',
    sel: '.card[data-id]',
    statuses: ['want', 'doing', 'pause', 'done', 'drop'],
    make: (id, i, status) => {
      const base = { s: status };
      base.t = [MID + 123.7, MID, OLD, NOW - 86400000 * 30, NOW][i];
      base.u = [MID + 123.7, MID + 500000, OLD, NOW - 86400000 * 29, NOW][i];
      base.vol = [0, 3, 0, 12, 0][i];
      base.f = i === 3 ? NOW - 86400000 * 29 : 0;
      base.r = i === 3 ? 8 : 0;
      base.rv = i === 3 ? '短评：文字量极大的一卷' : '';
      base.nt = i === 1 ? '笔记：第 2 本读到一半' : '';
      base.rvU = i === 3 ? NOW - 86400000 * 29 : 0;
      base.fm = i === 3 ? 'paper' : '';
      base.ow = i === 3 ? 1 : 0;
      base.sp = i === 3 ? 1 : 0;
      base.mu = i === 3 ? NOW - 86400000 * 28 : 0;
      return base;
    },
    fields: ['s', 't', 'u', 'vol', 'f', 'r', 'rv', 'nt', 'rvU', 'fm', 'ow', 'sp', 'mu'],
  },
  {
    name: 'bangumi',
    path: '/bangumi-anime-library/index.html',
    key: 'yuc_my_anime_v1',
    sel: '.row[data-id]',
    statuses: ['done', 'doing', 'want', 'hold', 'drop'],
    make: (id, i, status) => {
      return {
        s: status,
        t: [MID + 123.7, MID, OLD, NOW - 86400000 * 30, NOW][i],
        ep: [8, 3, 0, 12, 1][i],
        u: [MID + 123.7, MID + 500000, OLD, NOW - 86400000 * 29, NOW][i],
      };
    },
    fields: ['s', 't', 'ep', 'u'],
  },
];

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
});

function read(key) {
  return `
    (() => { const raw = localStorage.getItem(${JSON.stringify(key)});
      let parsed = null; try { parsed = JSON.parse(raw || 'null'); } catch (e) { parsed = '<<PARSE-ERROR>>'; }
      return { raw, parsed }; })()
  `;
}

function diff(a, b, fields, labelA, labelB) {
  const out = [];
  const ids = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const id of ids) {
    if (!a?.[id]) { out.push({ id, field: '*', issue: `${labelB} 多出条目` }); continue; }
    if (!b?.[id]) { out.push({ id, field: '*', issue: `${labelB} 丢失条目` }); continue; }
    for (const f of fields) {
      const av = a[id][f], bv = b[id][f];
      if (JSON.stringify(av) !== JSON.stringify(bv)) {
        out.push({ id, field: f, [labelA]: av, [labelB]: bv });
      }
    }
    const extra = Object.keys(b[id]).filter((k) => !(k in a[id]));
    const missing = Object.keys(a[id]).filter((k) => !(k in b[id]));
    if (extra.length) out.push({ id, field: 'extraKeys', keys: extra });
    if (missing.length) out.push({ id, field: 'missingKeys', keys: missing });
  }
  return out;
}

async function hookToast(page) {
  await page.evaluate(() => {
    window.__toasts = [];
    window.__warns = [];
    const t = document.getElementById('toast');
    if (t) {
      new MutationObserver(() => {
        const txt = (t.textContent || '').trim();
        if (txt && window.__toasts[window.__toasts.length - 1] !== txt) window.__toasts.push(txt);
      }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
    }
    const w = document.getElementById('storageWarn');
    if (w) {
      new MutationObserver(() => {
        const txt = (w.textContent || '').trim();
        if (!w.hidden && txt && window.__warns[window.__warns.length - 1] !== txt) window.__warns.push(txt);
      }).observe(w, { childList: true, characterData: true, subtree: true, attributes: true });
    }
  });
}

const results = {};

for (const cfg of configs) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true, viewport: { width: 1360, height: 900 } });
  const page = await ctx.newPage();
  const dialogs = [];
  const pageErrors = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 160)));
  await page.goto(BASE + cfg.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1200);

  // 选 5 个真实 id；bangumi 优先选总话数 >= 12 的，避免 ep 被总话数裁剪
  const ids = await page.evaluate(({ sel, name }) => {
    const els = [...document.querySelectorAll(sel)];
    const all = els.map((e) => e.dataset.id);
    if (name !== 'bangumi') return all.slice(0, 5);
    const byId = window.byId;
    const pick = [];
    for (const id of all) {
      const e = byId && byId.get(id);
      if (e && Number(e.e) >= 12) pick.push(id);
      if (pick.length === 5) break;
    }
    return pick.length === 5 ? pick : all.slice(0, 5);
  }, { sel: cfg.sel, name: cfg.name });

  const seed = {};
  ids.forEach((id, i) => { seed[id] = cfg.make(id, i, cfg.statuses[i]); });

  const seedState = await page.evaluate(({ key, seed }) => {
    localStorage.setItem(key, JSON.stringify(seed));
    const e = window.byId && window.byId.get(Object.keys(seed)[0]);
    return { totalOfFirst: e ? Number(e.e) || 0 : null };
  }, { key: cfg.key, seed });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1000);
  await hookToast(page);
  const afterReload = (await page.evaluate(read(cfg.key))).parsed;

  // 导出
  const dlP = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
  const clickOk = await page.evaluate(() => {
    const b = document.getElementById('exportBtn');
    b.hidden = false;
    b.click();
    return !b.hidden;
  });
  const dl = await dlP;
  let exportText = null;
  if (dl) { exportText = fs.readFileSync(await dl.path(), 'utf8'); fs.writeFileSync(`${OUT}/${cfg.name}-export.json`, exportText); }
  let exportPayload = null;
  try { exportPayload = JSON.parse(exportText); } catch (e) { /* ignore */ }
  await page.waitForTimeout(300);

  // 清空
  await page.evaluate(() => { document.getElementById('clearBtn').hidden = false; });
  await page.click('#clearBtn').catch(async () => { await page.evaluate(() => document.getElementById('clearBtn').click()); });
  await page.waitForTimeout(600);
  const afterClear = (await page.evaluate(read(cfg.key)));

  // 导入
  const buf = Buffer.from(exportText || '{}', 'utf8');
  await page.setInputFiles('#fileInput', { name: 'backup.json', mimeType: 'application/json', buffer: buf });
  await page.waitForTimeout(4000);
  const afterImport = (await page.evaluate(read(cfg.key)));
  const toastsImport = await page.evaluate(() => window.__toasts.slice());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cfg.sel, { timeout: 30000 });
  await page.waitForTimeout(1000);
  const final = (await page.evaluate(read(cfg.key))).parsed;

  const roundTripDiff = diff(afterReload, final, cfg.fields, 'seed', 'final');
  const seedDiff = diff(seed, final, cfg.fields, 'rawSeed', 'final');

  // ---- 损坏 JSON 导入 ----
  await hookToast(page);
  const brokenPayload = JSON.parse(JSON.stringify(exportPayload || { items: [] }));
  const items = brokenPayload.items || brokenPayload;
  const bIds = items.map((x) => String(x.id));
  if (items[1]) { delete items[1].status; delete items[1].s; }
  if (items[2]) { items[2].status = 'BOGUS'; items[2].s = 'BOGUS'; }
  if (items[3]) { items[3].addedAt = 'abc'; items[3].t = 'abc'; }
  if (items[4]) { items[4].updatedAt = NOW + 86400000 * 3650; items[4].u = NOW + 86400000 * 3650; }
  await page.evaluate(() => { document.getElementById('clearBtn').hidden = false; });
  await page.click('#clearBtn').catch(async () => { await page.evaluate(() => document.getElementById('clearBtn').click()); });
  await page.waitForTimeout(600);
  await page.setInputFiles('#fileInput', { name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(brokenPayload), 'utf8') });
  await page.waitForTimeout(4000);
  const afterBroken = (await page.evaluate(read(cfg.key))).parsed;
  const toastsBroken = await page.evaluate(() => window.__toasts.slice());
  fs.writeFileSync(`${OUT}/${cfg.name}-broken-import.json`, JSON.stringify(brokenPayload, null, 1));

  // 截断的彻底非法 JSON
  await page.evaluate(() => { document.getElementById('clearBtn').hidden = false; });
  await page.click('#clearBtn').catch(async () => { await page.evaluate(() => document.getElementById('clearBtn').click()); });
  await page.waitForTimeout(500);
  const beforeGarbage = (await page.evaluate(read(cfg.key))).parsed;
  await page.setInputFiles('#fileInput', { name: 'garbage.json', mimeType: 'application/json', buffer: Buffer.from('{"items":[{"id":1', 'utf8') });
  await page.waitForTimeout(2500);
  const afterGarbage = (await page.evaluate(read(cfg.key))).parsed;
  const toastsGarbage = await page.evaluate(() => window.__toasts.slice());

  results[cfg.name] = {
    ids, seedState, seed, afterReloadToasts: null, clickOk,
    exportItemCount: (exportPayload?.items || []).length,
    exportSample: (exportPayload?.items || [])[0],
    exportVersion: exportPayload?.version,
    exportTopKeys: exportPayload ? Object.keys(exportPayload) : null,
    afterClearRaw: afterClear.raw,
    afterImportRaw: afterImport.raw,
    final,
    roundTripDiff, seedDiff, toastsImport,
    broken: { ids: bIds, afterBroken, toasts: toastsBroken.slice(-4) },
    garbage: { before: Object.keys(beforeGarbage || {}).length, after: Object.keys(afterGarbage || {}).length, toasts: toastsGarbage.slice(-3) },
    dialogs, pageErrors,
  };
  console.log(`=== ${cfg.name} DONE === roundTripDiff=${roundTripDiff.length} seedDiff=${seedDiff.length}`);
  await ctx.close();
}

fs.writeFileSync(`${OUT}/roundtrip-all.json`, JSON.stringify(results, null, 1));
console.log('written', `${OUT}/roundtrip-all.json`);
await browser.close();
