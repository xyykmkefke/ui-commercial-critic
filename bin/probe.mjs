#!/usr/bin/env node
/**
 * ui-probe —— 商业级前端 UI/UX 实证取证探针
 * ------------------------------------------------------------------
 * 设计目标：用 Playwright 无头浏览器的"确定性测量"替代 AI 的"看图幻觉"。
 * 本脚本只做只读观测与内存态注入，绝不修改任何项目源码。
 *
 * 五大能力：
 *   1. 多视口 + 冷启动首帧抓拍（domcontentloaded 瞬间）
 *   2. 运行时性能 & 物理适配（CLS / Long Tasks / 安全区 / 键盘 / 手势）
 *   3. 客观 DOM 几何量化（触控热区 / 横向溢出 / 顶部控制区 / 原生控件 / 字阶）
 *   4. 内存破坏性压测（超长文本 / 无图降级 / 空状态），截图留证
 *   5. 结构化 telemetry.json + 控制台摘要，供 Agent 直接读取引用
 *
 * 用法： node bin/probe.mjs <URL> [options]
 *   node bin/probe.mjs http://localhost:4173/#/live
 *   node bin/probe.mjs file:///path/to/index.html --out ./audit
 */

import { resolve, join, basename, dirname, extname, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdir, writeFile, stat, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import process from 'node:process';
import { exploreStates } from './crawler.mjs';

const VERSION = '5.3.0';
const DEFAULT_OUT = './.ui-audit';
const NAV_TIMEOUT = 30_000;
const FIXED_TIME = new Date('2026-06-15T12:00:00.000Z');

/** 中位数：长任务改三次冷启动 p50(max)，消除单次 51–94ms 噪声。 */
function median(values) {
  const nums = (values || []).filter((n) => typeof n === 'number' && Number.isFinite(n)).slice().sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

/**
 * 零依赖静态服务器：v4.1 起本地目标不再用 file://（避免 indexedDB/模块/安全策略受限）。
 * 返回 { url, close }；调用方在结束后 close()。
 */
async function startStaticServer(localPath) {
  const st = await stat(localPath);
  const isDir = st.isDirectory();
  const root = isDir ? localPath : dirname(localPath);
  const entry = isDir ? 'index.html' : basename(localPath);
  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(u.pathname);
      if (rel === '/' || rel === '') rel = '/' + entry;
      const rootAbs = resolve(root);
      const fp = resolve(join(rootAbs, '.' + rel));
      if (fp !== rootAbs && !fp.startsWith(rootAbs + sep)) { res.writeHead(403); res.end('forbidden'); return; }
      const data = await readFile(fp);
      res.writeHead(200, { 'Content-Type': MIME[extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/${entry ? encodeURIComponent(entry) : ''}`;
  return { url, close: () => new Promise((r) => server.close(r)) };
}

let VIEWPORTS = [
  { key: '02-mobile-390', label: 'mobile-390', width: 390, height: 844, dpr: 2, isMobile: true, hasTouch: true },
  { key: '03-narrow-320', label: 'narrow-320', width: 320, height: 568, dpr: 2, isMobile: true, hasTouch: true },
  { key: '04-desktop-1440', label: 'desktop-1440', width: 1440, height: 900, dpr: 1, isMobile: false, hasTouch: false },
];

/* ------------------------------------------------------------------ */
/* CLI 解析与帮助                                                       */
/* ------------------------------------------------------------------ */

function printHelp() {
  process.stdout.write(`ui-probe v${VERSION} —— 商业级前端 UI/UX 实证取证探针

用法:
  node bin/probe.mjs <URL> [options]

参数:
  <URL>                 目标地址，支持 http(s)://、本地文件路径或目录
                        本地目标会自动启动临时静态 http 服务（不再直接用 file://）
                        例: http://localhost:4173/#/live
                        例: ./dist  （目录，自动挂载并打开 index.html）

选项:
  -o, --out <dir>       输出目录，默认 ./.ui-audit
  -t, --timeout <ms>    单次导航超时，默认 ${NAV_TIMEOUT}ms
  -e, --executable <path> 自定义 Chromium 可执行文件（默认用 Playwright 自带）
  --project-dir <path>   目标项目源码目录（记录到 telemetry.meta，供静态审计对照）
  --color-scheme <v>     模拟系统配色：light | dark（默认不注入）
  --reduced-motion <v>   模拟减弱动效：reduce | no-preference
  --forced-colors <v>    模拟高对比度模式：active | none
  --seed <file.json>     状态种子：先写入 localStorage/indexedDB/js 再 reload（真实业务态）
  --tag <name>           输出子目录名与报告标签，用于多组合并行取证（如 dark-seeded）
  --vh <px>              覆盖 390 视口的高度，模拟地址栏展开后的真实可视高度（建议 650/700）
  --cpu-throttle <n>     真实设备 CPU 降速倍率（如 4 ≈ 中端安卓）；经 CDP 施加于冷启动与全部视口
  --network <profile>    网络节流：slow4g | fast4g | 3g；经 CDP 施加于冷启动与全部视口
                         节流会放大超时，请同时传更大的 --timeout（如 60000）
  --save-baseline         将本次结果存为 .ui-audit/baseline/（含 network.har 录制）
  --verify                重构后验收：存至 after/，对比 baseline 生成 delta.json
  -h, --help              显示本帮助
  -v, --version           显示版本

输出文件 (写入 <out>):
  01-cold-start.png               domcontentloaded 瞬间首帧（抓冷启动空状态闪烁）
  02-mobile-390.png / -full.png   390×844 首屏 / 完整页（动画定格 + 时钟暂停）
  02b-mobile-som.png              Set-of-Mark 数字角标锚定图（缺陷引用 [SoM #N]）
  03-narrow-320.png / -full.png   320×568 首屏 / 完整页
  04-desktop-1440.png / -full.png 1440×900 首屏 / 完整页
  05-stress-zoom150.png           系统字体 150% 放大压测
  06-stress-overflow.png          超长文本 + 无图 + 2000 条克隆压测
  07-stress-empty.png             空状态压测
  state-{n}.png                   状态空间漫游中每个新 UI 状态的截图
  telemetry.json                  结构化指标（含 gateMetrics/somMap/axe/apca/aesthetics/pipeline/ergonomics/crawl）
  --verify 时追加: after/telemetry.json, delta.json, verify-side-by-side.png, verify-diff.png
`);
}

function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, timeout: NAV_TIMEOUT, executable: null, url: null, help: false, version: false, saveBaseline: false, verify: false, colorScheme: null, reducedMotion: null, forcedColors: null, seed: null, tag: null, cpuThrottle: null, network: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '-o' || a === '--out') opts.out = argv[++i];
    else if (a === '-t' || a === '--timeout') opts.timeout = Number(argv[++i]);
    else if (a === '-e' || a === '--executable') opts.executable = argv[++i];
    else if (a === '--cpu-throttle') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 1 || n > 20) throw new Error('--cpu-throttle 需要 1–20 之间的倍率（如 4）');
      opts.cpuThrottle = n === 1 ? null : n;
    } else if (a === '--network') {
      const v = argv[++i];
      if (!['slow4g', 'fast4g', '3g'].includes(v)) throw new Error(`--network 仅支持 slow4g | fast4g | 3g，收到: ${v}`);
      opts.network = v;
    } else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--project-dir') opts.projectDir = argv[++i];
    else if (a === '--color-scheme') opts.colorScheme = argv[++i];
    else if (a === '--reduced-motion') opts.reducedMotion = argv[++i];
    else if (a === '--forced-colors') opts.forcedColors = argv[++i];
    else if (a === '--seed') opts.seed = argv[++i];
    else if (a === '--tag') opts.tag = argv[++i];
    else if (a === '--vh') opts.vh = Number(argv[++i]);
    else if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
    else if (!opts.url) opts.url = a;
  }
  return opts;
}

/* ------------------------------------------------------------------ */
/* v5.2：系统偏好模拟 + 状态种子（场景注入）                             */
/* ------------------------------------------------------------------ */

/** 把 CLI 偏好归一化成 Playwright context 选项，只带显式声明的维度。 */
function contextPrefs(opts) {
  const p = {};
  if (opts.colorScheme) p.colorScheme = opts.colorScheme;
  if (opts.reducedMotion) p.reducedMotion = opts.reducedMotion;
  if (opts.forcedColors) p.forcedColors = opts.forcedColors;
  return p;
}

/**
 * 真实设备条件（v5.4）：网络档位 → CDP Network.emulateNetworkConditions 参数。
 * 量级参照 Chrome DevTools 预设，不追求逐字节对齐（吞吐单位为 bytes/s）。
 */
const NETWORK_PROFILES = {
  slow4g: { downloadThroughput: Math.round(400 * 1024 / 8), uploadThroughput: Math.round(400 * 1024 / 8), latency: 400 },
  fast4g: { downloadThroughput: Math.round(9 * 1024 * 1024 / 8), uploadThroughput: Math.round(1.5 * 1024 * 1024 / 8), latency: 150 },
  '3g': { downloadThroughput: Math.round(750 * 1024 / 8), uploadThroughput: Math.round(250 * 1024 / 8), latency: 100 },
};

/**
 * 在指定 page 上施加 CPU 降速 / 网络节流（CDP）。必须在 goto 之前调用，否则首屏不被节流。
 * 返回 CDP session（随 page 关闭自动释放）；未施加任何条件时返回 null。
 */
async function applyConditions(page, opts) {
  if (!opts || (!opts.cpuThrottle && !opts.network)) return null;
  let cdp;
  try { cdp = await page.context().newCDPSession(page); }
  catch (err) { process.stderr.write(`[ui-probe] CDP 会话创建失败（节流未生效）: ${err.message}\n`); return null; }
  try {
    if (opts.cpuThrottle) await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.cpuThrottle });
    if (opts.network) {
      const p = NETWORK_PROFILES[opts.network];
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: p.latency,
        downloadThroughput: p.downloadThroughput,
        uploadThroughput: p.uploadThroughput,
      });
    }
  } catch (err) {
    process.stderr.write(`[ui-probe] 节流施加失败: ${err.message}\n`);
  }
  return cdp;
}

async function loadSeed(seedPath) {
  if (!seedPath) return null;
  const abs = resolve(seedPath);
  const raw = await readFile(abs, 'utf8');
  const seed = JSON.parse(raw);
  seed.__path = abs;
  return seed;
}

/**
 * 在页面上下文内写入种子数据，然后由调用方 reload。
 * 支持 localStorage / sessionStorage / indexedDB / js(自定义异步函数体)。
 * js 字段形如 "(seed) => { ... }"，用于绕过 ORM 直接构造业务态。
 */
async function applySeed(page, seed) {
  if (!seed) return;
  await page.evaluate(async (s) => {
    if (s.localStorage) {
      for (const [k, v] of Object.entries(s.localStorage)) {
        localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
    }
    if (s.sessionStorage) {
      for (const [k, v] of Object.entries(s.sessionStorage)) {
        sessionStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
    }
    if (Array.isArray(s.indexedDB)) {
      for (const spec of s.indexedDB) {
        try {
          const db = await new Promise((res, rej) => {
            const req = spec.version ? indexedDB.open(spec.db, spec.version) : indexedDB.open(spec.db);
            req.onupgradeneeded = () => {
              const d = req.result;
              for (const st of spec.stores || []) {
                if (!d.objectStoreNames.contains(st.name)) {
                  d.createObjectStore(st.name, st.keyPath ? { keyPath: st.keyPath } : undefined);
                }
              }
            };
            req.onsuccess = () => res(req.result);
            req.onerror = () => rej(req.error);
            req.onblocked = () => rej(new Error('indexedDB blocked'));
          });
          for (const st of spec.stores || []) {
            if (!db.objectStoreNames.contains(st.name)) continue;
            await new Promise((res, rej) => {
              const tx = db.transaction(st.name, 'readwrite');
              const os = tx.objectStore(st.name);
              for (const row of st.rows || []) os.put(row);
              tx.oncomplete = () => res();
              tx.onerror = () => rej(tx.error);
              tx.onabort = () => rej(tx.error);
            });
          }
          db.close();
        } catch (_) { /* 版本冲突等场景静默跳过，由调用方决定是否视为失败 */ }
      }
    }
    if (s.js) {
      const fn = new Function(`return (${s.js});`)();
      if (typeof fn === 'function') await fn(s);
    }
  }, seed);
}

function normalizeUrl(raw) {  if (!raw) throw new Error('缺少目标 URL');
  if (/^[a-z]+:\/\//i.test(raw)) return raw;
  return pathToFileURL(resolve(raw)).href;
}

/**
 * v4.1：本地路径/目录/file:// 一律转成临时 http 服务地址（不再直接跑 file://）。
 * 远程 http(s) 原样返回。返回 { target, close }。
 */
async function resolveTarget(raw) {
  if (/^https?:\/\//i.test(raw)) return { target: raw, close: async () => {} };
  let localPath = raw;
  if (/^file:\/\//i.test(raw)) {
    try { localPath = fileURLToPath(raw); } catch (_) { /* 保留原值 */ }
  } else {
    localPath = resolve(raw);
  }
  try {
    const srv = await startStaticServer(localPath);
    return { target: srv.url, close: srv.close };
  } catch (e) {
    // 本地文件不存在时回退原 URL，让后续导航报明确错误
    return { target: /^[a-z]+:\/\//i.test(raw) ? raw : normalizeUrl(raw), close: async () => {} };
  }
}

/* ------------------------------------------------------------------ */
/* 注入到浏览器上下文的采集器（在导航前注册，捕获首帧性能事件）            */
/* ------------------------------------------------------------------ */

function installObservers() {
  const S = {
    cls: 0,
    clsShifts: [],
    longTasks: [],
    interactionCls: 0,
    capturingInteractions: false,
  };
  window.__uiAudit = S;

  try {
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        S.cls += entry.value;
        S.clsShifts.push({
          value: +entry.value.toFixed(5),
          startTime: Math.round(entry.startTime),
          sources: (entry.sources || []).slice(0, 3).map((src) => ({
            selector: src.node ? `${src.node.tagName?.toLowerCase() || ''}${src.node.id ? '#' + src.node.id : ''}` : 'unknown',
            previousRect: src.previousRect ? [src.previousRect.x, src.previousRect.y, src.previousRect.width, src.previousRect.height].map(Math.round) : null,
          })),
        });
        if (S.capturingInteractions) S.interactionCls += entry.value;
      }
    });
    po.observe({ type: 'layout-shift', buffered: true });
  } catch (_) { /* 浏览器不支持则跳过 */ }

  try {
    const lo = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        S.longTasks.push({ duration: Math.round(entry.duration), startTime: Math.round(entry.startTime) });
      }
    });
    lo.observe({ type: 'longtask', buffered: true });
  } catch (_) { /* 浏览器不支持则跳过 */ }
}

/* ------------------------------------------------------------------ */
/* 浏览器内 DOM 几何 / 控件量化采集                                     */
/* ------------------------------------------------------------------ */

function collectDomMetrics() {
  const out = {};

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let cur = el;
    while (cur && cur !== document.documentElement && parts.length < 5) {
      let seg = cur.tagName ? cur.tagName.toLowerCase() : '?';
      if (cur.id) { seg += '#' + cur.id; parts.unshift(seg); break; }
      const c = typeof cur.className === 'string' ? cur.className.trim().split(/\s+/).slice(0, 2).map((x) => '.' + x).join('') : '';
      parts.unshift(seg + c);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function labelOf(el) {
    return (el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  }

  // ---- 3. 触控热区 ----
  const clickable = Array.from(document.querySelectorAll('button, a, input, select, [role="button"]'));
  const small = [];
  const noTransition = [];
  for (const el of clickable) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue; // 隐藏元素不计
    const w = Math.round(r.width);
    const h = Math.round(r.height);
    const item = { tag: el.tagName.toLowerCase(), selector: cssPath(el), text: labelOf(el), width: w, height: h };
    if (w < 44 || h < 44) small.push(item);
    const cs = getComputedStyle(el);
    const d = cs.transitionDuration || '';
    if (!d || d === '0s' || d.split(',').every((x) => parseFloat(x) === 0)) noTransition.push(item);
  }
  out.touchTargets = { total: clickable.length, under44: small.length, samples: small.slice(0, 12) };
  let runningAnimations = 0;
  try { runningAnimations = document.getAnimations().filter((a) => a.playState === 'running').length; } catch (_) { /* 老浏览器忽略 */ }
  out.transitions = {
    clickableTotal: clickable.length,
    noTransitionCount: noTransition.length,
    samples: noTransition.slice(0, 8),
    runningAnimationsAtMeasure: runningAnimations,
    note: 'noTransitionCount=声明态(getComputedStyle)；runningAnimations=测量瞬间运行态(getAnimations)，两者互补',
  };

  // ---- 3. 横向溢出 ----
  // v5.2：移动端 Chrome 遇到超宽内容会 shrink-to-fit（整体缩小），此时 innerWidth 被撑到
  // 内容宽度，scrollWidth === innerWidth，旧判据完全失效。改用 visualViewport.width（视觉视口）
  // 与 scale 一起判定：真溢出 = 内容宽 > 视觉宽，或页面被整体缩小（scale < 0.95）。
  const vv = window.visualViewport;
  const visualW = vv ? vv.width : window.innerWidth;
  const shrinkScale = vv ? +vv.scale.toFixed(3) : 1;
  out.overflow = {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    visualViewportWidth: +visualW.toFixed(1),
    shrinkScale,
    shrinkToFit: shrinkScale < 0.95,
    horizontalOverflow: document.documentElement.scrollWidth > visualW + 1 || shrinkScale < 0.95,
  };

  // ---- 3. 顶部控制区占视口比例 ----
  const vh = window.innerHeight;
  const topEls = Array.from(document.querySelectorAll('header, nav, [class*="filter"], [class*="toolbar"], [class*="control"], [class*="search"]'));
  let topBottom = 0;
  for (const el of topEls) {
    const r = el.getBoundingClientRect();
    if (r.top > vh * 0.5 || r.height <= 0 || r.width <= 0) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    // 只统计「顶部横向 chrome」：整屏高的固定侧栏导航（如 light-novel 的 spine-nav）、窄竖条不算顶部控制区
    if (r.height > vh * 0.5 || r.width <= 96) continue;
    topBottom = Math.max(topBottom, r.bottom);
  }
  out.topControlArea = {
    heightPx: Math.round(topBottom),
    viewportHeight: vh,
    percent: vh ? +((topBottom / vh) * 100).toFixed(1) : 0,
    over30Percent: vh ? topBottom / vh > 0.3 : false,
    // v5.6：交叉校验「主内容起点」。上面的 heightPx 靠 class 匹配（header/nav/filter/toolbar…），
    // 自定义命名的条（minebar / bulkbar / 榜单头）会被漏掉 —— bangumi 的 minebar 69px
    // 因此不算进顶栏，探针报 20% 而真实内容起点是 34.6%。这里直接量内容区第一个块的 top。
    contentTop: (() => {
      // 取「所有顶部条的最大 bottom」而不是某个容器：minebar / resultbar / bulkbar 这类
      // 自定义命名的条不在原来的 class 模糊匹配里，且 #grid 在空视图下高度不足会回退到 main。
      const SEL = 'header, #minebar, .minebar, #searchbar, .searchbar, .resultbar, .bulkbar, .edition, .chips, .chips-row,'
        + ' .header-bar, .controls-row, .sync-line, .header-search, .filterbar, .toolbar-row';
      let maxB = 0, from = null;
      for (const el of document.querySelectorAll(SEL)) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.height < 8 || r.bottom <= 0) continue;
        if (r.height > vh * 0.6) continue;      // 排除整页容器
        if (r.bottom > maxB) { maxB = r.bottom; from = (el.id || String(el.className || el.tagName)).split(/\s+/)[0].slice(0, 16); }
      }
      if (!maxB) return null;
      return { px: Math.round(maxB), percent: vh ? +((maxB / vh) * 100).toFixed(1) : 0, from };
    })(),
    navWrapped: (() => {
      const nav = document.querySelector('nav, header');
      if (!nav) return false;
      const style = getComputedStyle(nav);
      return style.flexWrap === 'wrap' && nav.scrollHeight > nav.clientHeight + 2;
    })(),
  };

  // ---- 3. 未重绘原生控件 ----
  // v5.2：只统计「此刻可见」的控件。折叠在筛选面板里、或 hidden 的 select 不构成视觉缺陷，
  // 却被旧实现一律计入，导致 galgame 这类"原生选择器只在面板展开时出现"的页面长期误报。
  const isVisible = (el) => el.offsetParent !== null && el.getBoundingClientRect().width > 0;
  const selects = Array.from(document.querySelectorAll('select')).filter(isVisible);
  const checks = Array.from(document.querySelectorAll('input[type="checkbox"]')).filter(isVisible);
  out.nativeControls = {
    selectTotal: selects.length,
    nativeSelect: selects.filter((el) => getComputedStyle(el).appearance !== 'none').length,
    checkboxTotal: checks.length,
    nativeCheckbox: checks.filter((el) => getComputedStyle(el).appearance !== 'none').length,
  };

  // ---- 3. 字号梯度（仅可见文本；排除 sr-only / hidden / 零尺寸元素）----
  const sizes = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length !== 0 || !(el.textContent || '').trim()) continue;
    if (el.closest('.sr-only, [hidden], [aria-hidden="true"]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    sizes.add(cs.fontSize);
  }
  out.fontSizes = Array.from(sizes).sort((a, b) => parseFloat(a) - parseFloat(b));

  // ---- 2. 安全区 / 键盘 / 手势 ----
  const vpMeta = document.querySelector('meta[name="viewport"]');
  const metaContent = vpMeta ? vpMeta.getAttribute('content') || '' : '';
  let cssText = '';
  try {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) cssText += rule.cssText + '\n';
    }
  } catch (_) { /* 跨域样式表读取受限时忽略 */ }

  const fixedBottom = Array.from(document.querySelectorAll('body *')).filter((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.position === 'fixed' && r.height > 0 && window.innerHeight - r.bottom < 80;
  }).map((el) => ({ selector: cssPath(el), bottomGap: Math.round(window.innerHeight - el.getBoundingClientRect().bottom) }));

  out.safeArea = {
    viewportFitCover: /viewport-fit\s*=\s*cover/i.test(metaContent),
    metaContent: metaContent || null,
    fixedBottomBars: fixedBottom,
    usesSafeInsetEnv: /env\(\s*safe-area-inset-/i.test(cssText),
  };
  let inlineJs = '';
  for (const s of document.querySelectorAll('script:not([src])')) inlineJs += (s.textContent || '') + '\n';
  out.keyboard = {
    visualViewportAvailable: typeof window.visualViewport !== 'undefined',
    cssKeyboardInset: /keyboard-inset-height|keyboard-inset/i.test(cssText),
    jsVisualViewportHook: typeof window.visualViewport !== 'undefined' && typeof window.visualViewport.addEventListener === 'function',
    scrollIntoViewHook: /scrollIntoView\s*\(/.test(inlineJs),
    note: '禁止用 setViewportSize 模拟键盘（iOS 键盘不改变 layout viewport，只缩小 visualViewport.height）。此处检测 visualViewport/CSS keyboard-inset/inline JS scrollIntoView；外链 JS 需结合源码人工确认',
  };

  const scrollers = Array.from(document.querySelectorAll('body *')).filter((el) => {
    const cs = getComputedStyle(el);
    return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1;
  }).map((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      selector: cssPath(el),
      left: Math.round(r.left),
      overscrollBehaviorX: cs.overscrollBehaviorX || 'auto',
      edgeGestureRisk: r.left <= 24 && cs.overscrollBehaviorX !== 'contain',
    };
  });
  out.horizontalScrollContainers = { total: scrollers.length, samples: scrollers.slice(0, 10), edgeGestureRiskCount: scrollers.filter((s) => s.edgeGestureRisk).length };

  // ---- 2. 对比度：alpha 合成 + 渐变人工复核（支持 rgb()/oklch()/color() 等 CSS Color 4）----
  // rgba() 背景或直接读取 backgroundColor 常返回 rgba(0,0,0,0)，必须沿祖先链合成有效背景。
  let __colorCtx = null;
  function parseColor(str) {
    if (!str) return null;
    const m = String(str).match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && !p.some((n) => Number.isNaN(n))) {
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      }
    }
    // 浏览器原生 canvas 兜底：准确解析 oklch() / oklab() / color(srgb ...) / color-mix()
    try {
      if (!__colorCtx) {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        __colorCtx = c.getContext('2d', { willReadFrequently: true });
      }
      if (!__colorCtx) return null;
      __colorCtx.clearRect(0, 0, 1, 1);
      __colorCtx.fillStyle = 'rgba(0,0,0,0)';
      __colorCtx.fillStyle = String(str);
      __colorCtx.fillRect(0, 0, 1, 1);
      const d = __colorCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: +(d[3] / 255).toFixed(4) };
    } catch (_) { return null; }
  }
  function over(fg, bg) {
    if (!fg) return bg;
    if (!bg) return fg;
    const a = Math.max(0, Math.min(1, fg.a));
    return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
  }
  function effectiveBg(el) {
    const layers = [];
    let cur = el;
    let gradientHit = false;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && /gradient/i.test(cs.backgroundImage)) gradientHit = true;
      const c = parseColor(cs.backgroundColor);
      if (c && c.a > 0) layers.push(c);
      cur = cur.parentElement;
    }
    const bodyBg = parseColor(getComputedStyle(document.body).backgroundColor);
    let base = bodyBg && bodyBg.a >= 1 ? bodyBg : { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base); // 由远及近合成
    return { color: base, gradientHit };
  }
  function lum(c) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }
  function ratio(a, b) {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  const contrast = { checked: 0, belowAA: 0, gradientManualReview: 0, samples: [], manualReviewSamples: [] };
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 0) continue; // 只测叶子文本节点
    const txt = (el.textContent || '').trim();
    if (!txt) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const fgRaw = parseColor(cs.color);
    if (!fgRaw) continue;
    const { color: bg, gradientHit } = effectiveBg(el);
    const fg = over(fgRaw, bg); // 文字自身 alpha 也参与合成
    const value = +ratio(fg, bg).toFixed(2);
    const fs = parseFloat(cs.fontSize) || 14;
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const min = fs >= 24 || (fs >= 18.66 && bold) ? 3 : 4.5;
    contrast.checked++;
    const entry = {
      selector: cssPath(el), text: txt.slice(0, 30), ratio: value, required: min,
      fontSize: fs, color: cs.color, effectiveBg: `rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})`,
    };
    if (gradientHit) {
      contrast.gradientManualReview++;
      if (contrast.manualReviewSamples.length < 6) contrast.manualReviewSamples.push(entry);
      continue; // 渐变背景无法静态定量，避免误报
    }
    if (value < min) {
      contrast.belowAA++;
      if (contrast.samples.length < 10) contrast.samples.push(entry);
    }
  }
  out.contrast = contrast;

  return out;
}

/* ------------------------------------------------------------------ */
/* v2.0 新增：SoM 视觉锚定 / 深度几何探针 / APCA 感知对比度               */
/* ------------------------------------------------------------------ */

/** 构建 Set-of-Mark 数字徽章覆盖层；返回 somMap，调用方截图后立即移除。 */
function buildSoM() {
  function pathOf(el) {
    const parts = [];
    let cur = el;
    while (cur && cur !== document.documentElement && parts.length < 5) {
      let seg = cur.tagName ? cur.tagName.toLowerCase() : '?';
      if (cur.id) { seg += '#' + cur.id; parts.unshift(seg); break; }
      const c = typeof cur.className === 'string' ? cur.className.trim().split(/\s+/).slice(0, 2).map((x) => '.' + x).join('') : '';
      parts.unshift(seg + c);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  const overlay = document.createElement('div');
  overlay.id = '__ui_som_overlay__';
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none',
  });
  const sel = 'button, a, input, select, [role="button"], [class*="card"], [class*="item"], li, article, h1, h2, h3';
  const somMap = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
    n++;
    const badge = document.createElement('div');
    badge.textContent = String(n);
    Object.assign(badge.style, {
      position: 'fixed',
      left: `${Math.max(0, r.left - 1)}px`,
      top: `${Math.max(0, r.top - 1)}px`,
      minWidth: '20px', height: '20px',
      display: 'grid', placeItems: 'center',
      background: '#ffd400', color: '#000',
      font: '700 12px/1 system-ui, sans-serif',
      border: '1px solid #000', borderRadius: '4px',
      boxShadow: '0 1px 4px rgba(0,0,0,.6)',
    });
    overlay.appendChild(badge);
    somMap.push({
      id: n,
      selector: pathOf(el),
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || el.getAttribute('aria-label') || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 40),
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
  }
  document.body.appendChild(overlay);
  return { somMap, count: n };
}

function removeSoM() {
  const el = document.getElementById('__ui_som_overlay__');
  if (el) el.remove();
}

/** 深度几何探针：遮挡命中、文本静默截断、对齐熵。 */
function collectDeepGeometry() {
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const clickable = Array.from(document.querySelectorAll('button, a, input, select, [role="button"]'));

  // 1) 真实点击命中：中心点 elementsFromPoint 顶层非目标即遮挡（跳过不可见/折叠 <details> 内元素）
  const isActuallyRendered = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0 || cs.pointerEvents === 'none') return false;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const closedDetails = el.closest('details:not([open])');
    if (closedDetails && !(el.tagName === 'SUMMARY' && el.parentElement === closedDetails)) return false;
    return true;
  };
  // v5.1：中心点必须落在祖先滚动/裁剪容器的可见区内；容器外被裁掉的部分不算遮挡。
  // 例：cyber-egg 的横向滚动分册条里，超出 viewbar 的 chip 中心落在右侧筛选按钮上，
  // 但用户横向滚动即可完整触达，不是物理遮挡。
  const clippedRect = (el) => {
    const r = el.getBoundingClientRect();
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      if (/(hidden|auto|scroll|clip)/.test(cs.overflowX + ' ' + cs.overflowY)) {
        const cr = cur.getBoundingClientRect();
        left = Math.max(left, cr.left); right = Math.min(right, cr.right);
        top = Math.max(top, cr.top); bottom = Math.min(bottom, cr.bottom);
      }
      cur = cur.parentElement;
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const occludedTargets = [];
  const scrollRemediableOcclusions = [];
  for (const el of clickable) {
    if (!isActuallyRendered(el)) continue;
    const r = clippedRect(el);
    if (r.width < 2 || r.height < 2) continue; // 完全被裁剪的控件不计
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) continue;
    const hits = document.elementsFromPoint(cx, cy);
    const top = hits[0];
    if (!top) {
      // v5.6：中心点命不中任何元素 —— mask / clip-path / pointer-events 把这块点击区挖掉了。
      // 之前这里是 `if (top && ...)`，top 为假就直接跳过，所以 galgame 菜单被 mask-image
      // 吃掉点击时探针一声不响（5 个入口点不到，全靠人工 elementFromPoint 才发现）。
      occludedTargets.push({
        selector: pathOf(el),
        text: (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 24),
        reason: 'no-hit',
        note: '中心点命不中任何元素（mask/clip-path/pointer-events 挖掉了点击区）',
      });
      continue;
    }
    if (top !== el && !el.contains(top) && !top.contains(el)) {
      // v5.1：固定/吸顶 chrome（底栏、页头）覆盖滚动内容中心时，若滚动即可让目标露出，
      // 不算物理遮挡（WCAG 2.4.11 的「可滚动到达」）；尝试滚动到视口中心后复测。
      const isFixedChrome = (node) => {
        let cur = node;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if (cs.position === 'fixed' || cs.position === 'sticky') return true;
          cur = cur.parentElement;
        }
        return false;
      };
      let scrollRemediable = false;
      if (isFixedChrome(top)) {
        const prevX = window.scrollX, prevY = window.scrollY;
        try {
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const rr = el.getBoundingClientRect();
          const hits2 = document.elementsFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2);
          const top2 = hits2[0];
          scrollRemediable = !!top2 && (top2 === el || el.contains(top2) || top2.contains(el));
        } catch (_) { /* 忽略 */ }
        window.scrollTo(prevX, prevY);
      }
      const item = {
        selector: pathOf(el),
        text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30),
        topHit: pathOf(top),
        badgeHint: '见 somMap 中同 selector 的 id',
      };
      if (scrollRemediable) { item.remedy = 'scrollIntoView'; scrollRemediableOcclusions.push(item); }
      else occludedTargets.push(item);
    }
  }

  // 2) 静默文本截断：溢出但未声明 ellipsis / line-clamp
  const unhandledTextOverflow = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 0) continue;
    const txt = (el.textContent || '').trim();
    if (!txt) continue;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    // v5.2：两类长期误报——
    // ① sr-only / 1px 视觉隐藏元素（屏幕阅读器播报用，如「2543 本 · 全部年份」）本就 clientW=1；
    // ② overflow:visible 时超出内容照常绘制，scrollHeight 溢出根本不是裁剪（字标、紧凑行高）。
    if (r.width <= 2 || r.height <= 2) continue;
    if (cs.overflow === 'visible' && cs.overflowY === 'visible') continue;
    const h = el.scrollWidth > el.clientWidth + 1;
    const v = el.scrollHeight > el.clientHeight + 1;
    if (!h && !v) continue;
    const ellipsis = cs.textOverflow === 'ellipsis';
    // v5.2：getPropertyValue('-webkit-line-clamp') 在无 clamp 时返回字符串 'none'（truthy），
    // 旧写法 `!!getPropertyValue(...)` 让「无 clamp」被当成「有 clamp」，
    // 于是所有硬裁剪都被判为"已处理"——文本硬裁剪判据长期恒为 0。
    const clampRaw = cs.getPropertyValue('-webkit-line-clamp');
    const clamp = (cs.webkitLineClamp && cs.webkitLineClamp !== 'none' && cs.webkitLineClamp !== 'auto')
      || (!!clampRaw && clampRaw !== 'none' && clampRaw !== 'auto');
    if (!ellipsis && !clamp) {
      unhandledTextOverflow.push({ selector: pathOf(el), text: txt.slice(0, 40), horizontal: h, vertical: v, scrollW: el.scrollWidth, clientW: el.clientWidth });
    }
  }

  // 2b) 短标签折行：≤12 字的按钮/链接/标签被挤成两行（横向空间不足的信号）
  const wrappedControls = [];
  // v5.2：只测「交互控件内部的叶子文本容器」。按钮里「? + <span>Aa</span>」这类"图标 + 文字"组合，
  // 两段文字基线本就不同，Range 会给出多个 top，被误判成折行（cs2 帮助按钮每次误报）；
  // 而 bangumi 的「＋想看」折行发生在 button 内的 span 上，所以要把叶子后代也纳入。
  const wrapTargets = new Set();
  for (const root of document.querySelectorAll('button, a, label, [role="button"], [role="tab"]')) {
    if (root.children.length === 0) wrapTargets.add(root);
    else for (const d of root.querySelectorAll('*')) if (d.children.length === 0) wrapTargets.add(d);
  }
  for (const el of wrapTargets) {
    const txt = (el.textContent || '').trim();
    // 只针对「短标签」：单字符（⋯/×）不可能折行；中文 7 字以上（书名、番剧标题）在窄栏里
    // 换行是正常排版，不是缺陷——galgame「祀月夭花～四月八日～」这类长标题曾被误报 33 次。
    if (!txt || txt.length < 2 || txt.length > 6) continue;
    const cs = getComputedStyle(el);
    if (cs.whiteSpace === 'nowrap') continue;
    // v5.2：竖排文本（writing-mode: vertical-*）每个字一个行盒，Range rects 的 top 天然互不相同，
    // 会被误判成"折行"。侧栏式竖排导航因此每次都被误报。
    if (cs.writingMode && cs.writingMode !== 'horizontal-tb') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const rng = document.createRange();
    rng.selectNodeContents(el);
    const tops = new Set(Array.from(rng.getClientRects()).map((x) => Math.round(x.top)));
    if (tops.size > 1) {
      wrappedControls.push({ selector: pathOf(el), text: txt.slice(0, 20), lines: tops.size, w: +r.width.toFixed(1), h: +r.height.toFixed(1) });
    }
  }

  // 3) 对齐熵：卡片左边缘一致性与非 4px 网格间距
  const cards = Array.from(document.querySelectorAll('[class*="card"], [class*="item"], li, article'))
    .filter((el) => el.getBoundingClientRect().width > 40);
  const xs = cards.map((el) => Math.round(el.getBoundingClientRect().left));
  const freq = {};
  xs.forEach((x) => { freq[x] = (freq[x] || 0) + 1; });
  const dominant = Object.entries(freq).sort((a, b) => b[1] - a[1])[0];
  const gaps = [];
  for (let i = 1; i < cards.length; i++) {
    const a = cards[i - 1].getBoundingClientRect(), b = cards[i].getBoundingClientRect();
    if (Math.abs(a.top - b.top) < 2) gaps.push(Math.round(b.left - a.right));
  }
  const alignmentEntropy = {
    cardCount: cards.length,
    distinctLeftX: Object.keys(freq).length,
    dominantLeftX: dominant ? +dominant[0] : null,
    alignedRatio: dominant && xs.length ? +((dominant[1] / xs.length).toFixed(2)) : null,
    offGridLeftCount: xs.filter((x) => x % 4 !== 0).length,
    offGridGapCount: gaps.filter((g) => g % 4 !== 0).length,
    gapSamples: gaps.slice(0, 10),
  };

  // v5.5：纵向可达性。此前整份探针只有横向溢出判据 —— 「按钮在可视区外点不到」这一行指标
  // 根本不存在，所以真机上沉到地址栏/手势条后面的按钮永远是「未检出」。
  // vvh 取 visualViewport.height（真机 = 视口 - 地址栏 - 工具栏 - 手势条），比 CSS 的 844 小 100px 上下。
  const vvh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const fixedOffscreen = [];
  const clippedOffscreen = [];
  const chainHasFixed = (el) => {
    let p = el;
    while (p && p !== document.documentElement) {
      if (getComputedStyle(p).position === 'fixed') return true;
      p = p.parentElement;
    }
    return false;
  };
  for (const el of document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])')) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
    if (r.bottom <= vvh + 1) continue;
    const item = {
      selector: pathOf(el),
      text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 20),
      top: +r.top.toFixed(1),
      bottom: +r.bottom.toFixed(1),
      viewportH: +vvh.toFixed(1),
      overflowPx: +(r.bottom - vvh).toFixed(1),
    };
    if (chainHasFixed(el)) {
      // 钉在视口上的元素滚不走 —— 底部被裁掉多少，就有多少点击区永远够不着
      if (r.top < vvh) fixedOffscreen.push(item);
    } else {
      // 流内元素：只要页面能把它滚进视口就可达。只有「页面总高都到不了它底部」
      // 且没有任何可滚祖先，才是被 overflow 容器裁掉、真的够不着。
      // 用这个口径，首屏下方（滚一下就看到）的卡片不会被误判成缺陷。
      const doc = document.documentElement;
      const pageCovers = doc.scrollHeight >= Math.round(r.bottom) + Math.round(doc.scrollTop) - 2;
      let scrollableAncestor = false;
      let p = el.parentElement;
      while (p && p !== doc) {
        const pcs = getComputedStyle(p);
        if (/(auto|scroll)/.test(pcs.overflowY) && p.scrollHeight > p.clientHeight + 1) { scrollableAncestor = true; break; }
        p = p.parentElement;
      }
      if (!pageCovers && !scrollableAncestor) clippedOffscreen.push(item);
    }
  }

  // v5.6：mask / clip-path 容器内含可点元素 → 点击可能被挖空。
  // 实测结论：elementsFromPoint 不参与 mask 的命中计算（mask 只在真实点击派发时生效），
  // 所以没法用几何判据精确判定；只能把这批容器标出来让人工复核。
  // 真实事故：galgame 窄屏菜单用 mask-image 做右缘渐隐，后 5 个入口点不到。
  const maskRisk = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    const maskVal = cs.maskImage && cs.maskImage !== 'none' ? cs.maskImage : (cs.webkitMaskImage && cs.webkitMaskImage !== 'none' ? cs.webkitMaskImage : '');
    const clipVal = cs.clipPath && cs.clipPath !== 'none' ? cs.clipPath : '';
    if (!maskVal && !clipVal) continue;
    const n = el.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])').length;
    if (n > 0) maskRisk.push({ selector: pathOf(el), kind: maskVal ? 'mask' : 'clip-path', value: String(maskVal || clipVal).slice(0, 48), interactive: n });
  }

  return { occludedTargets, scrollRemediableOcclusions, unhandledTextOverflow, wrappedControls, alignmentEntropy, maskRisk, verticalReach: { viewportH: +vvh.toFixed(1), fixedOffscreen, clippedOffscreen } };
}

/** 基于有效背景合成计算 APCA，按字号/字重给出 Lc 阈值。 */
function collectApca() {
  // APCA 0.98G-4g（内联在 evaluate 内，避免跨函数引用丢失）
  function apcaLc(txtRGB, bgRGB) {
    const mainTRC = 2.4, Rco = 0.2126729, Gco = 0.7151522, Bco = 0.0721750;
    const normBG = 0.56, normTXT = 0.57, revBG = 0.65, revTXT = 0.62;
    const blkThrs = 0.022, blkClmp = 1.414, loClip = 0.1, deltaYmin = 0.0005;
    const scaleBoW = 1.14, scaleWoB = 1.14, loBoWoffset = 0.027, loWoBoffset = 0.027;
    const lum = (rgb) => {
      // APCA 使用纯 2.4 幂律（无 WCAG 的线性小段与 +0.055 偏移）
      const f = (v) => Math.pow(v / 255, mainTRC);
      return Rco * f(rgb[0]) + Gco * f(rgb[1]) + Bco * f(rgb[2]);
    };
    let Ytxt = lum(txtRGB), Ybg = lum(bgRGB);
    // APCA 软黑钳位：Y + (blkThrs - Y)^blkClmp（不是 blkThrs - pow）
    if (Ytxt < blkThrs) Ytxt = Ytxt + Math.pow(blkThrs - Ytxt, blkClmp);
    if (Ybg < blkThrs) Ybg = Ybg + Math.pow(blkThrs - Ybg, blkClmp);
    const d = Ybg - Ytxt;
    if (Math.abs(d) < deltaYmin) return 0;
    let out;
    if (d > 0) {
      out = (Math.pow(Ybg, normBG) - Math.pow(Ytxt, normTXT)) * scaleBoW;
      if (out < loClip) return 0;
      out -= loBoWoffset;
    } else {
      out = (Math.pow(Ybg, revBG) - Math.pow(Ytxt, revTXT)) * scaleWoB;
      if (out > -loClip) return 0;
      out += loWoBoffset;
    }
    return +(out * 100).toFixed(1);
  }
  let __apcaColorCtx = null;
  function parseColor(str) {
    if (!str) return null;
    const m = String(str).match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && !p.some(Number.isNaN)) {
        return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
      }
    }
    try {
      if (!__apcaColorCtx) {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        __apcaColorCtx = c.getContext('2d', { willReadFrequently: true });
      }
      if (!__apcaColorCtx) return null;
      __apcaColorCtx.clearRect(0, 0, 1, 1);
      __apcaColorCtx.fillStyle = 'rgba(0,0,0,0)';
      __apcaColorCtx.fillStyle = String(str);
      __apcaColorCtx.fillRect(0, 0, 1, 1);
      const d = __apcaColorCtx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], +(d[3] / 255).toFixed(4)];
    } catch (_) { return null; }
  }
  function over(fg, bg) {
    if (!fg || !bg) return fg || bg;
    const a = Math.max(0, Math.min(1, fg[3]));
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  }
  function effectiveBg(el) {
    const layers = [];
    let cur = el, complex = false;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      // v4.1：渐变 / 背景图 / backdrop-filter 一律视为复杂背景，跳过数值硬报错
      if (cs.backgroundImage && cs.backgroundImage !== 'none') complex = true;
      if (cs.backdropFilter && cs.backdropFilter !== 'none') complex = true;
      const c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      cur = cur.parentElement;
    }
    const body = parseColor(getComputedStyle(document.body).backgroundColor);
    let base = body && body[3] >= 1 ? body : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return { rgb: base, complex };
  }

  const result = { checked: 0, belowThreshold: 0, severeBelow: 0, gradientManualReview: 0, complexBackground: 0, samples: [], complexSamples: [] };
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 0) continue;
    const txt = (el.textContent || '').trim();
    if (!txt) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const fg = parseColor(cs.color);
    if (!fg) continue;
    const { rgb: bg, complex } = effectiveBg(el);
    const lc = apcaLc(over(fg, bg), bg);
    const fs = parseFloat(cs.fontSize) || 14;
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const threshold = fs >= 24 || (fs >= 18.66 && bold) ? 45 : fs >= 18 ? 60 : 75;
    result.checked++;
    if (complex) {
      result.complexBackground++;
      result.gradientManualReview++;
      if (result.complexSamples.length < 8) result.complexSamples.push({ text: txt.slice(0, 30), lc, note: '复杂背景(渐变/图片/backdrop-filter)，需人工复核' });
      continue;
    }
    if (Math.abs(lc) < threshold) {
      result.belowThreshold++;
      // v5.2：APCA 的 75 是"正文最优"目标，几乎没有一个按 WCAG2 校色的主题能全量达标；
      // 把 45 以下（肉眼明显吃力）与 45–75（偏弱）分开，前者才阻断，后者只作信号。
      if (Math.abs(lc) < 45) result.severeBelow++;
      if (result.samples.length < 12) {
        result.samples.push({
          selector: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`,
          text: txt.slice(0, 30), lc, threshold, fontSize: fs,
          polarity: lc > 0 ? 'dark-on-light' : 'light-on-dark',
          fg: cs.color, bg: `rgb(${bg.map(Math.round).join(',')})`,
        });
      }
    }
  }
  return result;
}

