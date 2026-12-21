#!/usr/bin/env node
/**
 * ui-static —— 静态源码与功能契约审计器
 * ------------------------------------------------------------------
 * 零 AST 依赖，用精确词法/结构扫描提取功能契约、CSS 架构违规、
 * Svelte 5 语法违规与反作弊信号。
 *
 * 契约分级（v4.1）：
 *   - 硬契约（丢失即阻断）：localStorage 键名、IndexedDB/Dexie 库表名、
 *     Hash 路由前缀、核心业务函数名、关键事件类型（keydown/submit/hashchange）
 *   - 视图映射（非阻断）：DOM id / data-* / form name —— 允许推翻重做时变更，
 *     但应在 audit-report.json 的 viewMapping 中声明新旧对应
 *
 * 用法： node bin/static-audit.mjs <project-dir> [--save-baseline | --verify] [--out ./.ui-audit]
 */

import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, extname, relative, resolve } from 'node:path';
import process from 'node:process';

const SCAN_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.ts', '.svelte']);
const CSS_EXT = new Set(['.css']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.ui-audit', 'coverage',
  '.next', '.svelte-kit', 'test-results', '.output', '.vercel',
  '.loop', 'vendor', '.pwa-kit', '.workbuddy', '.workbuddy-ai',
  '.box-agent', '.box-agent-scratch', '.screenshots', '.analysis',
]);

const LAYOUT_PROPS = ['all', 'width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'padding'];
const CORE_FN_RE = /^(handle|filter|search|sort|save|load|render|toggle|select|submit|sync|init|apply|update|delete|add|remove|open|close|reset|clear|on[A-Z]|fetch|store|persist)/;

/* ---------------------------- 文件遍历 ---------------------------- */

async function walk(dir, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      await walk(join(dir, e.name), out);
    } else if (e.isFile()) {
      const ext = extname(e.name).toLowerCase();
      if (SCAN_EXT.has(ext) || CSS_EXT.has(ext)) out.push(join(dir, e.name));
    }
  }
  return out;
}

/* ---------------------------- 文本工具 ---------------------------- */

function stripCssComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, ''); }

/** 移除指定 at-rule 块（支持嵌套花括号）。 */
function removeAtRuleBlocks(css, preludeTest) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const at = css.indexOf('@', i);
    if (at === -1) { out += css.slice(i); break; }
    out += css.slice(i, at);
    const brace = css.indexOf('{', at);
    if (brace === -1) { out += css.slice(at); break; }
    const prelude = css.slice(at, brace);
    let depth = 1, j = brace + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const block = css.slice(at, j);
    if (!preludeTest(prelude)) out += block;
    i = j;
  }
  return out;
}

/** 移除 :root { ... } 规则块（用于硬编码色值统计时排除 token 定义）。 */
function removeRootBlocks(css) {
  return css.replace(/:root[^{}]*\{[^{}]*\}/g, '');
}

function uniq(arr) { return Array.from(new Set(arr)); }

/* ---------------------------- 契约提取 ---------------------------- */

