#!/usr/bin/env node
/**
 * ui-crawl —— 无损状态空间爬虫（State-Space Explorer）
 * ------------------------------------------------------------------
 * 单页应用 80% 的丑陋与 Bug 藏在"点击之后"。本模块在浏览器内存中
 * 做安全的 BFS 漫游：过滤破坏性控件、按 DOM 骨架指纹去重、逐状态截图，
 * 并实测「Escape 可逆性」与「Hash 路由返回滚动位置恢复」。
 *
 * 可被 bin/probe.mjs 自动调用（exploreStates），也可独立运行：
 *   node bin/crawler.mjs <URL> --out ./.ui-audit [--max 6] [-e <chromium>]
 */

import { join } from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import process from 'node:process';

/** 破坏性关键词：命中即跳过，绝不点击。 */
const DESTRUCTIVE_RE = /删除|清空|重置|注销|退出|delete|clear|reset|remove|logout/i;

/** 候选可交互控件选择器（仅限无副作用的导航/切换类）。 */
const CANDIDATE_SEL = 'button, [role="button"], a[href^="#"], summary, [popovertarget], [aria-expanded], [aria-controls]';

/** 在页面内收集候选控件（含可见性过滤与破坏性标记，支持同名序号）。 */
function collectCandidates({ sel, destructiveSource }) {
  const DESTRUCTIVE = new RegExp(destructiveSource, 'i');
  const els = Array.from(document.querySelectorAll(sel));
  const out = [];
  const occ = {};
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || (r.width === 0 && r.height === 0)) continue;
    const tag = el.tagName.toLowerCase();
    const text = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const key = `${tag}::${text}`;
    const index = occ[key] || 0;
    occ[key] = index + 1;
    out.push({
      text,
      tag,
      index,
      href: el.getAttribute('href') || null,
      destructive: DESTRUCTIVE.test(text),
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
  }
  return out;
}

/** 点击指定控件（按 tag+text+同名序号 定位，规避重复按钮总是点到第一个）。 */
function clickCandidate({ sel, tag, text, index = 0 }) {
  const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && (r.width > 0 || r.height > 0);
  });
  const matches = els.filter((el) => {
    const t = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return el.tagName.toLowerCase() === tag && t === text;
  });
  const target = matches[index] || matches[0];
  if (!target) return false;
  try { target.click(); } catch (_) { return false; }
  return true;
}

/**
 * 二段确认态检测（页面内执行）：识别"确认条 / 撤销条 / alertdialog"等二次确认 UI。
 *
 * 用途：区分两种 Escape 语义——
 *   1) 一次性关闭浮层；
 *   2) 首次 Esc 弹出确认条，二次 Esc 取消确认但编辑器仍打开（如 cyber-egg「记一笔」）。
 * 只返回可见元素；与 stateSnapshot 的可见性口径保持一致（hidden / display:none /
 * visibility:hidden / opacity:0 / 零尺寸均视为不可见）。
 */