/**
 * v5.1：WCAG 1.4.11 非文本对比度信号（仅提示，不阻断门禁）。
 * 量交互控件边框与内联图标的 stroke/fill 对其有效背景的 WCAG 对比度，阈值 3:1。
 * 注意：装饰性边框可能天然低于 3:1，因此只产信号与样本，由审计员结合语义判定。
 */
function collectNonTextContrast() {
  let ctx = window.__ncColorCtx;
  if (!ctx) {
    const c = document.createElement('canvas'); c.width = c.height = 1;
    ctx = c.getContext('2d', { willReadFrequently: true });
    window.__ncColorCtx = ctx;
  }
  function parseColor(str) {
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0,0,0,0)';
      ctx.fillStyle = String(str);
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], +(d[3] / 255).toFixed(4)];
    } catch (_) { return null; }
  }
  function over(fg, bg) {
    if (!fg || !bg) return fg || bg;
    const a = Math.max(0, Math.min(1, fg[3]));
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  }
  function lum(rgb) {
    const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  }
  function ratio(a, b) {
    const l1 = lum(a), l2 = lum(b);
    return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2);
  }
  function effectiveBg(el) {
    const layers = [];
    let cur = el, complex = false;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') complex = true;
      if (cs.backdropFilter && cs.backdropFilter !== 'none') complex = true;
      const c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      cur = cur.parentElement;
    }
    const body = parseColor(getComputedStyle(document.body).backgroundColor);
    let base = body && body[3] >= 1 ? body : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return { rgb: base, complex };
  }
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const SEL = 'button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])';
  const out = { checked: 0, below3to1: 0, complexManualReview: 0, samples: [] };
  for (const el of document.querySelectorAll(SEL)) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
    out.checked++;
    const { rgb: bg, complex } = effectiveBg(el);
    if (complex) { out.complexManualReview++; continue; }
    const candidates = [];
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      const w = parseFloat(cs[`border${side}Width`]) || 0;
      const style = cs[`border${side}Style`];
      if (w <= 0 || style === 'none') continue;
      const c = parseColor(cs[`border${side}Color`]);
      if (c && c[3] > 0) candidates.push({ kind: `border-${side.toLowerCase()}`, color: c, raw: cs[`border${side}Color`] });
    }
    for (const svg of el.querySelectorAll('svg')) {
      const scs = getComputedStyle(svg);
      const stroke = parseColor(scs.stroke);
      if (stroke && stroke[3] > 0 && (parseFloat(scs.strokeWidth) || 0) > 0) candidates.push({ kind: 'svg-stroke', color: stroke, raw: scs.stroke });
      const fill = parseColor(scs.fill);
      if (fill && fill[3] > 0 && scs.fill !== 'none') candidates.push({ kind: 'svg-fill', color: fill, raw: scs.fill });
    }
    const bad = candidates.filter((x) => ratio(over(x.color, bg), bg) < 3);
    if (bad.length) {
      out.below3to1++;
      if (out.samples.length < 12) {
        const x = bad[0];
        out.samples.push({
          selector: pathOf(el),
          text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 24),
          kind: x.kind, value: x.raw, bg: `rgb(${bg.map(Math.round).join(',')})`,
          contrast: ratio(over(x.color, bg), bg), threshold: 3,
        });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* v4.0：光学对齐 / 微排印 / 人机工学（热区拥挤、阅读顺序）               */
/* ------------------------------------------------------------------ */

function collectOpticalAndErgonomics() {
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const closedDetails = el.closest('details:not([open])');
    if (closedDetails && !(el.tagName === 'SUMMARY' && el.parentElement === closedDetails)) return false;
    return true;
  };

  // 1) 图标-文字垂直光学偏移（>1.5px 判未对齐）
  const iconTextMisalignments = [];
  for (const el of document.querySelectorAll('button, a, [role="button"], [class*="badge"], [class*="pill"], [class*="chip"], [class*="btn"]')) {
    if (!visible(el)) continue;
    const svg = el.querySelector('svg');
    if (!svg) continue;
    let textRect = null, textContent = '';
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent.trim()) {
        const range = document.createRange();
        range.selectNodeContents(n);
        const rr = range.getBoundingClientRect();
        if (rr.width > 0 && rr.height > 0) { textRect = rr; textContent = n.textContent.trim(); break; }
      }
    }
    if (!textRect) continue;
    const sr = svg.getBoundingClientRect();
    if (sr.width === 0 || sr.height === 0) continue;
    const iconCenterY = sr.top + sr.height / 2;
    const textCenterY = textRect.top + textRect.height / 2;
    const diff = Math.abs(iconCenterY - textCenterY);
    if (diff > 1.5) {
      iconTextMisalignments.push({
        selector: pathOf(el), text: textContent.slice(0, 24),
        offsetPx: +diff.toFixed(1), iconCenterY: +iconCenterY.toFixed(1), textCenterY: +textCenterY.toFixed(1),
      });
    }
  }

  // 2) 阅读行宽超标（估算字符数 > 75ch）
  const excessiveLineMeasures = [];
  for (const el of document.querySelectorAll('p, [class*="desc"], [class*="summary"], [class*="excerpt"], [class*="abstract"]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
    const ch = r.width / (fs * 0.5);
    if (ch > 75) excessiveLineMeasures.push({ selector: pathOf(el), estChars: Math.round(ch), width: Math.round(r.width), fontSize: fs });
  }

  // 3) 字号梯度熵（仅可见文本）
  const sizes = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length !== 0 || !(el.textContent || '').trim()) continue;
    if (el.closest('.sr-only, [hidden], [aria-hidden="true"]')) continue;
    const rr = el.getBoundingClientRect();
    if (rr.width < 2 || rr.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const fs = parseFloat(cs.fontSize);
    if (fs) sizes.add(fs);
  }
  const distinctFontSizes = sizes.size;

  // 4) 热区拥挤度（相邻可点击元素边缘间距 < 8px）
  // 按滚动/裁剪容器的可见矩形裁剪，避免把横向滚动容器里被裁掉的按钮算成与外部元素重叠
  const clippedRect = (el) => {
    const r = el.getBoundingClientRect();
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      if (/(hidden|auto|scroll|clip)/.test(cs.overflowX + ' ' + cs.overflowY)) {
        const cr = cur.getBoundingClientRect();
        left = Math.max(left, cr.left); right = Math.min(right, cr.right);
        top = Math.max(top, cr.top); bottom = Math.min(bottom, cr.bottom);
      }
      cur = cur.parentElement;
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const isFixedChrome = (el) => {
    let cur = el;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      if (cs.position === 'fixed' || cs.position === 'sticky') return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const clickables = Array.from(document.querySelectorAll('button, a, input, select, [role="button"]')).filter(visible);
  const crowdedTouchTargets = [];
  let fixedChromeOverlapCount = 0;
  for (let i = 0; i < clickables.length; i++) {
    for (let j = i + 1; j < clickables.length; j++) {
      const a = clickables[i], b = clickables[j];
      if (a.contains(b) || b.contains(a)) continue;
      // fixed/sticky chrome（底栏、页头）与滚动内容天然可能贴边且可滚动到达，
      // 不算误触拥挤；单独计数供审计引用（已知盲区口径）。
      if (isFixedChrome(a) || isFixedChrome(b)) { fixedChromeOverlapCount++; continue; }
      const ra = clippedRect(a), rb = clippedRect(b);
      if (ra.width < 2 || ra.height < 2 || rb.width < 2 || rb.height < 2) continue; // 完全被裁剪的不计
      const dx = Math.max(0, Math.max(ra.left - rb.right, rb.left - ra.right));
      const dy = Math.max(0, Math.max(ra.top - rb.bottom, rb.top - ra.bottom));
      const gap = Math.max(dx, dy);
      if (gap < 8) {
        crowdedTouchTargets.push({
          a: `${pathOf(a)}:${(a.textContent || a.getAttribute('aria-label') || '').trim().slice(0, 12)}`,
          b: `${pathOf(b)}:${(b.textContent || b.getAttribute('aria-label') || '').trim().slice(0, 12)}`,
          gapPx: +gap.toFixed(1),
        });
      }
    }
  }

  // 5) 视觉流与 DOM 顺序撕裂（Tab 顺序 vs 屏幕坐标，容差 12px）
  const focusables = Array.from(document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter(visible);
  let readingOrderViolations = 0;
  const readingOrderSamples = [];
  for (let i = 1; i < focusables.length; i++) {
    const a = focusables[i - 1].getBoundingClientRect(), b = focusables[i].getBoundingClientRect();
    const sameRow = Math.abs(a.top - b.top) <= 12;
    const wrong = sameRow ? (b.left < a.left - 12) : (b.top < a.top - 12);
    if (wrong) {
      readingOrderViolations++;
      if (readingOrderSamples.length < 6) readingOrderSamples.push({ prev: pathOf(focusables[i - 1]), next: pathOf(focusables[i]) });
    }
  }

  // 6) 内联文本链接小热区（软警告项）
  let inlineLinkSmall = 0;
  for (const a of document.querySelectorAll('a[href]')) {
    const cs = getComputedStyle(a);
    if (cs.display === 'inline') {
      const r = a.getBoundingClientRect();
      if (r.height < 44) inlineLinkSmall++;
    }
  }

  return {
    iconTextMisalignments: iconTextMisalignments.slice(0, 12),
    iconTextMisalignCount: iconTextMisalignments.length,
    excessiveLineMeasures: excessiveLineMeasures.slice(0, 8),
    excessiveLineMeasureCount: excessiveLineMeasures.length,
    distinctFontSizes,
    distinctFontSizesFlag: distinctFontSizes > 5,
    crowdedTouchTargets: crowdedTouchTargets.slice(0, 12),
    crowdedTouchTargetCount: crowdedTouchTargets.length,
    fixedChromeOverlapCount,
    readingOrderViolations,
    readingOrderSamples,
    inlineLinkSmall,
  };
}

/* ------------------------------------------------------------------ */
/* v3.0：计算美学量化 / 渲染管线审计 / 存储契约                          */
/* ------------------------------------------------------------------ */

/** 计算美学：格式塔接近性比率、垂直对齐轴数、视口留白率。 */
function collectAesthetics() {
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const vw = window.innerWidth, vh = window.innerHeight;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const closedDetails = el.closest('details:not([open])');
    if (closedDetails && !(el.tagName === 'SUMMARY' && el.parentElement === closedDetails)) return false;
    return true;
  };

  // ---- 1) 格式塔接近性比率 R_prox = d_outer / d_inner ----
  let bestGroup = null;
  for (const parent of document.querySelectorAll('body *')) {
    const kids = Array.from(parent.children).filter(visible);
    if (kids.length < 3) continue;
    const sig = (el) => el.tagName.toLowerCase() + '|' + (typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '');
    const groups = {};
    for (const k of kids) { const s = sig(k); (groups[s] = groups[s] || []).push(k); }
    for (const [s, arr] of Object.entries(groups)) {
      if (arr.length < 3) continue;
      const inView = arr.filter((el) => { const r = el.getBoundingClientRect(); return r.top < vh && r.bottom > 0; });
      if (inView.length < 3) continue;
      if (!bestGroup || inView.length > bestGroup.items.length) bestGroup = { sig: s, items: inView };
    }
  }
  let dInner = 0, dOuter = 0, proxRatio = null, proxFlag = null;
  if (bestGroup) {
    const items = bestGroup.items;
    const outerGaps = [];
    for (let i = 1; i < items.length; i++) {
      const a = items[i - 1].getBoundingClientRect(), b = items[i].getBoundingClientRect();
      const vert = Math.abs(a.left - b.left) < 4;
      const gap = vert ? b.top - a.bottom : b.left - a.right;
      if (gap >= 0 && gap < 200) outerGaps.push(gap);
    }
    dOuter = outerGaps.length ? outerGaps.reduce((s, x) => s + x, 0) / outerGaps.length : 0;
    const innerGaps = [];
    for (const item of items) {
      const kids = Array.from(item.children).filter(visible).map((el) => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      for (let i = 1; i < kids.length; i++) {
        const gap = kids[i].top - kids[i - 1].bottom;
        if (gap >= 0 && gap < 100) innerGaps.push(gap);
      }
    }
    dInner = innerGaps.length ? innerGaps.reduce((s, x) => s + x, 0) / innerGaps.length : 0;
    if (dInner > 0) {
      proxRatio = +(dOuter / dInner).toFixed(2);
      proxFlag = proxRatio < 1.75;
    }
  }

  // ---- 2) 垂直对齐轴熵值 ----
  // 只统计视口内、且落在祖先滚动/裁剪容器可见区的元素：
  // 横向滚动导航里已滚出视口的项不应制造假对齐轴。
  const axisVisibleRect = (el) => {
    const r = el.getBoundingClientRect();
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      if (/(hidden|auto|scroll|clip)/.test(cs.overflowX + ' ' + cs.overflowY)) {
        const cr = cur.getBoundingClientRect();
        left = Math.max(left, cr.left); right = Math.min(right, cr.right);
        top = Math.max(top, cr.top); bottom = Math.min(bottom, cr.bottom);
      }
      cur = cur.parentElement;
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const lefts = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = axisVisibleRect(el);
    if (r.width <= 16 || r.height <= 16) continue;
    if (r.top > vh || r.bottom < 0 || r.left > vw || r.right < 0) continue;
    if (!visible(el)) continue;
    lefts.push(r.left);
  }
  lefts.sort((a, b) => a - b);
  const axes = [];
  for (const x of lefts) {
    const last = axes[axes.length - 1];
    if (!last || Math.abs(x - last.center) > 2) axes.push({ center: x, count: 1 });
    else { last.center = (last.center * last.count + x) / (last.count + 1); last.count++; }
  }
  const majorAxes = axes.filter((a) => a.count >= 2).length;

  // ---- 3) 视口留白率 ----
  const step = 16;
  let total = 0, whitespace = 0;
  const bodyBg = getComputedStyle(document.body).backgroundColor || 'rgba(0, 0, 0, 0)';
  for (let y = 8; y < vh; y += step) {
    for (let x = 8; x < vw; x += step) {
      total++;
      const el = document.elementFromPoint(x, y);
      if (!el) { whitespace++; continue; }
      const tag = el.tagName.toLowerCase();
      const cs = getComputedStyle(el);
      const isInk = ['img', 'svg', 'canvas', 'video', 'input', 'button', 'select', 'textarea', 'a'].includes(tag)
        || ((el.textContent || '').trim().length > 0 && el.children.length === 0)
        || (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== bodyBg);
      if (!isInk) whitespace++;
    }
  }
  const whitespaceRatio = total ? +(whitespace / total).toFixed(3) : null;

  return {
    gestaltProximityRatio: proxRatio,
    dInner: +dInner.toFixed(1),
    dOuter: +dOuter.toFixed(1),
    proximityFlag: proxFlag,
    proximityGroup: bestGroup ? bestGroup.sig : null,
    alignmentAxesCount: majorAxes,
    alignmentRagged: majorAxes > 10,
    whitespaceRatio,
    whitespaceFlag: whitespaceRatio !== null && whitespaceRatio < 0.32,
  };
}

/** 渲染管线与 CSS 架构审计：非合成层过渡、z-index 战争、硬编码色值。 */
function collectPipelineAudit() {
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const layoutProps = new Set(['all', 'width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'padding']);

  // 1) 非合成层过渡（对布局属性做动画会触发高频重排）
  // 注意：transition-property 默认值就是 all，必须同时满足 transitionDuration > 0 才算真正声明了过渡
  const badTransitions = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    const durations = (cs.transitionDuration || '0s').split(',').map((s) => parseFloat(s) || 0);
    if (!durations.some((d) => d > 0)) continue;
    const props = (cs.transitionProperty || '').split(',').map((s) => s.trim()).filter(Boolean);
    const bad = props.filter((p) => layoutProps.has(p));
    if (bad.length) badTransitions.push({ selector: pathOf(el), properties: bad });
  }
  let ruleBadTransitions = 0;
  try {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (!rule.style) continue;
        const tp = rule.style.transitionProperty || '';
        const t = rule.style.transition || '';
        const text = tp + ' ' + t;
        if (/(^|[\s,])(all|width|height|top|left|margin|padding)([\s,]|$)/i.test(text) && /transition/i.test(rule.style.cssText)) ruleBadTransitions++;
      }
    }
  } catch (_) { /* 跨域样式表忽略 */ }

  // 2) z-index 战争：硬编码 z-index > 100
  const zWars = [];
  for (const el of document.querySelectorAll('body *')) {
    const z = parseInt(getComputedStyle(el).zIndex, 10);
    if (!Number.isNaN(z) && z > 100) zWars.push({ selector: pathOf(el), zIndex: z });
  }

  // 3) 硬编码色值（未绑定 var(--*) 的裸写 HEX/RGB/HSL，排除 :root 定义块）
  const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;
  let hardcoded = 0;
  const samples = [];
  try {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (!rule.style || !rule.selectorText) continue;
        if (/:root/.test(rule.selectorText)) continue;
        const matches = (rule.style.cssText || '').match(colorRe) || [];
        if (matches.length) {
          hardcoded += matches.length;
          if (samples.length < 8) samples.push({ selector: rule.selectorText.slice(0, 50), colors: matches.slice(0, 4) });
        }
      }
    }
  } catch (_) { /* 跨域样式表忽略 */ }
  for (const el of document.querySelectorAll('[style]')) {
    const matches = (el.getAttribute('style') || '').match(colorRe) || [];
    if (matches.length) {
      hardcoded += matches.length;
      if (samples.length < 8) samples.push({ selector: pathOf(el), colors: matches.slice(0, 4), inline: true });
    }
  }

  return {
    nonCompositedTransitions: { count: badTransitions.length, ruleCount: ruleBadTransitions, samples: badTransitions.slice(0, 10) },
    zIndexWars: { count: zWars.length, samples: zWars.slice(0, 10) },
    hardcodedColors: { count: hardcoded, samples },
  };
}

