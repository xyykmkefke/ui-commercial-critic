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

import { resolve, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import process from 'node:process';

const VERSION = '2.0.0';
const DEFAULT_OUT = './.ui-audit';
const NAV_TIMEOUT = 30_000;

const VIEWPORTS = [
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
  <URL>                 目标地址，支持 http(s):// 与 file://；也可传本地文件路径
                        例: http://localhost:4173/#/live
                        例: file:///home/me/project/index.html

选项:
  -o, --out <dir>       输出目录，默认 ./.ui-audit
  -t, --timeout <ms>    单次导航超时，默认 ${NAV_TIMEOUT}ms
  -e, --executable <path> 自定义 Chromium 可执行文件（默认用 Playwright 自带）
  --save-baseline         将本次结果同时存为 .ui-audit/baseline/（重构前基准）
  --verify                重构后验收：存至 after/，对比 baseline 生成 delta.json
  -h, --help              显示本帮助
  -v, --version           显示版本

输出文件 (写入 <out>):
  01-cold-start.png               domcontentloaded 瞬间首帧（抓冷启动空状态闪烁）
  02-mobile-390.png / -full.png   390×844 首屏 / 完整页
  02b-mobile-som.png              Set-of-Mark 数字角标锚定图（缺陷引用 [SoM #N]）
  03-narrow-320.png / -full.png   320×568 首屏 / 完整页
  04-desktop-1440.png / -full.png 1440×900 首屏 / 完整页
  05-stress-overflow-fallback.png 超长文本 + 无图降级压测
  06-stress-empty.png             空状态压测
  telemetry.json                  结构化指标（含 somMap/axe/apca/遮挡/TBT）
  --verify 时追加: after/telemetry.json, delta.json, verify-comparison.png
`);
}

function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, timeout: NAV_TIMEOUT, executable: null, url: null, help: false, version: false, saveBaseline: false, verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '-o' || a === '--out') opts.out = argv[++i];
    else if (a === '-t' || a === '--timeout') opts.timeout = Number(argv[++i]);
    else if (a === '-e' || a === '--executable') opts.executable = argv[++i];
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '--verify') opts.verify = true;
    else if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
    else if (!opts.url) opts.url = a;
  }
  return opts;
}

function normalizeUrl(raw) {
  if (!raw) throw new Error('缺少目标 URL');
  if (/^[a-z]+:\/\//i.test(raw)) return raw;
  return pathToFileURL(resolve(raw)).href;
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
  out.overflow = {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  };

  // ---- 3. 顶部控制区占视口比例 ----
  const vh = window.innerHeight;
  const topEls = Array.from(document.querySelectorAll('header, nav, [class*="filter"], [class*="toolbar"], [class*="control"], [class*="search"]'));
  let topBottom = 0;
  for (const el of topEls) {
    const r = el.getBoundingClientRect();
    if (r.top <= vh * 0.5 && r.height > 0) topBottom = Math.max(topBottom, r.bottom);
  }
  out.topControlArea = {
    heightPx: Math.round(topBottom),
    viewportHeight: vh,
    percent: vh ? +((topBottom / vh) * 100).toFixed(1) : 0,
    over30Percent: vh ? topBottom / vh > 0.3 : false,
    navWrapped: (() => {
      const nav = document.querySelector('nav, header');
      if (!nav) return false;
      const style = getComputedStyle(nav);
      return style.flexWrap === 'wrap' && nav.scrollHeight > nav.clientHeight + 2;
    })(),
  };

  // ---- 3. 未重绘原生控件 ----
  const selects = Array.from(document.querySelectorAll('select'));
  const checks = Array.from(document.querySelectorAll('input[type="checkbox"]'));
  out.nativeControls = {
    selectTotal: selects.length,
    nativeSelect: selects.filter((el) => getComputedStyle(el).appearance !== 'none').length,
    checkboxTotal: checks.length,
    nativeCheckbox: checks.filter((el) => getComputedStyle(el).appearance !== 'none').length,
  };

  // ---- 3. 字号梯度 ----
  const sizes = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length === 0 && (el.textContent || '').trim()) sizes.add(getComputedStyle(el).fontSize);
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

  // ---- 2. 对比度：alpha 合成 + 渐变人工复核（修复静态 getComputedStyle 误判）----
  // rgba() 背景或直接读取 backgroundColor 常返回 rgba(0,0,0,0)，必须沿祖先链合成有效背景。
  function parseColor(str) {
    if (!str) return null;
    const m = String(str).match(/rgba?\(([^)]+)\)/i);
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some((n) => Number.isNaN(n))) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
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

  // 1) 真实点击命中：中心点 elementsFromPoint 顶层非目标即遮挡
  const occludedTargets = [];
  for (const el of clickable) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) continue;
    const hits = document.elementsFromPoint(cx, cy);
    const top = hits[0];
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      occludedTargets.push({
        selector: pathOf(el),
        text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30),
        topHit: pathOf(top),
        badgeHint: '见 somMap 中同 selector 的 id',
      });
    }
  }

  // 2) 静默文本截断：溢出但未声明 ellipsis / line-clamp
  const unhandledTextOverflow = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 0) continue;
    const txt = (el.textContent || '').trim();
    if (!txt) continue;
    const cs = getComputedStyle(el);
    const h = el.scrollWidth > el.clientWidth + 1;
    const v = el.scrollHeight > el.clientHeight + 1;
    if (!h && !v) continue;
    const ellipsis = cs.textOverflow === 'ellipsis';
    const clamp = (cs.webkitLineClamp && cs.webkitLineClamp !== 'none' && cs.webkitLineClamp !== 'auto') || !!cs.getPropertyValue('-webkit-line-clamp');
    if (!ellipsis && !clamp) {
      unhandledTextOverflow.push({ selector: pathOf(el), text: txt.slice(0, 40), horizontal: h, vertical: v, scrollW: el.scrollWidth, clientW: el.clientWidth });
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

  return { occludedTargets, unhandledTextOverflow, alignmentEntropy };
}

/** 基于有效背景合成计算 APCA，按字号/字重给出 Lc 阈值。 */
function collectApca() {
  // APCA 0.98G-4g（内联在 evaluate 内，避免跨函数引用丢失）
  function apcaLc(txtRGB, bgRGB) {
    const mainTRC = 2.4, Rco = 0.2126729, Gco = 0.7151522, Bco = 0.0721750;
    const normBG = 0.56, normTXT = 0.57, revBG = 0.65, revTXT = 0.62;
    const blkThrs = 0.022, blkClmp = 1.414, loClip = 0.1, deltaYmin = 0.0005;
    const scaleBoW = 1.14, scaleWoB = 1.14;
    const lum = (rgb) => {
      const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, mainTRC); };
      return Rco * f(rgb[0]) + Gco * f(rgb[1]) + Bco * f(rgb[2]);
    };
    let Ytxt = lum(txtRGB), Ybg = lum(bgRGB);
    if (Ytxt < blkThrs) Ytxt = blkThrs - Math.pow(blkThrs - Ytxt, blkClmp);
    if (Ybg < blkThrs) Ybg = blkThrs - Math.pow(blkThrs - Ybg, blkClmp);
    const d = Ybg - Ytxt;
    if (Math.abs(d) < deltaYmin) return 0;
    let out;
    if (d > 0) {
      out = (Math.pow(Ybg, normBG) - Math.pow(Ytxt, normTXT)) * scaleBoW;
      if (out < loClip) return 0;
      out -= loClip;
    } else {
      out = (Math.pow(Ybg, revBG) - Math.pow(Ytxt, revTXT)) * scaleWoB;
      if (out > -loClip) return 0;
      out += loClip;
    }
    return +(out * 100).toFixed(1);
  }
  function parseColor(str) {
    if (!str) return null;
    const m = String(str).match(/rgba?\(([^)]+)\)/i);
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some(Number.isNaN)) return null;
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  }
  function over(fg, bg) {
    if (!fg || !bg) return fg || bg;
    const a = Math.max(0, Math.min(1, fg[3]));
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  }
  function effectiveBg(el) {
    const layers = [];
    let cur = el, gradient = false;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && /gradient/i.test(cs.backgroundImage)) gradient = true;
      const c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      cur = cur.parentElement;
    }
    const body = parseColor(getComputedStyle(document.body).backgroundColor);
    let base = body && body[3] >= 1 ? body : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return { rgb: base, gradient };
  }

  const result = { checked: 0, belowThreshold: 0, gradientManualReview: 0, samples: [] };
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
    const { rgb: bg, gradient } = effectiveBg(el);
    const lc = apcaLc(over(fg, bg), bg);
    const fs = parseFloat(cs.fontSize) || 14;
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const threshold = fs >= 24 || (fs >= 18.66 && bold) ? 45 : fs >= 18 ? 60 : 75;
    result.checked++;
    if (gradient) { result.gradientManualReview++; continue; }
    if (Math.abs(lc) < threshold) {
      result.belowThreshold++;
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

/* ------------------------------------------------------------------ */
/* 内存压测：超长文本 / 无图降级 / 空状态（不改源码，测完还原）            */
/* ------------------------------------------------------------------ */

function applyOverflowStress() {
  const LONG = '这是一个用于压力测试的超长中英文混合标题SuperLongStressText用于验证截断与换行兜底机制是否撑破卡片布局边界';
  const store = { titles: [], images: [] };

  const titleCandidates = Array.from(document.querySelectorAll('h1, h2, h3, [class*="title"], [class*="name"], [class*="name"] span'));
  for (const el of titleCandidates.slice(0, 20)) {
    store.titles.push({ el, html: el.innerHTML });
    el.textContent = LONG;
  }
  for (const img of Array.from(document.querySelectorAll('img')).slice(0, 20)) {
    store.images.push({ el: img, src: img.getAttribute('src') });
    img.setAttribute('src', '__ui_probe_broken_path__/missing.png');
  }
  window.__uiStressStore = store;

  // 判定截断与降级效果
  const clamp = store.titles.map(({ el }) => {
    const cs = getComputedStyle(el);
    return {
      lineClamp: cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp') || 'none',
      overflow: cs.overflow,
      broken: el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2,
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
    samples: { clamp: clamp.slice(0, 6), images: imgFallback.slice(0, 6) },
  };
}

function restoreOverflowStress() {
  const s = window.__uiStressStore;
  if (!s) return;
  for (const { el, html } of s.titles) el.innerHTML = html;
  for (const { el, src } of s.images) { if (src === null) el.removeAttribute('src'); else el.setAttribute('src', src); }
  delete window.__uiStressStore;
}

function applyEmptyStress() {
  const containers = Array.from(document.querySelectorAll('main, [class*="list"], [class*="grid"], [class*="items"], ul, ol'));
  const target = containers.sort((a, b) => b.children.length - a.children.length)[0] || null;
  const store = { target, html: target ? target.innerHTML : null, display: target ? target.style.display : null };
  window.__uiEmptyStore = store;
  if (target) { target.innerHTML = ''; target.style.display = 'none'; }

  const bodyText = document.body.innerText || '';
  const emptyHint = /暂无|空空|没有数据|无数据|empty|nothing here|no\s+data/i.test(bodyText);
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

/** 合成点击到下一帧渲染耗时（实验室交互帧延迟）。 */
async function measureInteractionPaint(page) {
  try {
    return await page.evaluate(() => new Promise((resolve) => {
      const t0 = performance.now();
      const btn = document.querySelector('button, [role="button"], input[type="submit"]');
      if (btn) btn.click();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(+(performance.now() - t0).toFixed(2));
      }));
    }));
  } catch (_) { return null; }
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

/** 生成左右拼接的 verify-comparison.png（用 Playwright 渲染两图，零图像库依赖）。 */
async function buildComparison(baselineDir, afterDir, outPath, executablePath) {
  let browser;
  try {
    const { readFile } = await import('node:fs/promises');
    const img = async (dir) => {
      try { return 'data:image/png;base64,' + (await readFile(join(dir, '02-mobile-390.png'))).toString('base64'); }
      catch (_) { return ''; }
    };
    const a = await img(baselineDir), b = await img(afterDir);
    if (!a || !b) return false;
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true, executablePath: executablePath || undefined });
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
  finally { if (browser) await browser.close(); }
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

  let target;
  try { target = normalizeUrl(opts.url); }
  catch (err) { process.stderr.write(`[ui-probe] URL 解析失败: ${err.message}\n`); process.exit(1); }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (_) {
    process.stderr.write('[ui-probe] 依赖缺失：未找到 playwright。请先执行 `npm install` 安装依赖。\n');
    process.exit(1);
  }

  const outDir = resolve(opts.out);
  await mkdir(outDir, { recursive: true });
  const shots = [];
  const perViewport = {};
  let browser;

  try {
    browser = await chromium.launch({ headless: true, executablePath: opts.executable || undefined });

    // ---- 1. 冷启动首帧（移动端视口，DPR=2）----
    const coldCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await coldCtx.addInitScript(installObservers);
    const coldPage = await coldCtx.newPage();
    try {
      await coldPage.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
      await coldPage.screenshot({ path: join(outDir, '01-cold-start.png') });
      shots.push('01-cold-start.png');
    } catch (err) {
      process.stderr.write(`[ui-probe] 冷启动抓拍失败: ${err.message}\n`);
    }
    await coldCtx.close();

    // ---- 1/2/3. 多视口截图 + 运行时采集 + 几何量化 ----
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.dpr,
        isMobile: vp.isMobile,
        hasTouch: vp.hasTouch,
      });
      await ctx.addInitScript(installObservers);
      const page = await ctx.newPage();
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
        try { await page.waitForLoadState('networkidle', { timeout: 6000 }); } catch (_) { /* 长连接应用忽略 */ }
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(500); // 等待渲染稳定

        await page.screenshot({ path: join(outDir, `${vp.key}.png`) });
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

        // v2.0：SoM 角标图 + 深度几何 + APCA（仅主移动端视口）
        let somMap = null, deep = null, apca = null, axe = null;
        if (vp.key === '02-mobile-390') {
          const som = await page.evaluate(buildSoM);
          await page.screenshot({ path: join(outDir, '02b-mobile-som.png') });
          shots.push('02b-mobile-som.png');
          await page.evaluate(removeSoM);
          somMap = som.somMap;
          deep = await page.evaluate(collectDeepGeometry);
          apca = await page.evaluate(collectApca);
          axe = await runAxe(page);
        }
        perViewport[vp.label] = { viewport: `${vp.width}x${vp.height}@${vp.dpr}`, dom, perf, somMap, deep, apca, axe };

        // ---- 4. 内存破坏性压测（仅主移动端视口执行，避免重复）----
        if (vp.key === '02-mobile-390') {
          const overflow = await page.evaluate(applyOverflowStress);
          await page.screenshot({ path: join(outDir, '05-stress-overflow-fallback.png'), fullPage: false });
          shots.push('05-stress-overflow-fallback.png');
          await page.evaluate(restoreOverflowStress);

          const empty = await page.evaluate(applyEmptyStress);
          await page.screenshot({ path: join(outDir, '06-stress-empty.png'), fullPage: false });
          shots.push('06-stress-empty.png');
          await page.evaluate(restoreEmptyStress);
          perViewport[vp.label].stress = { overflow, empty };
        }
      } catch (err) {
        process.stderr.write(`[ui-probe] ${vp.label} 采集失败: ${err.message}\n`);
      }
      await ctx.close();
    }
  } finally {
    if (browser) await browser.close();
  }

  const primary = perViewport['mobile-390'] || Object.values(perViewport)[0] || {};
  const telemetry = {
    meta: {
      tool: 'ui-probe',
      version: VERSION,
      target,
      generatedAt: new Date().toISOString(),
      outputDir: outDir,
      screenshots: shots,
      viewports: VIEWPORTS.map((v) => ({ label: v.label, size: `${v.width}x${v.height}`, dpr: v.dpr })),
      note: '所有数值均由无头浏览器客观测量，Agent 必须直接引用本文件，禁止凭截图编造数字',
    },
    runtime: primary.perf || null,
    geometry: primary.dom || null,
    stress: primary.stress || null,
    somMap: primary.somMap || null,
    deep: primary.deep || null,
    apca: primary.apca || null,
    axe: primary.axe || null,
    perViewport,
    verdicts: buildVerdicts(primary),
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
        note: '确定性指标前后对比；下降为改善的字段：touchUnder44/topControlPercent/nativeSelect/contrastBelowAA/cls/tbt/axeViolations/apcaBelow/occluded/textOverflow',
        metrics: delta,
      }, null, 2), 'utf8');
      process.stdout.write(`[ui-probe] 增量报告: ${deltaPath}\n`);
      printDelta(delta);
    } else {
      process.stdout.write('[ui-probe] ⚠ 未找到 baseline/telemetry.json，跳过 delta 计算（先运行 --save-baseline）。\n');
    }
    const cmp = await buildComparison(baselineDir, afterDir, join(outDir, 'verify-comparison.png'), opts.executable);
    if (cmp) process.stdout.write(`[ui-probe] 视觉对比图: ${join(outDir, 'verify-comparison.png')}\n`);
  }
}

function buildVerdicts(primary) {
  const v = [];
  const d = primary.dom || {};
  const p = primary.perf || {};
  if (p.cls && p.cls.abnormal) v.push({ level: 'P0', code: 'A05', issue: `CLS=${p.cls.value} 超过 0.05 阈值` });
  if (d.overflow && d.overflow.horizontalOverflow) v.push({ level: 'P0', code: 'G03/H04', issue: `横向溢出 ${d.overflow.scrollWidth}px > ${d.overflow.innerWidth}px` });
  if (d.topControlArea && d.topControlArea.over30Percent) v.push({ level: 'P0', code: '红线A', issue: `顶部控制区占视口 ${d.topControlArea.percent}% (>30%)` });
  if (d.topControlArea && d.topControlArea.navWrapped) v.push({ level: 'P1', code: '红线A', issue: '导航发生文字折行' });
  if (d.touchTargets && d.touchTargets.under44 > 0) v.push({ level: 'P1', code: 'H01', issue: `${d.touchTargets.under44} 个触控热区 <44×44px` });
  if (d.nativeControls && (d.nativeControls.nativeSelect > 0 || d.nativeControls.nativeCheckbox > 0)) v.push({ level: 'P1', code: 'H03', issue: `未重绘原生控件: select=${d.nativeControls.nativeSelect}, checkbox=${d.nativeControls.nativeCheckbox}` });
  if (d.horizontalScrollContainers && d.horizontalScrollContainers.edgeGestureRiskCount > 0) v.push({ level: 'P1', code: 'A04', issue: `${d.horizontalScrollContainers.edgeGestureRiskCount} 个横向滚动容器存在边缘返回手势冲突` });
  if (d.safeArea && !d.safeArea.viewportFitCover) v.push({ level: 'P1', code: 'A04', issue: 'viewport 未声明 viewport-fit=cover' });
  if (d.transitions && d.transitions.noTransitionCount > 0) v.push({ level: 'P2', code: 'A05', issue: `${d.transitions.noTransitionCount} 个交互元素过渡时长为 0s` });
  if (p.longTasks && p.longTasks.max > 50) v.push({ level: 'P1', code: 'A01/A05', issue: `最长任务 ${p.longTasks.max}ms (>50ms)` });
  if (d.contrast && d.contrast.belowAA > 0) v.push({ level: 'P1', code: 'N08', issue: `${d.contrast.belowAA} 处文本对比度低于 WCAG AA（已做 alpha 合成）` });
  if (d.contrast && d.contrast.gradientManualReview > 0) v.push({ level: 'P2', code: 'N08', issue: `${d.contrast.gradientManualReview} 处渐变背景文本需人工复核对比度` });
  // v2.0 深度探针
  if (primary.axe && primary.axe.available && primary.axe.violationCount > 0) v.push({ level: 'P1', code: 'N08/E01', issue: `Axe WCAG 2.2 AA 扫描 ${primary.axe.violationCount} 项违规` });
  if (primary.apca && primary.apca.belowThreshold > 0) v.push({ level: 'P1', code: 'E01-APCA', issue: `${primary.apca.belowThreshold} 处文本 APCA Lc 低于阈值` });
  if (primary.deep && primary.deep.occludedTargets.length > 0) v.push({ level: 'P0', code: 'H05', issue: `${primary.deep.occludedTargets.length} 个可点击元素被物理遮挡（elementsFromPoint）` });
  if (primary.deep && primary.deep.unhandledTextOverflow.length > 0) v.push({ level: 'P1', code: 'H05', issue: `${primary.deep.unhandledTextOverflow.length} 处文本硬裁剪无省略号/line-clamp` });
  if (p.tbt && p.tbt.value > 200) v.push({ level: 'P1', code: 'A07', issue: `TBT=${p.tbt.value}ms 偏高（>200ms）` });
  if (typeof p.interactionPaintMs === 'number' && p.interactionPaintMs > 100) v.push({ level: 'P1', code: 'A07', issue: `交互帧延迟 ${p.interactionPaintMs}ms（>100ms）` });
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
截图        : ${t.meta.screenshots.length} 张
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
APCA Lc     : ${t.apca ? t.apca.belowThreshold + '/' + t.apca.checked + ' 处低于阈值' : 'N/A'}
物理遮挡    : ${t.deep ? t.deep.occludedTargets.length + ' 处' : 'N/A'}
文本硬裁剪  : ${t.deep ? t.deep.unhandledTextOverflow.length + ' 处' : 'N/A'}
对齐熵      : ${t.deep && t.deep.alignmentEntropy ? t.deep.alignmentEntropy.distinctLeftX + ' 种左边缘 / ' + t.deep.alignmentEntropy.cardCount + ' 卡片' : 'N/A'}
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

main().catch((err) => {
  process.stderr.write(`[ui-probe] 致命错误: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