function confirmStateSnapshot() {
  const CONFIRM_RE = /确定|确认|是否|取消|撤销|放弃|真的要|确定要|discard|confirm|undo|are you sure|sure\?/i;
  // 覆盖常见确认条容器：alertdialog、confirm/undo 类、toast/snackbar、banner。
  const SEL = '[role="alertdialog"], [class*="confirm"], [class*="undo"], [class*="toast"], [class*="snackbar"], [class*="banner"]';
  for (const el of Array.from(document.querySelectorAll(SEL))) {
    if (el.hasAttribute('hidden') || el.closest('[hidden]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const role = el.getAttribute('role') || '';
    const text = (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const cls = typeof el.className === 'string' ? el.className : '';
    if (role === 'alertdialog' || CONFIRM_RE.test(text)) {
      return {
        confirmVisible: true,
        evidence: { tag: el.tagName.toLowerCase(), role, text, className: cls.slice(0, 60) },
      };
    }
  }
  return { confirmVisible: false, evidence: null };
}

/** DOM 骨架指纹：只取标签+类名结构，忽略文本内容，用于状态去重。 */
function domFingerprint() {
  function walk(node, depth) {
    if (depth > 8) return '';
    let s = '';
    for (const el of node.children) {
      const tag = el.tagName.toLowerCase();
      const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).slice(0, 2).join('.');
      s += tag + (cls ? '.' + cls : '') + '{' + walk(el, depth + 1) + '}';
      if (s.length > 20000) break;
    }
    return s;
  }
  const raw = walk(document.body, 0);
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16) + ':' + raw.length;
}

/** 读取当前状态快照（溢出 / 浮层可见性 / hash / 滚动）。 */
function stateSnapshot() {
  const dialogEls = Array.from(document.querySelectorAll(
    '[role="dialog"], dialog[open], [popover]:popover-open, .modal, .drawer, [class*="modal"], [class*="drawer"], [class*="popover"], [class*="sheet"]'
  ));
  const dialogOpen = dialogEls.some((el) => {
    if (el.hasAttribute('hidden') || el.closest('[hidden]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  });
  return {
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    dialogOpen,
    hash: location.hash || '',
    historyLength: history.length,
    scrollY: Math.round(window.scrollY),
    scrollHeight: document.documentElement.scrollHeight,
    scrollable: document.documentElement.scrollHeight > window.innerHeight + 20,
  };
}

/**
 * 在给定 page 上执行无损状态空间漫游。
 * @returns {Promise<object>} { explored, skippedDestructive, states, scrollRestored, consoleErrors }
 */
export async function exploreStates(page, { outDir, target, maxClicks = 6, timeout = 30000 } = {}) {
  if (outDir) await mkdir(outDir, { recursive: true });

  const consoleErrors = [];
  const onConsole = (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 200)); };
  const onPageError = (err) => consoleErrors.push(String(err && err.message ? err.message : err).slice(0, 200));
  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  const baseCandidates = await page.evaluate(collectCandidates, { sel: CANDIDATE_SEL, destructiveSource: DESTRUCTIVE_RE.source });
  const safe = baseCandidates.filter((c) => !c.destructive);
  const skippedDestructive = baseCandidates.filter((c) => c.destructive).map((c) => ({ tag: c.tag, text: c.text }));

  const seen = new Set();
  const states = [];
  let scrollRestored = null;

  try {
    for (const cand of safe.slice(0, maxClicks)) {
      // 每个候选从基准态出发，保证可复现
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
        await page.waitForTimeout(250);
      } catch (_) { /* 重载失败则跳过该候选 */ }

      const baseSnap = await page.evaluate(stateSnapshot);
      const baseFp = await page.evaluate(domFingerprint);
      seen.add(baseFp);

      // 可滚动时先滚到 300，供 hash 返回滚动恢复测试
      let scrollBefore = 0;
      if (baseSnap.scrollable) {
        await page.evaluate(() => window.scrollTo(0, 300));
        await page.waitForTimeout(80);
        scrollBefore = await page.evaluate(() => Math.round(window.scrollY));
      }
      const errorsBefore = consoleErrors.length;

      const clicked = await page.evaluate(clickCandidate, { sel: CANDIDATE_SEL, tag: cand.tag, text: cand.text, index: cand.index });
      if (!clicked) continue;
      await page.waitForTimeout(300);

      const snap = await page.evaluate(stateSnapshot);
      const fp = await page.evaluate(domFingerprint);
      if (seen.has(fp)) {
        // 重复状态：仍尝试还原，避免污染后续
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout }).catch(() => {});
        continue;
      }
      seen.add(fp);

      const idx = states.length;
      const shot = `state-${idx}.png`;
      if (outDir) {
        try { await page.screenshot({ path: join(outDir, shot), fullPage: false }); } catch (_) { /* 忽略 */ }
      }

      // 可逆性测试：浮层打开后按 Escape 是否关闭。
      // 二段确认语义（cyber-egg「记一笔」实测）：首次 Esc 弹确认条、二次 Esc 取消确认，
      // 但编辑器仍打开——此时浮层确实未被关闭（escapeClosed=false），却不该判为
      // "Escape 关不掉浮层"。用 escapeAction 区分，避免 N03-State 假阳性。
      let escapeClosed = null;
      let escapeAction = null;
      if (snap.dialogOpen) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(180);
        const after = await page.evaluate(stateSnapshot);
        escapeClosed = !after.dialogOpen;

        if (!escapeClosed) {
          // 首次 Esc 未关闭浮层：探测是否进入二段确认态，是则补一次 Esc 取消确认。
          const confirm = await page.evaluate(confirmStateSnapshot);
          if (confirm.confirmVisible) {
            await page.keyboard.press('Escape');
            await page.waitForTimeout(180);
            const after2 = await page.evaluate(stateSnapshot);
            const after2Confirm = await page.evaluate(confirmStateSnapshot);
            escapeClosed = !after2.dialogOpen;
            if (escapeClosed) {
              escapeAction = 'confirm-then-closed';
            } else if (!after2Confirm.confirmVisible) {
              // 确认条已被二次 Esc 取消，但底层编辑器仍打开：非"关闭浮层"，不是缺陷。
              escapeAction = 'confirm-cancelled';
            } else {
              // 确认条仍在：二次 Esc 未生效，保留 escapeClosed=false 供裁判判为失败。
              escapeAction = 'confirm-still-pending';
            }
          }
        }
      }

      // 路由返回滚动恢复测试：hash 变化 → goBack → scrollY 是否回到点击前
      // 仅当点击确实新增了历史条目（history.length 增加）才测；history.replaceState
      // 只镜像状态、不产生历史，goBack 会离开页面，测出 false 是误报（cyber-egg 实测）。
      let hashChanged = snap.hash !== baseSnap.hash;
      const historyEntryAdded = snap.historyLength > baseSnap.historyLength;
      let stateScrollRestored = null;
      if (hashChanged && historyEntryAdded && scrollBefore > 50) {
        try {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 5000 });
          await page.waitForTimeout(250);
          const afterBack = await page.evaluate(() => Math.round(window.scrollY));
          stateScrollRestored = Math.abs(afterBack - scrollBefore) <= 30;
          if (scrollRestored === null) scrollRestored = stateScrollRestored;
        } catch (_) { stateScrollRestored = false; }
      }

      states.push({
        index: idx,
        candidate: { tag: cand.tag, text: cand.text },
        fingerprint: fp,
        screenshot: shot,
        overflow: snap.overflow,
        dialogOpen: snap.dialogOpen,
        escapeClosed,
        // 仅在检测到二段确认路径时追加，保持普通一次性 Esc 状态的字段结构不变。
        ...(escapeAction ? { escapeAction } : {}),
        hashChanged,
        scrollRestored: stateScrollRestored,
        newConsoleErrors: consoleErrors.slice(errorsBefore).slice(0, 5),
      });
    }
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
  }

  return {
    maxClicks,
    candidateCount: baseCandidates.length,
    explored: states.length,
    skippedDestructive,
    states,
    scrollRestored,
    consoleErrors: consoleErrors.slice(0, 12),
  };
}