/** 存储契约：localStorage 键名 + IndexedDB 数据库名（用于 --verify 比对是否丢失）。 */
async function collectStorageKeys() {
  let ls = [];
  try { ls = Object.keys(localStorage); } catch (_) { /* 忽略 */ }
  let dbs = [];
  try {
    if (indexedDB.databases) {
      const list = await indexedDB.databases();
      dbs = list.map((d) => d.name).filter(Boolean);
    }
  } catch (_) { /* 忽略 */ }
  return { localStorageKeys: ls, indexedDB: dbs };
}

/** 页面数据态识别：content / empty / loading / unknown。
 *  空态或加载态下测得的控制区占比、卡片接近性等指标不代表真实内容页，
 *  记录此字段避免审计结论误读（不阻断，只提示）。 */
function detectDataState() {
  const text = (document.body.innerText || '').trim();
  // 空态文案需匹配「空状态短语」，不能用裸「暂无 / 没有 / 还没有」：
  // 内容页里番剧名「没有辣妹会对阿宅温柔!?」、无评分占位「暂无」都会误触发（bangumi 实测）。
  const emptyHint = /暂无(?:数据|内容|结果|记录|比赛|条目|项目|信息|收藏|匹配|可用|更多)|没有(?:找到|数据|记录|比赛|符合|结果|内容)|未找到|无数据|空空如也|还是空的|列表为空|数据为空|内容为空|empty|no\s+data|nothing here|还没有(?:比赛|记录|数据|内容|结果|收藏|任何)/i.test(text);
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0;
  };
  const skeleton = Array.from(document.querySelectorAll('[class*="skeleton"], [class*="boot-loading"], [class*="loading"], [aria-busy="true"]')).filter(isVisible).length;
  const items = Array.from(document.querySelectorAll(
    'main article, main li, main [class*="row"], [class*="match-row"], [class*="event-card"], [class*="team-card"], [class*="memo-card"], [class*="media-card"], [class*="list-card"], [class*="card"]'
  )).filter((el) => {
    if (!isVisible(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 40 && r.height >= 24;
  }).length;
  let state = 'content';
  if (items === 0 && skeleton > 0) state = 'loading';
  else if (items === 0 && emptyHint) state = 'empty';
  else if (items === 0) state = 'unknown';
  return { state, itemCount: items, skeletonCount: skeleton, emptyHint };
}

/* ------------------------------------------------------------------ */
/* v5.0 交互体验采集（移动端输入字号 / 状态播报 / skip link / 输入属性）    */
/* ------------------------------------------------------------------ */

/**
 * 拇指区分布（WCAG 2.5.7 / Material 3 / Apple HIG，参考信号，不阻断）。
 * 输入首屏内可点元素中心 y 坐标数组与视口高，按 y 三分段统计：
 *   top 0–25%、middle 25–75%、bottom 75–100%（视口外坐标忽略）。
 * 纯函数，便于在 Node 侧用假数据回归测试（probe 只负责采集 centers）。
 */
export function computeThumbZone(centers, viewportHeight) {
  const vh = Number(viewportHeight) || 0;
  const seg = { top: 0, middle: 0, bottom: 0 };
  const list = Array.isArray(centers) ? centers : [];
  for (const c of list) {
    if (typeof c !== 'number' || !Number.isFinite(c) || vh <= 0) continue;
    if (c < 0 || c > vh) continue; // 首屏外不计
    const frac = c / vh;
    if (frac < 0.25) seg.top++;
    else if (frac <= 0.75) seg.middle++;
    else seg.bottom++;
  }
  const total = seg.top + seg.middle + seg.bottom;
  const ratio = (n) => (total ? +(n / total).toFixed(3) : 0);
  const topRatio = ratio(seg.top);
  const topHeavy = total > 0 && topRatio > 0.6;
  return {
    total,
    top: seg.top, middle: seg.middle, bottom: seg.bottom,
    topRatio, middleRatio: ratio(seg.middle), bottomRatio: ratio(seg.bottom),
    topHeavy,
    hint: topHeavy ? '主操作集中在顶部（拇指区难触达），建议将主操作下移至中/下段' : null,
  };
}

function collectUxAudit() {
  function pathOf(el) {
    let seg = el.tagName ? el.tagName.toLowerCase() : '?';
    if (el.id) seg += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
    return seg;
  }
  const visible = (el) => {
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  // 1) 移动端输入控件字号 <16px → iOS Safari 聚焦时自动放大页面（Apple HIG / web.dev）
  // v5.2：只对「会唤起软键盘的文本类输入」判定。checkbox/radio 没有文字、聚焦也不放大，
  // 旧实现把它们的 14px 字号也算成 I02，导致任何含复选框的页面稳定误报 P1。
  const TEXTUAL = new Set(['', 'text', 'search', 'email', 'password', 'number', 'tel', 'url', 'date', 'datetime-local', 'month', 'week', 'time']);
  const fields = Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea'))
    .filter(visible)
    .filter((el) => el.tagName !== 'INPUT' || TEXTUAL.has((el.getAttribute('type') || 'text').toLowerCase()));
  const smallFont = [];
  for (const el of fields) {
    const fs = parseFloat(getComputedStyle(el).fontSize) || 0;
    if (fs > 0 && fs < 16) smallFont.push({ selector: pathOf(el), fontSize: +fs.toFixed(2), type: (el.getAttribute('type') || el.tagName).toLowerCase() });
  }

  // 2) 状态播报区域（WCAG 4.1.3 / N01）
  const ariaLiveCount = document.querySelectorAll('[aria-live], [role="status"], [role="alert"]').length;

  // 3) 跳过导航（WCAG 2.4.1）：只认 skip-link 语义（class/id/文案/锚点），不把「跳过」业务文案当信号
  const SKIP_RE = /skip[\s-]?link|skiplink|skip\s+to\s+(?:main|content)|跳到主(?:要)?内容|跳至正文|跳到[^\s]{0,8}列表|跳过导航|前往主(?:要)?内容/i;
  let skipLink = false;
  const focusables = Array.from(document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter(visible);
  const first = focusables[0];
  if (first) {
    const txt = (first.textContent || '').trim().slice(0, 40);
    const aria = first.getAttribute('aria-label') || '';
    const href = first.getAttribute('href') || '';
    const cls = typeof first.className === 'string' ? first.className : '';
    const id = first.id || '';
    if (SKIP_RE.test(`${txt} ${aria} ${href} ${cls} ${id}`) || /^#(main|content|grid|list|app)$/i.test(href)) skipLink = true;
  }
  if (!skipLink) {
    skipLink = Array.from(document.querySelectorAll('a[href^="#"], button')).some((a) => {
      const cls = typeof a.className === 'string' ? a.className : '';
      return /^#(main|content|grid|list|app)$/i.test(a.getAttribute('href') || '')
        || SKIP_RE.test(`${(a.textContent || '').trim().slice(0, 40)} ${a.getAttribute('aria-label') || ''} ${cls} ${a.id || ''}`);
    });
  }

  // 4) 输入属性覆盖（WCAG 1.3.5 / 移动键盘优化）
  const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(visible);
  const withInputmode = inputs.filter((el) => el.hasAttribute('inputmode')).length;
  const withAutocomplete = inputs.filter((el) => el.hasAttribute('autocomplete')).length;

  // 5) 拇指区可点元素中心 y（首屏内），交由 computeThumbZone 在 Node 侧分段
  const vh = window.innerHeight;
  const thumbCenters = [];
  for (const el of document.querySelectorAll('a[href], button, input, select, [role="button"]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const cy = r.top + r.height / 2;
    if (cy < 0 || cy > vh) continue;
    thumbCenters.push(+cy.toFixed(1));
  }

  return {
    inputCount: fields.length,
    inputFontSmallCount: smallFont.length,
    inputFontSmallSamples: smallFont.slice(0, 12),
    ariaLiveCount,
    skipLink,
    inputTotal: inputs.length,
    inputsWithInputmode: withInputmode,
    inputsWithAutocomplete: withAutocomplete,
    // 原始采集，主流程在 Node 侧用 computeThumbZone() 计算并落 telemetry.uxAudit.thumbZone
    thumbZoneRaw: { centers: thumbCenters, viewportHeight: vh },
  };
}

/* ------------------------------------------------------------------ */
/* v5.4：a11y 实效判据（aria-live 是否真的播报 / 浮层关闭后焦点是否归还）    */
/* ------------------------------------------------------------------ */

/**
 * aria-live 实效（WCAG 4.1.3）：不是数 aria-live 节点，而是「筛选后屏幕阅读器到底听到了没」。
 * 页面内一次性完成：找筛选控件 → 快照 → 触发一次非破坏性筛选 → 等 settle → 再快照 → 还原输入。
 * 判据：结果集确实变化 且 存在 live 区域 且 live 文本未变 → liveAnnounced=false（缺陷）；
 *       结果集没变（筛选未生效）→ applicable=false，绝不按缺陷计（防误判）。
 */
function collectA11yLive(opts) {
  const settleMs = Math.max(200, (opts && opts.settleMs) || 400);
  return new Promise((resolve) => {
    const LIVE_SEL = '[aria-live], [role="status"], [role="alert"]';
    const clip = (s, n) => (s || '').trim().replace(/\s+/g, ' ').slice(0, n || 120);
    const visible = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0;
    };
    // 播报区允许 sr-only（clip/1px 对屏幕阅读器可见），只排除真正不渲染的
    const liveEls = () => Array.from(document.querySelectorAll(LIVE_SEL)).filter((el) => {
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    const liveText = () => liveEls().map((el) => (el.textContent || '').trim().replace(/\s+/g, ' ')).join(' | ');

    // 结果集规模：取「同构子元素占比 ≥80% 的最大子容器」的子节点数（与 detectDataState 的启发式一致）
    // 记住命中的容器元素：筛选后结果可能只剩 1 条（同类容器 ≤1 子节点已不满足同构判定），
    // 直接重跑启发式会返回 0，把「5→1」误读成「5→0」，因此第二次只在同一容器上数可见子节点。
    let listEl = null;
    const visibleKids = (el) => Array.from(el.children).filter((k) => {
      const cs = getComputedStyle(k);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = k.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    function measureList() {
      let best = { count: 0, container: null, samples: [] };
      const cands = document.querySelectorAll('main, [role="list"], [class*="list"], [class*="grid"], [class*="items"], [class*="result"], [class*="ledger"], [class*="feed"], [class*="entries"], ul, ol, tbody');
      for (const el of cands) {
        const kids = visibleKids(el);
        if (kids.length < 2) continue;
        const tags = {};
        for (const k of kids) tags[k.tagName] = (tags[k.tagName] || 0) + 1;
        const same = Math.max.apply(null, Object.values(tags));
        if (same / kids.length < 0.8) continue;
        if (kids.length > best.count) {
          best = {
            count: kids.length,
            container: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''),
            samples: kids.slice(0, 8).map((k) => (k.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)),
          };
          listEl = el;
        }
      }
      return best;
    }
    // 第二次计数：优先沿用首次命中的容器（只数可见子节点，允许 0/1 条）
    function countItems() {
      if (listEl && document.contains(listEl)) return visibleKids(listEl).length;
      return measureList().count;
    }

    // 关键词：从现有条目文本里挑「出现次数最少」的汉字（最能真正缩小结果集），无汉字则取最短单词前 3 字符
    function pickKeyword() {
      const list = measureList();
      const texts = list.samples.slice();
      if (!texts.length) {
        for (const el of document.querySelectorAll('li, article, [class*="item"], [class*="card"], [class*="row"]')) {
          if (!visible(el)) continue;
          const t = (el.textContent || '').trim();
          if (t) { texts.push(t); if (texts.length >= 5) break; }
        }
      }
      const pool = texts.join(' ');
      const freq = {};
      for (const ch of pool) if (/[\u4e00-\u9fff]/.test(ch)) freq[ch] = (freq[ch] || 0) + 1;
      const cjk = Object.keys(freq).sort((a, b) => freq[a] - freq[b]);
      if (cjk.length) return cjk[0];
      const latin = (pool.match(/[A-Za-z][A-Za-z0-9]{1,}/g) || []).sort((a, b) => a.length - b.length)[0];
      if (latin) return latin.slice(0, 3);
      return 'a';
    }

    const controls = [];
    const push = (el) => { if (el && controls.indexOf(el) === -1) controls.push(el); };
    push(document.querySelector('input[type="search"]'));
    push(document.querySelector('[role="searchbox"]'));
    for (const el of document.querySelectorAll('input:not([type="hidden"])')) {
      const hint = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'), el.id].join(' ');
      if (/搜索|检索|查找|筛选|search|filter|query/i.test(hint)) push(el);
    }
    for (const el of document.querySelectorAll('select')) push(el);
    for (const el of document.querySelectorAll('[data-filter]')) push(el);

    const findCtrl = () => {
      for (const el of controls) {
        if (!visible(el) || el.disabled) continue;
        if (el.tagName === 'SELECT' && el.options.length < 2) continue;
        return el;
      }
      return null;
    };

    const labelOf = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].join(' ').replace(/\s+/g, ' ').trim();

    // 每块 live 区域单独快照：只认「结果型」区域的文本变化，避开 loading/toast 等无关播报的噪声
    const liveSnap = () => liveEls().map((el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      return {
        key: el.id || cls || el.tagName.toLowerCase(),
        preferred: /result|announce|count|播报/i.test(el.id + ' ' + cls),
        busy: el.getAttribute('aria-busy') === 'true' || !!el.closest('[aria-busy="true"]'),
        text: (el.textContent || '').trim().replace(/\s+/g, ' '),
      };
    });
    const announcedBetween = (b, a) => {
      if (!b.length) return null;
      const prefB = b.filter((x) => x.preferred);
      const prefA = a.filter((x) => x.preferred);
      if (prefB.length) {
        if (prefA.length !== prefB.length) return true;
        return prefB.some((x, i) => x.text !== prefA[i].text);
      }
      // 没有结果型区域时退回「任意非 busy 区域文本变化」
      return b.some((x, i) => !x.busy && x.text !== (a[i] || {}).text);
    };

    // 窄视口下筛选面板常折叠在抽屉里（如 light-novel-library 的 .search{display:none} + 「筛选」按钮）：
    // 先点开同容器/同类触发器，再判断控件是否可用，否则整条判据会被误报成「不适用」而永远测不着力。
    const expandCands = () => Array.from(document.querySelectorAll('button, [role="button"], summary, [aria-expanded]')).filter((el) => {
      if (!visible(el)) return false;
      const exp = el.getAttribute('aria-expanded');
      if (exp === 'true') return false;
      return exp === 'false' || /筛选|过滤|搜索|条件|展开|更多|filter|search|more|expand/i.test(labelOf(el));
    }).slice(0, 4);

    // 当前视图列表为空（如 bangumi 默认落在「我的番剧」且无收藏）时，先切到有内容的页签/清空筛选，
    // 否则「结果集不变」会被误读成「筛选未生效」。
    const contentCands = () => {
      const clear = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => visible(el) && /清除筛选|清空筛选|重置筛选|清除过滤|全部年份|clear filter|reset filter/i.test(labelOf(el)));
      const tabs = Array.from(document.querySelectorAll('[data-tab], [role="tab"], [aria-pressed]')).filter((el) => {
        if (!visible(el)) return false;
        if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true') return false;
        return !!(el.getAttribute('data-tab') || el.getAttribute('role') === 'tab' || el.getAttribute('aria-pressed') === 'false');
      });
      return clear.concat(tabs).slice(0, 4);
    };

    const notApplicable = (reason, extra) => resolve(Object.assign({
      applicable: false, triggered: false, reason,
      hasLiveRegion: liveEls().length > 0, resultChanged: false, before: null, after: null, liveAnnounced: null,
    }, extra || {}));

    // 关键词候选：最稀有的汉字（缩小最多）→ 中间条目里的二字词（命中更稳）→ 最短拉丁词
    const keywordCands = () => {
      const list = measureList();
      const texts = list.samples.slice();
      if (!texts.length) {
        for (const el of document.querySelectorAll('li, article, [class*="item"], [class*="card"], [class*="row"]')) {
          if (!visible(el)) continue;
          const t = (el.textContent || '').trim();
          if (t) { texts.push(t); if (texts.length >= 5) break; }
        }
      }
      const pool = texts.join(' ');
      const freq = {};
      for (const ch of pool) if (/[\u4e00-\u9fff]/.test(ch)) freq[ch] = (freq[ch] || 0) + 1;
      const out = Object.keys(freq).sort((a, b) => freq[a] - freq[b]).slice(0, 1);
      const mid = texts[Math.floor(texts.length / 2)] || '';
      const two = (mid.match(/[\u4e00-\u9fff]{2}/) || [])[0];
      if (two && out.indexOf(two) === -1) out.push(two);
      const latin = (pool.match(/[A-Za-z][A-Za-z0-9]{1,}/g) || []).sort((a, b) => a.length - b.length)[0];
      if (latin) out.push(latin.slice(0, 3));
      return out.length ? out : ['a'];
    };

    // 一次「有效筛选」不一定由第一个控件造成（如 ln 的 kind 全库同值、改了也 240→240）。
    // 因此把候选拆成 (控件 × 取值) 队列，逐个试到结果集真的变化为止；试完仍不变才算「不适用」。
    const buildAttempts = () => {
      const list = [];
      let used = 0;
      for (const el of controls) {
        if (!visible(el) || el.disabled) continue;
        if (el.tagName === 'SELECT') {
          if (el.options.length < 2) continue;
          if (++used > 3) break;
          const idxs = [];
          for (let i = 0; i < el.options.length && idxs.length < 3; i++) if (i !== el.selectedIndex) idxs.push(i);
          for (const i of idxs) list.push({ ctrl: el, optionIdx: i });
        } else {
          if (++used > 3) break;
          for (const kw of keywordCands()) list.push({ ctrl: el, keyword: kw });
        }
      }
      return list.slice(0, 6);
    };

    const attempt = (entries, i, prep) => {
      if (i >= entries.length) {
        return notApplicable(`筛选未生效（已试 ${entries.length} 个控件/取值，结果集均未变化，不作缺陷判定）`, { prep, tried: entries.length });
      }
      const entry = entries[i];
      const ctrl = entry.ctrl;
      if (!ctrl || !document.contains(ctrl) || !visible(ctrl)) return attempt(entries, i + 1, prep);
      const before = { liveRegionCount: liveEls().length, liveText: clip(liveText()), itemCount: measureList().count };
      const beforeSnap = liveSnap();
      const control = {
        tag: ctrl.tagName.toLowerCase(),
        type: (ctrl.getAttribute('type') || '').toLowerCase() || null,
        hint: clip(ctrl.getAttribute('placeholder') || ctrl.getAttribute('aria-label') || ctrl.getAttribute('name') || ctrl.id || '', 40) || null,
      };
      let keyword = entry.keyword || null;
      let restore = null;
      let origSelectIdx = null;
      try {
        if (ctrl.tagName === 'SELECT') {
          const idx = typeof entry.optionIdx === 'number' ? entry.optionIdx : (ctrl.selectedIndex === 1 ? 0 : 1);
          origSelectIdx = ctrl.selectedIndex;
          ctrl.selectedIndex = idx;
          keyword = ctrl.options[idx] ? clip(ctrl.options[idx].textContent, 20) : null;
          ctrl.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          keyword = entry.keyword || pickKeyword();
          const proto = ctrl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
          const setVal = (v) => { try { if (setter) setter.call(ctrl, v); else ctrl.value = v; } catch (_) { ctrl.value = v; } };
          // 直接 fill 在 React/Vue 受控组件上可能不触发监听：原生 setter + 补派发 input/change
          setVal(keyword);
          restore = () => { try { if (document.contains(ctrl)) { setVal(''); ctrl.dispatchEvent(new Event('input', { bubbles: true })); ctrl.dispatchEvent(new Event('change', { bubbles: true })); } } catch (_) { /* 忽略 */ } };
          try { ctrl.focus(); } catch (_) { /* 忽略 */ }
          ctrl.dispatchEvent(new Event('input', { bubbles: true }));
          ctrl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } catch (err) {
        return attempt(entries, i + 1, Object.assign({}, prep, { lastError: err && err.message }));
      }

      // 播报普遍是异步的（防抖 140ms + 节流 500ms，见 light-novel-library 的 announceResults）：
      // 固定等待 400ms 再快照会把「还没播」误判成「播报失效」。因此改成轮询——
      // 结果变了且已播报就立刻收尾；结果变了但还没播，继续等到 deadline 给节流留时间。
      const started = Date.now();
      const deadline = () => started + settleMs + 1200;
      const tick = () => {
        const afterSnap = liveSnap();
        const after = { liveRegionCount: liveEls().length, liveText: clip(liveText()), itemCount: countItems() };
        const resultChanged = after.itemCount !== before.itemCount;
        const announced = resultChanged && after.liveRegionCount ? announcedBetween(beforeSnap, afterSnap) : null;
        const elapsed = Date.now() - started;
        if (!resultChanged) {
          if (elapsed < settleMs + 400) return setTimeout(tick, 150);
          // 这次取值没改变结果集：还原后换下一个候选，绝不据此判缺陷
          if (restore) restore();
          if (origSelectIdx !== null && document.contains(ctrl)) {
            try { ctrl.selectedIndex = origSelectIdx; ctrl.dispatchEvent(new Event('change', { bubbles: true })); } catch (_) { /* 忽略 */ }
          }
          // 等上一次取值残留的播报/重渲染落定（应用侧节流常到 500ms），否则下一次 attempt 会把
          // 上一次的迟到播报当成本次已播报（假阳性）。
          return setTimeout(() => attempt(entries, i + 1, prep), 600);
        }
        if (announced !== true && Date.now() < deadline()) return setTimeout(tick, 150);
        let applicable = true, liveAnnounced = null, reason = null;
        if (!after.liveRegionCount) {
          liveAnnounced = null; // 没做播报 ≠ 播报失效；另作 P2 信号
        } else {
          liveAnnounced = announced;
        }
        if (restore) restore();
        resolve({
          applicable, triggered: true, reason, hasLiveRegion: after.liveRegionCount > 0, resultChanged,
          before: { liveText: before.liveText, itemCount: before.itemCount },
          after: { liveText: after.liveText, itemCount: after.itemCount },
          liveAnnounced, control, keyword, prep: Object.assign({}, prep, { tried: i + 1, waitedMs: Date.now() - started }),
        });
      };
      setTimeout(tick, settleMs);
    };

    // 列表为空 → 依次点「清空筛选 / 其他页签」，直到列表有内容（最多 4 次，每次留出渲染时间）
    const tryContent = (cands, i, done) => {
      if (measureList().count >= 2 || i >= cands.length) return done();
      const el = cands[i];
      if (!el || !document.contains(el) || !visible(el)) return tryContent(cands, i + 1, done);
      try { el.click(); } catch (_) { /* 忽略 */ }
      setTimeout(() => tryContent(cands, i + 1, done), 420);
    };

    const withContent = (prep) => {
      if (measureList().count >= 2) return attempt(buildAttempts(), 0, prep);
      tryContent(contentCands(), 0, () => {
        if (!findCtrl()) return notApplicable('筛选结果区为空且切不到有内容的视图（不适用）', { prep });
        attempt(buildAttempts(), 0, Object.assign({}, prep, { viewSwitched: true }));
      });
    };

    const tryExpand = (cands, i, done) => {
      if (i >= cands.length) return done(false);
      const el = cands[i];
      if (!document.contains(el) || !visible(el)) return tryExpand(cands, i + 1, done);
      try { el.click(); } catch (_) { /* 忽略 */ }
      setTimeout(() => {
        if (findCtrl()) return done(true);
        tryExpand(cands, i + 1, done);
      }, 350);
    };

    const ctrl0 = findCtrl();
    if (ctrl0) return withContent({ expanded: false, viewSwitched: false });
    tryExpand(expandCands(), 0, (expanded) => {
      if (findCtrl()) return withContent({ expanded, viewSwitched: false });
      notApplicable('页面无可见筛选/搜索控件（展开筛选面板后仍无，不适用）');
    });
  });
}

/**
 * 焦点归还（WCAG 2.4.3 / 2.1.2）：打开浮层 → Escape 关闭 → activeElement 是否回到触发元素。
 * applicable=false 的场景一律不判缺陷：找不到触发器、点击后没浮层、Esc 关不掉浮层（后者另由 crawl 判）。
 */
async function measureFocusReturn(page, opts = {}) {
  const out = { applicable: false, trigger: null, returned: null, activeAfter: null, reason: null, exitPath: null };
  const openWait = opts.cpuThrottle ? 500 : 300;
  const closeWait = opts.cpuThrottle ? 450 : 250;
  const DESTRUCTIVE = /删除|清空|重置|注销|退出|delete|clear|reset|remove|logout|submit/i;

  const overlayState = () => page.evaluate(() => {
    const SEL = '[role="dialog"], dialog[open], [aria-modal="true"], [popover]:popover-open, [class*="modal"], [class*="dialog"], [class*="popup"], [class*="overlay"], [class*="drawer"], [class*="sheet"], [class*="mask"]';
    const vis = (el) => {
      if (el.closest('[hidden], [inert]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 10 && r.height > 10;
    };
    const nodes = Array.from(document.querySelectorAll(SEL)).filter(vis);
    return { count: nodes.length, sample: nodes.length ? (nodes[0].textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40) : null };
  });

  try {
    const base = await overlayState();
    // v5.6：滚动锁基线。用户报「页面有时候无法滑动」——浮层打开时给 body 加 overflow:hidden，
    // 某条关闭路径漏了撤销，页面就永久不能滚。之前没有这个判据，只能靠人工脚本兜底。
    const lockSnapshot = () => page.evaluate(() => ({
      body: getComputedStyle(document.body).overflowY,
      html: getComputedStyle(document.documentElement).overflowY,
      cls: (typeof document.body.className === 'string' ? document.body.className : '').split(/\s+/).filter(Boolean).slice(0, 8).join(' '),
    }));
    out.lockBefore = await lockSnapshot();
    const cands = await page.evaluate((destructiveSource) => {
      const DESTRUCTIVE_RE = new RegExp(destructiveSource, 'i');
      const visible = (el) => {
        if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0;
      };
      const sels = ['[aria-haspopup="dialog"]', '[aria-haspopup="true"]', '[data-modal]', '[aria-expanded]'];
      const out = [];
      const seen = new Set();
      for (const s of sels) {
        for (const el of document.querySelectorAll(s)) {
          if (seen.has(el) || !visible(el)) continue;
          seen.add(el);
          if (/^(input|select|textarea)$/i.test(el.tagName)) continue;
          const label = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ');
          if (DESTRUCTIVE_RE.test(label)) continue;
          el.setAttribute('data-probe-focus-trigger', String(out.length));
          out.push({ idx: out.length, tag: el.tagName.toLowerCase(), text: label.slice(0, 30) });
          if (out.length >= 4) return out;
        }
      }
      return out;
    }, DESTRUCTIVE.source);

    for (const cand of cands.slice(0, 3)) {
      const clicked = await page.evaluate((idx) => {
        const el = document.querySelector(`[data-probe-focus-trigger="${idx}"]`);
        if (!el) return false;
        try { el.focus(); el.click(); } catch (_) { return false; }
        return true;
      }, cand.idx);
      if (!clicked) continue;
      await page.waitForTimeout(openWait);

      const opened = await overlayState();
      const expandedOpen = await page.evaluate((idx) => {
        const el = document.querySelector(`[data-probe-focus-trigger="${idx}"]`);
        return !!el && el.getAttribute('aria-expanded') === 'true';
      }, cand.idx);
      if (opened.count <= base.count && !expandedOpen) {
        // 点了没开浮层（折叠面板/纯导航）：换下一个候选，不算缺陷
        try { await page.keyboard.press('Escape'); } catch (_) { /* 忽略 */ }
        continue;
      }

      // v5.5：闭合路径。真机没有 Esc —— 只靠键盘能关的浮层，在手机上等于关不掉。
      // 判据：浮层内是否有点得到的关闭控件，或一张大到能点中的遮罩。两者都没有 → N03-NoExit。
      out.exitPath = await page.evaluate(() => {
        const vis = (el) => {
          if (!el || el.closest('[hidden], [inert]')) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        };
        const SEL = '[role="dialog"], dialog[open], [aria-modal="true"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="overlay"], [class*="drawer"], [class*="sheet"]';
        // 只有「覆盖式」浮层才需要独立的退出控件：内联折叠面板（点同一个 toggle 就能收起）
        // 不需要 × 按钮，否则会把正常的折叠筛选误判成「无退出按钮」。
        const isOverlay = (el) => {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed' || cs.position === 'absolute') return true;
          if (el.getAttribute('aria-modal') === 'true') return true;
          const par = el.parentElement;
          return !!(par && par.querySelector('[class*="mask"], [class*="backdrop"], [class*="scrim"]'));
        };
        const roots = Array.from(document.querySelectorAll(SEL)).filter(vis).filter(isOverlay);
        if (!roots.length) return { kind: 'inline' };
        for (const root of roots) {
          for (const btn of root.querySelectorAll('button, [role="button"], a[href], [aria-label]')) {
            if (!vis(btn)) continue;
            const t = (btn.textContent || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim().replace(/\s+/g, ' ');
            if (!t || t.length > 12) continue;
            if (/^(关闭|取消|收起|返回|完成|close|cancel|done|back|×|✕|x)$/i.test(t) || /关闭|收起|close/i.test(t)) {
              return { kind: 'button', label: t.slice(0, 12) };
            }
          }
        }
        const vv = window.visualViewport;
        const vw = vv ? vv.width : window.innerWidth;
        const vh = vv ? vv.height : window.innerHeight;
        for (const el of document.querySelectorAll('[class*="mask"], [class*="overlay"], [class*="backdrop"], [class*="scrim"], [data-mask]')) {
          if (!vis(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width * r.height >= vw * vh * 0.3) return { kind: 'mask', label: String(el.className || 'mask').slice(0, 20) };
        }
        return { kind: 'none' };
      });

      // v5.6：浮层本体是否越界。ln 的关闭按钮点不到，根因是面板 max-height 用了 100vh
      // （真机 844，可见 650），面板底部到 834，内部滚到底仍有 162px 在屏幕外。
      // 这条必须在「浮层打开态」量 —— 首页默认态的 verticalReach 看不到它。
      out.modalBox = await page.evaluate(() => {
        const vv = window.visualViewport;
        const vh = vv ? vv.height : window.innerHeight;
        const vis = (el) => {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 10 && r.height > 10;
        };
        const SEL = '[role="dialog"], dialog[open], [aria-modal="true"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="drawer"], [class*="sheet"]';
        const out = [];
        for (const el of document.querySelectorAll(SEL)) {
          // 排除页面根节点：galgame 的滚动锁给 body 挂了 sheet-open 类，
          // [class*="sheet"] 会命中 body 本身，高度等于整页（实测 44112px）→ 假报"浮层越界"。
          if (el === document.body || el === document.documentElement) continue;
          if (!vis(el)) continue;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          // 注意：不能按「高度超过视口」来排除 —— ln 的真实缺陷就是面板 824px vs 视口 650。
          // 只排除页面根节点即可（body 的高度就是整页，几十万像素）。
          if (r.bottom <= vh + 1) continue;
          out.push({
            selector: (el.id ? '#' + el.id : String(el.className || el.tagName).slice(0, 24)),
            bottom: +r.bottom.toFixed(1),
            viewportH: +vh.toFixed(1),
            overflowPx: +(r.bottom - vh).toFixed(1),
            scrollable: /(auto|scroll)/.test(cs.overflowY),
          });
        }
        return out;
      });

      await page.keyboard.press('Escape');
      await page.waitForTimeout(closeWait);
      let stillOpen = (await overlayState()).count > base.count;
      if (stillOpen) {
        // Esc 无效：尝试点关闭按钮 / 遮罩（关不掉的情况交给 crawl 判 N03-State，此处只记录）
        const closed = await page.evaluate(() => {
          const CLOSE_RE = /^(关闭|取消|close|cancel|×|✕|x)$/i;
          const scope = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="drawer"], [class*="sheet"]'));
          for (const root of scope) {
            for (const btn of root.querySelectorAll('button, [role="button"], a[href="#"]')) {
              const t = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
              if (CLOSE_RE.test(t)) { try { btn.click(); return true; } catch (_) { /* 忽略 */ } }
            }
          }
          return false;
        });
        if (closed) await page.waitForTimeout(closeWait);
        stillOpen = (await overlayState()).count > base.count;
      }

      const state = await page.evaluate((idx) => {
        const trig = document.querySelector(`[data-probe-focus-trigger="${idx}"]`);
        const active = document.activeElement;
        const isBody = !active || active === document.body || active === document.documentElement;
        let seg = active && active.tagName ? active.tagName.toLowerCase() : 'none';
        if (active && active.id) seg += '#' + active.id;
        else if (active && typeof active.className === 'string' && active.className.trim()) seg += '.' + active.className.trim().split(/\s+/)[0];
        const within = (node, root) => !!node && !!root && (node === root || root.contains(node));
        const returned = !!trig && !isBody && (within(active, trig) || within(active, trig.parentElement));
        return {
          isBody,
          activeAfter: seg,
          activeText: active ? (active.textContent || active.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 30) : null,
          returned,
        };
      }, cand.idx);

      out.applicable = true;
      out.trigger = `${cand.tag}:${cand.text}`;
      out.lockAfter = await lockSnapshot();
      if (stillOpen) {
        out.applicable = false;
        out.reason = 'Escape 与关闭按钮均未关闭浮层（交由 N03-State 判定，此处不计焦点缺陷）';
        out.returned = null;
        out.activeAfter = state.activeAfter;
      } else {
        out.returned = state.returned;
        out.activeAfter = state.isBody ? 'body' : `${state.activeAfter}${state.activeText ? ':' + state.activeText : ''}`;
      }
      // 收尾：清掉内存标记，避免污染后续采集
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('[data-probe-focus-trigger]')) el.removeAttribute('data-probe-focus-trigger');
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      });
      return out;
    }

    if (!out.applicable) out.reason = out.reason || '未找到可打开浮层的触发元素（不适用）';
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('[data-probe-focus-trigger]')) el.removeAttribute('data-probe-focus-trigger');
    });
    return out;
  } catch (err) {
    out.reason = `焦点归还测量异常: ${err && err.message}`;
    try {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('[data-probe-focus-trigger]')) el.removeAttribute('data-probe-focus-trigger');
      });
    } catch (_) { /* 忽略 */ }
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* 内存压测：超长文本 / 无图降级 / 空状态（不改源码，测完还原）            */
/* ------------------------------------------------------------------ */

function applyOverflowStress(opts) {
  const cloneTo = opts && opts.cloneTo ? opts.cloneTo : 0;
  const LONG = '这是一个用于压力测试的超长中英文混合标题SuperLongStressText用于验证截断与换行兜底机制是否撑破卡片布局边界';
  const store = { titles: [], images: [], list: null };

  const titleCandidates = Array.from(document.querySelectorAll('h1, h2, h3, [class*="title"], [class*="name"], [class*="name"] span'))
    .filter((el) => {
      if (el.closest('.sr-only, [hidden], [aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      const cs = getComputedStyle(el);
      if (cs.clip && cs.clip !== 'auto') return false;
      if (cs.clipPath && /inset\(50/.test(cs.clipPath)) return false;
      return true;
    });
  for (const el of titleCandidates.slice(0, 20)) {
    store.titles.push({ el, html: el.innerHTML });
    el.textContent = LONG;
  }
  for (const img of Array.from(document.querySelectorAll('img')).slice(0, 20)) {
    store.images.push({ el: img, src: img.getAttribute('src') });
    img.setAttribute('src', '__ui_probe_broken_path__/missing.png');
  }

  // v4.0：克隆列表项至 2000 条，测主线程 TBT / CLS（验证 content-visibility 与分批渲染）
  // 仅选【同构子元素】的列表容器（排除 main/body 这类页面级容器，避免把整页 section 克隆 2000 份）
  let cloned = 0;
  if (cloneTo > 0) {
    const containers = Array.from(document.querySelectorAll('[class*="list"], [class*="grid"], [class*="items"], ul, ol, tbody'))
      .filter((el) => {
        if (el.children.length < 2) return false;
        const tags = Array.from(el.children).map((c) => c.tagName);
        const first = tags[0];
        return tags.filter((t) => t === first).length / tags.length >= 0.8;
      });
    const list = containers.sort((a, b) => b.children.length - a.children.length)[0] || null;
    if (list) {
      const originals = Array.from(list.children);
      store.list = { el: list, count: originals.length };
      let i = 0;
      while (list.children.length < cloneTo && i < cloneTo * 2) {
        const src = originals[i % originals.length];
        list.appendChild(src.cloneNode(true));
        i++; cloned++;
      }
    }
  }
  window.__uiStressStore = store;

  // 判定截断与降级效果（line-clamp + overflow:hidden 的垂直裁剪属预期行为，不计为撑破）
  const clamp = store.titles.map(({ el }) => {
    const cs = getComputedStyle(el);
    const lc = cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp') || 'none';
    const hasClamp = lc !== 'none' && lc !== 'auto' && parseInt(lc, 10) > 0;
    const hasEllipsis = cs.textOverflow === 'ellipsis';
    const clipped = cs.overflow === 'hidden' || cs.overflowY === 'hidden' || cs.overflow === 'clip';
    const hBroken = el.scrollWidth > el.clientWidth + 2 && !(hasEllipsis && (cs.overflowX === 'hidden' || clipped));
    const vBroken = el.scrollHeight > el.clientHeight + 2 && !(hasClamp && clipped);
    return {
      selector: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''}`,
      lineClamp: lc,
      overflow: cs.overflow,
      broken: hBroken || vBroken,
    };
  });
  const imgFallback = store.images.map(({ el }) => ({
    complete: el.complete,
    naturalWidth: el.naturalWidth,
    hasOnerror: typeof el.onerror === 'function' || el.hasAttribute('onerror'),
    cssBackground: getComputedStyle(el).backgroundImage !== 'none',
  }));

  return {
    mutatedTitles: store.titles.length,
    mutatedImages: store.images.length,
    titlesWithLineClamp: clamp.filter((c) => c.lineClamp !== 'none' && c.lineClamp !== 'auto').length,
    titlesOverflowing: clamp.filter((c) => c.broken).length,
    imagesBroken: imgFallback.filter((i) => i.complete && i.naturalWidth === 0).length,
    imagesWithFallback: imgFallback.filter((i) => i.hasOnerror || i.cssBackground).length,
    clonedCount: cloned,
    samples: { clamp: clamp.slice(0, 6), images: imgFallback.slice(0, 6) },
  };
}

function restoreOverflowStress() {
  const s = window.__uiStressStore;
  if (!s) return;
  for (const { el, html } of s.titles) el.innerHTML = html;
  for (const { el, src } of s.images) { if (src === null) el.removeAttribute('src'); else el.setAttribute('src', src); }
  if (s.list && s.list.el) {
    const kids = Array.from(s.list.el.children);
    for (let i = s.list.count; i < kids.length; i++) kids[i].remove();
  }
  delete window.__uiStressStore;
}

function applyEmptyStress() {
  const containers = Array.from(document.querySelectorAll('main, [class*="list"], [class*="grid"], [class*="items"], ul, ol'));
  const target = containers.sort((a, b) => b.children.length - a.children.length)[0] || null;
  const store = { target, html: target ? target.innerHTML : null, display: target ? target.style.display : null };
  window.__uiEmptyStore = store;
  if (target) { target.innerHTML = ''; target.style.display = 'none'; }

  const bodyText = document.body.innerText || '';
  const emptyHint = /暂无(?:数据|内容|结果|记录|比赛|条目|项目|信息|收藏|匹配|可用|更多)|没有(?:找到|数据|记录|比赛|符合|结果|内容)|未找到|无数据|空空如也|还是空的|列表为空|数据为空|内容为空|empty|nothing here|no\s+data|还没有(?:比赛|记录|数据|内容|结果|收藏|任何)/i.test(bodyText);
  const emptyNodes = Array.from(document.querySelectorAll('[class*="empty"], [class*="placeholder"], [class*="skeleton"]')).length;
  return {
    targetSelector: target ? `${target.tagName.toLowerCase()}${target.className ? '.' + String(target.className).trim().split(/\s+/)[0] : ''}` : null,
    hidden: !!target,
    emptyHintVisible: emptyHint,
    emptyOrSkeletonNodes: emptyNodes,
    note: emptyHint || emptyNodes > 0 ? '检测到空状态/骨架提示' : '清空后未检测到任何空状态提示（N03/H04 风险）',
  };
}

function restoreEmptyStress() {
  const s = window.__uiEmptyStore;
  if (!s || !s.target) return;
  s.target.innerHTML = s.html;
  s.target.style.display = s.display;
  delete window.__uiEmptyStore;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/** 调用 @axe-core/playwright 执行 WCAG 2.2 AA 确定性扫描。 */
async function runAxe(page) {
  try {
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    const res = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    return {
      available: true,
      violationCount: res.violations.length,
      passCount: res.passes.length,
      incompleteCount: res.incomplete.length,
      violations: res.violations.slice(0, 20).map((v) => ({
        id: v.id, impact: v.impact, help: v.help,
        nodes: v.nodes.slice(0, 5).map((n) => ({ target: n.target, failureSummary: (n.failureSummary || '').slice(0, 200) })),
      })),
    };
  } catch (err) {
    return { available: false, reason: err.message, violationCount: null };
  }
}

/** 合成点击到下一帧渲染耗时（实验室交互帧延迟；避开破坏性按钮）。 */
async function measureInteractionPaint(page) {
  try {
    return await page.evaluate(() => new Promise((resolve) => {
      const DESTRUCTIVE = /删除|清空|重置|注销|退出|delete|clear|reset|remove|logout/i;
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'));
      const btn = candidates.find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const label = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '').trim();
        return !DESTRUCTIVE.test(label);
      });
      if (!btn) { resolve(null); return; }
      const t0 = performance.now();
      btn.click();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(+(performance.now() - t0).toFixed(2));
      }));
    }));
  } catch (_) { return null; }
}

/**
 * v5.1：真实 Tab 顺序采样（WCAG 2.4.3）。
 * 旧口径按 DOM 顺序比较坐标，roving tabindex / 网格会把「不可 Tab 到的兄弟节点」算成撕裂。
 * 本函数用真实 page.keyboard.press('Tab') 逐站采样 activeElement，再按视觉坐标比较：
 * 只统计浏览器实际会送达焦点的元素，天然跳过 tabindex=-1 / 隐藏 / disabled。
 */
async function sampleKeyboardTabOrder(page, maxTabs = 60) {
  const result = { method: 'keyboard-tab', sampled: 0, violations: 0, samples: [], sequence: [], truncated: false };
  try {
    await page.evaluate(() => { window.scrollTo(0, 0); document.body.focus?.(); });
    const seen = new Set();
    for (let i = 0; i < maxTabs; i++) {
      await page.keyboard.press('Tab');
      const item = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden') return null;
        let seg = el.tagName ? el.tagName.toLowerCase() : '?';
        if (el.id) seg += '#' + el.id;
        else if (typeof el.className === 'string' && el.className.trim()) seg += '.' + el.className.trim().split(/\s+/)[0];
        // 焦点会把横向滚动容器滚到目标：把祖先 scrollLeft/Top 加回坐标，
        // 否则「已过期 → 待复核」会因容器滚动被误判为视觉顺序倒退。
        let scrollLeft = 0, scrollTop = 0, fixedChrome = false, scrollKey = '';
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const pcs = getComputedStyle(cur);
          if (pcs.position === 'fixed' || pcs.position === 'sticky') fixedChrome = true;
          if (/(auto|scroll)/.test(pcs.overflowX)) {
            scrollLeft += cur.scrollLeft || 0;
            scrollKey += `${cur.tagName}.${cur.className || ''}|`;
          }
          if (/(auto|scroll)/.test(pcs.overflowY)) scrollTop += cur.scrollTop || 0;
          cur = cur.parentElement;
        }
        return {
          selector: seg,
          text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 16),
          x: r.left + window.scrollX, // 视口坐标：跨滚动容器比较必须用实际可见位置
          contentX: r.left + window.scrollX + scrollLeft, // 同一滚动容器内用内容坐标，避免焦点自动滚动误判
          y: r.top + window.scrollY + scrollTop,
          fixedChrome, scrollKey,
          width: r.width, height: r.height,
        };
      });
      if (!item) break;
      // 焦点循环回到首站 → 收束，避免无限 Tab
      const key = `${item.selector}|${item.text}|${Math.round(item.x)}|${Math.round(item.y)}`;
      if (seen.has(key)) break;
      seen.add(key);
      result.sequence.push(item);
      if (result.sequence.length >= 2) {
        const a = result.sequence[result.sequence.length - 2], b = item;
        // 固定底栏 / 吸顶页头与内容之间的「视觉顺序」不可比（底栏 DOM 在前、视觉在下），
        // 跳过这类跨 chrome 边界，避免把平台惯例判成 WCAG 2.4.3 撕裂。
        if (a.fixedChrome || b.fixedChrome) continue;
        const sameRow = Math.abs(a.y - b.y) <= 12;
        // 同一横向滚动容器里，焦点会把容器滚到目标：用内容坐标比；跨容器用视口坐标。
        const ax = a.scrollKey && a.scrollKey === b.scrollKey ? a.contentX : a.x;
        const bx = a.scrollKey && a.scrollKey === b.scrollKey ? b.contentX : b.x;
        const wrong = sameRow ? (bx < ax - 12) : (b.y < a.y - 12);
        if (wrong) {
          result.violations++;
          if (result.samples.length < 6) result.samples.push({ prev: `${a.selector}:${a.text}`, next: `${b.selector}:${b.text}`, prevY: Math.round(a.y), nextY: Math.round(b.y), prevX: Math.round(a.x), nextX: Math.round(b.x) });
        }
      }
    }
    result.sampled = result.sequence.length;
    result.truncated = result.sampled >= maxTabs;
    // 还原基态：Tab 后的焦点/滚动不得污染后续压测
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur?.(); });
  } catch (_) { /* 采样失败回退 DOM 序 */ }
  return result;
}

/** 从 telemetry 抽取用于前后对比的确定性指标。 */
function extractMetrics(t) {
  const g = t.geometry || {}, r = t.runtime || {}, p = perViewportSafe(t, 'mobile-390') || {};
  return {
    touchUnder44: g.touchTargets ? g.touchTargets.under44 : null,
    topControlPercent: g.topControlArea ? g.topControlArea.percent : null,
    horizontalOverflow: g.overflow ? g.overflow.horizontalOverflow : null,
    nativeSelect: g.nativeControls ? g.nativeControls.nativeSelect : null,
    contrastBelowAA: g.contrast ? g.contrast.belowAA : null,
    cls: r.cls ? r.cls.value : null,
    tbt: r.tbt ? r.tbt.value : null,
    axeViolations: p.axe ? p.axe.violationCount : null,
    apcaBelow: p.apca ? p.apca.belowThreshold : null,
    occluded: p.deep ? p.deep.occludedTargets.length : null,
    textOverflow: p.deep ? p.deep.unhandledTextOverflow.length : null,
  };
}
function perViewportSafe(t, key) {
  return t.perViewport && t.perViewport[key] ? t.perViewport[key] : null;
}

/** 生成左右拼接的 verify-comparison.png（用 Playwright 渲染两图，零图像库依赖，复用现有 browser）。 */
async function buildComparison(baselineDir, afterDir, outPath, executablePath, existingBrowser = null) {
  let browser = existingBrowser;
  let ownsBrowser = false;
  try {
    const { readFile } = await import('node:fs/promises');
    const img = async (dir) => {
      try { return 'data:image/png;base64,' + (await readFile(join(dir, '02-mobile-390.png'))).toString('base64'); }
      catch (_) { return ''; }
    };
    const a = await img(baselineDir), b = await img(afterDir);
    if (!a || !b) return false;
    if (!browser) {
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ headless: true, executablePath: executablePath || undefined });
      ownsBrowser = true;
    }
    const page = await browser.newPage({ viewport: { width: 820, height: 900 }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box}body{margin:0;background:#18181b;color:#f4f4f5;font:14px system-ui}
      .wrap{display:flex;gap:8px;padding:8px}.col{flex:1;min-width:0}
      h3{margin:0 0 6px;font-size:13px;font-weight:600}
      img{width:100%;display:block;border:1px solid #3f3f46;border-radius:6px}
    </style></head><body><div class="wrap">
      <div class="col"><h3>Baseline · 重构前</h3><img src="${a}"></div>
      <div class="col"><h3>After · 重构后</h3><img src="${b}"></div>
    </div></body></html>`);
    await page.waitForTimeout(250);
    await page.screenshot({ path: outPath, fullPage: true });
    await page.close();
    return true;
  } catch (_) { return false; }
  finally { if (ownsBrowser && browser) await browser.close(); }
}

/** 纯 JS 像素级回归差分（pngjs + pixelmatch），生成洋红高亮差异图。 */
async function runPixelDiff(baselineDir, afterDir, outDir) {
  try {
    const { readFile } = await import('node:fs/promises');
    const { PNG } = await import('pngjs');
    const { default: pixelmatch } = await import('pixelmatch');
    const a = PNG.sync.read(await readFile(join(baselineDir, '02-mobile-390.png')));
    const b = PNG.sync.read(await readFile(join(afterDir, '02-mobile-390.png')));
    const w = Math.max(a.width, b.width), h = Math.max(a.height, b.height);
    const pad = (img) => {
      if (img.width === w && img.height === h) return img;
      const out = new PNG({ width: w, height: h });
      PNG.bitblt(img, out, 0, 0, img.width, img.height, 0, 0);
      return out;
    };
    const A = pad(a), B = pad(b);
    const diff = new PNG({ width: w, height: h });
    const diffPixels = pixelmatch(A.data, B.data, diff.data, w, h, { threshold: 0.1, alpha: 0.1, diffColor: [255, 0, 255] });
    const diffPath = join(outDir, 'verify-diff.png');
    await writeFile(diffPath, PNG.sync.write(diff));
    return { pixelDiffPercent: +((diffPixels / (w * h)) * 100).toFixed(2), diffPixels, width: w, height: h, diffPath };
  } catch (err) {
    return { error: err.message };
  }
}

/** PWA 离线断网韧性：首次加载后切离线并重载，验证离线壳仍可渲染。 */
async function measureOffline(browser, target, timeout) {
  // 离线壳依赖 Service Worker，本上下文必须允许 SW（常规探针上下文仍 block 以避开旧缓存）
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  let offlineResilient = false, detail = '';
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
    try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch (_) { /* 忽略 */ }
    await page.waitForTimeout(300);
    // 等待 SW 就绪并接管页面（首次注册后需再加载一次才受控）
    let swReady = false;
    try {
      swReady = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return false;
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((r) => setTimeout(() => r(null), 3000)),
        ]);
        return !!reg;
      });
      if (swReady) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 });
        await page.waitForTimeout(400);
      }
    } catch (_) { /* 无 SW 继续按普通页面测试 */ }
    await ctx.setOffline(true);
    if (!swReady) {
      // v5.2：没有 Service Worker 的页面没有离线壳，setOffline 后 reload 必然 ERR_INTERNET_DISCONNECTED。
      // 这是判据不适用，不是产品缺陷——旧实现把它记成 false，等于给所有非 PWA 页面判了死刑。
      try { await ctx.close(); } catch (_) { /* 忽略 */ }
      return { offlineResilient: null, applicable: false, detail: '无 Service Worker，离线韧性不适用' };
    }
    let reloadOk = true;
    try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }); }
    catch (e) { reloadOk = false; detail = String(e.message || e).slice(0, 120).replace(/\s+/g, ' '); }
    if (reloadOk) {
      await page.waitForTimeout(400);
      const info = await page.evaluate(() => ({
        textLen: (document.body.innerText || '').trim().length,
        hasErrorPage: !!document.querySelector('#main-frame-error, .neterror') || /ERR_INTERNET_DISCONNECTED|ERR_FAILED/i.test(document.body.innerText || ''),
      }));
      offlineResilient = !info.hasErrorPage && info.textLen > 20;
      detail = `textLen=${info.textLen}, errorPage=${info.hasErrorPage}, sw=${swReady}`;
    }
  } catch (e) { detail = String(e.message || e).slice(0, 120).replace(/\s+/g, ' '); }
  try { await ctx.close(); } catch (_) { /* 忽略 */ }
  return { offlineResilient, detail };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[ui-probe] 参数错误: ${err.message}\n\n`);
    printHelp();
    process.exit(1);
  }
  if (opts.help) { printHelp(); return; }
  if (opts.version) { process.stdout.write(`ui-probe v${VERSION}\n`); return; }
  if (!opts.url) {
    process.stderr.write('[ui-probe] 错误: 缺少目标 URL。使用 --help 查看用法。\n');
    process.exit(1);
  }

  let target, serverClose = async () => {};
  try {
    const resolved = await resolveTarget(opts.url);
    target = resolved.target;
    serverClose = resolved.close;
  } catch (err) { process.stderr.write(`[ui-probe] 目标解析失败: ${err.message}\n`); process.exit(1); }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (_) {
    process.stderr.write('[ui-probe] 依赖缺失：未找到 playwright。请先执行 `npm install` 安装依赖。\n');
    process.exit(1);
  }

  const outDir = opts.tag ? join(resolve(opts.out), opts.tag) : resolve(opts.out);
  await mkdir(outDir, { recursive: true });
  let seed = null;
  try { seed = await loadSeed(opts.seed); }
  catch (err) { process.stderr.write(`[ui-probe] 种子加载失败: ${err.message}\n`); process.exit(1); }
  // v5.5：--vh 模拟「地址栏展开」后的真实可视高度（真机 844 的框实际只有 700 出头）
  if (opts.vh && Number.isFinite(opts.vh) && opts.vh > 200) {
    VIEWPORTS = VIEWPORTS.map((v) => (v.isMobile && v.width === 390 ? { ...v, height: opts.vh } : v));
  }
  const prefs = contextPrefs(opts);
  const shots = [];
  const perViewport = {};
  let browser;
  let offline = null;
  let coldStartLongTasks = [];
  let longTaskP50 = 0;

  try {
    browser = await chromium.launch({ headless: true, executablePath: opts.executable || undefined });

    // ---- 1. 冷启动首帧 + 3 次 p50(max) 长任务采样（移动端视口，DPR=2）----
    const coldCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
      ...prefs,
    });
    await coldCtx.addInitScript(installObservers);
    const coldPage = await coldCtx.newPage();
    // v5.4：冷启动也必须施加同样的设备条件，否则 TBT/首帧与视口内测量不可比
    await applyConditions(coldPage, opts);
    try {
      for (let i = 0; i < 3; i++) {
        if (i === 0) {
          await coldPage.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
          if (seed) {
            await applySeed(coldPage, seed);
            await coldPage.reload({ waitUntil: 'domcontentloaded', timeout: opts.timeout });
          }
        }
        else await coldPage.reload({ waitUntil: 'domcontentloaded', timeout: opts.timeout });
        if (i === 0) {
          await coldPage.screenshot({ path: join(outDir, '01-cold-start.png') });
          shots.push('01-cold-start.png');
        }
        await coldPage.waitForTimeout(350);
        const max = await coldPage.evaluate(() => {
          const S = window.__uiAudit || { longTasks: [] };
          return (S.longTasks || []).reduce((m, t) => Math.max(m, t.duration || 0), 0);
        });
        coldStartLongTasks.push(max);
      }
    } catch (err) {
      process.stderr.write(`[ui-probe] 冷启动抓拍失败: ${err.message}\n`);
    }
    await coldCtx.close();
    longTaskP50 = median(coldStartLongTasks);

    // ---- 1/2/3. 多视口截图 + 运行时采集 + 几何量化 ----
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.dpr,
        isMobile: vp.isMobile,
        hasTouch: vp.hasTouch,
        serviceWorkers: 'block',
        ...prefs,
      });
      await ctx.addInitScript(installObservers);
      const page = await ctx.newPage();
      // v5.4：CPU/网络节流必须在首帧导航之前施加
      await applyConditions(page, opts);
      // 节流下 networkidle 的判定窗口按倍率放宽（局部变量，不改 NAV_TIMEOUT 语义）
      const idleTimeout = opts.network ? 6000 * 3 : 6000;
      // v5.3：加载期致命错误。改一行内联脚本却忘了同步 CSP 哈希时，整页脚本被浏览器拒执行、
      // 页面白屏，但其余指标全是「0 处问题」——这是最难发现的一类故障（本轮真实踩到）。
      const loadErrors = [];
      const noteErr = (msg) => { if (loadErrors.length < 30) loadErrors.push(String(msg || '').replace(/\s+/g, ' ').slice(0, 300)); };
      page.on('pageerror', (e) => noteErr(`pageerror: ${e && e.message}`));
      page.on('console', (m) => { if (m.type() === 'error') noteErr(`console: ${m.text()}`); });
      try {
        // v4.1：Playwright 原生 clock，仅在截图瞬间暂停，避免冻结防抖/时间戳
        try { await page.clock.install({ time: FIXED_TIME }); } catch (_) { /* 旧版本忽略 */ }

        // v4.0 HAR 录制/回放（仅移动端主视口；本地静态服务同样适用）
        const harPath = join(outDir, 'baseline', 'network.har');
        if (vp.key === '02-mobile-390') {
          try {
            if (opts.saveBaseline) {
              await mkdir(dirname(harPath), { recursive: true });
              await page.routeFromHAR(harPath, { update: true, notFound: 'fallback' });
            } else if (opts.verify) {
              try {
                await stat(harPath);
                await page.routeFromHAR(harPath, { notFound: 'fallback' });
                // HAR 回放只用于数据/字体/图片等外部依赖：文档（含根路径 /）、CSS、JS 必须走真实网络。
                // 否则固定端口下 HAR 会用基线旧页面覆盖重构后的新页面，--verify 得到零差异。
                await page.route('**/*', (route) => {
                  const type = route.request().resourceType();
                  if (type === 'document' || type === 'stylesheet' || type === 'script') return route.continue();
                  return route.fallback();
                });
              } catch (_) { /* 无 HAR 跳过 */ }
            }
          } catch (_) { /* HAR 不可用时不影响主流程 */ }
        }

        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
        if (seed) {
          await applySeed(page, seed);
          await page.reload({ waitUntil: 'domcontentloaded', timeout: opts.timeout });
          await page.waitForTimeout(300);
        }
        try { await page.waitForLoadState('networkidle', { timeout: idleTimeout }); } catch (_) { /* 长连接应用忽略 */ }
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(500); // 等待渲染稳定
        // 加载期错误快照：只取「首次渲染完成前」的，压测/漫游阶段的错误另有 crawl.consoleErrors 记录
        const loadErrorsAtLoad = loadErrors.slice(0, 10);

        // v4.0：截图前定格动画 + 暂停时钟，消除 VRT 时间/动画噪音
        try { await page.clock.pauseAt(new Date('2026-06-15T12:00:05.000Z')); } catch (_) { /* 忽略 */ }
        let freezeHandle = null;
        try {
          freezeHandle = await page.addStyleTag({ content: '*{animation-play-state:paused !important;transition:none !important;caret-color:transparent !important;}' });
        } catch (_) { /* 忽略 */ }
        await page.screenshot({ path: join(outDir, `${vp.key}.png`) });
        if (freezeHandle) { try { await freezeHandle.evaluate((el) => el.remove()); } catch (_) { /* 忽略 */ } }
        try { await page.clock.resume(); } catch (_) { /* 忽略 */ }
        await page.screenshot({ path: join(outDir, `${vp.key}-full.png`), fullPage: true });
        shots.push(`${vp.key}.png`, `${vp.key}-full.png`);

        // 触发轻量交互以捕捉交互期 CLS
        await page.evaluate(() => { window.__uiAudit && (window.__uiAudit.capturingInteractions = true); });
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(250);
        await page.evaluate(() => { window.scrollTo(0, 0); window.__uiAudit && (window.__uiAudit.capturingInteractions = false); });

        const dom = await page.evaluate(collectDomMetrics);
        const perf = await page.evaluate(() => {
          const S = window.__uiAudit || { cls: 0, clsShifts: [], longTasks: [], interactionCls: 0 };
          const long = S.longTasks.slice().sort((a, b) => b.duration - a.duration);
          const tbt = long.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0);
          return {
            cls: {
              value: +S.cls.toFixed(5),
              threshold: 0.05,
              abnormal: S.cls > 0.05,
              interactionCls: +S.interactionCls.toFixed(5),
              shifts: S.clsShifts.slice(0, 12),
            },
            longTasks: { count: long.length, threshold: 50, max: long.length ? long[0].duration : 0, samples: long.slice(0, 8) },
            tbt: { value: Math.round(tbt), note: 'Total Blocking Time = Σ(长任务时长 - 50ms)' },
          };
        });
        perf.interactionPaintMs = await measureInteractionPaint(page);
        // measureInteractionPaint 会真实点击首个安全按钮，可能打开抽屉/弹窗或切换视图。
        // 主视口后续的 SoM/APCA/美学/人机工学/数据态必须在「初始基态」上采集，
        // 否则会把点击后才出现的控件（cyber-egg 实测：抽屉 tab 被算成相邻热区 gap=0）当成页面本身的问题。
        if (vp.key === '02-mobile-390' && typeof perf.interactionPaintMs === 'number') {
          try {
            await page.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
            try { await page.waitForLoadState('networkidle', { timeout: idleTimeout }); } catch (_) { /* 长连接应用忽略 */ }
            await page.evaluate(() => document.fonts && document.fonts.ready);
            await page.waitForTimeout(500);
          } catch (_) { /* 忽略，按当前状态继续 */ }
        }

        // v2.0/v3.0/v4.0：SoM 角标图 + 深度几何 + APCA + 美学 + 管线 + 光学/人机 + 存储契约（仅主移动端视口）
        let somMap = null, deep = null, apca = null, axe = null, aesthetics = null, pipeline = null, storageKeys = null, crawl = null, ergonomics = null, dataState = null, uxAudit = null, nonTextContrast = null, a11yLive = null, focusReturn = null;
        if (vp.key === '02-mobile-390') {
          const som = await page.evaluate(buildSoM);
          await page.screenshot({ path: join(outDir, '02b-mobile-som.png') });
          shots.push('02b-mobile-som.png');
          await page.evaluate(removeSoM);
          somMap = som.somMap;
          deep = await page.evaluate(collectDeepGeometry);
          apca = await page.evaluate(collectApca);
          axe = await runAxe(page);
          aesthetics = await page.evaluate(collectAesthetics);
          pipeline = await page.evaluate(collectPipelineAudit);
          ergonomics = await page.evaluate(collectOpticalAndErgonomics);
          // v5.1：用真实键盘 Tab 顺序覆盖 DOM 序口径，消除 roving tabindex / 网格误报
          const tabOrder = await sampleKeyboardTabOrder(page);
          ergonomics.domOrderReadingOrderViolations = ergonomics.readingOrderViolations;
          ergonomics.keyboardTabOrder = tabOrder;
          ergonomics.readingOrderViolations = tabOrder.sampled ? tabOrder.violations : ergonomics.readingOrderViolations;
          ergonomics.readingOrderSamples = tabOrder.sampled ? tabOrder.samples : ergonomics.readingOrderSamples;
          ergonomics.readingOrderMethod = tabOrder.sampled ? 'keyboard-tab' : 'dom-order-fallback';
          storageKeys = await page.evaluate(collectStorageKeys);
          dataState = await page.evaluate(detectDataState);
          uxAudit = await page.evaluate(collectUxAudit);
          if (uxAudit && uxAudit.thumbZoneRaw) {
            const raw = uxAudit.thumbZoneRaw;
            uxAudit.thumbZone = computeThumbZone(raw.centers, raw.viewportHeight);
            delete uxAudit.thumbZoneRaw;
          }
          nonTextContrast = await page.evaluate(collectNonTextContrast);
          // v5.4：a11y 实效——主视口采集之后、状态漫游（会重载）之前
          try {
            const settleMs = opts.cpuThrottle ? 400 * Math.min(3, Math.max(1, opts.cpuThrottle / 2)) : 400;
            a11yLive = await page.evaluate(collectA11yLive, { settleMs });
          } catch (err) { a11yLive = { applicable: false, reason: `aria-live 测量异常: ${err.message}` }; }
          try { focusReturn = await measureFocusReturn(page, opts); }
          catch (err) { focusReturn = { applicable: false, reason: `焦点归还测量异常: ${err.message}` }; }
          // v3.0：无损状态空间漫游（会重载页面，放在几何/压测之前）
          try {
            crawl = await exploreStates(page, { outDir, target, maxClicks: 6, timeout: opts.timeout });
            for (const st of crawl.states) if (st.screenshot) shots.push(st.screenshot);
          } catch (err) {
            crawl = { error: err.message };
          }
          // 漫游后回到基准态，供后续内存压测使用
          try {
            await page.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
            await page.waitForTimeout(300);
          } catch (_) { /* 忽略 */ }
        }
        perViewport[vp.label] = { viewport: `${vp.width}x${vp.height}@${vp.dpr}`, dom, perf, somMap, deep, apca, axe, aesthetics, pipeline, ergonomics, storageKeys, crawl, dataState, uxAudit, nonTextContrast, a11yLive, focusReturn, loadErrors: loadErrorsAtLoad };

        // ---- 4. 四象限韧性压测（仅主移动端视口执行，避免重复）----
        if (vp.key === '02-mobile-390') {
          // 4a. 系统字体 150% 放大（html font-size 24px），验证 rem 弹性与溢出
          await page.evaluate(() => {
            const s = document.createElement('style'); s.id = '__ui_zoom';
            s.textContent = 'html { font-size: 24px !important; }';
            document.head.appendChild(s);
          });
          await page.waitForTimeout(350);
          const zoom150 = await page.evaluate(() => ({
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          await page.screenshot({ path: join(outDir, '05-stress-zoom150.png'), fullPage: false });
          shots.push('05-stress-zoom150.png');
          await page.evaluate(() => { const s = document.getElementById('__ui_zoom'); if (s) s.remove(); });
          await page.waitForTimeout(150);

          // 4a-2. WCAG 1.4.12 文本间距弹性：注入行高/字距/词距/段距下限后是否溢出
          await page.evaluate(() => {
            const s = document.createElement('style'); s.id = '__ui_textspacing';
            s.textContent = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }';
            document.head.appendChild(s);
          });
          await page.waitForTimeout(300);
          const textSpacing = await page.evaluate(() => ({
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          await page.evaluate(() => { const s = document.getElementById('__ui_textspacing'); if (s) s.remove(); });
          await page.waitForTimeout(150);

          // 4b. 超长文本 + 失效图片 + 克隆至 2000 条，测 TBT/CLS
          const tbtBefore = await page.evaluate(() => {
            const S = window.__uiAudit || { longTasks: [], cls: 0 };
            return { tbt: Math.round(S.longTasks.reduce((s, t) => s + Math.max(0, t.duration - 50), 0)), cls: +S.cls.toFixed(4) };
          });
          const overflow = await page.evaluate(applyOverflowStress, { cloneTo: 2000 });
          await page.waitForTimeout(500);
          const tbtAfter = await page.evaluate(() => {
            const S = window.__uiAudit || { longTasks: [], cls: 0 };
            return { tbt: Math.round(S.longTasks.reduce((s, t) => s + Math.max(0, t.duration - 50), 0)), cls: +S.cls.toFixed(4) };
          });
          await page.screenshot({ path: join(outDir, '06-stress-overflow.png'), fullPage: false });
          shots.push('06-stress-overflow.png');
          await page.evaluate(restoreOverflowStress);
          await page.waitForTimeout(150);

          // 4c. 空状态
          const empty = await page.evaluate(applyEmptyStress);
          await page.screenshot({ path: join(outDir, '07-stress-empty.png'), fullPage: false });
          shots.push('07-stress-empty.png');
          await page.evaluate(restoreEmptyStress);
          perViewport[vp.label].stress = {
            zoom150,
            textSpacing,
            overflow: { ...overflow, tbtDeltaMs: Math.max(0, tbtAfter.tbt - tbtBefore.tbt), tbtMs: tbtAfter.tbt, clsAfter: tbtAfter.cls },
            empty,
          };
        }
      } catch (err) {
        process.stderr.write(`[ui-probe] ${vp.label} 采集失败: ${err.message}\n`);
      }
      await ctx.close();
    }

    // ---- 4d. PWA 离线断网韧性 ----
    try { offline = await measureOffline(browser, target, opts.timeout); }
    catch (err) { offline = { offlineResilient: false, detail: err.message }; }
  } finally {
    if (browser) await browser.close();
    try { await serverClose(); } catch (_) { /* 忽略 */ }
  }

  const primary = perViewport['mobile-390'] || Object.values(perViewport)[0] || {};

  // ---- v4.1：门禁归一化指标（gatekeeper 直接读取）----
  const anyOverflow = Object.values(perViewport).some((p) => p.dom && p.dom.overflow && p.dom.overflow.horizontalOverflow)
    || (primary.stress && primary.stress.zoom150 ? primary.stress.zoom150.overflow : false);
  const gateMetrics = {
    hasHorizontalOverflow: !!anyOverflow,
    smallTouchTargets: primary.dom && primary.dom.touchTargets ? primary.dom.touchTargets.under44 : null,
    crowdedTouchTargets: primary.ergonomics ? primary.ergonomics.crowdedTouchTargetCount : null,
    occludedTargets: primary.deep ? primary.deep.occludedTargets.length : null,
    apcaViolations: primary.apca ? primary.apca.belowThreshold : null,
    complexBackground: primary.apca ? primary.apca.complexBackground : null,
    gestaltProximityRatio: primary.aesthetics ? primary.aesthetics.gestaltProximityRatio : null,
    alignmentAxesCount: primary.aesthetics ? primary.aesthetics.alignmentAxesCount : null,
    whitespaceRatio: primary.aesthetics ? primary.aesthetics.whitespaceRatio : null,
    inlineLinkSmall: primary.ergonomics ? primary.ergonomics.inlineLinkSmall : null,
    readingOrderViolations: primary.ergonomics ? primary.ergonomics.readingOrderViolations : null,
    iconTextMisalignCount: primary.ergonomics ? primary.ergonomics.iconTextMisalignCount : null,
    tbtMs: primary.perf && primary.perf.tbt ? primary.perf.tbt.value : null,
    cls: primary.perf && primary.perf.cls ? primary.perf.cls.value : null,
    offlineResilient: offline ? offline.offlineResilient : null,
    consoleErrors: primary.crawl && primary.crawl.consoleErrors ? primary.crawl.consoleErrors.length : 0,
  };

  const telemetry = {
    meta: {
      tool: 'ui-probe',
      version: VERSION,
      target,
      projectDir: opts.projectDir || null,
      generatedAt: new Date().toISOString(),
      fixedTime: FIXED_TIME.toISOString(), // 截图与运行期使用的固定时钟；日期敏感的页面（如赛程默认时间范围）会据此落到对应数据态
      outputDir: outDir,
      prefs: Object.keys(prefs).length ? prefs : { colorScheme: 'default' },
      // v5.4：实际施加的真实设备条件（未施加时显式写 null，便于基线不可比时能一眼看出来）
      conditions: { cpuThrottle: opts.cpuThrottle || null, network: opts.network || null },
      seed: seed ? (seed.name || basename(seed.__path)) : null,
      screenshots: shots,
      viewports: VIEWPORTS.map((v) => ({ label: v.label, size: `${v.width}x${v.height}`, dpr: v.dpr })),
      note: '所有数值均由无头浏览器客观测量，Agent 必须直接引用本文件，禁止凭截图编造数字',
    },
    runtime: primary.perf ? { ...primary.perf, longTasks: { ...(primary.perf.longTasks || {}), coldStartSamples: coldStartLongTasks, p50Max: longTaskP50 } } : null,
    prefs: Object.keys(prefs).length ? prefs : { colorScheme: 'default' },
    seed: seed ? (seed.name || basename(seed.__path)) : null,
    geometry: primary.dom || null,
    stress: primary.stress || null,
    somMap: primary.somMap || null,
    deep: primary.deep || null,
    apca: primary.apca || null,
    axe: primary.axe || null,
    aesthetics: primary.aesthetics || null,
    pipeline: primary.pipeline || null,
    ergonomics: primary.ergonomics || null,
    storageKeys: primary.storageKeys || null,
    dataState: primary.dataState || null,
    uxAudit: primary.uxAudit || null,
    nonTextContrast: primary.nonTextContrast || null,
    a11yLive: primary.a11yLive || null,
    focusReturn: primary.focusReturn || null,
    crawl: primary.crawl || null,
    offline: offline || null,
    gateMetrics,
    perViewport,
    verdicts: buildVerdicts(primary, offline, longTaskP50),
  };

  const telemetryPath = join(outDir, 'telemetry.json');
  await writeFile(telemetryPath, JSON.stringify(telemetry, null, 2), 'utf8');
  printSummary(telemetry);
  process.stdout.write(`\n[ui-probe] 证据已写入: ${telemetryPath}\n`);

  // ---- v2.0：基准 / 验收双阶段 ----
  const baselineDir = join(outDir, 'baseline');
  const afterDir = join(outDir, 'after');
  if (opts.saveBaseline) {
    await mkdir(baselineDir, { recursive: true });
    const { copyFile } = await import('node:fs/promises');
    for (const s of shots) {
      try { await copyFile(join(outDir, s), join(baselineDir, s)); } catch (_) { /* 忽略缺失 */ }
    }
    await copyFile(telemetryPath, join(baselineDir, 'telemetry.json'));
    process.stdout.write(`[ui-probe] 基准已保存: ${baselineDir}\n`);
  }
  if (opts.verify) {
    await mkdir(afterDir, { recursive: true });
    const { copyFile, readFile } = await import('node:fs/promises');
    for (const s of shots) {
      try { await copyFile(join(outDir, s), join(afterDir, s)); } catch (_) { /* 忽略缺失 */ }
    }
    await copyFile(telemetryPath, join(afterDir, 'telemetry.json'));

    let baselineT = null;
    try { baselineT = JSON.parse(await readFile(join(baselineDir, 'telemetry.json'), 'utf8')); }
    catch (_) { /* 无基准 */ }

    // v3.0 像素级回归差分
    const pixelDiff = await runPixelDiff(baselineDir, afterDir, outDir);
    if (pixelDiff && !pixelDiff.error) {
      process.stdout.write(`[ui-probe] 像素差分: ${pixelDiff.pixelDiffPercent}% 变更 → ${pixelDiff.diffPath}\n`);
    } else if (pixelDiff && pixelDiff.error) {
      process.stdout.write(`[ui-probe] ⚠ 像素差分跳过: ${pixelDiff.error}\n`);
    }

    // v3.0 存储契约核验
    const baseKeys = (baselineT && baselineT.storageKeys) || { localStorageKeys: [], indexedDB: [] };
    const curKeys = telemetry.storageKeys || { localStorageKeys: [], indexedDB: [] };
    const missingLS = (baseKeys.localStorageKeys || []).filter((k) => !(curKeys.localStorageKeys || []).includes(k));
    const missingDB = (baseKeys.indexedDB || []).filter((k) => !(curKeys.indexedDB || []).includes(k));
    const storageKeysIntact = missingLS.length === 0 && missingDB.length === 0;
    if (baselineT) {
      process.stdout.write(`[ui-probe] 存储契约: ${storageKeysIntact ? '✓ 键名完整' : '⚠ 丢失 localStorage=' + JSON.stringify(missingLS) + ' indexedDB=' + JSON.stringify(missingDB)}\n`);
    }

    if (baselineT) {
      const before = extractMetrics(baselineT), after = extractMetrics(telemetry);
      const delta = {};
      for (const k of Object.keys(before)) {
        const a = before[k], b = after[k];
        delta[k] = { before: a, after: b, delta: typeof a === 'number' && typeof b === 'number' ? +(b - a).toFixed(3) : null };
      }
      const deltaPath = join(outDir, 'delta.json');
      await writeFile(deltaPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        target,
        note: '确定性指标前后对比；下降为改善的字段：touchUnder44/topControlPercent/nativeSelect/contrastBelowAA/cls/tbt/axeViolations/apcaBelow/occluded/textOverflow；pixelDiffPercent 为像素变更率；storageKeysIntact 为存储契约是否完整',
        metrics: delta,
        pixelDiffPercent: pixelDiff && !pixelDiff.error ? pixelDiff.pixelDiffPercent : null,
        storageKeysIntact,
        missingStorageKeys: { localStorage: missingLS, indexedDB: missingDB },
      }, null, 2), 'utf8');
      process.stdout.write(`[ui-probe] 增量报告: ${deltaPath}\n`);
      printDelta(delta);
    } else {
      process.stdout.write('[ui-probe] ⚠ 未找到 baseline/telemetry.json，跳过 delta 计算（先运行 --save-baseline）。\n');
    }
    const sideBySidePath = join(outDir, 'verify-side-by-side.png');
    const cmp = await buildComparison(baselineDir, afterDir, sideBySidePath, opts.executable);
    if (cmp) {
      process.stdout.write(`[ui-probe] 视觉对比图: ${sideBySidePath}\n`);
      try { const { copyFile } = await import('node:fs/promises'); await copyFile(sideBySidePath, join(outDir, 'verify-comparison.png')); } catch (_) { /* 忽略 */ }
    }
  }
}

function buildVerdicts(primary, offline, longTaskP50 = null) {
  const v = [];
  const d = primary.dom || {};
  const p = primary.perf || {};
  // v5.3 最先判定：加载期脚本被拒绝执行（CSP 哈希失配等）会让页面白屏，
  // 而所有"缺陷计数"都变成 0，看起来一切正常。必须排在最前面且为 P0。
  const loadErrs = Array.isArray(primary.loadErrors) ? primary.loadErrors : [];
  const fatalExec = loadErrs.filter((x) => /Content Security Policy|Refused to execute|Refused to apply/i.test(x));
  if (fatalExec.length > 0) v.push({ level: 'P0', code: 'A10', issue: `加载期内联脚本被拒绝执行（CSP 哈希失配？）页面可能白屏: ${fatalExec[0].slice(0, 120)}` });
  else if (loadErrs.length > 0) v.push({ level: 'P1', code: 'A10', issue: `加载期 ${loadErrs.length} 条脚本/控制台错误: ${loadErrs[0].slice(0, 100)}` });
  if (p.cls && p.cls.abnormal) v.push({ level: 'P0', code: 'A05', issue: `CLS=${p.cls.value} 超过 0.05 阈值` });
  if (d.overflow && d.overflow.horizontalOverflow) v.push({ level: 'P0', code: 'G03/H04', issue: `横向溢出 ${d.overflow.scrollWidth}px > ${d.overflow.innerWidth}px` });
  if (d.topControlArea && d.topControlArea.over30Percent) v.push({ level: 'P0', code: '红线A', issue: `顶部控制区占视口 ${d.topControlArea.percent}% (>30%)` });
  // v5.6：内容起点交叉校验 —— class 匹配会漏掉自定义命名的顶部条，用它兜底
  else if (d.topControlArea && d.topControlArea.contentTop && d.topControlArea.contentTop.percent > 30) {
    v.push({ level: 'P0', code: '红线A', issue: `主内容起点在 ${d.topControlArea.contentTop.percent}%（${d.topControlArea.contentTop.px}px，>30%）—— 自定义顶部条未被 class 统计，真实顶栏比 ${d.topControlArea.percent}% 更高` });
  }
  if (d.topControlArea && d.topControlArea.navWrapped) v.push({ level: 'P1', code: '红线A', issue: '导航发生文字折行' });
  if (d.touchTargets && d.touchTargets.under44 > 0) v.push({ level: 'P1', code: 'H01', issue: `${d.touchTargets.under44} 个触控热区 <44×44px` });
  if (d.nativeControls && (d.nativeControls.nativeSelect > 0 || d.nativeControls.nativeCheckbox > 0)) v.push({ level: 'P1', code: 'H03', issue: `未重绘原生控件: select=${d.nativeControls.nativeSelect}, checkbox=${d.nativeControls.nativeCheckbox}` });
  if (d.horizontalScrollContainers && d.horizontalScrollContainers.edgeGestureRiskCount > 0) v.push({ level: 'P1', code: 'A04', issue: `${d.horizontalScrollContainers.edgeGestureRiskCount} 个横向滚动容器存在边缘返回手势冲突` });
  if (d.safeArea && !d.safeArea.viewportFitCover) v.push({ level: 'P1', code: 'A04', issue: 'viewport 未声明 viewport-fit=cover' });
  if (d.transitions && d.transitions.noTransitionCount > 0) v.push({ level: 'P2', code: 'A05', issue: `${d.transitions.noTransitionCount} 个交互元素过渡时长为 0s` });
  // 长任务属于分批渲染/主线程预算（A01）；不要与 CLS 的 A05 拼成复合码，
  // 否则 gatekeeper 的不可豁免 token 判定会把环境冷启动长任务当成硬阻断。
  // v5.1：长任务用 3 次冷启动 p50(max) 判定；p50 缺失时回退旧单次 max
  const longTaskMax = typeof longTaskP50 === 'number' ? longTaskP50 : (p.longTasks && typeof p.longTasks.p50Max === 'number' ? p.longTasks.p50Max : (p.longTasks ? p.longTasks.max : 0));
  if (longTaskMax > 50) v.push({ level: 'P1', code: 'A01', issue: `最长任务 p50=${longTaskMax}ms (>50ms)` });
  if (d.contrast && d.contrast.belowAA > 0) v.push({ level: 'P1', code: 'N08', issue: `${d.contrast.belowAA} 处文本对比度低于 WCAG AA（已做 alpha 合成）` });
  if (d.contrast && d.contrast.gradientManualReview > 0) v.push({ level: 'P2', code: 'N08', issue: `${d.contrast.gradientManualReview} 处渐变背景文本需人工复核对比度` });
  // v5.2：非文本对比（图标/边框/状态标记 3:1）此前只采集不判定，暗色下最易失守
  const nt = primary.nonTextContrast || {};
  if (nt.below3to1 > 0) v.push({ level: 'P2', code: 'N08-NonText', issue: `${nt.below3to1}/${nt.checked} 处非文本元素对比度 <3:1（图标/描边/状态标记）`, samples: (nt.samples || []).slice(0, 5).map((x) => `${x.selector} ${x.kind} ${x.contrast}:1`) });
  // v2.0 深度探针
  if (primary.axe && primary.axe.available && primary.axe.violationCount > 0) v.push({ level: 'P1', code: 'N08/E01', issue: `Axe WCAG 2.2 AA 扫描 ${primary.axe.violationCount} 项违规` });
  if (primary.apca && primary.apca.severeBelow > 0) v.push({ level: 'P1', code: 'E01-APCA', issue: `${primary.apca.severeBelow} 处文本 APCA Lc <45（明显难读）` });
  else if (primary.apca && primary.apca.belowThreshold > 0) v.push({ level: 'P2', code: 'E01-APCA', issue: `${primary.apca.belowThreshold}/${primary.apca.checked} 处文本未达 APCA 目标 Lc（偏弱，非阻断）` });
  if (primary.deep && primary.deep.occludedTargets.length > 0) v.push({ level: 'P0', code: 'H05', issue: `${primary.deep.occludedTargets.length} 个可点击元素被物理遮挡（elementsFromPoint）` });
  if (primary.deep && primary.deep.unhandledTextOverflow.length > 0) v.push({ level: 'P1', code: 'H05', issue: `${primary.deep.unhandledTextOverflow.length} 处文本硬裁剪无省略号/line-clamp` });
  // v5.2：短标签被挤成两行（390 下最常见的横向空间不足，此前无判据）
  if (primary.deep && primary.deep.wrappedControls && primary.deep.wrappedControls.length > 0) v.push({ level: 'P1', code: 'H05-Wrap', issue: `${primary.deep.wrappedControls.length} 个短标签按钮被挤成多行: ${primary.deep.wrappedControls.slice(0, 3).map((x) => `「${x.text}」${x.lines}行`).join(' ')}` });
  if (p.tbt && p.tbt.value > 200) v.push({ level: 'P1', code: 'A07', issue: `TBT=${p.tbt.value}ms 偏高（>200ms）` });
  if (typeof p.interactionPaintMs === 'number' && p.interactionPaintMs > 100) v.push({ level: 'P1', code: 'A07', issue: `交互帧延迟 ${p.interactionPaintMs}ms（>100ms）` });
  // v3.0 计算美学 + 管线 + 状态漫游
  const ae = primary.aesthetics || {};
  if (ae.proximityFlag) v.push({ level: 'P1', code: 'G05', issue: `格式塔接近性比率 R_prox=${ae.gestaltProximityRatio} < 1.75（卡片内外间距粘连）` });
  // v5.3：「对齐轴 >10」降为 P2 信号。账簿/表格型布局（每行多列）天然有十几条左边缘轴，
  // cyber 实测 12 条被判 P1 阻断，但截图里列对得整整齐齐——审美类阈值不该阻断发布。
  if (ae.alignmentRagged) v.push({ level: 'P2', code: 'G05', issue: `垂直对齐轴 ${ae.alignmentAxesCount} 条 > 10（排版锯齿化，信号）` });
  if (ae.whitespaceFlag) v.push({ level: 'P1', code: 'G05', issue: `留白率 ${ae.whitespaceRatio} < 0.32（信息过载）` });
  const pl = primary.pipeline || {};
  if (pl.nonCompositedTransitions && pl.nonCompositedTransitions.count > 0) v.push({ level: 'P1', code: 'A08', issue: `${pl.nonCompositedTransitions.count} 个元素对布局属性做过渡（触发重排）` });
  if (pl.zIndexWars && pl.zIndexWars.count > 0) v.push({ level: 'P2', code: 'A08', issue: `${pl.zIndexWars.count} 处硬编码 z-index > 100（层叠战争）` });
  if (pl.hardcodedColors && pl.hardcodedColors.count > 0) v.push({ level: 'P2', code: 'G04', issue: `${pl.hardcodedColors.count} 处硬编码色值未绑定 var(--*)` });
  const cr = primary.crawl || {};
  if (cr.states) {
    const occluded = cr.states.filter((s) => s.overflow).length;
    if (occluded > 0) v.push({ level: 'P0', code: 'A03', issue: `${occluded} 个交互态出现横向溢出` });
    // v5.1：二段确认浮层首 Esc 只弹确认条、二次 Esc 取消确认，属于有效可逆路径，
    // 不按「Esc 无法关闭」判失败（crawler 会标注 escapeAction='confirm-cancelled'）。
    const noEscape = cr.states.filter((s) => s.escapeClosed === false && s.escapeAction !== 'confirm-cancelled').length;
    if (noEscape > 0) v.push({ level: 'P1', code: 'N03-State', issue: `${noEscape} 个浮层按 Escape 无法关闭` });
    if (cr.scrollRestored === false) v.push({ level: 'P1', code: 'N03-State', issue: 'Hash 路由返回后滚动位置被重置' });
    if (cr.consoleErrors && cr.consoleErrors.length > 0) v.push({ level: 'P2', code: 'A03', issue: `交互漫游产生 ${cr.consoleErrors.length} 条控制台错误` });
  }
  // v4.0 光学 / 人机工学 / 韧性
  const er = primary.ergonomics || {};
  if (er.iconTextMisalignCount > 0) v.push({ level: 'P1', code: 'G06', issue: `${er.iconTextMisalignCount} 处图标与文字垂直错位 > 1.5px` });
  if (er.excessiveLineMeasureCount > 0) v.push({ level: 'P2', code: 'G06', issue: `${er.excessiveLineMeasureCount} 处阅读行宽 > 75ch` });
  if (er.distinctFontSizesFlag) v.push({ level: 'P2', code: 'G04', issue: `首屏字号梯度 ${er.distinctFontSizes} 种 > 5（字阶混乱）` });
  // v5.3：复选框与它所属的行链接本就同组——触屏下勾选框 44px 命中区必然压到标题左缘，
  // 这是「44px 热区 vs 密集行」的固有冲突，且 z-index 已保证点到的就是勾选（不会误开详情）。
  // 这类拥挤降为 P2 信号；只有真正互不相干的按钮贴在一起才是 P1。
  const crowded = Array.isArray(er.crowdedTouchTargets) ? er.crowdedTouchTargets : [];
  if (er.crowdedTouchTargetCount > 0 && crowded.length) {
    const allSelectors = crowded.every((x) => /input:/.test(String(x.a)) && /checkbox|选择|勾选/.test(String(x.a)));
    v.push({ level: allSelectors ? 'P2' : 'P1', code: 'H06', issue: `${er.crowdedTouchTargetCount} 对相邻热区边缘间距 < 8px（误触风险）${allSelectors ? '，均为行首勾选框与行链接同组' : ''}` });
  } else if (er.crowdedTouchTargetCount > 0) {
    v.push({ level: 'P1', code: 'H06', issue: `${er.crowdedTouchTargetCount} 对相邻热区边缘间距 < 8px（误触风险）` });
  }
  if (er.readingOrderViolations > 0) v.push({ level: 'P1', code: 'H06', issue: `${er.readingOrderViolations} 处 Tab 顺序与视觉顺序撕裂` });
  const st = primary.stress || {};
  if (st.zoom150 && st.zoom150.overflow) v.push({ level: 'P1', code: 'A09', issue: '150% 字体放大后出现横向溢出（未用 rem 弹性）' });
  // v5.0：交互体验与移动端（I01–I08）
  if (primary.uxAudit && primary.uxAudit.inputFontSmallCount > 0) v.push({ level: 'P1', code: 'I02', issue: `${primary.uxAudit.inputFontSmallCount} 个移动端输入控件字号 <16px（iOS 聚焦会自动放大页面）` });
  // v5.4：a11y 实效——aria-live 是否真的播报了筛选结果变化（只看结果，不看节点数量）
  const live = primary.a11yLive || {};
  if (live.liveAnnounced === false) {
    const from = live.before ? live.before.itemCount : '?';
    const to = live.after ? live.after.itemCount : '?';
    v.push({
      level: 'P1',
      code: 'N01-Live',
      issue: `筛选后结果数 ${from} → ${to} 已变化，但 aria-live 区域文本未更新：屏幕阅读器用户听不到结果变化（控件 ${live.control ? live.control.tag + (live.control.hint ? '「' + live.control.hint + '」' : '') : '未知'}）`,
    });
  } else if (live.applicable && live.hasLiveRegion === false) {
    v.push({ level: 'P2', code: 'N01-Live-Absent', issue: '筛选结果变化但页面没有任何 aria-live/role=status 播报区（未做播报，非失效）' });
  }
  const fr = primary.focusReturn || {};
  if (fr.applicable && fr.returned === false) {
    v.push({ level: 'P2', code: 'N03-Focus', issue: `浮层关闭后焦点未归还触发元素「${fr.trigger || '?'}」，落在 ${fr.activeAfter || '未知'}（键盘用户需重新 Tab 找回）` });
  }
  // v5.6：浮层本体越界（只在浮层打开态可测）—— 面板底部超出可视区，底部按钮永远够不着
  if (Array.isArray(fr.modalBox) && fr.modalBox.length > 0) {
    const worst = fr.modalBox.slice().sort((a, b) => b.overflowPx - a.overflowPx)[0];
    v.push({
      level: 'P1', code: 'N04-ModalBox',
      issue: `浮层「${worst.selector}」底部超出可视区 ${worst.overflowPx}px（面板 ${worst.bottom}px / 可视 ${worst.viewportH}px）—— 底部按钮点不到`,
      samples: fr.modalBox.slice(0, 3).map((x) => `${x.selector} 超出 ${x.overflowPx}px`),
    });
  }
  // v5.6：mask / clip-path 风险信号（见 collectDeepGeometry 里的说明：几何判据检测不到）
  if (primary.deep && primary.deep.maskRisk && primary.deep.maskRisk.length > 0) {
    const worst = primary.deep.maskRisk[0];
    v.push({
      level: 'P2', code: 'N06-MaskRisk',
      issue: `${primary.deep.maskRisk.length} 个容器用 ${worst.kind} 裁剪且内含可点元素（${worst.interactive} 个）—— 透明区的按钮点不到，需人工核对`,
      samples: primary.deep.maskRisk.slice(0, 3).map((x) => `${x.selector} ${x.kind}(${x.interactive})`),
    });
  }
  // v5.6：滚动锁残留 —— 浮层关闭后 body 的 overflowY 仍停在 hidden，页面再也滑不动
  if (fr.lockBefore && fr.lockAfter && fr.lockBefore.body !== 'hidden' && fr.lockAfter.body === 'hidden') {
    v.push({ level: 'P1', code: 'N05-ScrollLock', issue: `浮层关闭后 body overflowY 仍为 hidden（开前是 ${fr.lockBefore.body}）—— 页面滑不动，关闭路径漏了释放滚动锁` });
  }
  // v5.5：闭合路径 —— 只能靠 Esc 关的浮层，在触屏设备上等于关不掉
  if (fr.exitPath && fr.exitPath.kind === 'none') {
    v.push({ level: 'P1', code: 'N03-NoExit', issue: `浮层（由「${fr.trigger || '?'}」打开）没有可点的关闭控件、也没有可点遮罩，只能靠 Esc —— 触屏上无法退出` });
  }
  // v5.5：纵向可达性 —— 钉在视口上的元素底部被裁，滚也滚不到，那段点击区永远够不着
  const vr = (primary.deep && primary.deep.verticalReach) || null;
  if (vr && vr.fixedOffscreen && vr.fixedOffscreen.length > 0) {
    const worst = vr.fixedOffscreen.slice().sort((a, b) => b.overflowPx - a.overflowPx)[0];
    v.push({
      level: 'P0', code: 'N04-Offscreen',
      issue: `${vr.fixedOffscreen.length} 个固定定位控件底部超出可视区（最深 ${worst.overflowPx}px，可视高 ${vr.viewportH}px），真机上点不到`,
      samples: vr.fixedOffscreen.slice(0, 5).map((x) => `${x.text || x.selector} 超出 ${x.overflowPx}px`),
    });
  }
  if (vr && vr.clippedOffscreen && vr.clippedOffscreen.length > 0) {
    v.push({ level: 'P1', code: 'N04-Offscreen', issue: `${vr.clippedOffscreen.length} 个控件被裁进不可滚动区域，底部不可达` });
  }
  if (st.textSpacing && st.textSpacing.overflow) v.push({ level: 'P1', code: 'I07', issue: 'WCAG 1.4.12 文本间距放宽后出现横向溢出' });
  if (st.overflow && typeof st.overflow.tbtDeltaMs === 'number' && st.overflow.tbtDeltaMs > 200) v.push({ level: 'P1', code: 'A01/A07', issue: `2000 条克隆压测新增 TBT ${st.overflow.tbtDeltaMs}ms（分批渲染缺失）` });
  if (offline && offline.offlineResilient === false) v.push({ level: 'P1', code: 'A09', issue: `离线断网重载失败: ${offline.detail || ''}` });
  return v;
}

function printSummary(t) {
  const g = t.geometry || {};
  const r = t.runtime || {};
  const s = t.stress || {};
  process.stdout.write(`