function extractContract(texts) {
  const ids = new Set(), dataAttrs = new Set(), formNames = new Set();
  const storageKeys = new Set(), dexieDbs = new Set(), dexieTables = new Set();
  const hashRoutes = new Set(), shortcuts = new Set(), coreFunctions = new Set();
  const eventTypes = {};

  const addAll = (re, text, set, group = 1) => {
    for (const m of text.matchAll(re)) { const v = m[group]; if (v) set.add(v); }
  };

  for (const { text } of texts) {
    // DOM 视图锚点
    addAll(/\bid\s*=\s*["']([^"']+)["']/g, text, ids);
    addAll(/getElementById\(\s*['"`]([^'"`]+)['"`]/g, text, ids);
    addAll(/querySelector\(\s*['"`]#([A-Za-z0-9_-]+)/g, text, ids);
    addAll(/\b(data-[a-zA-Z0-9-]+)/g, text, dataAttrs);
    addAll(/\bname\s*=\s*["']([^"']+)["']/g, text, formNames);

    // 存储键
    addAll(/(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"`]([^'"`]+)['"`]/g, text, storageKeys);
    addAll(/(?:localStorage|sessionStorage)\.key\s*=\s*['"`]([^'"`]+)['"`]/g, text, storageKeys);

    // IndexedDB / Dexie
    addAll(/indexedDB\.open\(\s*['"`]([^'"`]+)['"`]/g, text, dexieDbs);
    addAll(/new\s+Dexie\(\s*['"`]([^'"`]+)['"`]/g, text, dexieDbs);
    addAll(/\.table\(\s*['"`]([^'"`]+)['"`]/g, text, dexieTables);
    for (const storesMatch of text.matchAll(/\.stores\s*\(\s*\{([\s\S]*?)\}\s*\)/g)) {
      for (const line of storesMatch[1].split(',')) {
        const t = line.trim().match(/^['"`]?([A-Za-z0-9_]+)['"`]?\s*:/);
        if (t) dexieTables.add(t[1]);
      }
    }

    // Hash 路由
    addAll(/location\.hash\s*=\s*['"`]([^'"`]*)['"`]/g, text, hashRoutes);
    for (const m of text.matchAll(/#\/[A-Za-z0-9_\-/]*/g)) hashRoutes.add(m[0]);

    // 事件类型统计
    for (const m of text.matchAll(/addEventListener\(\s*['"]([a-z]+)['"]/g)) eventTypes[m[1]] = (eventTypes[m[1]] || 0) + 1;
    for (const m of text.matchAll(/on:([a-z]+)=/g)) eventTypes[m[1]] = (eventTypes[m[1]] || 0) + 1;

    // 快捷键
    addAll(/\.key\s*===?\s*['"]([^'"]+)['"]/g, text, shortcuts);
    addAll(/\bkey\s*===?\s*['"]([^'"]+)['"]/g, text, shortcuts);

    // 核心业务函数
    addAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g, text, coreFunctions);
    for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g)) {
      if (CORE_FN_RE.test(m[1])) coreFunctions.add(m[1]);
    }
    addAll(/addEventListener\(\s*['"][a-z]+['"]\s*,\s*([A-Za-z_$][\w$]*)/g, text, coreFunctions);

    // 过滤非核心函数名
    for (const fn of Array.from(coreFunctions)) {
      if (!CORE_FN_RE.test(fn) && !/^on[A-Z]/.test(fn)) coreFunctions.delete(fn);
    }
  }

  return {
    ids: uniq([...ids]).sort(),
    dataAttrs: uniq([...dataAttrs]).sort(),
    formNames: uniq([...formNames]).sort(),
    storageKeys: uniq([...storageKeys]).sort(),
    indexedDB: uniq([...dexieDbs]).sort(),
    dexieTables: uniq([...dexieTables]).sort(),
    hashRoutes: uniq([...hashRoutes]).sort(),
    eventTypes,
    shortcuts: uniq([...shortcuts]).sort(),
    coreFunctions: uniq([...coreFunctions]).sort(),
  };
}

/* ---------------------------- CSS 扫描 ---------------------------- */

/**
 * 判断一条 CSS 选择器（可含逗号列表）是否真正指向可交互控件。
 * 只看最右侧目标复合选择器，避免 `.filter-toggle` / `.site-header .eyebrow` /
 * `.filter-shell` / `.filter-block > summary::-webkit-details-marker` 这类容器或非交互元素
 * 被误判为「用 display:none 隐藏交互控件」（cs2-schedule / cyber-egg-memo 实测误报）。
 */
function selectorTargetsInteractive(selectorList) {
  return String(selectorList || '').split(',').some((raw) => {
    const sel = raw.trim().toLowerCase().replace(/::[a-z-]+(\([^)]*\))?/g, '');
    if (!sel) return false;
    const parts = sel.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
    const target = parts[parts.length - 1] || '';
    if (!target) return false;
    if (/^(button|input|select|textarea|a)(?![\w-])/.test(target)) return true;
    if (/\[role\s*=/.test(target)) return true;
    if (/\.(btn|button|pill|chip)(?![\w-])/.test(target)) return true;
    return false;
  });
}

function scanCss(cssTexts) {
  const hardcodedSamples = [];
  const transitionSamples = [];
  const hoverSamples = [];
  const zSamples = [];
  let hardcodedColors = 0, nonCompositedTransitions = 0, unsafeHoverRules = 0, zIndexWars = 0, importantCount = 0, hiddenInteractiveRules = 0;

  const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;

  for (const css of cssTexts) {
    const clean = stripCssComments(css);

    // 硬编码色值（排除 :root 定义块）
    const noRoot = removeRootBlocks(clean);
    const colors = noRoot.match(colorRe) || [];
    if (colors.length) {
      hardcodedColors += colors.length;
      if (hardcodedSamples.length < 8) hardcodedSamples.push(colors.slice(0, 4));
    }

    // 非合成层过渡（排除显式 0s / 0ms 无时长过渡）
    for (const re of [/transition\s*:\s*([^;{}]+)/g, /transition-property\s*:\s*([^;{}]+)/g]) {
      let m;
      while ((m = re.exec(clean))) {
        const val = m[1].toLowerCase();
        if (/transition\s*:/.test(m[0]) && /\b0(\.0+)?m?s\b/.test(val) && !/\b0?\.\d+m?s\b|\b[1-9]\d*(\.\d+)?m?s\b/.test(val)) continue;
        const hit = LAYOUT_PROPS.find((p) => new RegExp(`(^|[\\s,])${p}([\\s,]|$)`).test(val));
        if (hit) {
          nonCompositedTransitions++;
          if (transitionSamples.length < 8) transitionSamples.push({ property: hit, snippet: m[0].slice(0, 60) });
        }
      }
    }

    // 未包裹在 @media (hover: hover) 内的 :hover
    const noHoverMedia = removeAtRuleBlocks(clean, (prelude) => /@media/i.test(prelude) && /hover/i.test(prelude));
    const hoverMatches = noHoverMedia.match(/:hover\b/g) || [];
    if (hoverMatches.length) {
      unsafeHoverRules += hoverMatches.length;
      if (hoverSamples.length < 8) {
        const selRe = /([^{}]+):hover[^{]*\{/g;
        let m;
        while ((m = selRe.exec(noHoverMedia)) && hoverSamples.length < 8) hoverSamples.push(m[1].trim().slice(0, 50));
      }
    }

    // z-index 战争
    let m;
    const zRe = /z-index\s*:\s*(-?\d+)/g;
    while ((m = zRe.exec(clean))) {
      const z = parseInt(m[1], 10);
      if (z > 100) { zIndexWars++; if (zSamples.length < 8) zSamples.push(z); }
    }

    // !important 滥用（排除 @media (prefers-reduced-motion: reduce) 无障碍标准覆写）
    const noReducedMotion = removeAtRuleBlocks(clean, (prelude) => /prefers-reduced-motion/i.test(prelude));
    importantCount += (noReducedMotion.match(/!important/g) || []).length;

    // 反作弊：用 display:none 隐藏交互控件（严格词边界，避免误伤 .meta/.area/.media/.cta）
    const hideRe = /([^{}]+)\{[^{}]*display\s*:\s*none[^{}]*\}/g;
    while ((m = hideRe.exec(clean))) {
      if (selectorTargetsInteractive(m[1])) hiddenInteractiveRules++;
    }
  }

  return {
    hardcodedColors: { count: hardcodedColors, samples: hardcodedSamples },
    nonCompositedTransitions: { count: nonCompositedTransitions, samples: transitionSamples },
    unsafeHoverRules: { count: unsafeHoverRules, samples: hoverSamples },
    zIndexWars: { count: zIndexWars, samples: zSamples },
    importantCount,
    hiddenInteractiveRules,
  };
}

/* ---------------------------- Svelte 5 语法检查 ---------------------------- */

function scanSvelte(texts, svelteMajor = 0) {
  const violations = [];
  // Svelte 5 的 legacy 兼容模式是官方合法用法：整个组件都用 $: / export let /
  // createEventDispatcher 而不含任何 rune 时，组件会运行在 legacy 模式（cyber-egg-memo 实测 121 处误报）。
  // 只有「同一组件混用 runes 与 legacy 语法」才构成 Svelte 5 违规；非 Svelte 5 项目维持原判定。
  const svelte5Project = svelteMajor >= 5;
  const RUNE_RE = /\$(?:state|derived|effect|props|bindable|inspect|host)\b/;
  for (const { file, text, ext } of texts) {
    if (ext !== '.svelte') continue;
    const hasRunes = RUNE_RE.test(text);
    if (svelte5Project && !hasRunes) continue; // 纯 legacy 模式组件：合法
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/\bexport\s+let\s+/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-export-let', snippet: line.trim().slice(0, 80) });
      if (/^\s*\$:\s/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-reactive-statement', snippet: line.trim().slice(0, 80) });
      if (/createEventDispatcher/.test(line)) violations.push({ file, line: i + 1, rule: 'svelte4-createEventDispatcher', snippet: line.trim().slice(0, 80) });
    });
  }
  return violations;
}

/* ---------------------------- 反作弊 / IME ---------------------------- */

function scanAntiCheat(texts, css) {
  let inputListeners = 0, hasCompositionGuard = false;
  for (const { text } of texts) {
    inputListeners += (text.match(/addEventListener\(\s*['"]input['"]/g) || []).length;
    inputListeners += (text.match(/\boninput\s*=/g) || []).length;
    inputListeners += (text.match(/bind:input/g) || []).length;
    if (/isComposing|compositionstart|compositionend/.test(text)) hasCompositionGuard = true;
  }
  return {
    ime: { inputListeners, hasCompositionGuard, risky: inputListeners > 0 && !hasCompositionGuard },
    css: { importantCount: css.importantCount, hiddenInteractiveRules: css.hiddenInteractiveRules },
  };
}

/* ---------------------------- v5.2 拖动替代静态信号（参考，不阻断） ---------------------------- */
/*
 * WCAG 2.5.7「拖动动作」：自定义拖拽（HTML5 DnD / pointer 拖拽 / touch 拖动排序、滑块）必须
 * 提供键盘或按钮替代路径。纯静态无法证明「相邻按钮」是否真的实现同一功能，故本信号只做
 * 参考：报告拖动来源，并标注同文件是否存在「可能的替代线索」。
 *
 * 替代线索（file 级近似）：aria-keyshortcuts / role="slider" / <input type=range> /
 * 上移·下移·置顶·移到底 等按钮文案 / 方向键（ArrowUp/Down/Left/Right）键盘处理。
 * 局限：替代可能跨文件（组件库），此近似按「同文件」判定，跨文件情形会漏判为无替代。
 */

const DRAG_ALT_RE = /aria-keyshortcuts|role\s*=\s*["']?slider\b|type\s*=\s*["']?range\b|<input[^>]*\brange\b|上移|下移|置顶|置底|移到顶部|移到末尾|移到底部|move\s*up|move\s*down|moveUp|moveDown|move-up|move-down|Arrow(?:Up|Down|Left|Right)/i;
const DRAG_SCAN_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.ts', '.svelte']);

function scanDragAlternatives(texts) {
  const samples = [];
  let count = 0;
  let missingAlternative = 0;
  for (const { file, text, ext } of texts) {
    if (!DRAG_SCAN_EXT.has(ext)) continue;
    const lines = text.split(/\r?\n/);
    const hasAlternative = DRAG_ALT_RE.test(text);
    const hasPointerDrag = /pointerdown/i.test(text) && /pointermove/i.test(text);

    const found = [];
    lines.forEach((line, i) => {
      // HTML5 原生拖拽属性
      if (/\bdraggable\s*=\s*(?:"true"|'true'|\{true\}|true\b)/i.test(line)) found.push({ line: i + 1, kind: 'draggable-attr' });
      // drag 事件监听（addEventListener('dragstart') / on:dragstart / onDragStart）
      else if (/\bdragstart\b|onDragStart/i.test(line)) found.push({ line: i + 1, kind: 'dragstart' });
      // 触摸拖动（自定义 touchmove 定位/排序/滑块）
      else if (hasPointerDrag ? false : /\btouchmove\b/i.test(line)) found.push({ line: i + 1, kind: 'touch-drag' });
    });
    // pointerdown + pointermove 组合 = 自定义指针拖拽（每文件记一次，定位到首个 pointermove）
    if (hasPointerDrag && !found.some((f) => f.kind === 'draggable-attr' || f.kind === 'dragstart')) {
      const idx = lines.findIndex((l) => /pointermove/i.test(l));
      found.push({ line: idx >= 0 ? idx + 1 : 1, kind: 'pointer-drag' });
    }

    for (const f of found) {
      count++;
      if (!hasAlternative) missingAlternative++;
      if (samples.length < 40) samples.push({ file, line: f.line, kind: f.kind, hasAlternative });
    }
  }
  return { count, missingAlternative, samples };
}

/* ---------------------------- v5.0 交互体验静态信号 ---------------------------- */

function scanUxSignals(cssTexts, texts) {
  const css = cssTexts.join('\n');
  const code = texts.map((t) => t.text || '').join('\n');
  const countCss = (re) => (css.match(re) || []).length;
  const countCode = (re) => (code.match(re) || []).length;
  const hasAnimation = /animation\s*:|@keyframes\b|transition\s*:/.test(css);
  return {
    // WCAG 2.3.3 / 2.2.2：有动画/过渡却无减少动态偏好
    prefersReducedMotion: /prefers-reduced-motion/i.test(css),
    hasAnimation,
    // WCAG 2.4.7：焦点可见（:focus-visible 规则数；裸 outline:none 抑制数）
    focusVisibleRules: countCss(/:focus-visible\b/g),
    focusStyles: countCss(/:focus(?!-visible|-within)\b/g),
    focusOutlineSuppress: countCss(/outline\s*:\s*(?:none|0)(?![\w.])/gi),
    // WCAG 1.4.4：禁止缩放（viewport meta）
    zoomDisabled: /user-scalable\s*=\s*no|maximum-scale\s*=\s*["']?1(?:\.0)?["']?/i.test(code),
    // A04：视口声明 viewport-fit=cover 后是否用了 env(safe-area-inset-*)
    safeAreaInsets: countCss(/env\(\s*safe-area-inset/gi),
    // WCAG 4.1.3 / N01：状态播报区域（aria-live / role=status|alert）
    ariaLiveRegions: countCode(/aria-live\s*=|role\s*=\s*["'](?:status|alert)["']/gi),
    // WCAG 2.4.1：跳过导航 / 直接到主内容（只认 skip-link 语义，不把「跳过」业务文案/注释当信号）
    skipLink: /href\s*=\s*["']#(?:main|content|grid|list|app|root)["']|skip[\s-]?link|skip\s+to\s+(?:main|content)|跳到主(?:要)?内容|跳至正文|跳到[^\s<]{0,8}列表|前往主(?:要)?内容|跳过导航/i.test(code),
    // N05/N03：破坏性操作的确认或撤销线索（弱证据，仅作信号）
    confirmUndoHints: countCode(/\bconfirm\s*\(|beforeunload|\bundo\b|撤销/g),
    // WCAG 2.5.7：自定义拖拽是否有键盘/按钮替代（参考信号，不阻断）
    dragAlternative: scanDragAlternatives(texts),
  };
}

/* ---------------------------- 安全：innerHTML 插值转义扫描 ---------------------------- */
/*
 * 识别「进入 HTML 解析类 sink 的模板里出现 ${…} / + 变量 +，但该表达式未经转义」的写法。
 *
 * sink（把字符串当 HTML 解析）：
 *   元素 .innerHTML / .outerHTML 赋值、insertAdjacentHTML(pos, html)、document.write(ln)、
 *   Svelte {@html expr}。
 * 明确不视为 sink（因此从不误报）：
 *   .textContent 赋值、createElement/textContent、insertAdjacentText、属性 getter（el.outerHTML 读）。
 *
 * 被扫描的「动态片段」只有两类：
 *   ① 模板字符串里的 ${expr}
 *   ② 顶层字符串拼接里的 + expr +（非字符串字面量操作数）
 * 纯静态 HTML 结构（不含 ${}、不含数据拼接）不产生任何片段 → 不报。
 *
 * 片段安全判定（白名单）：
 *   - 纯字面量：'...' / "..." / `无${}` / 数字 / true / false / null / undefined
 *   - 转义函数包裹：escapeHtml / escapeHTML / esc / escapeAttr / escapeAttribute / escapeHtmlAttr /
 *     escapeText / sanitizeHTML / encodeURIComponent / encodeURI
 *   - 顶层三元 cond ? A : B（或 cond ? A）且 A、B 各自安全
 *   - 顶层 || / ?? 各分支均安全
 *   - 变量仅在「同文件最近一次赋值」可解析为上述安全表达式时豁免（一级数据流回溯）
 * 其余动态片段计入风险，reason 标注类型，供人工三分类（真风险 / 误报 / 待人工）。
 */

const ESCAPE_FN_RE = /^(escapeHtml|escapeHTML|esc|escapeAttr|escapeAttribute|escapeHtmlAttr|escapeText|sanitizeHTML|encodeURIComponent|encodeURI)\s*\(/;
const MAX_RISK_SAMPLES = 120;

function lineAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * 从 start（RHS 首字符）读取一个完整表达式，返回 { end, rhs }。
 * 支持嵌套模板字符串、括号、字符串与注释；在底层代码帧深度 0 遇到终止符停止。
 * opts.arg = true 表示这是函数实参（遇顶层 ) 或 , 停止）；opts.brace = true 表示 {@html ...}（遇顶层 } 停止）。
 */
function readExpression(text, start, opts = {}) {
  const stack = [{ t: 'code', p: 0, b: 0, k: 0 }];
  let i = start;
  while (i < text.length) {
    const top = stack[stack.length - 1];
    const ch = text[i], nx = text[i + 1];
    if (top.t === 'code') {
      const bottom = stack.length === 1;
      if (bottom && top.p === 0 && top.b === 0 && top.k === 0) {
        if (ch === ';') break;
        if (opts.brace && ch === '}') break;
        if (opts.arg && (ch === ')' || ch === ',')) break;
        if (ch === '\n') {
          // 上一有效字符是运算符/逗号/括号，或下一有效字符是续行运算符（? : . + 等）→ 续行
          let j = i - 1;
          while (j >= start && /\s/.test(text[j])) j--;
          const prev = text[j];
          let k = i + 1;
          while (k < text.length && /\s/.test(text[k])) k++;
          const nextSig = text[k];
          const prevCont = prev && /[+\-*/?:,&|(=]/.test(prev);
          const nextCont = nextSig && /[?:.+\-*/%&|<,=(]/.test(nextSig);
          if (!prevCont && !nextCont) break;
        }
      }
      if (ch === "'") { stack.push({ t: 'str', q: "'" }); i++; continue; }
      if (ch === '"') { stack.push({ t: 'str', q: '"' }); i++; continue; }
      if (ch === '`') { stack.push({ t: 'tpl' }); i++; continue; }
      if (ch === '/' && nx === '/') { stack.push({ t: 'line' }); i += 2; continue; }
      if (ch === '/' && nx === '*') { stack.push({ t: 'block' }); i += 2; continue; }
      if (ch === '(') top.p++;
      else if (ch === ')') { if (top.p === 0 && !top.sub) break; if (top.p > 0) top.p--; }
      else if (ch === '{') top.b++;
      else if (ch === '}') {
        if (top.sub && top.b === 0 && top.p === 0 && top.k === 0) { stack.pop(); i++; continue; }
        if (top.b === 0 && !top.sub) break;
        if (top.b > 0) top.b--;
      }
      else if (ch === '[') top.k++;
      else if (ch === ']') top.k--;
      i++; continue;
    }
    if (top.t === 'str') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === top.q) { stack.pop(); i++; continue; }
      if (ch === '\n') { stack.pop(); continue; }
      i++; continue;
    }
    if (top.t === 'tpl') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { stack.pop(); i++; continue; }
      if (ch === '$' && nx === '{') { stack.push({ t: 'code', p: 0, b: 0, k: 0, sub: true }); i += 2; continue; }
      i++; continue;
    }
    if (top.t === 'line') { if (ch === '\n') stack.pop(); i++; continue; }
    if (top.t === 'block') { if (ch === '*' && nx === '/') { stack.pop(); i += 2; continue; } i++; continue; }
  }
  return { end: i, rhs: text.slice(start, i) };
}

/** 提取 str 中所有模板字符串 ${...} 的内部表达式（展开嵌套模板）。 */
function collectInterpolations(str) {
  const out = [];
  const stack = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i], nx = str[i + 1];
    const top = stack[stack.length - 1];
    if (top && top.t === 'line') { if (ch === '\n') stack.pop(); continue; }
    if (top && top.t === 'str') {
      if (ch === '\\') { i++; continue; }
      if (ch === top.q) stack.pop();
      continue;
    }
    if (top && top.t === 'code') {
      if (ch === "'") { stack.push({ t: 'str', q: "'" }); continue; }
      if (ch === '"') { stack.push({ t: 'str', q: '"' }); continue; }
      if (ch === '`') { stack.push({ t: 'tpl' }); continue; }
      if (ch === '/' && nx === '/') { stack.push({ t: 'line' }); i++; continue; }
      if (ch === '(') top.p++;
      else if (ch === ')') top.p--;
      else if (ch === '{') top.b++;
      else if (ch === '}') {
        if (top.b === 0) {
          // 关闭 ${ ... }
          const startBrace = top.start;
          out.push(str.slice(startBrace, i));
          stack.pop();
          continue;
        }
        top.b--;
      }
      continue;
    }
    // tpl mode (top.t === 'tpl' or empty)
    if (ch === '\\') { i++; continue; }
    if (ch === '`' && top && top.t === 'tpl') { stack.pop(); continue; }
    if (ch === '$' && nx === '{') {
      stack.push({ t: 'code', p: 0, b: 0, k: 0, start: i + 2 });
      i++;
      continue;
    }
    if (ch === '`' && !top) { stack.push({ t: 'tpl' }); continue; }
  }
  return out;
}

/** 顶层按分隔符切分（忽略字符串/模板/括号内部）。 */
function splitTopLevel(str, sepChar) {
  const parts = [];
  let depth = 0, strMode = null, last = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i], nx = str[i + 1];
    if (strMode) {
      if (ch === '\\') { i++; continue; }
      if (ch === strMode) strMode = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { strMode = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === sepChar) { parts.push(str.slice(last, i)); last = i + 1; }
  }
  parts.push(str.slice(last));
  return parts;
}

function stripOuterParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    // 确认最外层括号成对覆盖整体
    let depth = 0, ok = true;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0 && i !== t.length - 1) { ok = false; break; } }
    }
    if (!ok) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

function isStringLiteral(s) {
  const t = s.trim();
  if (/^'(?:[^'\\]|\\.)*'$/.test(t)) return true;
  if (/^"(?:[^"\\]|\\.)*"$/.test(t)) return true;
  return false;
}

function isLiteral(s) {
  const t = s.trim();
  if (!t) return true;
  if (isStringLiteral(t)) return true;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return true;
  if (/^(true|false|null|undefined)$/.test(t)) return true;
  if (t.startsWith('`') && t.endsWith('`')) {
    // 模板字符串：仅当内部无任何 ${} 插值时为纯字面量
    return collectInterpolations(t).length === 0;
  }
  return false;
}

/**
 * 判定单个表达式片段是否安全。返回 { safe, reason, riskyParts? }
 * ctx = { resolve(id) -> string|null }  一级变量回溯（解析同文件最近一次赋值 RHS）
 */
function classifyFragment(expr, ctx) {
  let e = stripOuterParens(expr);
  if (!e) return { safe: true };
  if (isLiteral(e)) return { safe: true };

  // 转义函数包裹
  if (ESCAPE_FN_RE.test(e)) return { safe: true };

  // 模板字符串：含 ${} 则逐个判定
  if (e.startsWith('`') && e.endsWith('`')) {
    const frags = collectInterpolations(e);
    if (frags.length === 0) return { safe: true };
    return classifyMany(frags, ctx, 'interpolation-not-escaped');
  }

  // 顶层字符串拼接：各操作数（除字面量）都安全才安全
  const concatParts = splitTopLevel(e, '+');
  if (concatParts.length > 1) {
    const bad = [];
    for (const op of concatParts) {
      if (isStringLiteral(op)) continue;
      const r = classifyFragment(op, ctx);
      if (!r.safe) bad.push({ expr: op.trim().slice(0, 80), reason: r.reason });
    }
    return bad.length ? { safe: false, reason: bad[0].reason, bad } : { safe: true };
  }

  // 顶层三元 cond ? A : B
  const q = splitTernary(e);
  if (q) {
    const a = classifyFragment(q.then, ctx);
    const b = q.else ? classifyFragment(q.else, ctx) : { safe: true };
    if (a.safe && b.safe) return { safe: true };
    return { safe: false, reason: (a.safe ? b : a).reason };
  }

  // 顶层 || / ??：各分支都安全才安全
  for (const op of ['??', '||']) {
    const seg = splitTopLevelByOp(e, op);
    if (seg.length > 1) {
      const all = seg.map((s) => classifyFragment(s, ctx));
      if (all.every((x) => x.safe)) return { safe: true };
      return { safe: false, reason: all.find((x) => !x.safe).reason };
    }
  }

  // 单个标识符：尝试一级回溯
  if (/^[A-Za-z_$][\w$]*$/.test(e)) {
    const resolved = ctx.resolve ? ctx.resolve(e) : null;
    if (resolved != null) {
      const inner = classifyFragment(resolved, { ...ctx, resolve: ctx.resolveDeep });
      if (inner.safe) return { safe: true };
    }
    return { safe: false, reason: 'identifier-not-escaped' };
  }

  // 函数调用 / 成员访问 / 其它动态表达式
  return { safe: false, reason: 'dynamic-html-source' };
}

function classifyMany(fragExprs, ctx, reason) {
  const bad = [];
  for (const f of fragExprs) {
    const r = classifyFragment(f, ctx);
    if (!r.safe) bad.push({ expr: f.trim(), reason: r.reason || reason });
  }
  return bad.length ? { safe: false, reason: bad[0].reason, bad } : { safe: true };
}

/** 拆分顶层三元 a ? b : c，返回 { cond, then, else } 或 null。 */
function splitTernary(s) {
  const t = s;
  let depth = 0, qIdx = -1, colonIdx = -1, stackTpl = 0, str = null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (str) { if (ch === '\\') { i++; continue; } if (ch === str) str = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { str = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '?' && t[i + 1] !== '.' && t[i + 1] !== '?') { if (qIdx === -1) qIdx = i; }
    else if (depth === 0 && ch === ':' && qIdx !== -1 && colonIdx === -1) colonIdx = i;
  }
  if (qIdx === -1) return null;
  const cond = t.slice(0, qIdx).trim();
  if (colonIdx === -1) return { cond, then: t.slice(qIdx + 1).trim(), else: null };
  return {
    cond,
    then: t.slice(qIdx + 1, colonIdx).trim(),
    else: t.slice(colonIdx + 1).trim(),
  };
}

function splitTopLevelByOp(s, op) {
  const parts = [];
  let depth = 0, str = null, last = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (str) { if (ch === '\\') { i++; continue; } if (ch === str) str = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { str = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && s.startsWith(op, i)) { parts.push(s.slice(last, i)); last = i + op.length; i += op.length - 1; }
  }
  parts.push(s.slice(last));
  return parts;
}

/** 从 RHS 表达式体中分析风险片段，返回 [{ exprSnippet, reason }]。 */
function analyzeRhs(rhs, ctx) {
  const risky = [];
  const trimmed = rhs.trim();
  if (!trimmed) return risky;

  // 含模板字符串：抽取所有 ${...}
  if (trimmed.includes('`')) {
    const frags = collectInterpolations(trimmed);
    for (const f of frags) {
      const r = classifyFragment(f, ctx);
      if (r.safe) continue;
      if (r.bad) { for (const b of r.bad) risky.push({ exprSnippet: b.expr, reason: b.reason }); }
      else risky.push({ exprSnippet: f.trim(), reason: r.reason || 'interpolation-not-escaped' });
    }
    return risky;
  }

  // 无模板：若是拼接，逐操作数判定
  const operands = splitTopLevel(trimmed, '+');
  if (operands.length > 1) {
    for (const op of operands) {
      if (isStringLiteral(op)) continue;
      const r = classifyFragment(op, ctx);
      if (r.safe) continue;
      if (r.bad) { for (const b of r.bad) risky.push({ exprSnippet: b.expr, reason: b.reason }); }
      else risky.push({ exprSnippet: op.trim().slice(0, 80), reason: r.reason || 'concat-not-escaped' });
    }
    return risky;
  }

  // 单表达式（变量 / 调用 / 字面量）
  const r = classifyFragment(trimmed, ctx);
  if (!r.safe) risky.push({ exprSnippet: trimmed.slice(0, 80), reason: r.reason || 'dynamic-html-source' });
  return risky;
}

/** 为该文件构建变量一级回溯器：identifier -> 最近一次赋值的 RHS 表达式串。 */
function makeResolver(text) {
  // 收集 (const|let|var|) id = RHS  （RHS 取到行末/分号，用 readExpression 更稳，但此处轻量）
  const assigns = new Map(); // id -> array of {idx, rhs}
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let m;
  while ((m = re.exec(text))) {
    const id = m[1];
    const start = re.lastIndex;
    const { rhs } = readExpression(text, start);
    if (!assigns.has(id)) assigns.set(id, []);
    assigns.get(id).push({ idx: m.index, rhs });
  }
  // 也收集 `id += ...` 追加模式（拼接累积）—— 视为风险来源，返回 null 让上层按变量判风险
  return function resolve(id, beforeIdx = Infinity, depth = 0) {
    const list = assigns.get(id);
    if (!list || depth > 2) return null;
    let best = null;
    for (const a of list) if (a.idx <= beforeIdx && (!best || a.idx > best.idx)) best = a;
    if (!best) best = list[list.length - 1];
    return best ? best.rhs : null;
  };
}

/** 主入口：扫描一组文本，返回 { count, samples }。 */
function scanInnerHtmlInterpolation(texts) {
  const samples = [];
  let count = 0;

  // sink 正则：(需要区分赋值 = / +=，且排除 == / =>)
  const assignmentRe = /\.(innerHTML|outerHTML)\s*(?:=(?![=>])|\+=)\s*/g;
  const insertAdjRe = /\binsertAdjacentHTML\s*\(\s*[^,)]+,\s*/g;
  const docWriteRe = /\bdocument\.write(?:ln)?\s*\(\s*/g;
  const svelteHtmlRe = /\{@html\s+/g;

  for (const { file, text, ext } of texts) {
    // 只为 JS 类文件与 .svelte/.html 建立解析器
    const resolver = makeResolver(text);
    const ctx = { resolve: (id) => resolver(id, Infinity, 0), resolveDeep: (id) => resolver(id, Infinity, 1) };

    const sinks = [];
    let m;
    for (const [re, kind] of [
      [assignmentRe, 'assign'],
      [insertAdjRe, 'arg'],
      [docWriteRe, 'arg'],
      [svelteHtmlRe, 'brace'],
    ]) {
      re.lastIndex = 0;
      while ((m = re.exec(text))) {
        const start = re.lastIndex;
        // 跳过空赋值 `= ''` 等：readExpression 会得到空串，随后无片段
        const { rhs } = readExpression(text, start, { arg: kind === 'arg', brace: kind === 'brace' });
        sinks.push({ idx: m.index, rhs, kind });
      }
    }
    // 去重（同一 idx 只处理一次）
    const seen = new Set();
    for (const s of sinks) {
      if (seen.has(s.idx)) continue;
      seen.add(s.idx);
      const line = lineAt(text, s.idx);
      const risky = analyzeRhs(s.rhs, ctx);
      for (const r of risky) {
        count++;
        if (samples.length < MAX_RISK_SAMPLES) {
          const rawLine = text.split(/\r?\n/)[line - 1] || '';
          samples.push({
            file,
            line,
            snippet: rawLine.trim().slice(0, 160),
            expr: r.exprSnippet.slice(0, 120),
            reason: r.reason,
          });
        }
      }
    }
  }

  return { count, samples };
}

/* ---------------------------- 契约比对 ---------------------------- */

function diffContract(base, cur) {
  const lost = (a = [], b = []) => a.filter((x) => !b.includes(x));
  const missingHard = [];
  for (const k of ['storageKeys', 'indexedDB', 'dexieTables', 'hashRoutes', 'coreFunctions', 'shortcuts']) {
    for (const v of lost(base[k], cur[k])) missingHard.push({ type: k, value: v });
  }
  // 关键事件类型：基线存在且当前归零
  for (const evt of ['keydown', 'submit', 'hashchange']) {
    if ((base.eventTypes && base.eventTypes[evt] > 0) && !(cur.eventTypes && cur.eventTypes[evt] > 0)) {
      missingHard.push({ type: 'eventType', value: evt });
    }
  }
  const missingViewAnchors = [];
  for (const k of ['ids', 'dataAttrs', 'formNames']) {
    for (const v of lost(base[k], cur[k])) missingViewAnchors.push({ type: k, value: v });
  }
  return { missingHooks: missingHard, missingViewAnchors };
}

/* ---------------------------- 主流程 ---------------------------- */

function printHelp() {
  process.stdout.write(`ui-static —— 静态源码与功能契约审计器

用法:
  node bin/static-audit.mjs <project-dir> [options]

选项:
  --save-baseline   保存当前契约与扫描结果为基准（.ui-audit/baseline/static-audit.json）
  --verify          对比基准，输出 missingHooks（硬契约丢失）/ missingViewAnchors
  -o, --out <dir>   输出目录（默认 ./.ui-audit）
  -h, --help        显示本帮助

输出:
  <out>/static-audit.json   契约 + CSS 架构 + Svelte5 + 反作弊扫描
  <out>/contract.json       当前功能契约快照
`);
}

function parseArgs(argv) {
  const o = { dir: null, out: './.ui-audit', saveBaseline: false, verify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--save-baseline') o.saveBaseline = true;
    else if (a === '--verify') o.verify = true;
    else if (a === '-o' || a === '--out') o.out = argv[++i];
    else if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
    else if (!o.dir) o.dir = a;
  }
  return o;
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`[ui-static] 参数错误: ${e.message}\n`); process.exit(1); }
  if (o.help) { printHelp(); return; }
  if (!o.dir) { process.stderr.write('[ui-static] 缺少 <project-dir>，使用 --help 查看用法。\n'); process.exit(1); }

  const projectDir = resolve(o.dir);
  let st;
  try { st = await stat(projectDir); } catch (_) { process.stderr.write(`[ui-static] 目录不存在: ${projectDir}\n`); process.exit(1); }
  if (!st.isDirectory()) { process.stderr.write('[ui-static] 传入路径不是目录\n'); process.exit(1); }

  const files = await walk(projectDir);
  const texts = [];
  const cssTexts = [];
  for (const f of files) {
    const ext = extname(f).toLowerCase();
    let content;
    try { content = await readFile(f, 'utf8'); } catch (_) { continue; }
    if (content.length > 2_000_000) continue;
    if (CSS_EXT.has(ext)) {
      cssTexts.push(content);
    } else {
      texts.push({ file: relative(projectDir, f), text: content, ext });
      // 抽取内联 <style> 块
      if (ext === '.html' || ext === '.htm' || ext === '.svelte') {
        const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
        let m;
        while ((m = styleRe.exec(content))) cssTexts.push(m[1]);
      }
      // 抽取内联 style 属性中的硬编码色（计入 CSS 扫描的简化处理）
      const inlineRe = /style\s*=\s*["']([^"']*)["']/gi;
      let im;
      while ((im = inlineRe.exec(content))) {
        const colors = im[1].match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g);
        if (colors) cssTexts.push(`.__inline__{${im[1]}}`);
      }
    }
  }

  const contract = extractContract(texts);
  const css = scanCss(cssTexts);
  let svelteMajor = 0;
  try {
    const pkg = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'));
    const dep = (pkg.dependencies && pkg.dependencies.svelte) || (pkg.devDependencies && pkg.devDependencies.svelte) || '';
    svelteMajor = parseInt(String(dep).replace(/[^\d.]/g, '').split('.')[0], 10) || 0;
  } catch (_) { /* 无 package.json 时按旧行为 */ }
  const svelteViolations = scanSvelte(texts, svelteMajor);
  const antiCheat = scanAntiCheat(texts, css);
  const ux = scanUxSignals(cssTexts, texts);
  const innerHTML = scanInnerHtmlInterpolation(texts);

  const outDir = resolve(o.out);
  await mkdir(outDir, { recursive: true });

  let missingHooks = [], missingViewAnchors = [], importantIncreased = false, hiddenInteractiveIncreased = false;
  let baselineCss = null;
  let baselineMissing = false;
  let baselineInnerHTMLCount = null;
  let innerHTMLIncreased = false;
  if (o.verify) {
    try {
      const baseline = JSON.parse(await readFile(join(outDir, 'baseline', 'static-audit.json'), 'utf8'));
      const diff = diffContract(baseline.contract || {}, contract);
      missingHooks = diff.missingHooks;
      missingViewAnchors = diff.missingViewAnchors;
      baselineCss = baseline.css || null;
      if (baselineCss) {
        importantIncreased = css.importantCount > baselineCss.importantCount;
        hiddenInteractiveIncreased = css.hiddenInteractiveRules > baselineCss.hiddenInteractiveRules;
      }
      // 安全：innerHTML 未转义插值 —— 类似 hardcodedColors 的 importantIncreased 口径：新增即报
      const baseSec = baseline.security && baseline.security.innerHTMLInterpolation;
      if (baseSec) {
        baselineInnerHTMLCount = baseSec.count;
        innerHTMLIncreased = innerHTML.count > baseSec.count;
      }
    } catch (_) {
      baselineMissing = true;
      process.stderr.write(`[ui-static] ⚠ 未找到或无法读取基准文件: ${join(outDir, 'baseline', 'static-audit.json')}\n`);
    }
  }

  const security = {
    innerHTMLInterpolation: {
      count: innerHTML.count,
      samples: innerHTML.samples,
      baselineCount: baselineInnerHTMLCount,
      increased: innerHTMLIncreased,
    },
  };

  const result = {
    generatedAt: new Date().toISOString(),
    projectDir,
    mode: o.verify ? 'verify' : (o.saveBaseline ? 'baseline' : 'scan'),
    filesScanned: files.length,
    baselineMissing,
    contract,
    missingHooks,
    missingViewAnchors,
    contractIntact: !baselineMissing && missingHooks.length === 0,
    css,
    ux,
    security,
    svelte: { violations: svelteViolations },
    antiCheat: {
      ...antiCheat,
      importantIncreased,
      hiddenInteractiveIncreased,
      cheatRisk: importantIncreased || hiddenInteractiveIncreased,
    },
  };

  const staticPath = join(outDir, 'static-audit.json');
  await writeFile(staticPath, JSON.stringify(result, null, 2), 'utf8');
  await writeFile(join(outDir, 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  if (o.saveBaseline) {
    await mkdir(join(outDir, 'baseline'), { recursive: true });
    await writeFile(join(outDir, 'baseline', 'static-audit.json'), JSON.stringify(result, null, 2), 'utf8');
    process.stdout.write(`[ui-static] 基准已保存: ${join(outDir, 'baseline', 'static-audit.json')}\n`);
  }

  // 控制台摘要
  const c = result.css;
  process.stdout.write(`
╔══════════════════════════════════════════════════════════╗
║  ui-static 静态审计摘要
╚══════════════════════════════════════════════════════════╝
项目          : ${projectDir}
扫描文件      : ${files.length} 个
硬契约        : storageKeys=${contract.storageKeys.length} indexedDB=${contract.indexedDB.length} tables=${contract.dexieTables.length} hashRoutes=${contract.hashRoutes.length} coreFns=${contract.coreFunctions.length}
视图锚点      : ids=${contract.ids.length} data-*=${contract.dataAttrs.length} formNames=${contract.formNames.length}
CSS 架构      : 硬编码色=${c.hardcodedColors.count} 重排过渡=${c.nonCompositedTransitions.count} 不安全hover=${c.unsafeHoverRules.count} z战争=${c.zIndexWars.count} !important=${c.importantCount}
Svelte 违规   : ${svelteViolations.length} 处
IME 防护      : ${antiCheat.ime.risky ? '⚠ 有 input 监听但缺 isComposing 防护' : '✓ 无风险'}
交互体验信号  : focus-visible=${ux.focusVisibleRules} outline抑制=${ux.focusOutlineSuppress} reduced-motion=${ux.hasAnimation && !ux.prefersReducedMotion ? '⚠ 缺' : (ux.prefersReducedMotion ? '有' : '—')} 缩放受限=${ux.zoomDisabled ? '⚠' : '否'} aria-live=${ux.ariaLiveRegions} skipLink=${ux.skipLink ? '有' : '无'} safe-area=${ux.safeAreaInsets}
拖动替代(参考): 拖动源=${ux.dragAlternative.count} 缺替代=${ux.dragAlternative.missingAlternative}
${o.verify ? `硬契约丢失    : ${baselineMissing ? '⚠ 缺少 baseline/static-audit.json（未完成契约比对）' : `${missingHooks.length} 项 ${missingHooks.length ? '⚠ ' + JSON.stringify(missingHooks.slice(0, 6)) : '✓'}`}\n视图锚点变化  : ${missingViewAnchors.length} 项（非阻断）` : ''}
反作弊        : ${antiCheat.importantIncreased || antiCheat.hiddenInteractiveIncreased ? '⚠ 检测到 !important / display:none 异常增长' : '✓ 正常'}
安全(XSS)     : innerHTML 未转义插值=${innerHTML.count}${o.verify ? (baselineInnerHTMLCount != null ? `（基线 ${baselineInnerHTMLCount}，${innerHTMLIncreased ? '⚠ 新增' : '✓ 未增长'}）` : '') : ''}
[ui-static] 结果: ${staticPath}
`);
  if (baselineMissing) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`[ui-static] 致命错误: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