/* ------------------------------------------------------------------ */
/* 独立 CLI 模式                                                        */
/* ------------------------------------------------------------------ */

function parseCli(argv) {
  const o = { url: null, out: './.ui-audit', max: 6, executable: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '-o' || a === '--out') o.out = argv[++i];
    else if (a === '--max') o.max = Number(argv[++i]);
    else if (a === '-e' || a === '--executable') o.executable = argv[++i];
    else if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
    else if (!o.url) o.url = a;
  }
  return o;
}

async function cliMain() {
  const o = parseCli(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(`ui-crawl —— 无损状态空间爬虫

用法: node bin/crawler.mjs <URL> [options]
  -o, --out <dir>        输出目录（默认 ./.ui-audit）
  --max <n>              最多点击的安全控件数（默认 6）
  -e, --executable <path> 自定义 Chromium 可执行文件
  -h, --help             帮助
`);
    return;
  }
  if (!o.url) { process.stderr.write('[ui-crawl] 缺少目标 URL\n'); process.exit(1); }
  const target = /^[a-z]+:\/\//i.test(o.url) ? o.url : pathToFileURL(resolve(o.url)).href;

  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch (_) { process.stderr.write('[ui-crawl] 依赖缺失：请先 npm install\n'); process.exit(1); }

  const outDir = resolve(o.out);
  const browser = await chromium.launch({ headless: true, executablePath: o.executable || undefined });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
    try { await page.waitForLoadState('networkidle', { timeout: 5000 }); } catch (_) { /* 忽略 */ }
    await page.waitForTimeout(400);
    const result = await exploreStates(page, { outDir, target, maxClicks: o.max });
    const jsonPath = join(outDir, 'crawl.json');
    await writeFile(jsonPath, JSON.stringify(result, null, 2), 'utf8');
    process.stdout.write(`[ui-crawl] 已探索 ${result.explored} 个新状态，跳过破坏性控件 ${result.skippedDestructive.length} 个\n`);
    process.stdout.write(`[ui-crawl] 结果: ${jsonPath}\n`);
    await ctx.close();
  } finally {
    await browser.close();
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  cliMain().catch((err) => { process.stderr.write(`[ui-crawl] 致命错误: ${err && err.stack ? err.stack : err}\n`); process.exit(1); });
}