╔══════════════════════════════════════════════════════════╗
║  ui-probe 实测摘要  (${t.meta.generatedAt.slice(0, 19).replace('T', ' ')})
╚══════════════════════════════════════════════════════════╝
目标        : ${t.meta.target}
截图        : ${t.meta.screenshots.length} 张${t.dataState ? '   数据态: ' + t.dataState.state + ' (items=' + t.dataState.itemCount + ')' : ''}
CLS         : ${r.cls ? r.cls.value + (r.cls.abnormal ? '  ⚠ 异常(>0.05)' : '  ✓ 正常') : 'N/A'}
Long Tasks  : ${r.longTasks ? r.longTasks.count + ' 个, 最长 ' + r.longTasks.max + 'ms' : 'N/A'}
触控热区    : ${g.touchTargets ? g.touchTargets.under44 + '/' + g.touchTargets.total + ' 不达标(<44px)' : 'N/A'}
横向溢出    : ${g.overflow ? (g.overflow.horizontalOverflow ? '⚠ 是 ' + g.overflow.scrollWidth + 'px' : '✓ 无') : 'N/A'}
顶部控制区  : ${g.topControlArea ? g.topControlArea.percent + '% 视口' + (g.topControlArea.over30Percent ? ' ⚠' : '') : 'N/A'}
原生控件    : ${g.nativeControls ? 'select=' + g.nativeControls.nativeSelect + ' checkbox=' + g.nativeControls.nativeCheckbox : 'N/A'}
字号梯度    : ${g.fontSizes ? g.fontSizes.length + ' 级 [' + g.fontSizes.slice(0, 6).join(', ') + ']' : 'N/A'}
安全区      : ${g.safeArea ? (g.safeArea.viewportFitCover ? '✓ viewport-fit=cover' : '⚠ 缺失') : 'N/A'}
键盘适配    : ${g.keyboard ? (g.keyboard.cssKeyboardInset || g.keyboard.jsVisualViewportHook ? '✓ 检测到适配' : '⚠ 未检测到') : 'N/A'}
手势冲突    : ${g.horizontalScrollContainers ? g.horizontalScrollContainers.edgeGestureRiskCount + ' 处风险' : 'N/A'}
无过渡元素  : ${g.transitions ? g.transitions.noTransitionCount + ' 个' : 'N/A'}
对比度      : ${g.contrast ? g.contrast.belowAA + '/' + g.contrast.checked + ' 处低于 AA' + (g.contrast.gradientManualReview ? ' (渐变需人工复核 ' + g.contrast.gradientManualReview + ' 处)' : '') : 'N/A'}
TBT         : ${r.tbt ? r.tbt.value + 'ms' : 'N/A'}  交互帧延迟: ${typeof r.interactionPaintMs === 'number' ? r.interactionPaintMs + 'ms' : 'N/A'}
── v2.0 深度审计 ─────────────────────────────────────────
SoM 角标    : ${t.somMap ? t.somMap.length + ' 个锚定节点 → 02b-mobile-som.png' : 'N/A'}
Axe 违规    : ${t.axe ? (t.axe.available ? t.axe.violationCount + ' 项 (WCAG 2.2 AA)' : '⚠ 不可用: ' + t.axe.reason) : 'N/A'}
APCA Lc     : ${t.apca ? t.apca.belowThreshold + '/' + t.apca.checked + ' 处低于目标（其中 <45 严重 ' + (t.apca.severeBelow || 0) + ' 处）' : 'N/A'}
物理遮挡    : ${t.deep ? t.deep.occludedTargets.length + ' 处' : 'N/A'}
文本硬裁剪  : ${t.deep ? t.deep.unhandledTextOverflow.length + ' 处' : 'N/A'}
对齐熵      : ${t.deep && t.deep.alignmentEntropy ? t.deep.alignmentEntropy.distinctLeftX + ' 种左边缘 / ' + t.deep.alignmentEntropy.cardCount + ' 卡片' : 'N/A'}
── v3.0 计算美学 & 管线 & 漫游 ────────────────────────────
接近性比率  : ${t.aesthetics ? (t.aesthetics.gestaltProximityRatio !== null ? t.aesthetics.gestaltProximityRatio + (t.aesthetics.proximityFlag ? ' ⚠ (<1.75)' : ' ✓') : 'N/A') : 'N/A'}
对齐轴/留白 : ${t.aesthetics ? t.aesthetics.alignmentAxesCount + ' 条轴' + (t.aesthetics.alignmentRagged ? ' ⚠' : '') + ' / 留白 ' + (t.aesthetics.whitespaceRatio !== null ? t.aesthetics.whitespaceRatio : 'N/A') + (t.aesthetics.whitespaceFlag ? ' ⚠' : '') : 'N/A'}
重排过渡    : ${t.pipeline ? t.pipeline.nonCompositedTransitions.count + ' 个' : 'N/A'}  z-index 战争: ${t.pipeline ? t.pipeline.zIndexWars.count + ' 个' : 'N/A'}  硬编码色: ${t.pipeline ? t.pipeline.hardcodedColors.count + ' 个' : 'N/A'}
状态漫游    : ${t.crawl ? (t.crawl.error ? '⚠ ' + t.crawl.error : '探索 ' + (t.crawl.explored || 0) + ' 个新状态 / 跳过破坏性 ' + (t.crawl.skippedDestructive || []).length + ' 个' + (t.crawl.scrollRestored === false ? ' / ⚠ 滚动未恢复' : '')) : 'N/A'}
── v4.0 光学 / 人机 / 韧性 ────────────────────────────────
图标错位    : ${t.ergonomics ? t.ergonomics.iconTextMisalignCount + ' 处' : 'N/A'}  行宽超标: ${t.ergonomics ? t.ergonomics.excessiveLineMeasureCount + ' 处' : 'N/A'}  字号梯度: ${t.ergonomics ? t.ergonomics.distinctFontSizes : 'N/A'}
热区拥挤    : ${t.ergonomics ? t.ergonomics.crowdedTouchTargetCount + ' 对' : 'N/A'}  阅读顺序撕裂: ${t.ergonomics ? t.ergonomics.readingOrderViolations + ' 处' : 'N/A'}
── v5.0 交互体验（I01–I08）────────────────────────────────
输入字号<16 : ${t.uxAudit ? t.uxAudit.inputFontSmallCount + '/' + t.uxAudit.inputCount + ' 个输入控件' : 'N/A'}   aria-live: ${t.uxAudit ? t.uxAudit.ariaLiveCount : 'N/A'}   skipLink: ${t.uxAudit ? (t.uxAudit.skipLink ? '✓ 有' : '— 无') : 'N/A'}
输入属性    : ${t.uxAudit ? 'inputmode=' + t.uxAudit.inputsWithInputmode + ' autocomplete=' + t.uxAudit.inputsWithAutocomplete + ' / ' + t.uxAudit.inputTotal + ' 输入框' : 'N/A'}
拇指区分布  : ${t.uxAudit && t.uxAudit.thumbZone ? 'top=' + t.uxAudit.thumbZone.top + '(占' + Math.round(t.uxAudit.thumbZone.topRatio * 100) + '%) mid=' + t.uxAudit.thumbZone.middle + ' bot=' + t.uxAudit.thumbZone.bottom + (t.uxAudit.thumbZone.topHeavy ? '  ⚠ 主操作偏顶部（信号，不阻断）' : '') : 'N/A'}
非文本对比  : ${t.nonTextContrast ? t.nonTextContrast.below3to1 + '/' + t.nonTextContrast.checked + ' 处 <3:1（信号，不阻断）' : 'N/A'}
设备条件    : ${t.meta.conditions ? 'CPU ×' + (t.meta.conditions.cpuThrottle || 1) + '  网络 ' + (t.meta.conditions.network || '不限速') : 'N/A'}
aria-live 实效: ${t.a11yLive ? (t.a11yLive.liveAnnounced === false ? '⚠ 结果变了但未播报 (' + (t.a11yLive.before ? t.a11yLive.before.itemCount : '?') + '→' + (t.a11yLive.after ? t.a11yLive.after.itemCount : '?') + ')' : t.a11yLive.liveAnnounced === true ? '✓ 筛选结果已播报' : t.a11yLive.applicable === false ? '— 不适用: ' + (t.a11yLive.reason || '') : '— 无播报区（未做）') : 'N/A'}
焦点归还    : ${t.focusReturn ? (t.focusReturn.applicable ? (t.focusReturn.returned ? '✓ 已归还 ' + t.focusReturn.trigger : '⚠ 未归还 → ' + t.focusReturn.activeAfter) : '— 不适用: ' + (t.focusReturn.reason || '')) : 'N/A'}
文本间距    : ${s.textSpacing ? (s.textSpacing.overflow ? '⚠ 横向溢出' : '✓ 无溢出') : 'N/A'}
150% 放大   : ${s.zoom150 ? (s.zoom150.overflow ? '⚠ 横向溢出' : '✓ 无溢出') : 'N/A'}
2000条克隆  : ${s.overflow && typeof s.overflow.tbtDeltaMs === 'number' ? '新增 TBT ' + s.overflow.tbtDeltaMs + 'ms' : 'N/A'}
离线韧性    : ${t.offline ? (t.offline.offlineResilient === null ? '— ' + (t.offline.detail || '不适用') : t.offline.offlineResilient ? '✓ 离线可渲染' : '⚠ 离线失败: ' + t.offline.detail) : 'N/A'}
── 内存压测 ──────────────────────────────────────────────
超长文本    : ${s.overflow ? '注入 ' + s.overflow.mutatedTitles + ' 处, line-clamp ' + s.overflow.titlesWithLineClamp + ' 处, 撑破 ' + s.overflow.titlesOverflowing + ' 处' : 'N/A'}
无图降级    : ${s.overflow ? '失效 ' + s.overflow.imagesBroken + ' 张, 有兜底 ' + s.overflow.imagesWithFallback + ' 张' : 'N/A'}
空状态      : ${s.empty ? (s.empty.emptyHintVisible || s.empty.emptyOrSkeletonNodes > 0 ? '✓ 有提示' : '⚠ 无提示') : 'N/A'}
── 自动判定 ──────────────────────────────────────────────
${t.verdicts.length ? t.verdicts.map((x) => `  [${x.level}] ${x.code} ${x.issue}`).join('\n') : '  未触发自动红线，仍需按 SKILL.md 逐项人工评审'}
`);
}

function printDelta(delta) {
  const labels = {
    touchUnder44: '不达标热区', topControlPercent: '控制区占比%', horizontalOverflow: '横向溢出',
    nativeSelect: '原生 select', contrastBelowAA: 'WCAG AA 不足', cls: 'CLS', tbt: 'TBT(ms)',
    axeViolations: 'Axe 违规', apcaBelow: 'APCA 不足', occluded: '物理遮挡', textOverflow: '硬裁剪',
  };
  const lines = Object.entries(delta).map(([k, v]) => {
    const improved = typeof v.delta === 'number' && v.delta < 0 ? ' ✓' : typeof v.delta === 'number' && v.delta > 0 ? ' ⚠' : '';
    return `  ${(labels[k] || k).padEnd(14)} ${String(v.before)} → ${String(v.after)}${improved}`;
  });
  process.stdout.write(`\n╔══════════════════════════════════════════════════════════╗
║  验收增量 delta（↓ 为改善）                              ║
╚══════════════════════════════════════════════════════════╝
${lines.join('\n')}
`);
}

// 仅在直接执行时运行 main，作为模块被 import（如回归测试）时不触发
const __isDirectRun = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (__isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[ui-probe] 致命错误: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}
